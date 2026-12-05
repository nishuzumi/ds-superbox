/**
 * Execution environments run ticket Sessions in truebot VMs. The hub sends Git bundles and receives their committed results.
 *
 * How work goes in and comes back, without the host ever acting on what the machine wrote:
 * - The host keeps a clean bare repository (`repo.path`) the machine cannot write. git on the host runs only there, always with
 *   `-c core.fsmonitor= -c core.hooksPath=/dev/null`, no system or global config, and object checks on fetch.
 * - In: the machine reuses its cached base or fetches the exact commit from GitHub. If needed the host sends a bundle.
 *   The machine adds the ticket's worktree on branch `<ticket name>` after fetching any restored ticket commits.
 * - Out: the machine bundles `<base>..refs/heads/<name>`, the transport reads the file back, and the host verifies it (its
 *   prerequisite is the recorded base, its one head is the expected branch) and fetches it into `refs/heads/superagent/<name>`
 *   of the clean repository, with fsck on. A bundle carries objects and refs only: the machine's .git/config, hooks and
 *   fsmonitor never leave the machine, and the host neither checks the result out nor reads any file of the machine's.
 * - The worktree, the prepare command, the check of its git config, the final review's commands and the cleanup all run on the
 *   machine through the transport.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { join, posix, resolve } from 'node:path'
import type { Ticket, Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { Environment, Settings } from '../policy.ts'
import { FAST_PASS, reviewPrompt, reviewRefusal, type GateResult, type Verdict } from '../app/review-gate.ts'
import { CHANGE_LIST_LIMIT, numstatSize, type ChangeSize } from '../app/size-gate.ts'

import { createTransport } from './transport.ts'
import { declaredOnly, ticketEnvFile } from '../vm-env.ts'
import { until } from './background.ts'
interface ExecResult { stdout: string; stderr: string; exitCode: number; timedOut: boolean }
interface Transport {
  kind: string; maxWriteBytes: number
  exec(argv: string[], options?: { cwd?: string; env?: Record<string, string>; stdin?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<ExecResult>
  readFile(path: string, options?: { signal?: AbortSignal }): Promise<Buffer | null>
  writeFile(path: string, bytes: Buffer, options?: { signal?: AbortSignal }): Promise<{ version: string }>
}
type CreateTransport = (config: Environment['transport'], timingLog?: string) => Transport

const TAG = /\[(env|repo):([A-Za-z0-9][A-Za-z0-9._-]{0,60})\]/g
/** The repository an environment is bound to (stage 2): `repo.name`, else its bare repository's directory name without `.git`. */
export const repoName = (env: Pick<Environment, 'repo'>): string => (env.repo.name ?? posix.basename(env.repo.path).replace(/\.git$/, '')).toLowerCase()
const HOST_GIT_FLAGS = ['-c', 'core.fsmonitor=', '-c', 'core.hooksPath=/dev/null', '-c', 'transfer.fsckObjects=true', '-c', 'fetch.fsckObjects=true',
  '-c', 'receive.fsckObjects=true', '-c', 'core.sshCommand=false', '-c', 'credential.helper=']
/** git on the machine: also without hooks or fsmonitor, though only the machine's own files are at stake there. */
const REMOTE_GIT = 'git -c core.fsmonitor= -c core.hooksPath=/dev/null'

/** Thrown at launch when a ticket has no execution environment (none matched, several did, or its one was removed): it is blocked, never run on this host. */
export class EnvironmentBlocked extends Error {}
export interface RemoteResult { ref: string; commit: string; base: string; files: number; lines: number; stat: string; fetchedAt: string }
export interface RemoteHost {
  settings(): Settings
  readonly stateDir: string
  /** Store reads for the local thread title a tag may sit in. */
  get<V>(name: never): V | undefined
  /** The final reviewer of a ticket whose machine runs its own DSH (S3): a Session in that DSH (BoxWorkers.review). */
  boxReviewer(env: Environment, ticket: Ticket, sessionId: string, prompt: string, signal: AbortSignal): Promise<Verdict>
  /** The text of the request a ticket started from, for a reviewer whose worker's Session is not on this host. */
  requestText?(ticket: Ticket): string | undefined
  readonly lifetime?: AbortSignal
  log?(level: 'info' | 'warn', message: string): void
  now?(): number
  autoSyncTtlMs?: number
  autoSyncTimeoutMs?: number
  createTransport?: CreateTransport
}

interface SyncOptions { force?: boolean; reason?: string; timeoutMs?: number }
interface SyncResult { before: string; after: string; commits: number; skipped?: true }
const syncKey = (env: Environment) => `${resolve(env.repo.path)}\0${env.repo.branch}`


export interface ChooseEnvironmentOptions {
  repository?: string
  load?: (envId: string) => number
  online?: (envId: string) => boolean
  nextIndex?: (poolKey: string, count: number) => number
}

export interface SelectedEnvironment {
  id: string
  repository?: string
  poolAssigned?: boolean
}

export const canonicalRepoOf = (env: Pick<Environment, 'repo' | 'github'>): string =>
  env.github?.repository ?? (env.repo.name ?? posix.basename(env.repo.path).replace(/\.git$/, ''))

export function envMatchesRepo(env: Pick<Environment, 'repo' | 'github'>, target: string): boolean {
  const q = target.trim().toLowerCase()
  if (!q) return false
  if (repoName(env) === q) return true
  const gh = env.github?.repository.toLowerCase()
  if (!gh) return false
  return gh === q || gh.split('/')[1] === q
}

const sourceAllowed = (env: Environment, source: string): boolean =>
  !env.match.sources.length || env.match.sources.includes(source)

function pickFromPool(pool: readonly Environment[], poolKey: string, options?: ChooseEnvironmentOptions): Environment {
  const reachable = options?.online ? pool.filter(env => options.online!(env.id)) : [...pool]
  const candidates = reachable.length ? reachable : [...pool]
  const free = (env: Environment) => env.maxWorkers - (options?.load?.(env.id) ?? 0)
  const maxFree = Math.max(...candidates.map(free))
  const best = candidates.filter(env => free(env) === maxFree)
  if (best.length === 1) return best[0]!
  const idx = options?.nextIndex ? options.nextIndex(poolKey.toLowerCase(), best.length) : 0
  return best[((idx % best.length) + best.length) % best.length]!
}

type RouteTrigger = (Pick<Trigger, 'source' | 'text'> & { meta?: Record<string, unknown> }) | undefined

export function environmentRequest(trigger: RouteTrigger, title?: string, repository?: string) {
  const text = `${trigger?.text ?? ''}\n${title ?? ''}`
  const rawTags = [...text.matchAll(TAG)]
  const envTags = [...new Set(rawTags.filter(tag => tag[1] === 'env').map(tag => tag[2]!.toLowerCase()))]
  const repoTags = [...new Set(rawTags.filter(tag => tag[1] === 'repo').map(tag => tag[2]!.toLowerCase()))]
  const metaEnv = typeof trigger?.meta?.environment === 'string' ? trigger.meta.environment.trim().toLowerCase() : ''
  const metaRepo = typeof trigger?.meta?.repository === 'string' ? trigger.meta.repository.trim() : ''
  const defaultRepo = typeof trigger?.meta?.defaultRepository === 'string' ? trigger.meta.defaultRepository.trim() : ''
  return { envTags, repoTags, metaEnv, targetRepo: repoTags[0] || repository?.trim() || metaRepo || defaultRepo }
}

/**
 * Selects an execution environment (or load-balances across a same-repository VM pool) by three-tier priority:
 * 1. Explicit single VM (`[env:<tag>]` or `trigger.meta.environment`)
 * 2. Target repository (`[repo:<name>]`, `options.repository`, `trigger.meta.repository`, `trigger.meta.defaultRepository`)
 * 3. Untagged fallback (single environment, or multiple Truebot VMs bound to the same repository pool)
 */
export function selectEnvironment(
  environments: readonly Environment[],
  trigger: RouteTrigger,
  title?: string,
  options?: ChooseEnvironmentOptions,
): SelectedEnvironment | { error: string } {
  const { envTags, repoTags, metaEnv, targetRepo } = environmentRequest(trigger, title, options?.repository)
  const tags = [...envTags.map(tag => `env:${tag}`), ...repoTags.map(tag => `repo:${tag}`)]
  const source = trigger?.source ?? ''
  const known = () => environments.filter(env => !env.ephemeral).map(env => `[repo:${repoName(env)}] or [env:${env.match.tag}] → ${env.id}${env.match.sources.length ? ` (from ${env.match.sources.join(', ')})` : ''}`).join('; ')

  // Priority 1: Explicit single VM ([env:<tag>] or trigger.meta.environment)
  if (envTags.length > 1) {
    return { error: `The request names several [env:…] tags (${envTags.map(t => `[env:${t}]`).join(', ')}); name at most one. Tags: ${known()}.` }
  }
  if (envTags.length === 1) {
    const wanted = envTags[0]!
    const matched = environments.filter(env => !env.ephemeral && sourceAllowed(env, source) && env.match.tag.toLowerCase() === wanted)
    if (matched.length !== 1) {
      return { error: matched.length
        ? `The request matches several execution environments (${matched.map(env => env.id).join(', ')}); name a unique [env:…] tag. Tags: ${known()}.`
        : `The request matches no execution environment (tags found: ${[...tags].map(tag => `[${tag}]`).join(' ')}, source ${source}). Tag it with one of: ${known()}.` }
    }
    if (repoTags.length && !repoTags.every(r => envMatchesRepo(matched[0]!, r))) {
      return { error: `The request names conflicting [env:${wanted}] and ${repoTags.map(r => `[repo:${r}]`).join(' ')}. Tags: ${known()}.` }
    }
    return { id: matched[0]!.id, repository: canonicalRepoOf(matched[0]!) }
  }
  if (metaEnv) {
    const matched = environments.filter(env => !env.ephemeral && sourceAllowed(env, source) && (env.id.toLowerCase() === metaEnv || env.match.tag.toLowerCase() === metaEnv))
    if (matched.length !== 1) {
      return { error: `The selected execution environment "${metaEnv}" is unavailable for source ${source}. Available: ${known()}.` }
    }
    return { id: matched[0]!.id, repository: canonicalRepoOf(matched[0]!) }
  }

  // Priority 2: Target repository -> same-repository VM pool
  if (repoTags.length > 1) {
    return { error: `The request names several repositories (${repoTags.map(r => `[repo:${r}]`).join(', ')}); name exactly one. Tags: ${known()}.` }
  }
  if (targetRepo) {
    const matched = environments.filter(env => !env.ephemeral && sourceAllowed(env, source) && envMatchesRepo(env, targetRepo))
    if (!matched.length) {
      return { error: `The request matches no execution environment for repository "${targetRepo}" (source ${source}). Available: ${known()}.` }
    }
    const distinctRepos = new Set(matched.map(env => canonicalRepoOf(env).toLowerCase()))
    if (distinctRepos.size > 1) {
      return { error: `Repository "${targetRepo}" matches several distinct repositories (${[...distinctRepos].join(', ')}); specify owner/name or [env:…]. Tags: ${known()}.` }
    }
    const poolKey = canonicalRepoOf(matched[0]!)
    const chosen = matched.length === 1 ? matched[0]! : pickFromPool(matched, poolKey, options)
    return { id: chosen.id, repository: canonicalRepoOf(chosen), ...(matched.length > 1 ? { poolAssigned: true } : {}) }
  }

  // Priority 3: Untagged default fallback (single environment, or Truebot VM pool bound to one repository)
  const shared = environments.filter(env => !env.ephemeral)
  const only = shared.length === 1 ? shared[0] : undefined
  if (only && sourceAllowed(only, source)) return { id: only.id, repository: canonicalRepoOf(only) }
  const allowed = shared.filter(env => sourceAllowed(env, source))
  if (allowed.length > 1 && allowed.every(env => env.transport.kind === 'truebot')) {
    const distinctRepos = new Set(allowed.map(env => canonicalRepoOf(env).toLowerCase()))
    if (distinctRepos.size === 1) {
      const poolKey = canonicalRepoOf(allowed[0]!)
      const chosen = pickFromPool(allowed, poolKey, options)
      return { id: chosen.id, repository: canonicalRepoOf(chosen), poolAssigned: true }
    }
  }
  return { error: `The request matches no execution environment (it names no [repo:…] or [env:…]). Tag it with one of: ${known()}.` }
}

const sh = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
/**
 * The symbolic links of a tree that point outside it (stage 6, Verifier 11-13): an absolute target, or a relative one that
 * climbs above the tree's root. A checkout of such a link would read this host's files (such as the truebot token), so a
 * base with one is not sent to a machine, and a result with one is not taken.
 */
export function outsideLinks(links: readonly { path: string; target: string }[]): { path: string; target: string }[] {
  return links.filter(({ path, target }) => {
    if (!target || target.startsWith('/') || target.includes('\0')) return true
    let depth = posix.dirname(path).split('/').filter(part => part && part !== '.').length
    for (const part of target.split('/')) {
      if (part === '..') { if (--depth < 0) return true } else if (part && part !== '.') depth++
    }
    return false
  })
}
/**
 * The execution environments of one deployment: registers each one's worker preset, holds each one's transport, and does on
 * the machines what the executor did on this host (worktree, prepare, git config check, final review, cleanup), bringing each
 * ticket's committed branch back into the clean repository.
 */
export class RemoteEnvironments {
  private readonly transports = new Map<string, { key: string; transport: Transport }>()
  private readonly reviews = new Map<string, { tree: string; verdict: Verdict; count: number; since: string }>()
  private readonly poolCursor = new Map<string, number>()
  private readonly syncing = new Map<string, { startedAt: number; promise: Promise<SyncResult> }>()
  private readonly lastSyncedAt = new Map<string, number>()
  // Order requests even when several arrive in the same millisecond.
  private syncOrder = 0
  private get autoSyncTimeoutMs() { return this.host.autoSyncTimeoutMs ?? 60_000 }
  private now() { return this.host.now?.() ?? Date.now() }
  constructor(private readonly host: RemoteHost) {}
  get timingLog(): string { return join(this.host.stateDir, 'remote', 'transport.jsonl') }
  private log(file: string, entry: object): Promise<void> {
    return mkdir(join(this.host.stateDir, 'remote'), { recursive: true }).then(() => appendFile(join(this.host.stateDir, 'remote', file), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`)).catch(() => {})
  }
  environments(): readonly Environment[] { return this.host.settings().executor.environments ?? [] }
  environment(id: string | undefined): Environment | undefined { return id ? this.environments().find(env => env.id === id) : undefined }
  requestTitle(trigger: Trigger | undefined): string | undefined {
    const thread = trigger?.source === 'local' ? trigger.threads[0]?.id : undefined
    return thread ? (this.host.get(KV.local.thread(thread) as never) as { title?: string } | undefined)?.title : undefined
  }
  /** The environment a ticket's request asks for (see selectEnvironment). */
  choose(trigger: Trigger | undefined, options?: Omit<ChooseEnvironmentOptions, 'nextIndex'>): SelectedEnvironment | { error: string } {
    return selectEnvironment(this.environments(), trigger, this.requestTitle(trigger), {
      ...options,
      nextIndex: (poolKey, count) => {
        const cur = this.poolCursor.get(poolKey) ?? 0
        this.poolCursor.set(poolKey, cur + 1)
        return cur % count
      },
    })
  }
  /** The ticket's environment, or EnvironmentBlocked: none chosen, or no longer configured. Never undefined while environments exist. */
  require(ticket: Ticket): Environment {
    const id = ticket.execution?.environment
    if (!id) throw new EnvironmentBlocked(ticket.execution?.environmentError ?? 'No execution environment was chosen for this ticket.')
    const env = this.environment(id)
    if (!env) throw new EnvironmentBlocked(`The ticket's execution environment ${id} is no longer configured; it does not run on this host instead.`)
    return env
  }
  async transport(env: Environment): Promise<Transport> {
    const key = JSON.stringify(env.transport)
    const held = this.transports.get(env.id)
    if (held?.key === key) return held.transport
    const transport = (this.host.createTransport ?? createTransport)(env.transport, this.timingLog)
    this.transports.set(env.id, { key, transport })
    return transport
  }
  /** Runs a fixed script on the machine with positional arguments; throws with its stderr unless it exits 0. */
  private async run(env: Environment, script: string, args: string[], options: { timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal; ok?: number[] } = {}): Promise<ExecResult> {
    const transport = await this.transport(env)
    const result = await transport.exec(['sh', '-c', script, 'sh', ...args], { timeoutMs: options.timeoutMs ?? 120_000, ...options.env ? { env: options.env } : {}, ...options.signal ? { signal: options.signal } : {} })
    if (!(options.ok ?? [0]).includes(result.exitCode)) throw new Error(`${env.id}: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`}${result.timedOut ? ' (timed out)' : ''}`)
    return result
  }
  /**
   * git on the host, only in the environment's clean bare repository (or a quarantine of it, below), with no config but its
   * own and no hooks or fsmonitor.
   *
   * The host's copies of the repositories are bare repositories and stay that way: the hub never checks out a commit on
   * this host (no checkout, switch, worktree, reset, read-tree, restore, stash or archive extraction here). It only reads
   * objects (rev-parse, rev-list, ls-tree, cat-file, diff --numstat/--stat, merge-base), makes and verifies bundles, fetches
   * bundles and moves refs. A tree's symbolic links are read as blob text, never made on disk. History reachable from a
   * branch may carry a link out of the tree (vm-test's fc2a2ab, AGENTS.md -> the truebot token, is GitHub's real history):
   * harmless as long as nothing here checks it out, which is why nothing does. Every git run of the hub goes through here.
   */
  private async hostGit(env: Environment, args: string[], signal?: AbortSignal, gitDir: string = env.repo.path): Promise<string> {
    const home = join(this.host.stateDir, 'remote', 'git-home')
    await mkdir(home, { recursive: true, mode: 0o700 })
    return new Promise((resolve, reject) => {
      execFile('git', [...HOST_GIT_FLAGS, `--git-dir=${gitDir}`, ...args], {
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '' },
        maxBuffer: 16 << 20, ...signal ? { signal } : {} },
      (error, stdout, stderr) => error ? reject(new Error(`host git ${args[0]}: ${String(stderr).trim() || error.message}`)) : resolve(String(stdout)))
    })
  }
  /** The symbolic links (mode 120000) of commit's tree: their paths and targets, read as blobs, never followed. */
  private async linksOf(env: Environment, commit: string, signal?: AbortSignal, gitDir?: string): Promise<{ path: string; target: string }[]> {
    const entries = (await this.hostGit(env, ['ls-tree', '-r', '-z', commit], signal, gitDir)).split('\0').filter(Boolean)
    const links: { path: string; target: string }[] = []
    for (const entry of entries) {
      const tab = entry.indexOf('\t'), [mode, , sha] = entry.slice(0, tab).split(' ')
      if (mode === '120000') links.push({ path: entry.slice(tab + 1), target: await this.hostGit(env, ['cat-file', 'blob', sha!], signal, gitDir) })
    }
    return links
  }
  /** The outside links of every commit in `range` (git rev-list arguments), with the commit each is in. */
  private async outsideLinksIn(env: Environment, range: string[], signal?: AbortSignal, gitDir?: string): Promise<string[]> {
    const commits = (await this.hostGit(env, ['rev-list', ...range], signal, gitDir)).trim().split('\n').filter(Boolean)
    const found = new Set<string>()
    for (const commit of commits) for (const link of outsideLinks(await this.linksOf(env, commit, signal, gitDir))) found.add(`${link.path} -> ${link.target} (in ${commit.slice(0, 7)})`)
    return [...found]
  }
  /**
   * A quarantine for a bundle from a machine (Verifier 11-13): an empty bare repository in `temp` that borrows the clean
   * repository's objects read-only (objects/info/alternates). A bundle is fetched and checked here first; only one that
   * passes is fetched into the clean repository. A refused one goes with `temp`, so none of its objects ever lands in the
   * clean repository (dropping a ref there would leave them behind until a prune).
   */
  private async quarantine(env: Environment, temp: string, signal?: AbortSignal): Promise<string> {
    const dir = join(temp, 'quarantine.git')
    await this.hostGit(env, ['init', '-q', '--bare', '--template='], signal, dir)
    await mkdir(join(dir, 'objects', 'info'), { recursive: true })
    await writeFile(join(dir, 'objects', 'info', 'alternates'), `${resolve(env.repo.path, 'objects')}\n`)
    return dir
  }
  /** The bare repository is the environment's: refuses anything else (a work tree could carry config the host would act on). */
  private async checkRepo(env: Environment): Promise<void> {
    if ((await this.hostGit(env, ['rev-parse', '--is-bare-repository'])).trim() !== 'true') throw new Error(`${env.repo.path} is not a bare repository`)
  }
  /** Whether a ticket's worktree exists on its machine. */
  async exists(ticket: Ticket): Promise<boolean> {
    const env = this.require(ticket)
    const r = await this.run(env, '[ -e "$1/.git" ]', [ticket.execution!.directory], { ok: [0, 1] })
    return r.exitCode === 0
  }
  /**
   * Makes a ticket's worktree on its machine at the host's commit, runs the environment's prepare command there,
   * and checks the worktree's git config. Returns the base commit.
   */
  /** The prepares running on each machine, one after another (stage 3): worktrees of one base share its git config and locks. */
  private readonly preparing = new Map<string, Promise<unknown>>()
  prepare(ticket: Ticket, variables: Record<string, string>, signal: AbortSignal): Promise<string> {
    const id = this.require(ticket).id
    const run = (this.preparing.get(id) ?? Promise.resolve()).catch(() => {}).then(() => this.prepareOne(ticket, variables, signal))
    this.preparing.set(id, run)
    return run.finally(() => { if (this.preparing.get(id) === run) this.preparing.delete(id) })
  }
  private async prepareOne(ticket: Ticket, variables: Record<string, string>, signal: AbortSignal): Promise<string> {
    const env = this.require(ticket)
    const { directory, name } = ticket.execution!
    if (posix.dirname(directory) !== env.root) throw new Error(`${directory} is not a ticket directory of ${env.root}`)
    await this.checkRepo(env)
    if (env.github) await this.autoSyncBeforePrepare(env, signal)
    signal.throwIfAborted()
    this.host.lifetime?.throwIfAborted()
    const restoredRef = `refs/heads/superagent/${name}`
    const restored = env.ephemeral && (await this.hostGit(env, ['rev-parse', '--verify', '-q', `${restoredRef}^{commit}`], signal).catch(() => '')).trim()
    signal.throwIfAborted()
    const base = (restored && ticket.execution?.base) || (await this.hostGit(env, ['rev-parse', '--verify', `refs/heads/${env.repo.branch}^{commit}`], signal)).trim()
    // The machine's HOME may be a directory of this host (a truebot box's mount): a link out of the tree there would point at
    // this host's files, so a base that carries one is not sent (stage 6).
    const bad = outsideLinks(await this.linksOf(env, restored || base, signal))
    if (bad.length) throw new Error(`The base ${base.slice(0, 7)} of ${env.repo.path} has symbolic links that point outside the repository (${bad.map(link => `${link.path} -> ${link.target}`).join(', ')}); it is not sent to ${env.id}`)
    const cached = await this.run(env, `set -e; root=$1; base=$2; restored=$3; url=$4; git="${REMOTE_GIT}"
[ -d "$root/.base/.git" ] || { rm -rf "$root/.base"; $git init -q "$root/.base"; }
cd "$root/.base"
has_commit() { $git cat-file -e "$1^{commit}" 2>/dev/null; }
if ! has_commit "$base" && [ -n "$url" ]; then
  $git fetch -q --no-tags --no-write-fetch-head --depth=1 "$url" "$base:refs/superagent-base/$base" || true
fi
if ! has_commit "$base"; then echo missing
elif [ -n "$restored" ] && ! has_commit "$restored"; then echo restore
fi`, [env.root, base, restored || '', env.github ? `https://github.com/${env.github.repository}.git` : ''], { signal })
    const needed = cached.stdout.trim()
    if (needed === 'missing' || needed === 'restore') {
      await this.sendBaseBundle(env, base, restored ? restoredRef : '', needed === 'restore', signal)
    }
    await this.run(env, `set -e; root=$1; dir=$2; name=$3; base=$4; restored=$5; git="${REMOTE_GIT}"
$git -C "$root/.base" cat-file -e "$base^{commit}"
[ -e "$dir/.git" ] || $git -C "$root/.base" worktree add -q -b "$name" "$dir" "\${restored:-$base}"
mkdir -p "$root/.superagent/env"`, [env.root, directory, name, base, restored || ''], { signal })
    // The ticket's variables for its worker's shell (vm-env.ts), beside its directory where the worker may not write.
    await this.writeTicketEnvironment(env, directory, variables)
    if (env.prepare.trim()) await this.run(env, `cd "$1" && sh -c "$2"`, [directory, env.prepare], { timeoutMs: 10 * 60_000, env: variables, signal })
      .catch(error => { throw new Error(`The prepare command failed on ${env.id}: ${error instanceof Error ? error.message : String(error)}`) })
    const config = await this.run(env, 'cd "$1" && git config -z --show-scope --get-regexp \'^(credential\\..*|http\\..*extraheader)$\'', [directory], { ok: [0, 1], signal })
    const scoped = config.stdout.split('\0')
    const local = scoped.flatMap((scope, index) => index % 2 === 0 && (scope === 'local' || scope === 'worktree') ? [scoped[index + 1]!.split('\n')[0]!] : [])
    if (local.length) throw new Error(`The git configuration of the worktree on ${env.id} sets ${local.join(', ')}; remove them.`)
    await this.log('worktrees.jsonl', { ticket: ticket.id, environment: env.id, directory, base })
    return base
  }

  private async sendBaseBundle(env: Environment, base: string, restoredRef: string, delta: boolean, signal: AbortSignal): Promise<void> {
    const temp = await mkdtemp(join(this.host.stateDir, 'remote-'))
    const out = `${env.root}/.superagent/base.bundle`
    const file = join(temp, 'base.bundle')
    const branchRef = `refs/heads/${env.repo.branch}`
    try {
      if (delta) {
        delta = await this.hostGit(env, ['merge-base', '--is-ancestor', base, restoredRef], signal).then(() => true, () => false)
        signal.throwIfAborted()
      }
      if (delta) {
        delta = await this.hostGit(env, ['bundle', 'create', '-q', file, restoredRef, `^${base}`], signal).then(() => true, () => false)
        signal.throwIfAborted()
        if (delta && await this.installBaseBundle(env, out, file, [restoredRef], true, signal)) return
      }
      await this.hostGit(env, ['bundle', 'create', '-q', file, branchRef, ...(restoredRef ? [restoredRef] : [])], signal)
      await this.installBaseBundle(env, out, file, [branchRef, ...(restoredRef ? [restoredRef] : [])], false, signal)
    } finally {
      await Promise.all([rm(temp, { recursive: true, force: true }), this.removeRemoteBundle(env, out)])
    }
  }

  private async installBaseBundle(env: Environment, out: string, file: string, refs: string[], delta: boolean, signal: AbortSignal): Promise<boolean> {
    await this.writeFileChunked(env, out, file, signal)
    const result = await this.run(env, `set -e; base=$1; bundle=$2; delta=$3; shift 3; git="${REMOTE_GIT}"
if [ "$delta" = 1 ]; then $git -C "$base" bundle verify "$bundle" >/dev/null 2>&1 || exit 42; fi
for ref do
  $git -C "$base" fetch -q --no-tags --no-write-fetch-head "$bundle" "+$ref:refs/remotes/host/\${ref#refs/heads/}"
done
shallow="$base/.git/shallow"
if [ "$delta" = 0 ] && [ -f "$shallow" ]; then
  next=$(mktemp "$shallow.XXXXXXXX")
  trap 'rm -f -- "$next"' EXIT
  while IFS= read -r sha; do
    commit=$($git -C "$base" cat-file commit "$sha")
    parents=$(printf '%s\\n' "$commit" | awk 'NF == 0 { exit } $1 == "parent" { print $2 }')
    for parent in $parents; do
      if ! $git -C "$base" cat-file -e "$parent^{commit}" 2>/dev/null; then
        printf '%s\\n' "$sha"
        break
      fi
    done
  done < "$shallow" > "$next"
  if [ -s "$next" ]; then mv -- "$next" "$shallow"; else rm -f -- "$shallow"; fi
fi`, [`${env.root}/.base`, out, delta ? '1' : '0', ...refs], { signal, ok: delta ? [0, 42] : [0] })
    return result.exitCode === 0
  }

  private async writeFileChunked(env: Environment, path: string, localFile: string, signal: AbortSignal): Promise<void> {
    const transport = await this.transport(env)
    const limit = transport.maxWriteBytes
    signal.throwIfAborted()
    if (!(limit > 0)) throw new Error(`the ${env.transport.kind} transport's ${limit}-byte write limit cannot transfer a base bundle`)
    const handle = await open(localFile, 'r')
    try {
      const { size } = await handle.stat()
      const buffer = Buffer.allocUnsafe(Math.min(size, limit))
      const chunked = size > limit
      let offset = 0, part = 0
      do {
        signal.throwIfAborted()
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset)
        if (offset < size && bytesRead === 0) throw new Error('unexpected end of base bundle')
        await transport.writeFile(chunked ? `${path}.part.${part}` : path, buffer.subarray(0, bytesRead), { signal })
        offset += bytesRead
        part++
      } while (offset < size)
      if (chunked) await this.run(env, `set -e; path=$1; count=$2; i=0
while [ "$i" -lt "$count" ]; do
  cat -- "$path.part.$i"
  rm -f -- "$path.part.$i"
  i=$((i + 1))
done > "$path"`, [path, String(part)], { signal })
    } finally {
      await handle.close()
    }
  }

  private async removeRemoteBundle(env: Environment, path: string): Promise<void> {
    if (this.host.lifetime?.aborted) return
    const timeout = AbortSignal.timeout(5_000)
    const signal = this.host.lifetime ? AbortSignal.any([timeout, this.host.lifetime]) : timeout
    await until(this.run(env, 'rm -f -- "$1" "$1".part.*', [path], { timeoutMs: 5_000, signal }).catch(() => {}), signal, 5_000)
  }

  async writeTicketEnvironment(env: Environment, directory: string, variables: Record<string, string>): Promise<void> {
    await (await this.transport(env)).writeFile(ticketEnvFile(directory), Buffer.from(`${JSON.stringify(declaredOnly(variables), null, 1)}\n`))
  }
  /**
   * The ticket's result as last brought back still stands (stage 6): its machine's worktree is clean and on the commit of
   * `superagent/<name>` in the clean repository. Answers that commit, else undefined.
   */
  async resultStands(ticket: Ticket, signal?: AbortSignal): Promise<string | undefined> {
    const env = this.require(ticket)
    const fetched = (await this.hostGit(env, ['rev-parse', '--verify', '-q', `refs/heads/superagent/${ticket.execution!.name}^{commit}`], signal).catch(() => '')).trim()
    if (!fetched) return undefined
    const size = await this.change(env, ticket, signal)
    return !size.dirty && size.head === fetched ? fetched : undefined
  }
  /** The change against the ticket's base on its machine: committed, uncommitted and untracked. */
  private async change(env: Environment, ticket: Ticket, signal?: AbortSignal) {
    const r = await this.run(env, `cd "$1" && git -c core.fsmonitor= -c core.quotePath=false diff --numstat "$2" && printf '\\036' && git -c core.quotePath=false status --porcelain && printf '\\036' && git rev-parse HEAD && { git symbolic-ref --short -q HEAD || echo; } && { git -c core.fsmonitor= diff --binary "$2"; git ls-files --others --exclude-standard -z | xargs -0 -r sha256sum --; } | sha256sum | cut -c1-64`,
      [ticket.execution!.directory, ticket.execution!.base ?? ''], { signal })
    const [numstat = '', status = '', rest = ''] = r.stdout.split('\x1e')
    const [head = '', branch = '', tree = ''] = rest.trim().split('\n')
    const size = numstatSize(numstat)
    for (const line of status.split('\n')) {
      if (!line.startsWith('?? ')) continue
      size.files++
      if (size.changed.length < CHANGE_LIST_LIMIT) size.changed.push({ path: line.slice(3), added: 0, removed: 0 })
    }
    return { ...size, dirty: status.trim() !== '', head: head.trim(), branch: branch.trim(), tree: tree.trim() }
  }

  async treeOf(ticket: Ticket, signal: AbortSignal): Promise<{ size: ChangeSize; digest: string; dirty: boolean; branch: string }> {
    const { lines, files, changed, tree: digest, dirty, branch } = await this.change(this.require(ticket), ticket, signal)
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Cannot read the ticket worktree digest')
    return { size: { lines, files, base: ticket.execution!.base ?? '', changed }, digest, dirty, branch }
  }
  /**
   * The final review of a ready report for a ticket in an environment: as review-gate.ts, but the reviewer is a fresh Session
   * under the same environment preset (so its commands run on the machine), seeing the task and the change, never the worker's
   * own summary. A tiny change passes without a review; an unchanged tree keeps its last verdict; at most MAX_REVIEWS refusals.
   */
  async review(ticket: Ticket, signal: AbortSignal): Promise<GateResult> {
    const env = this.require(ticket)
    const size = await this.change(env, ticket, signal)
    const started = Date.now(), since = ticket.assignments.at(-1)?.startedAt ?? ''
    const log = (by: string, extra: object = {}) => this.log('review.jsonl', { ticket: ticket.id, environment: env.id, by, lines: size.lines, files: size.files, ms: Date.now() - started, ...extra })
    if (size.dirty) { await log('uncommitted'); return { refused: 'Not reported: the worktree has uncommitted changes. Commit everything that belongs to the change on your branch, then report ready again.' } }
    if (size.branch !== ticket.execution!.name) { await log('branch', { branch: size.branch }); return { refused: `Not reported: the worktree is on ${size.branch || 'a detached HEAD'}; the change must be committed on branch ${ticket.execution!.name}.` } }
    if (!size.files) { await log('empty'); return { refused: 'Not reported: there is no committed change against the base. Commit the change on your branch, then report ready again.' } }
    if (size.lines <= FAST_PASS.lines && size.files <= FAST_PASS.files) { await log('fast-pass'); return { review: { verdict: 'pass', reasons: [], evidence: [], by: 'fast-pass' } } }
    const held = this.reviews.get(ticket.id)
    const prior = held && held.since === since ? held : undefined
    if (prior && prior.tree === size.tree) { await log('unchanged', { verdict: prior.verdict.verdict }); return prior.verdict.verdict === 'pass' ? { review: { ...prior.verdict, by: 'unchanged' } } : { refused: reviewRefusal(prior.verdict, prior.count, true), review: { ...prior.verdict, by: 'unchanged' } } }
    const count = (prior?.count ?? 0) + 1
    const request = this.host.requestText?.(ticket)
    const task = (request ? `${ticket.title}\n\n${request}` : ticket.title).slice(0, 8000)
    const prompt = `${reviewPrompt(task, { base: ticket.execution!.base ?? '', lines: size.lines, files: size.files } as never, count)}\n\n`
      + 'End your answer with exactly one JSON object and nothing after it: {"verdict":"pass"|"fix"|"workflow","reasons":[…],"evidence":[…]}.'
    let verdict: Verdict
    const sessionId = `review-${ticket.id}-${count}`
    try { verdict = await this.host.boxReviewer(env, ticket, sessionId, prompt, signal) } catch (error) {
      // Without a verdict the report is refused, never passed: the reviewer is the check.
      await log('reviewer-failed', { round: count, error: String(error) })
      return { refused: `Not reported: the final review on ${env.id} could not finish (${error instanceof Error ? error.message : String(error)}). Report ready again to retry it.` }
    }
    this.reviews.set(ticket.id, { tree: size.tree, verdict, count, since })
    await log('reviewer', { round: count, session: sessionId, verdict: verdict.verdict, reasons: verdict.reasons, evidence: verdict.evidence.slice(0, 5) })
    return verdict.verdict === 'pass' ? { review: { ...verdict, by: 'reviewer' } } : { refused: reviewRefusal(verdict, count, true), review: { ...verdict, by: 'reviewer' } }
  }
  /**
   * Brings a ticket's committed branch back: the machine bundles `<base>..refs/heads/<name>`, the host verifies the bundle
   * (prerequisite = the recorded base, one head = the expected branch at the expected commit) and fetches it into
   * `refs/heads/superagent/<name>` of the clean repository with fsck on. Nothing of the machine's is executed or checked out.
   */
  async fetchResult(ticket: Ticket, signal?: AbortSignal, { committedOnly = false } = {}): Promise<RemoteResult> {
    const env = this.require(ticket)
    const { directory, name, base } = ticket.execution!
    if (!base) throw new Error('The ticket has no recorded base commit')
    const out = `${env.root}/.superagent/out-${name}.bundle`
    const made = await this.run(env, `set -e; cd "$1"; name=$2; base=$3; out=$4; committedOnly=$5; git="${REMOTE_GIT}"
[ "$committedOnly" = 1 ] || [ -z "$($git status --porcelain)" ] || { echo "the worktree has uncommitted changes" >&2; exit 3; }
[ "$(git symbolic-ref --short HEAD)" = "$name" ] || { echo "HEAD is not on branch $name" >&2; exit 4; }
head=$(git rev-parse HEAD); [ "$head" != "$base" ] || { echo "no commit on top of the base" >&2; exit 5; }
git merge-base --is-ancestor "$base" HEAD || { echo "the branch does not start from the base $base" >&2; exit 6; }
mkdir -p "$(dirname "$out")"; $git bundle create -q "$out" "refs/heads/$name" "^$base"; printf "%s" "$head"`, [directory, name, base, out, committedOnly ? '1' : '0'], { signal })
    const head = made.stdout.trim()
    if (!/^[0-9a-f]{40}$/.test(head)) throw new Error(`unexpected commit id from ${env.id}: ${head.slice(0, 80)}`)
    const transport = await this.transport(env)
    const bytes = await transport.readFile(out)
    await this.run(env, 'rm -f -- "$1"', [out]).catch(() => {})
    if (!bytes) throw new Error(`the result bundle was not found on ${env.id}`)
    const temp = await mkdtemp(join(this.host.stateDir, 'remote-'))
    try {
      const file = join(temp, 'result.bundle')
      await writeFile(file, bytes, { mode: 0o600 })
      await this.checkRepo(env)
      const verify = await this.hostGit(env, ['bundle', 'verify', file], signal)
      const heads = (await this.hostGit(env, ['bundle', 'list-heads', file], signal)).trim().split('\n').filter(Boolean)
      if (heads.length !== 1 || heads[0] !== `${head} refs/heads/${name}`) throw new Error(`the result bundle names ${JSON.stringify(heads)}, not ${head} refs/heads/${name}`)
      if (!verify.includes(base) && !/requires this ref|requires these/.test(verify)) await this.log('results.jsonl', { ticket: ticket.id, note: 'verify output without the base', verify: verify.slice(0, 300) })
      const ref = `refs/heads/superagent/${name}`
      // Checked in a quarantine first (stage 6): only a result without links out of the tree reaches the clean repository,
      // as the ticket's branch; a refused one leaves no object there.
      const quarantine = await this.quarantine(env, temp, signal)
      const incoming = `refs/superagent-incoming/${name}`
      await this.hostGit(env, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', file, `+refs/heads/${name}:${incoming}`], signal, quarantine)
      const commit = (await this.hostGit(env, ['rev-parse', '--verify', `${incoming}^{commit}`], signal, quarantine)).trim()
      if (commit !== head) throw new Error(`fetched ${commit}, expected ${head}`)
      await this.hostGit(env, ['merge-base', '--is-ancestor', base, commit], signal, quarantine)
      const outside = await this.outsideLinksIn(env, [`${base}..${commit}`], signal, quarantine)
      if (outside.length) {
        await this.log('results.jsonl', { ticket: ticket.id, environment: env.id, rejected: 'symbolic links out of the repository', links: outside, commit })
        throw new Error(`the result has symbolic links that point outside the repository (${outside.join('; ')}); it is not taken. Replace each with a regular file or a link inside the repository, commit, and report again`)
      }
      await this.hostGit(env, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', file, `+refs/heads/${name}:${ref}`], signal)
      const taken = (await this.hostGit(env, ['rev-parse', '--verify', `${ref}^{commit}`], signal)).trim()
      if (taken !== commit) throw new Error(`took ${taken}, expected ${commit}`)
      const numstat = (await this.hostGit(env, ['diff', '--numstat', base, commit], signal)).trim().split('\n').filter(Boolean)
      const stat = (await this.hostGit(env, ['diff', '--stat', base, commit], signal)).trim()
      const result: RemoteResult = { ref, commit, base, files: numstat.length, lines: numstat.reduce((sum, line) => { const [a, d] = line.split('\t'); return sum + (Number(a) || 0) + (Number(d) || 0) }, 0), stat, fetchedAt: new Date().toISOString() }
      await this.log('results.jsonl', { ticket: ticket.id, environment: env.id, ...result })
      return result
    } finally { await rm(temp, { recursive: true, force: true }) }
  }
  /**
   * Brings the environment's branch up to its GitHub repository's (stage 6), through the machine, which reaches GitHub
   * through the gateway (this host never does): the machine fetches the branch into a scratch repository and bundles it;
   * this host verifies the bundle (one head, the branch), takes it only as a fast-forward of its clean repository's branch
   * whose new commits carry no symbolic link out of the repository, and moves the branch. Nothing is checked out here.
   */
  async syncFromGithub(env: Environment, signal?: AbortSignal, options: SyncOptions = {}): Promise<SyncResult> {
    const waiter = signal && this.host.lifetime ? AbortSignal.any([signal, this.host.lifetime]) : signal ?? this.host.lifetime
    waiter?.throwIfAborted()
    if (!env.github) throw new Error(`${env.id} is not bound to a GitHub repository`)
    const force = options.force ?? true
    const key = syncKey(env)
    const requestAt = ++this.syncOrder
    for (let active = this.syncing.get(key); active; active = this.syncing.get(key)) {
      if (!force || active.startedAt >= requestAt) {
        const result = await until(active.promise, waiter)
        waiter?.throwIfAborted()
        if (result) return result
      } else {
        await until(active.promise.catch(() => undefined), waiter)
        waiter?.throwIfAborted()
      }
    }
    const last = this.lastSyncedAt.get(key)
    if (!force && last !== undefined && this.now() - last < (this.host.autoSyncTtlMs ?? 30_000)) {
      await this.checkRepo(env)
      waiter?.throwIfAborted()
      const before = await this.branchHead(env, waiter)
      return { before, after: before, commits: 0, skipped: true }
    }
    const timeoutMs = options.timeoutMs ?? (force ? 180_000 : this.autoSyncTimeoutMs)
    const timeout = AbortSignal.timeout(timeoutMs)
    const operation = this.host.lifetime ? AbortSignal.any([timeout, this.host.lifetime]) : timeout
    const promise = this.syncBranch(env, operation, timeoutMs, options.reason).then(result => {
      this.lastSyncedAt.set(key, this.now())
      return result
    }, error => {
      this.lastSyncedAt.delete(key)
      operation.throwIfAborted()
      throw error
    }).finally(() => { this.syncing.delete(key) })
    this.syncing.set(key, { startedAt: ++this.syncOrder, promise })
    const result = await until(promise, waiter)
    if (result === false) throw waiter?.reason
    return result
  }

  private async autoSyncBeforePrepare(env: Environment, signal: AbortSignal): Promise<void> {
    const reason = 'pre-prepare'
    try { await this.syncFromGithub(env, signal, { force: false, reason }) } catch (error) {
      signal.throwIfAborted()
      this.host.lifetime?.throwIfAborted()
      await this.syncFailed(env, reason, error)
    }
  }

  /** Sync each bare branch of a GitHub repository via one available VM. */
  async syncRepository(repository: string, options: SyncOptions & {
    preferredEnvId?: string; online?: (envId: string) => boolean; signal?: AbortSignal
  } = {}): Promise<void> {
    const groups = new Map<string, Environment[]>()
    const target = repository.toLowerCase()
    for (const env of this.environments()) {
      if (env.github?.repository.toLowerCase() !== target) continue
      const key = syncKey(env)
      const group = groups.get(key)
      if (group) group.push(env)
      else groups.set(key, [env])
    }
    await Promise.allSettled([...groups.values()].map(async group => {
      const online = options.online ? group.filter(env => options.online!(env.id)) : group
      const env = online.find(env => env.id === options.preferredEnvId) ?? online[0]
      if (!env) {
        this.host.log?.('warn', `Default branch sync for ${repository}: no online VM for ${group[0]!.repo.path} (${group[0]!.repo.branch})`)
        return
      }
      try {
        await this.syncFromGithub(env, options.signal, { ...options, timeoutMs: options.timeoutMs ?? this.autoSyncTimeoutMs })
      } catch (error) {
        if (options.signal?.aborted || this.host.lifetime?.aborted) return
        await this.syncFailed(env, options.reason, error)
      }
    }))
  }

  private syncFailed(env: Environment, reason: string | undefined, error: unknown): Promise<void> {
    this.host.log?.('warn', `Default branch sync on ${env.id} (${reason ?? 'sync'}): ${String(error)}`)
    return this.log('sync.jsonl', { environment: env.id, repository: env.github?.repository, branch: env.repo.branch, reason, error: String(error) })
  }

  private async branchHead(env: Environment, signal?: AbortSignal): Promise<string> {
    return (await this.hostGit(env, ['rev-parse', '--verify', `refs/heads/${env.repo.branch}^{commit}`], signal)).trim()
  }

  private async syncBranch(env: Environment, signal: AbortSignal, timeoutMs: number, reason?: string): Promise<SyncResult> {
    await this.checkRepo(env)
    const before = await this.branchHead(env, signal)
    const branch = env.repo.branch, repository = env.github!.repository
    const out = `${env.root}/.superagent/sync-${randomUUID()}.bundle`
    const entry = { environment: env.id, repository, branch, reason, before }
    let removeOut = false
    let bytes: Buffer | null
    try {
      const made = await this.run(env, `set -e; root=$1; repo=$2; branch=$3; out=$4; before=$5; git="${REMOTE_GIT}"
url="https://github.com/$repo.git"; ref="refs/heads/$branch"
heads=$($git ls-remote --exit-code --heads "$url" "$ref")
head=$(printf '%s\\n' "$heads" | REF="$ref" awk '$2 == ENVIRON["REF"] { print $1; exit }')
[ -n "$head" ] || { echo "remote branch $branch not found" >&2; exit 2; }
if [ "$head" = "$before" ]; then echo UNCHANGED; exit 0; fi
mkdir -p "$root/.superagent"
(
flock -x 9
sync="$root/.superagent/sync.git"
init_sync() {
  rm -rf -- "$sync"
  $git init -q --bare "$sync"
  $git -C "$sync" remote add origin "$url"
}
fetch_sync() {
  $git -C "$sync" fetch -q --no-tags --no-write-fetch-head --filter=blob:none origin "+$ref:$ref"
}
if [ ! -d "$sync/objects" ] || [ "$($git -C "$sync" config --get remote.origin.url)" != "$url" ]; then
  init_sync
fi
if ! fetch_sync; then
  init_sync
  fetch_sync
fi
after=$($git -C "$sync" rev-parse --verify "$ref^{commit}")
if [ "$after" = "$before" ]; then echo UNCHANGED; exit 0; fi
if ! GIT_NO_LAZY_FETCH=1 $git -C "$sync" cat-file -e "$before^{commit}" 2>/dev/null ||
   ! $git -C "$sync" merge-base --is-ancestor "$before" "$after"; then
  echo "DIVERGED $after"
  exit 0
fi
tmp=$(mktemp -d "$root/.superagent/sync.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
$git -C "$sync" bundle create -q "$tmp/sync.bundle" "$ref" "^$before"
mv -- "$tmp/sync.bundle" "$out"
) 9>"$root/.superagent/sync.lock"`, [env.root, repository, branch, out, before], { timeoutMs, signal })
      const status = made.stdout.trim()
      if (status.startsWith('DIVERGED ')) {
        const after = status.slice('DIVERGED '.length)
        throw new Error(`GitHub's ${branch} (${after.slice(0, 7)}) does not follow this host's (${before.slice(0, 7)}); not taken`)
      }
      removeOut = status !== 'UNCHANGED'
      signal.throwIfAborted()
      if (!removeOut) {
        await this.log('sync.jsonl', { ...entry, after: before, commits: 0, unchanged: true })
        return { before, after: before, commits: 0 }
      }
      const transport = await this.transport(env)
      signal.throwIfAborted()
      const read = await until(transport.readFile(out, { signal }), signal)
      signal.throwIfAborted()
      bytes = read || null
    } catch (error) {
      if (signal.aborted) removeOut = true
      throw error
    } finally {
      if (removeOut && !this.host.lifetime?.aborted) {
        const cleanup = this.host.lifetime
          ? AbortSignal.any([AbortSignal.timeout(5_000), this.host.lifetime])
          : AbortSignal.timeout(5_000)
        await until(this.run(env, 'rm -f -- "$1"', [out], { timeoutMs: 5_000, signal: cleanup }).catch(() => {}), cleanup, 5_000)
      }
    }
    if (!bytes) throw new Error(`the sync bundle was not found on ${env.id}`)
    const temp = await mkdtemp(join(this.host.stateDir, 'remote-'))
    const incoming = `refs/superagent-incoming/sync-${randomUUID()}`
    try {
      const file = join(temp, 'sync.bundle')
      await writeFile(file, bytes, { mode: 0o600 })
      await this.hostGit(env, ['bundle', 'verify', file], signal)
      const heads = (await this.hostGit(env, ['bundle', 'list-heads', file], signal)).trim().split('\n').filter(Boolean)
      if (heads.length !== 1 || !heads[0]!.endsWith(` refs/heads/${branch}`)) throw new Error(`the sync bundle names ${JSON.stringify(heads)}, not refs/heads/${branch}`)
      // Checked in a quarantine first, as a result is (fetchResult): a refused branch leaves no object in the clean repository.
      const quarantine = await this.quarantine(env, temp, signal)
      await this.hostGit(env, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', file, `+refs/heads/${branch}:${incoming}`], signal, quarantine)
      const after = (await this.hostGit(env, ['rev-parse', '--verify', `${incoming}^{commit}`], signal, quarantine)).trim()
      if (after !== before) {
        await this.hostGit(env, ['merge-base', '--is-ancestor', before, after], signal, quarantine).catch(() => { throw new Error(`GitHub's ${branch} (${after.slice(0, 7)}) does not follow this host's (${before.slice(0, 7)}); not taken`) })
        const outside = await this.outsideLinksIn(env, [`${before}..${after}`], signal, quarantine)
        if (outside.length) throw new Error(`GitHub's ${branch} brings symbolic links out of the repository (${outside.join('; ')}); not taken`)
        try {
          await this.hostGit(env, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', file, `+refs/heads/${branch}:${incoming}`], signal)
          if ((await this.hostGit(env, ['rev-parse', '--verify', `${incoming}^{commit}`], signal)).trim() !== after) throw new Error(`the sync bundle changed while it was taken`)
          await this.hostGit(env, ['update-ref', `refs/heads/${branch}`, after, before], signal)
        } finally { await this.hostGit(env, ['update-ref', '-d', incoming]).catch(() => '') }
      }
      const commits = after === before ? 0 : (await this.hostGit(env, ['rev-list', '--count', `${before}..${after}`], signal)).trim()
      await this.log('sync.jsonl', { ...entry, after, commits: Number(commits) })
      return { before, after, commits: Number(commits) }
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }
  /** Removes a ticket's worktree and branch from its VM. The fetched result remains in the bare repository. */
  async cleanup(ticket: Ticket, signal: AbortSignal): Promise<{ worktree: string; branches: { name: string; deleted: boolean; why?: string }[] }> {
    const env = this.require(ticket)
    const { directory, name } = ticket.execution!
    const r = await this.run(env, `root=$1; dir=$2; name=$3; git="${REMOTE_GIT}"
if [ -d "$root/.base/.git" ]; then $git -C "$root/.base" worktree remove --force --force "$dir" 2>/dev/null || rm -rf -- "$dir"; $git -C "$root/.base" worktree prune
  if $git -C "$root/.base" show-ref --verify --quiet "refs/heads/$name"; then $git -C "$root/.base" branch -D "$name" >/dev/null && echo deleted; else echo absent; fi
else rm -rf -- "$dir"; echo absent; fi
rm -f -- "$root/.superagent/env/$name.json"`, [env.root, directory, name], { signal })
    this.reviews.delete(ticket.id)
    const deleted = r.stdout.trim() === 'deleted'
    await this.log('cleanup.jsonl', { ticket: ticket.id, environment: env.id, directory, branch: name, deleted })
    return { worktree: directory, branches: [{ name, deleted, ...deleted ? {} : { why: 'absent on the machine' } }] }
  }
}

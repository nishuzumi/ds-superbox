/** Provisions self-contained ACP VMs in Truebot and manages their registration, skills and model settings. */
import { createHash, randomBytes } from 'node:crypto'
import { BASE_VM_TEMPLATE_IMAGE, GITHUB_REPO_SLUG, IMAGE_REF, redactSecrets } from '../deployment.ts'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { realpathSync } from 'node:fs'
import { z } from 'zod'
import type { Environment } from '../policy.ts'
import { ticketStage, UserError, type Ticket } from '../core/index.ts'
import type { TemplateRecord } from './template-sessions.ts'

const abs = z.string().refine(path => path.startsWith('/') && !path.includes('..'), 'An absolute path')
export const VmAllowSchema = z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/)).max(16)
export const VmHostSchema = z.object({
  truebot: z.object({ url: z.string().url(), tokenFile: abs }).strict(),
  /** `<runtimeRoot>/dsh-<version>/node_modules`: the DSH versions a VM may run. */
  runtimeRoot: abs,
  /** Directory for each VM's daemon bearer token (mode 600). */
  secrets: abs,
  /** Release bundle copied into each VM. */
  superagent: abs,
  /** Catalog of `skills/<name>/SKILL.md`. */
  catalog: abs,
  /** The bare repositories a VM may be bound to: `<repos>/<name>.git`. */
  repos: abs,
  gateway: z.string().url().default('http://172.30.0.1:3427'),
  image: z.string().default(BASE_VM_TEMPLATE_IMAGE),
  memoryMB: z.number().int().min(512).max(8192).default(4096),
  defaultModel: z.object({ provider: z.string(), model: z.string() }).strict().optional(),
}).strict()
export type VmHostConfig = z.infer<typeof VmHostSchema>
export const VM_NAME = /^[a-z][a-z0-9-]{1,20}$/
/**
 * Why a VM may not be deleted yet (Verifier 11-13): a ticket on it that has not ended (it runs, or waits for a person's
 * acceptance), or one that ended but was not deleted and cleaned up (its work directory and branch are still in the VM).
 * Undefined when nothing stands in the way. Checked on the server for every way in: this hub's VMs page, the VM 管理 page,
 * dsh-truebot's agent tool and its API.
 */
export function vmBlockers(tickets: readonly Ticket[], id: string): string | undefined {
  let waiting = 0, working = 0, uncleaned = 0
  for (const ticket of tickets) {
    if (ticket.execution?.environment !== id || ticket.execution.ephemeral?.reclaimedAt) continue
    if (!ticket.ended) { if (ticketStage(ticket).stage === 'person') waiting++; else working++ }
    else if (!ticket.deleted || ticket.deleted.cleanup.state === 'pending') uncleaned++
  }
  const parts = [waiting ? `${waiting} 张单待验收` : '', working ? `${working} 张单在跑` : '', uncleaned ? `${uncleaned} 张单结束了但还没清理` : ''].filter(Boolean)
  return parts.length ? `${id} 上有 ${parts.join('、')}：先验收、停止或「删除并清理」这些单，再删除 VM` : undefined
}

/** Falls back to the Hub's DSH version when no version was requested or listed. */
function hubDshVersion(): string | undefined {
  try {
    for (let dir = dirname(realpathSync(process.argv[1] ?? '')); dir !== dirname(dir); dir = dirname(dir)) {
      const file = join(dir, 'package.json')
      if (!existsSync(file)) continue
      const pkg = JSON.parse(readFileSync(file, 'utf8'))
      if (pkg.name === '@deepseek-ai/dsh') return String(pkg.version)
    }
  } catch { /* The Hub was not started through DSH. */ }
}

export interface VmHostDeps {
  config(): VmHostConfig | undefined
  environments(): readonly Environment[]
  saveEnvironments(update: (list: Environment[]) => Environment[]): Promise<void>
  status(env: Environment): Promise<{ memory: { usedBytes: number; totalBytes: number } | null; rssBytes: number; running?: { dsh: string | null; superagent: string | null } }>
  down(id: string): string | undefined
  load(): { id: string; running: number; maxWorkers: number }[]
  /** Why the VM may not be deleted yet (vmBlockers over this hub's tickets), or undefined. */
  blockers(id: string): string | undefined
  follow(env: Environment): void
  /** Stops this host's stream to a VM that is gone (no reconnecting to a port another box may get next). */
  forget?(id: string): void
  /** Brings a GitHub-bound VM's repository up to GitHub through the VM (RemoteEnvironments.syncFromGithub). */
  sync?(env: Environment): Promise<{ before: string; after: string; commits: number }>
  syncEphemeral?(env: Environment): Promise<void>
  /** This hub's model providers and default model (its DSH settings, keys left out). */
  providers(): {
    providers: Record<string, any>
    default?: { provider: string; model: string }
    catalog?: Record<string, { defaultBaseURL?: string; nativeAuthEnv?: readonly string[]; builtIn?: boolean }>
  }
  log(line: string): void
  /** dsh-truebot's service, when that plugin is installed: truebot's API with its scoped key instead of this hub's admin token. */
  truebot?(): { request(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }>; isProtected?(name: string): boolean } | undefined
  /** Optional GitHub CLI wrapper path (e.g. `<stateDir>/secrets/gh-token-cli`) for initializing bare repositories from private/watched GitHub repos. */
  githubCli?(): string | undefined
  /** Resolves the hub's configured GitHub token so write-only `github-token` / `github-basic` gateway secrets stay synced. */
  resolveGithubToken?(): Promise<string | undefined>
  executorModel?(): { provider: string; model: string } | null | undefined
  resolveProviderSecret?(providerId: string, provider: Record<string, unknown>): Promise<string | undefined>
  reloadMinimalWhenIdle?(id: string, restart: () => Promise<boolean>): Promise<boolean>
  lifetime?: AbortSignal
}

type RuntimeConfigSyncOptions = { force?: boolean; reason?: string; vmIds?: readonly string[] }
export interface RuntimeConfigSyncResult {
  routesUpdated: string[]
  secretsUpdated: string[]
  skippedProviders: string[]
  vms: { id: string; status: 'updated' | 'unchanged' | 'skipped' | 'deferred' | 'failed'; detail?: string }[]
}

type GatewayRoute = { header: string; prefix?: string; upstream: string; secret: string }
type GatewayDomain = { hosts?: string[]; ports?: number[]; inject?: unknown }
type GatewayPolicy = {
  routes?: Record<string, GatewayRoute>
  groups?: Record<string, { rules: string[]; description?: string }>
  domains?: Record<string, GatewayDomain>
  destinations?: Record<string, unknown>
}
const GH_INJECT_HOSTS = new Set(['github.com', 'api.github.com', 'uploads.github.com', '*.github.com'])
const uninjectedGhDomain = (domain?: GatewayDomain): boolean =>
  Boolean(domain && !domain.inject && Array.isArray(domain.hosts) && domain.hosts.some(host => GH_INJECT_HOSTS.has(host.toLowerCase())))
function shadowsGithubPush(rule: string, policy?: GatewayPolicy): boolean {
  if (rule === 'github' || rule === 'worker-dev' || rule === 'pkg-build') return true
  if (uninjectedGhDomain(policy?.domains?.[rule])) return true
  return Boolean(policy?.groups?.[rule]?.rules.some(member => member === 'github' || uninjectedGhDomain(policy?.domains?.[member])))
}
type ModelProjection = { providers: Record<string, { models?: { id: string }[] }>; defaultModel: { provider: string; model: string } }

export function modelRouteName(providerId: string): string {
  const route = `model-${providerId.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`
  return route.length <= 31 ? route : `${route.slice(0, 23)}-${fingerprint(providerId).slice(0, 7)}`
}

const ANTHROPIC_CATALOG_PROVIDERS = new Set(['anthropic', 'minimax', 'minimax-cn'])
export function providerAuthSpec(provider: { api?: string }, providerId?: string): { header: string; prefix?: string } {
  return provider.api === 'anthropic-messages'
    || (!provider.api && Boolean(providerId && ANTHROPIC_CATALOG_PROVIDERS.has(providerId.toLowerCase())))
    ? { header: 'x-api-key' }
    : { header: 'authorization', prefix: 'Bearer ' }
}

const fingerprint = (value: string) => createHash('sha256').update(value).digest('hex')
const canonical = (value: unknown): string | undefined => JSON.stringify(value, (_, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)

function providerUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string') return
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' || url.protocol === 'http:') return url
  } catch { /* Unusable provider. */ }
}

/** Pushes write-only `github-token` and base64 `github-basic` (`x-access-token:<token>`) secrets to `sa-control` without logging secret values. */
export async function syncGithubSecretsToGateway(
  adminTruebot: (method: string, path: string, body?: unknown, timeoutMs?: number) => Promise<{ status: number; body: any }>,
  rawToken: string | undefined,
): Promise<boolean> {
  const token = rawToken?.trim()
  if (!token) return false
  const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')
  await adminTruebot('PUT', '/v1/secrets/github-token', { value: token }, 15_000)
  await adminTruebot('PUT', '/v1/secrets/github-basic', { value: basic }, 15_000)
  return true
}
export interface VmTemplateSummary {
  image: string
  name?: string
  tag?: string
  description?: string
  builtin?: boolean
  allow?: string[]
}

export const BASE_VM_TEMPLATE: VmTemplateSummary = { image: BASE_VM_TEMPLATE_IMAGE, builtin: true }

export interface VmView {
  id: string; box: string; protected?: boolean; autostart?: boolean; state: string; reachable: boolean; downSince?: string; version?: string; runtime?: string
  /** Running and installed versions reported for this ACP VM. */
  runs?: { dsh: string | null; superagent: string | null }; disk?: { dsh?: string; superagent?: string }; restartNeeded?: boolean
  memory?: { usedBytes: number; totalBytes: number }; running: number; maxWorkers: number; repository: string; github?: string
  skills: string[]; error?: string
  ephemeral?: Environment['ephemeral']
}
/** A refused VMs-page request, with the HTTP status the panel shows it with. */
export class VmError extends Error { constructor(readonly status: 400 | 403 | 404 | 409, message: string) { super(message) } }

type EphemeralRequest = { ticketId: string; repository: string; template?: string }
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64')
const run = (file: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> => new Promise((resolve, reject) =>
  execFile(file, args, { maxBuffer: 1 << 20, ...(env ? { env: { ...process.env, ...env } } : {}) }, (error, stdout, stderr) =>
    error ? reject(new Error(String(stderr).trim() || error.message)) : resolve(String(stdout))))
const packDirectoryTgz = (dir: string, excludes: readonly string[]): Promise<Buffer> => new Promise((resolve, reject) =>
  execFile(
    'tar',
    ['-czf', '-', ...excludes.map(item => `--exclude=${item}`), '-C', dir, '.'],
    { encoding: 'buffer', maxBuffer: 24 << 20 },
    (error, stdout, stderr) =>
      error
        ? reject(new Error(Buffer.isBuffer(stderr) ? stderr.toString('utf8').trim() : String(stderr || error.message)))
        : resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)),
  ))

/** A VM's ACP profile and the release unpacked in it. */
const MIN_BUNDLE = '/home/ubuntu/.superagent/bundle', MIN_PROFILE = '/home/ubuntu/.dsh/profiles/acp'
const MIN_PERMISSION_MODE = 'danger-full-access'
const MIN_PERMISSION_PATCH = [
  { id: 'sandbox-policy', config: { mode: MIN_PERMISSION_MODE } },
  { id: 'approval', config: { policy: 'never' } },
]
const MIN_WEB_PATCH = [
  { id: 'web-search-deepseek', disabled: true },
  { id: 'web-deepseek-api', disabled: true },
  { id: 'web', config: { searchProvider: 'model-route', fetchProvider: 'http' } },
]
const MIN_PLUGINS = { insert: [
  { id: 'dsh-superagent-vm-env', name: 'dsh-superagent/vm-env' },
  { id: 'dsh-superagent-web-search', name: 'dsh-superagent/web-search' },
] }
/** Links the release and installs the ACP web and ticket environment plugins. Run in the VM. */
export const minimalProfileScript = (): string => [
  `mkdir -p ${MIN_PROFILE}/node_modules`,
  `ln -sfnT ${MIN_BUNDLE} ${MIN_PROFILE}/node_modules/dsh-superagent`,
  patchMinimalProfile([], true),
].join('\n')
/** Ends the minimal VM's dsh process (the exact command its daemon runs); the daemon starts a new one, which reads the profile again. */
export const restartMinimalDsh = (): string => 'for p in /proc/[0-9]*; do [ "$(tr \'\\0\' \' \' < $p/cmdline 2>/dev/null)" = "/usr/bin/node /usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js --profile acp " ]'
  + ' && kill "${p#/proc/}" && echo "dsh ${p#/proc/} ended"; done; true'

function updateMinimalProfile(providers: Record<string, unknown>, model: { provider: string; model: string }): string {
  return patchMinimalProfile([
    { id: 'acp', config: model }, { id: 'agent-default-model', config: model },
    { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers } },
    ...MIN_PERMISSION_PATCH,
  ], false)
}

function patchMinimalProfile(sections: readonly object[], installingBundle: boolean): string {
  return `/usr/bin/node -e ${shQuote(`
    const fs = require('node:fs'), { randomUUID } = require('node:crypto');
    const canonical = ${canonical.toString()};
    const file = ${JSON.stringify(`${MIN_PROFILE}/cordis.patch.yml`)};
    const text = fs.readFileSync(file, 'utf8');
    const head = text.match(/^(?:(?:[ \\t]*#[^\\n]*|[ \\t]*)\\n)*/)[0];
    const entries = JSON.parse(text.slice(head.length));
    const before = canonical(entries);
    const sections = ${JSON.stringify(sections)};
    // Live model sync can reach the VM before its ACP bundle is upgraded.
    if (${installingBundle} || fs.existsSync(${JSON.stringify(`${MIN_BUNDLE}/lib/web-search.js`)})) {
      sections.push(...${JSON.stringify(MIN_WEB_PATCH)});
      const plugins = ${JSON.stringify(MIN_PLUGINS)};
      const target = entries.find(entry => entry?.insert?.some?.(item => plugins.insert.some(plugin => plugin.id === item?.id)));
      for (const entry of entries) {
        if (!Array.isArray(entry?.insert)) continue;
        entry.insert = entry.insert.filter(item => !plugins.insert.some(plugin => plugin.id === item?.id));
      }
      if (target) target.insert.push(...plugins.insert);
      else entries.push(plugins);
    }
    for (const section of sections) {
      const index = entries.findIndex(entry => entry?.id === section.id);
      const current = entries[index];
      const next = { ...section, ...current };
      if (section.config) next.config = { ...current?.config, ...section.config };
      if (section.disabled !== undefined) next.disabled = section.disabled;
      if (index === -1) entries.push(next);
      else entries[index] = next;
    }
    const changed = canonical(entries) !== before;
    if (changed) {
      const tmp = file + '.' + randomUUID();
      try {
        fs.writeFileSync(tmp, head + JSON.stringify(entries, null, 2) + '\\n', { flag: 'wx', mode: 0o600 });
        fs.renameSync(tmp, file);
      } finally { fs.rmSync(tmp, { force: true }); }
    }
    console.log(changed ? 'UPDATED' : 'UNCHANGED');
  `)}`
}

export function createVmHost(deps: VmHostDeps) {
  const config = (): VmHostConfig => { const value = deps.config(); if (!value) throw new VmError(409, 'This hub has no VM host settings (vmHost)'); return value }
  const isProtected = (box: string) => !!deps.truebot?.()?.isProtected?.(box)
  const notProtected = (box: string) => { if (isProtected(box)) throw new VmError(403, `${box} is protected here: listed only, never changed`) }
  const vms = () => deps.environments().filter(env => env.dsh && env.transport.kind === 'truebot')
  const vm = (id: string) => {
    const env = vms().find(item => item.id === id)
    if (!env) { notProtected(id); throw new VmError(404, `No VM ${id}`) }
    notProtected(id)
    notProtected(String(env.transport.box))
    return env
  }
  // Box lifecycle uses the scoped key when available. Gateway policy, exec and file access require the admin key.
  async function truebot(method: string, path: string, body?: unknown, admin = false, timeoutMs = 120_000, signal?: AbortSignal): Promise<{ status: number; body: any }> {
    const plugin = admin ? undefined : deps.truebot?.()
    if (plugin) return plugin.request(method, path, body)
    const { url, tokenFile } = config().truebot
    const isBinary = body instanceof Uint8Array
    const timeout = AbortSignal.timeout(timeoutMs)
    const signals = [deps.lifetime, signal].filter(s => s !== undefined)
    const res = await fetch(new URL(path, url), {
      method,
      signal: signals.length ? AbortSignal.any([timeout, ...signals]) : timeout,
      headers: {
        authorization: `Bearer ${readFileSync(tokenFile, 'utf8').trim()}`,
        ...(body === undefined ? {} : { 'content-type': isBinary ? 'application/octet-stream' : 'application/json' }),
      },
      ...(body === undefined ? {} : { body: isBinary ? (body as BodyInit) : JSON.stringify(body) }),
    })
    return { status: res.status, body: await res.json().catch(() => ({})) }
  }
  async function installedVersion(box: string, file: string): Promise<string | undefined> {
    const path = `/v1/boxes/${box}/files?path=${encodeURIComponent(file)}`
    const reply = await withTimeout(truebot('GET', path, undefined, true, PROBE_TIMEOUT_MS)).catch(() => undefined)
    return reply?.status === 200 && typeof reply.body?.version === 'string' ? reply.body.version : undefined
  }
  async function creationAllow(image: string, requested: string[] | undefined, github: boolean, ephemeral = false) {
    let extra = requested
    if (extra === undefined && image.startsWith('sa-tpl-')) {
      const result = await truebot('GET', '/v1/templates')
      if (result.status !== 200 || !Array.isArray(result.body?.templates)) throw new VmError(409, `Could not read template network rules (${result.status})`)
      const templates: TemplateRecord[] = result.body.templates
      extra = templates.find(template => template.image === image)?.allow
      if (github && ephemeral) extra = extra?.filter(rule => !shadowsGithubPush(rule))
    }
    if ((github || extra?.includes('github-push')) && extra?.some(rule => shadowsGithubPush(rule))) {
      throw new VmError(400, 'github, worker-dev and pkg-build conflict with the github-push credential injection rules')
    }
    const base = ['models', 'control', ...(github ? ['github-push'] : [])]
    return { base, extra: extra ?? [], merged: [...new Set([...base, ...(extra ?? [])])], filterInherited: ephemeral && requested === undefined }
  }

  function assertNoGithubShadow(allow: { extra: string[]; merged: string[]; filterInherited: boolean }, github: boolean, policy: GatewayPolicy) {
    if (github && allow.filterInherited) {
      allow.extra = allow.extra.filter(rule => !shadowsGithubPush(rule, policy))
      allow.merged = allow.merged.filter(rule => !shadowsGithubPush(rule, policy) || rule === 'github-push')
    }
    if ((github || allow.merged.includes('github-push')) && allow.extra.some(rule => shadowsGithubPush(rule, policy))) {
      throw new VmError(400, 'Selected network rules contain uninjected GitHub hosts that conflict with github-push credential injection')
    }
  }

  async function applyCreationAllow(name: string, allow: { base: string[]; merged: string[] }) {
    if (allow.merged.length === allow.base.length) return
    const result = await truebot('PUT', `/v1/boxes/${name}/allow`, { allow: allow.merged }, true)
    if (result.status !== 200) {
      throw new VmError(result.status === 400 || result.status === 403 ? result.status : 409, `truebot allow answered ${result.status}: ${String(result.body?.error ?? '').slice(0, 200)}`)
    }
  }

  async function applyCreationRepo(name: string, repo: string | undefined) {
    if (!repo) return
    const result = await truebot('PUT', `/v1/boxes/${encodeURIComponent(name)}/repo`, { repo }, true)
    if (result.status !== 200) {
      throw new VmError(result.status === 400 || result.status === 403 ? result.status : 409, `truebot repo bind answered ${result.status}: ${String(result.body?.error ?? '').slice(0, 200)}`)
    }
  }

  async function scrubBareRepoConfig(bareDir: string, github: string): Promise<void> {
    await run('git', ['--git-dir', bareDir, 'config', 'remote.origin.url', `https://github.com/${github}.git`])
    const keys = (await run('git', ['--git-dir', bareDir, 'config', '--name-only', '--get-regexp', '^(credential|http)\\.']).catch(() => ''))
      .split('\n').map(line => line.trim()).filter(Boolean)
    for (const key of new Set(keys)) {
      await run('git', ['--git-dir', bareDir, 'config', '--unset-all', key]).catch(() => {})
    }
  }
  async function detectBareBranch(bareDir: string): Promise<string> {
    const sym = (await run('git', ['--git-dir', bareDir, 'symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '')).trim()
    if (sym) {
      const ok = (await run('git', ['--git-dir', bareDir, 'rev-parse', '--verify', '-q', `refs/heads/${sym}^{commit}`]).catch(() => '')).trim()
      if (ok) return sym
    }
    const branches = (await run('git', ['--git-dir', bareDir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/']).catch(() => ''))
      .split('\n').map(line => line.trim()).filter(Boolean)
    if (branches.length > 0) return branches[0]!
    return sym || 'main'
  }
  async function ensureBareRepo(repo: string, github: string): Promise<{ path: string; branch: string }> {
    const cfg = config()
    if (!/^[\w.-]+$/.test(repo)) throw new VmError(400, 'Invalid local repository name')
    if (!GITHUB_REPO_SLUG.test(github)) throw new VmError(400, 'A GitHub repository is written owner/name')
    const target = join(cfg.repos, `${repo}.git`)
    if (existsSync(target)) {
      await scrubBareRepoConfig(target, github).catch(() => {})
      return { path: target, branch: await detectBareBranch(target) }
    }
    mkdirSync(cfg.repos, { recursive: true })
    const tmp = join(cfg.repos, `.init-${repo}-${randomBytes(4).toString('hex')}.git`)
    const gitEnv = { GIT_TERMINAL_PROMPT: '0' }
    try {
      const cli = deps.githubCli?.()
      let cloned = false
      if (cli && existsSync(cli)) {
        try {
          await run(cli, ['repo', 'clone', github, tmp, '--', '--bare'], gitEnv)
          cloned = true
        } catch (err) {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err))
          const metaRaw = await run(cli, ['api', `repos/${github}`], gitEnv).catch(() => '')
          const meta = (() => { try { return JSON.parse(metaRaw) as { size?: number; default_branch?: string } } catch { return undefined } })()
          if (!meta || (typeof meta.size === 'number' && meta.size > 0 && !/empty|unborn/i.test(msg))) {
            throw new VmError(409, `Failed to clone GitHub repository ${github}: ${msg.slice(0, 240)}`)
          }
          rmSync(tmp, { recursive: true, force: true })
          mkdirSync(tmp, { recursive: true })
          await run('git', ['init', '--bare', tmp], gitEnv)
          await run('git', ['--git-dir', tmp, 'symbolic-ref', 'HEAD', `refs/heads/${meta.default_branch || 'main'}`], gitEnv)
          cloned = true
        }
      }
      if (!cloned) {
        try {
          await run('git', ['clone', '--bare', '--', `https://github.com/${github}.git`, tmp], gitEnv)
        } catch (err) {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err))
          throw new VmError(409, `Failed to initialize bare repository from GitHub (${github}): ${msg.slice(0, 240)}`)
        }
      }
      await scrubBareRepoConfig(tmp, github)
      let branch = await detectBareBranch(tmp)
      const hasCommit = (await run('git', ['--git-dir', tmp, 'rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`]).catch(() => '')).trim()
      if (!hasCommit) {
        const emptyTree = (await run('git', ['--git-dir', tmp, 'hash-object', '-t', 'tree', '/dev/null'])).trim()
        const rootCommit = (await run('git', ['--git-dir', tmp, 'commit-tree', emptyTree, '-m', 'chore: initialize empty repository'], {
          GIT_AUTHOR_NAME: 'superagent',
          GIT_AUTHOR_EMAIL: 'superagent@users.noreply.github.com',
          GIT_COMMITTER_NAME: 'superagent',
          GIT_COMMITTER_EMAIL: 'superagent@users.noreply.github.com',
        })).trim()
        await run('git', ['--git-dir', tmp, 'update-ref', `refs/heads/${branch}`, rootCommit])
        await run('git', ['--git-dir', tmp, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`])
      } else {
        await run('git', ['--git-dir', tmp, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`]).catch(() => {})
      }
      if (!existsSync(target)) renameSync(tmp, target)
      else rmSync(tmp, { recursive: true, force: true })
      deps.log(`Initialized bare repository ${target} from GitHub ${github} (branch ${branch})`)
      return { path: target, branch }
    } catch (error) {
      rmSync(tmp, { recursive: true, force: true })
      throw error
    }
  }
  const exec = async (box: string, script: string, checkExit = false) => {
    const r = await truebot(
      'POST',
      `/v1/boxes/${box}/exec`,
      { cmd: ['sh', '-c', script], timeoutMs: 30_000 },
      true,
    )
    if (r.status === 403) throw new VmError(403, `truebot exec refused (403: ${String(r.body?.error ?? '').slice(0, 200)})`)
    if (checkExit && (r.status !== 200 || (typeof r.body?.exitCode === 'number' && r.body.exitCode !== 0))) {
      const detail = String(r.body?.stderr || r.body?.stdout || r.body?.error || `HTTP ${r.status}`).trim().slice(0, 300)
      throw new VmError(409, `box ${box} provisioning exec failed (exit ${r.body?.exitCode ?? r.status}): ${detail}`)
    }
    return r.body as { stdout?: string; stderr?: string; exitCode?: number }
  }
  const hasRealBundle = (dir: string): boolean => existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'lib'))
  async function uploadTgz(box: string, dir: string, excludes: readonly string[], archive: string, timeoutMs: number, label: string) {
    const bytes = await packDirectoryTgz(dir, excludes)
    const put = await truebot('PUT', `/v1/boxes/${box}/files?path=${encodeURIComponent(archive)}`, bytes, true, timeoutMs)
    if (put.status !== 200 && put.status !== 201 && put.status !== 204) {
      throw new VmError(409, `Uploading ${label} failed (${put.status}): ${String(put.body?.error ?? '').slice(0, 200)}`)
    }
  }
  const uploadSuperagentBundle = async (box: string, superagentDir: string): Promise<boolean> => {
    if (!hasRealBundle(superagentDir)) return false
    await uploadTgz(box, superagentDir, ['node_modules', '.git', 'tests', 'src', 'pnpm-lock.yaml'], '/tmp/sa-bundle.tgz', 60_000, `dsh-superagent bundle into ${box}`)
    return true
  }
  const githubAuthSnippet = (enabled: boolean): string =>
    enabled
      ? [
          'mkdir -p /home/ubuntu/.config/gh',
          'chmod 0700 /home/ubuntu/.config /home/ubuntu/.config/gh',
          `printf '%s' ${shQuote(b64('github.com:\n    oauth_token: gateway-managed\n    user: x-access-token\n    git_protocol: https\n'))} | base64 -d > /home/ubuntu/.config/gh/hosts.yml`,
          'chmod 0600 /home/ubuntu/.config/gh/hosts.yml',
          "git config --file /home/ubuntu/.gitconfig credential.https://github.com.helper '!f() { echo username=x-access-token; echo password=gateway-managed; }; f'",
        ].join('\n')
      : [
          'rm -f /home/ubuntu/.config/gh/hosts.yml',
          'git config --file /home/ubuntu/.gitconfig --unset-all credential.https://github.com.helper 2>/dev/null || true',
        ].join('\n')
  async function installCatalog(box: string, from: string, excludes: readonly string[], archive: string, destination: string, label: string, timeout: number) {
    await uploadTgz(box, from, excludes, archive, timeout, label)
    const dst = shQuote(destination), tmp = shQuote(archive)
    await exec(box, `chmod -R u+w ${dst} 2>/dev/null || true && rm -rf ${dst} && mkdir -p ${dst} && tar -xzf ${tmp} -C ${dst} && chmod -R u+w ${dst} && rm -f ${tmp}`, true)
  }

  async function prepareRepository(cfg: VmHostConfig, repo: string, github: string | undefined, autoInit: boolean | undefined) {
    const path = join(cfg.repos, `${repo}.git`)
    if (!existsSync(path)) {
      if (github && autoInit !== false) return ensureBareRepo(repo, github)
      throw new VmError(404, `No repository ${repo} under ${cfg.repos}`)
    }
    if (github) await scrubBareRepoConfig(path, github).catch(() => {})
    return { path, branch: await detectBareBranch(path) }
  }
  function gatewayModels(cfg: VmHostConfig, policy: GatewayPolicy, skipped: readonly string[] = []): ModelProjection {
    const { providers: host, default: chosen, catalog = {} } = deps.providers()
    const providers: ModelProjection['providers'] = {}
    for (const [id, provider] of Object.entries(host)) {
      const route = modelRouteName(id)
      const cat = Object.hasOwn(catalog, id) ? catalog[id] : undefined
      const url = providerUrl(provider?.baseURL ?? cat?.defaultBaseURL)
      const hasModels = Boolean(provider?.models?.[0]?.id) || Boolean(cat?.builtIn)
      if (skipped.includes(id) || !Object.hasOwn(policy.routes ?? {}, route) || !url || !hasModels) continue
      const { apiKey: _k, apiKeyEnv: _e, headers, ...rest } = structuredClone(provider)
      const kept = Object.fromEntries(Object.entries(headers ?? {}).filter(([header]) => !/auth|key|token|secret|cookie/i.test(header)))
      Object.defineProperty(providers, id, { enumerable: true, value: { ...rest, ...Object.keys(kept).length ? { headers: kept } : {}, baseURL: `${cfg.gateway}/${route}${url.pathname.replace(/\/$/, '')}`, apiKeyEnv: 'LLM_KEY' } })
    }
    if (!Object.keys(providers).length) throw new Error('no model provider of this hub has a gateway route')
    const fits = (pick?: { provider: string; model: string } | null) => {
      if (!pick?.provider || !pick.model || !Object.hasOwn(providers, pick.provider)) return false
      const models = providers[pick.provider]?.models
      if (Array.isArray(models) && models.length) return models.some(model => model?.id === pick.model)
      return Boolean(Object.hasOwn(catalog, pick.provider) && catalog[pick.provider]?.builtIn)
    }
    const fallback = Object.entries(providers).find(([, entry]) => entry.models?.[0]?.id)
    const defaultModel = [deps.executorModel?.(), chosen, cfg.defaultModel].find(fits)
      ?? (fallback ? { provider: fallback[0], model: fallback[1].models![0]!.id } : undefined)
    if (!defaultModel) throw new Error('no default model available for gateway providers')
    return { providers, defaultModel }
  }

  const secretFingerprints = new Map<string, string>()
  const pendingMinimalReload = new Set<string>()
  const emptySync = (): RuntimeConfigSyncResult => ({ routesUpdated: [], secretsUpdated: [], skippedProviders: [], vms: [] })
  let serial = Promise.resolve()
  function serialize<T>(run: () => Promise<T>): Promise<T> {
    const next = serial.then(run)
    serial = next.then(() => {}, () => {})
    return next
  }

  async function gatewayRequest(method: string, path: string, body?: unknown, timeout?: number) {
    deps.lifetime?.throwIfAborted()
    const result = await truebot(method, path, body, true, timeout).catch(() => undefined)
    if (!result || result.status < 200 || result.status >= 300) {
      throw new Error(`VM configuration sync: ${method} ${path} failed${result ? ` (HTTP ${result.status})` : ''}`)
    }
    return result
  }

  async function syncGateway(result: RuntimeConfigSyncResult, force = false): Promise<GatewayPolicy> {
    const policy: GatewayPolicy = (await gatewayRequest('GET', '/v1/policy')).body
    const list: unknown = (await gatewayRequest('GET', '/v1/secrets')).body
    const names = new Set(Array.isArray(list) ? list.map(entry => entry?.name) : [])
    const token = (await deps.resolveGithubToken?.().catch(() => { throw new Error('Could not resolve GitHub credential') }))?.trim()
    if (token) {
      const hash = fingerprint(token)
      if (force || secretFingerprints.get('github-token') !== hash || !names.has('github-token') || !names.has('github-basic')) {
        await syncGithubSecretsToGateway(gatewayRequest, token)
        secretFingerprints.set('github-token', hash)
        result.secretsUpdated.push('github-token', 'github-basic')
      }
    } else {
      secretFingerprints.delete('github-token')
    }

    const activeRoutes = new Map<string, string>()
    const { providers: hostProviders, default: chosen, catalog = {} } = deps.providers()
    const providers = Object.entries(hostProviders)
    const routeNames = providers.map(([id]) => modelRouteName(id))
    for (const [id, provider] of providers) {
      const route = modelRouteName(id)
      const cat = Object.hasOwn(catalog, id) ? catalog[id] : undefined
      const url = providerUrl(provider?.baseURL ?? cat?.defaultBaseURL)
      if (!url || routeNames.indexOf(route) !== routeNames.lastIndexOf(route)) {
        result.skippedProviders.push(id)
        deps.log(`VM configuration sync skipped route ${route}: invalid URL or duplicate route name`)
        continue
      }
      try {
        const secret = (await deps.resolveProviderSecret?.(id, provider))?.trim()
        if (secret) {
          const hash = fingerprint(secret)
          if (force || !names.has(route) || secretFingerprints.get(route) !== hash) {
            await gatewayRequest('PUT', `/v1/secrets/${route}`, { value: secret })
            secretFingerprints.set(route, hash)
            result.secretsUpdated.push(route)
            names.add(route)
          }
        } else {
          secretFingerprints.delete(route)
        }
        if (!names.has(route)) {
          result.skippedProviders.push(id)
          deps.log(`VM configuration sync skipped route ${route}: no gateway credential`)
          continue
        }
        const expected = { upstream: url.origin, ...providerAuthSpec(provider, id), secret: route }
        const current = policy.routes?.[route]
        if (!current || current.upstream !== expected.upstream || current.header !== expected.header
          || (current.prefix ?? '') !== (expected.prefix ?? '') || current.secret !== expected.secret) {
          await gatewayRequest('PUT', `/v1/rules/routes/${route}`, expected)
          result.routesUpdated.push(route)
        }
        activeRoutes.set(route, id)
        await truebot('PUT', `/v1/llm-gateway/upstreams/${route}`, {
          pathPrefix: url.pathname.replace(/\/$/, ''),
          models: Array.isArray(provider?.models) ? provider.models.map((model: { id: string }) => model.id) : [],
          ...(chosen?.provider === id ? { defaultModel: chosen.model } : {}),
        }, true, 3000).catch(() => undefined)
      } catch (error) {
        if (deps.lifetime?.aborted) throw error
        result.skippedProviders.push(id)
        deps.log(`VM configuration sync skipped route ${route}: provider sync failed`)
      }
    }

    const current: GatewayPolicy = result.routesUpdated.length ? (await gatewayRequest('GET', '/v1/policy')).body : policy
    const group = current.groups?.models
    const existing = new Set(group?.rules ?? [])
    const rules = [...existing].filter(rule => [current.routes, current.domains, current.destinations].some(entries => Object.hasOwn(entries ?? {}, rule)))
    const included = new Set(rules)
    for (const [route, id] of activeRoutes) {
      if (included.has(route)) continue
      if (rules.length < 32) rules.push(route)
      else {
        result.skippedProviders.push(id)
        deps.log(`VM configuration sync skipped route ${route}: models rule group is full`)
      }
    }
    if (rules.length && (rules.length !== existing.size || rules.some(rule => !existing.has(rule)))) {
      const nextGroup = { ...(group?.description ? { description: group.description } : {}), rules }
      await gatewayRequest('PUT', '/v1/rules/groups/models', nextGroup)
      current.groups = { ...current.groups, models: nextGroup }
    }
    return current
  }

  async function modelsForCreation(cfg: VmHostConfig): Promise<ModelProjection & { policy: GatewayPolicy }> {
    const result = emptySync()
    const policy = await serialize(() => syncGateway(result))
    return { ...gatewayModels(cfg, policy, result.skippedProviders), policy }
  }

  async function syncBoxRepo(box: string, repo: string | null): Promise<void> {
    try {
      const { status } = await truebot('PUT', `/v1/boxes/${encodeURIComponent(box)}/repo`, { repo }, true, 3_000)
      if (status === 404 || (status >= 200 && status < 300)) return
    } catch {
      // Keep the Hub binding usable during control-plane failures.
    }
    deps.log(`VM ${box}: repository mapping sync failed`)
  }

  async function boxRunning(box: string): Promise<boolean> {
    const reply = await truebot('GET', `/v1/boxes/${encodeURIComponent(box)}`, undefined, true)
    if (reply.status === 404) return false
    if (reply.status !== 200) throw new Error('Could not read VM state')
    return reply.body?.state === 'running'
  }

  async function reloadIfIdle(id: string, box: string): Promise<boolean> {
    if (!pendingMinimalReload.has(id) || isProtected(id) || isProtected(box)
      || (deps.load().find(item => item.id === id)?.running ?? 0) > 0) return false
    const restart = async () => Boolean((await exec(box, restartMinimalDsh(), true)).stdout?.trim())
    if (deps.reloadMinimalWhenIdle) {
      if (!await deps.reloadMinimalWhenIdle(id, restart)) return false
    } else await restart()
    pendingMinimalReload.delete(id)
    deps.log(`VM ${id}: reloaded ACP configuration`)
    return true
  }

  async function applyRuntimeConfig(options: RuntimeConfigSyncOptions): Promise<RuntimeConfigSyncResult> {
    const cfg = config()
    const result = emptySync()
    for (const { id, transport, github } of vms()) {
      if (!github || (options.vmIds && !options.vmIds.includes(id))) continue
      deps.lifetime?.throwIfAborted()
      const box = String(transport.box)
      if (!isProtected(id) && !isProtected(box)) await syncBoxRepo(box, github.repository)
    }
    const policy = await syncGateway(result, options.force)
    let projection: ModelProjection
    try { projection = gatewayModels(cfg, policy, result.skippedProviders) } catch {
      deps.log('VM configuration sync skipped: no usable gateway model routes')
      return result
    }
    for (const env of vms()) {
      const id = env.id
      if (options.vmIds && !options.vmIds.includes(id)) continue
      deps.lifetime?.throwIfAborted()
      const box = String(env.transport.box)
      try {
        const skip = isProtected(id) || isProtected(box) ? 'protected'
          : !await boxRunning(box) ? 'offline' : undefined
        if (skip) { result.vms.push({ id, status: 'skipped', detail: skip }); continue }
        const { stdout } = await exec(box, updateMinimalProfile(projection.providers, projection.defaultModel), true)
        if (stdout?.trim() === 'UPDATED') pendingMinimalReload.add(id)
        else if (stdout?.trim() !== 'UNCHANGED') throw new Error('Unexpected ACP profile update result')
        if (await reloadIfIdle(id, box)) result.vms.push({ id, status: 'updated' })
        else if (pendingMinimalReload.has(id)) result.vms.push({ id, status: 'deferred', detail: 'deferred until idle' })
        else result.vms.push({ id, status: 'unchanged' })
      } catch {
        // Remote errors can echo configuration. Do not return or log their bodies.
        const detail = 'VM configuration update failed'
        deps.log(redactSecrets(`VM ${id}: ${detail}`))
        result.vms.push({ id, status: 'failed', detail })
      }
    }
    return result
  }

  type QueuedSync = { options: RuntimeConfigSyncOptions; promise: Promise<RuntimeConfigSyncResult> }
  let queued: QueuedSync | undefined
  function syncRuntimeConfig(options: RuntimeConfigSyncOptions = {}): Promise<RuntimeConfigSyncResult> {
    if (queued) {
      const previous = queued.options
      queued.options = {
        force: previous.force || options.force,
        reason: options.reason ?? previous.reason,
        vmIds: previous.vmIds && options.vmIds ? [...new Set([...previous.vmIds, ...options.vmIds])] : undefined,
      }
      return queued.promise
    }
    const entry: QueuedSync = { options, promise: serialize(() => {
      queued = undefined
      return applyRuntimeConfig(entry.options)
    }) }
    queued = entry
    return entry.promise
  }

  function flushDeferredReload(id: string): Promise<boolean> {
    if (!pendingMinimalReload.has(id)) return Promise.resolve(false)
    return serialize(async () => {
      const env = vms().find(item => item.id === id)
      if (!env) return false
      const box = String(env.transport.box)
      if (isProtected(id) || isProtected(box) || !await boxRunning(box)) return false
      return reloadIfIdle(id, box)
    })
  }
  async function rollbackCreation(name: string, token: string, made: boolean, saved: boolean, steps: string[], error: unknown): Promise<never> {
    if (saved) {
      await deps.saveEnvironments(list => list.filter(item => item.id !== name)).catch(() => {})
      deps.forget?.(name)
      invalidateList()
    }
    if (made) await truebot('DELETE', `/v1/boxes/${name}`).catch(() => {})
    rmSync(token, { force: true })
    throw new VmError(error instanceof VmError ? error.status : 409, `Creating ${name} failed after: ${steps.join('; ') || 'nothing'} — ${error instanceof Error ? error.message : String(error)}; what it had made was removed`)
  }
  const PROBE_TIMEOUT_MS = 1500
  const LIST_TTL_MS = 2500
  const withTimeout = <T>(work: Promise<T>, ms = PROBE_TIMEOUT_MS): Promise<T> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`VM probe timed out after ${ms}ms`)), ms)
      work.then(
        value => { clearTimeout(timer); resolve(value) },
        error => { clearTimeout(timer); reject(error) },
      )
    })
  let listGen = 0
  let listCache: { at: number; key: string; items: VmView[] } | undefined
  let listInflight: { gen: number; key: string; promise: Promise<VmView[]> } | undefined
  const invalidateList = () => { listGen++; listCache = undefined; listInflight = undefined }
  const envCacheKey = (envs: readonly Environment[]) =>
    envs.map(env => `${env.id}:${String(env.transport.box)}:${env.maxWorkers ?? 0}:${env.github?.repository ?? ''}`).join('|')
  const withLiveLoad = (items: readonly VmView[]): VmView[] => {
    const load = new Map(deps.load().map(item => [item.id, item]))
    return items.map(item => {
      const down = deps.down(item.id)
      const next: VmView = { ...item, running: load.get(item.id)?.running ?? 0 }
      if (down) next.downSince = down
      else delete next.downSince
      return next
    })
  }
  const ephemeralCreations = new Map<string, Promise<{ id: string }>>()
  const creatingNames = new Set<string>()

  return {
    async redactOutbound(text: string, repo?: string): Promise<string> {
      if (!deps.config()) return text
      const response = await truebot('POST', '/v1/repo-envs/redact', { text, repo }, true, 3000)
        .catch(() => { throw new Error('Outbound repo redaction request failed') })
      if (response.status === 404) return text
      if (response.status !== 200 || typeof response.body?.text !== 'string') {
        throw new Error(`Outbound repo redaction failed (${response.status})`)
      }
      return response.body.text
    },
    async listTemplates(): Promise<VmTemplateSummary[]> {
      const response = await truebot('GET', '/v1/templates', undefined, false, 10_000).catch(() => undefined)
      const templates: VmTemplateSummary[] = response?.status === 200 && Array.isArray(response.body?.templates) ? response.body.templates : []
      return templates.some(template => template.image === BASE_VM_TEMPLATE.image) ? templates : [BASE_VM_TEMPLATE, ...templates]
    },
    async createEphemeralForTicket(request: EphemeralRequest, signal?: AbortSignal) {
      const pending = (ephemeralCreations.get(request.ticketId) ?? Promise.resolve()).catch(() => {}).then(async () => {
        signal?.throwIfAborted()
        const existing = vms().find(env => env.ephemeral?.ticketId === request.ticketId)
        if (existing) return { id: existing.id }
        const template = request.template || BASE_VM_TEMPLATE.image
        let name: string
        do { name = `eph-${randomBytes(4).toString('hex')}` } while (creatingNames.has(name) || isProtected(name) || deps.environments().some(env => env.id === name || env.transport.box === name))
        creatingNames.add(name)
        const repository = request.repository
        const repo = `github-${createHash('sha256').update(repository.toLowerCase()).digest('hex').slice(0, 24)}`
        try {
          const check = await truebot('GET', `/v1/boxes/${name}`, undefined, true)
          if (check.status !== 404) throw new VmError(409, `Could not allocate a new ephemeral VM name (${check.status})`)
          signal?.throwIfAborted()
          const created = await this.create({
            name, repo, github: repository, image: template, autoInitRepo: true,
            ephemeral: { ticketId: request.ticketId, repository, template, createdAt: new Date().toISOString() },
          })
          if (signal?.aborted) {
            await this.destroyEphemeral(created.id)
            signal.throwIfAborted()
          }
          return created
        } finally { creatingNames.delete(name) }
      })
      ephemeralCreations.set(request.ticketId, pending)
      try { return await pending }
      finally { if (ephemeralCreations.get(request.ticketId) === pending) ephemeralCreations.delete(request.ticketId) }
    },
    async ephemeralState(id: string) {
      const env = vm(id)
      if (!env.ephemeral) throw new VmError(409, `${id} is not an ephemeral VM`)
      const response = await truebot('GET', `/v1/boxes/${env.transport.box}`)
      if (response.status === 404) return 'missing'
      if (response.status !== 200) throw new VmError(409, `Could not inspect ${id} (${response.status})`)
      return response.body?.state === 'running' ? 'running' : 'stopped'
    },
    async destroyEphemeral(id: string, stillEligible: () => boolean = () => true): Promise<boolean> {
      notProtected(id)
      const env = vms().find(item => item.id === id)
      if (!env) return stillEligible()
      if (!env.ephemeral) throw new VmError(409, `${id} is not an ephemeral VM`)
      const box = String(env.transport.box)
      if (!/^eph-[0-9a-f]{8}$/.test(box) || box !== id) throw new VmError(409, `Invalid ephemeral box registration ${id}`)
      notProtected(box)
      const state = await truebot('GET', `/v1/boxes/${box}`)
      if (state.status !== 404 && (state.status !== 200 || state.body?.ephemeral !== true)) throw new VmError(409, `Could not verify ${id} is an ephemeral box`)
      if (state.body?.state === 'running' && deps.syncEphemeral) await deps.syncEphemeral(env).catch(error => deps.log(redactSecrets(String(error))))
      if (!stillEligible()) return false
      const deleted = await truebot('DELETE', `/v1/boxes/${box}`)
      if (deleted.status !== 200 && deleted.status !== 404) throw new VmError(409, `Could not delete ${id} (${deleted.status})`)
      deps.forget?.(id)
      await this.gone(id, 'ephemeral VM reclaimed')
      return true
    },
    async reconcileEphemerals(liveTicketIds: ReadonlySet<string>) {
      if (!deps.config()) return
      for (const env of vms()) {
        if (env.ephemeral && !liveTicketIds.has(env.ephemeral.ticketId)) {
          await this.destroyEphemeral(env.id).catch(error => deps.log(redactSecrets(String(error))))
        }
      }
      const response = await truebot('GET', '/v1/boxes', undefined, true)
      if (response.status !== 200 || !Array.isArray(response.body)) return
      for (const box of response.body as { name: string; ephemeral?: boolean; createdAt?: string }[]) {
        if (!box.ephemeral || !/^eph-[0-9a-f]{8}$/.test(box.name) || isProtected(box.name) || creatingNames.has(box.name)) continue
        if (!(Date.now() - Date.parse(box.createdAt ?? '') > 120_000) || vms().some(env => env.transport.box === box.name)) continue
        const deleted = await truebot('DELETE', `/v1/boxes/${box.name}`, undefined, true)
        if (deleted.status === 200 || deleted.status === 404) {
          rmSync(join(config().secrets, `${box.name}-daemon-token`), { force: true })
        }
      }
    },
    configured: () => deps.config() !== undefined,
    isProtected,
    syncRuntimeConfig,
    flushDeferredReload,
    invalidateList,
    /** Calls truebot's control API directly with this hub's admin token (used by template builder orchestration). */
    adminTruebot: (method: string, path: string, body?: unknown, timeoutMs = 120_000, signal?: AbortSignal) => truebot(method, path, body, true, timeoutMs, signal),
    /** Resolves `<repos>/<repoName>.git` on this hub when present (offline fallback for template snapshot staging). */
    bareRepoPath(repoName: string): string | undefined {
      if (!/^[\w.-]+$/.test(repoName)) return undefined
      const cfg = deps.config()
      if (!cfg) return undefined
      const candidate = join(cfg.repos, `${repoName}.git`)
      return existsSync(candidate) ? candidate : undefined
    },
    /** What the page offers: the catalog, the DSH versions and the repositories. */
    offer() {
      const cfg = deps.config()
      if (!cfg) return { configured: false, versions: [], repos: [], skills: [] }
      const list = (dir: string, test: (name: string) => boolean) => { try { return readdirSync(dir).filter(test).sort() } catch { return [] } }
      return { configured: true,
        versions: list(cfg.runtimeRoot, name => /^dsh-[\w.-]+$/.test(name) && existsSync(join(cfg.runtimeRoot, name, 'node_modules'))).map(name => name.slice(4)),
        repos: list(cfg.repos, name => /^[\w.-]+\.git$/.test(name)).map(name => name.slice(0, -4)),
        skills: list(join(cfg.catalog, 'skills'), name => existsSync(join(cfg.catalog, 'skills', name, 'SKILL.md'))) }
    },
    async list(): Promise<VmView[]> {
      const currentVms = vms()
      const cacheKey = envCacheKey(currentVms)
      if (listCache && listCache.key === cacheKey && Date.now() - listCache.at < LIST_TTL_MS) {
        return withLiveLoad(listCache.items)
      }
      if (listInflight && listInflight.key === cacheKey) {
        return withLiveLoad(await listInflight.promise)
      }
      const gen = ++listGen
      const probe = (async (): Promise<VmView[]> => {
        const load = new Map(deps.load().map(item => [item.id, item]))
        const items = await Promise.all(currentVms.map(async (env): Promise<VmView> => {
          const box = String(env.transport.box)
          const prot = isProtected(env.id) || isProtected(box)
          const base = { id: env.id, box, ...prot ? { protected: true } : {}, running: load.get(env.id)?.running ?? 0, maxWorkers: env.maxWorkers, repository: env.repo.name ?? env.repo.path.split('/').at(-1)!.replace(/\.git$/, ''),
            ...env.github ? { github: env.github.repository } : {}, ...deps.down(env.id) ? { downSince: deps.down(env.id) } : {} }
          Object.assign(base, env.ephemeral ? { ephemeral: env.ephemeral } : {})
          const boxBody = (await truebot('GET', `/v1/boxes/${box}`).catch(() => ({ body: {} }))).body ?? {}
          const state = String(boxBody.state ?? 'unknown')
          const autostart = typeof boxBody.autostart === 'boolean' ? boxBody.autostart : undefined
          let skills: string[] = []
          if (state === 'running') {
            try {
              const listing = await withTimeout(
                truebot('GET', `/v1/boxes/${box}/files?path=${encodeURIComponent('/home/ubuntu/.dsh/skills')}&list=1`, undefined, true, 3000),
                1500,
              )
              const entries = Array.isArray(listing.body) ? listing.body : listing.body?.entries
              if (listing.status === 200 && Array.isArray(entries)) {
                skills = entries
                  .filter(e => e && (e.type === 'dir' || e.type === 'directory') && typeof e.name === 'string')
                  .map(e => String(e.name))
                  .sort()
              }
            } catch { /* none */ }
          }
          // Skip remote port probes immediately when the container is not running (e.g. exited/stopped), avoiding sa-gateway ARP timeouts.
          if (state !== 'running') {
            return { ...base, ...autostart !== undefined ? { autostart } : {}, state, reachable: false, skills }
          }
          try {
            const [status, dsh, superagent] = await Promise.all([
              withTimeout(deps.status(env)),
              installedVersion(box, '/usr/lib/node_modules/@deepseek-ai/dsh/package.json'),
              installedVersion(box, `${MIN_BUNDLE}/package.json`),
            ])
            const disk = { ...dsh ? { dsh } : {}, ...superagent ? { superagent } : {} }
            const runs = status.running
            const restartNeeded = !!((dsh && runs?.dsh && dsh !== runs.dsh) || (superagent && runs?.superagent && superagent !== runs.superagent))
            return { ...base, ...autostart !== undefined ? { autostart } : {}, state, reachable: true, version: runs?.dsh ?? dsh, ...dsh ? { runtime: dsh } : {}, ...status.memory ? { memory: status.memory } : {},
              ...runs ? { runs } : {}, disk, restartNeeded, skills }
          } catch (error) {
            return { ...base, ...autostart !== undefined ? { autostart } : {}, state, reachable: false, skills, error: error instanceof Error ? error.message : String(error) }
          }
        }))
        if (listGen === gen) {
          listCache = { at: Date.now(), key: cacheKey, items }
        }
        return items
      })()
      listInflight = { gen, key: cacheKey, promise: probe }
      try {
        return withLiveLoad(await probe)
      } finally {
        if (listInflight?.gen === gen) listInflight = undefined
      }
    },
    async installSkill(id: string, name: string): Promise<{ name: string; installed: true }> {
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) throw new VmError(400, 'Not a catalog skill')
      const env = vm(id)
      const from = join(config().catalog, 'skills', name)
      if (!existsSync(join(from, 'SKILL.md'))) throw new VmError(404, `No catalog skill ${name}`)
      const dst = `/home/ubuntu/.dsh/skills/${name}`
      await installCatalog(String(env.transport.box), from, ['.git'], `/tmp/sa-skill-${name}.tgz`, dst, `skill ${name} to ${id}`, 30_000)
      invalidateList()
      deps.log(`VM ${id}: skill ${name} installed`)
      return { name, installed: true }
    },
    async deleteSkill(id: string, name: string): Promise<{ name: string; deleted: true }> {
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) throw new VmError(400, 'Not a skill')
      const env = vm(id)
      const dst = `/home/ubuntu/.dsh/skills/${name}`
      await exec(String(env.transport.box), `chmod -R u+w ${shQuote(dst)} 2>/dev/null || true && rm -rf ${shQuote(dst)}`, true)
      invalidateList()
      deps.log(`VM ${id}: skill ${name} deleted`)
      return { name, deleted: true }
    },
    async sync(id: string) {
      const env = vm(id)
      if (!env.github) throw new VmError(409, `${id} is not bound to a GitHub repository`)
      if (!deps.sync) throw new VmError(409, 'This hub cannot sync repositories')
      const result = await deps.sync(env).catch((error: unknown) => { throw new VmError(409, error instanceof Error ? error.message : String(error)) })
      invalidateList()
      deps.log(`VM ${id}: ${env.repo.branch} ${result.before.slice(0, 7)} → ${result.after.slice(0, 7)} from GitHub ${env.github.repository}`)
      return { id, ...result }
    },
    /** Refreshes a VM's worker bundle and restarts its ACP process. */
    async update(id: string, version: string) {
      const cfg = config(), env = vm(id)
      if (!/^[\w.-]+$/.test(version)) throw new VmError(400, 'Not a version')
      const box = String(env.transport.box), started = Date.now()
      const before = (await deps.status(env).catch(() => undefined))?.running?.dsh ?? null
      const uploaded = await uploadSuperagentBundle(box, cfg.superagent)
      if (uploaded) {
        await exec(box, [
          'set -e',
          'chmod -R u+w /home/ubuntu/.superagent/bundle 2>/dev/null || true',
          'rm -rf /home/ubuntu/.superagent/bundle',
          'mkdir -p /home/ubuntu/.superagent/bundle',
          'tar -xzf /tmp/sa-bundle.tgz -C /home/ubuntu/.superagent/bundle',
          'chmod -R u+w /home/ubuntu/.superagent/bundle',
          'rm -f /tmp/sa-bundle.tgz',
          'rm -rf /home/ubuntu/.superagent/bundle/node_modules',
          'if [ -d /opt/dsh/superagent/node_modules ]; then ln -sT /opt/dsh/superagent/node_modules /home/ubuntu/.superagent/bundle/node_modules; else ln -sT /usr/lib/node_modules /home/ubuntu/.superagent/bundle/node_modules; fi',
        ].join('\n'), true)
      }
      await exec(box, `set -e\n${minimalProfileScript()}\n${restartMinimalDsh()}`, true)
      let status: Awaited<ReturnType<VmHostDeps['status']>> | undefined
      for (let i = 0; i < 30 && !status; i++) { await sleep(2000); status = await deps.status(env).catch(() => undefined) }
      if (!status) throw new VmError(409, `${id}: its daemon did not answer after its dsh restarted`)
      invalidateList()
      deps.log(`VM ${id}: refreshed its release to ${cfg.superagent} and restarted its dsh process`)
      const after = status.running?.dsh ?? null
      return { id, before, after, runtime: after ?? version, ms: Date.now() - started }
    },
    /**
     * Self-contained Minimal VM (0 host mounts): runs `daemon.mjs` -> `dsh --profile acp` inside `/home/ubuntu` with zero host paths.
     */
    async create(request: { name: string; repo: string; github?: string; image?: string; autoInitRepo?: boolean; maxWorkers?: number; version?: string; autostart?: boolean; allow?: string[]; ephemeral?: Environment['ephemeral'] }) {
      const cfg = config(), { name } = request
      if (!VM_NAME.test(name)) throw new VmError(400, 'A VM name: a lower-case letter, then 1–20 lower-case letters, digits or -')
      notProtected(name)
      if (deps.environments().some(env => env.id === name)) throw new VmError(409, `There is already an environment ${name}`)
      const trimmedGithub = request.github?.trim() || undefined
      if (trimmedGithub && !GITHUB_REPO_SLUG.test(trimmedGithub)) throw new VmError(400, 'A GitHub repository is written owner/name')
      if (!/^[\w.-]+$/.test(request.repo)) throw new VmError(400, 'Invalid local repository name')
      const requestedImage = request.image?.trim()
      if (requestedImage && !IMAGE_REF.test(requestedImage)) throw new VmError(400, 'Invalid image reference')
      const chosenImage = requestedImage || cfg.image
      const allow = await creationAllow(chosenImage, request.allow, Boolean(trimmedGithub), Boolean(request.ephemeral))
      const { path: bareRepoPath, branch: repoBranch } = await prepareRepository(cfg, request.repo, trimmedGithub, request.autoInitRepo)
      const hostDaemon = join(cfg.superagent, 'daemon', 'daemon.mjs')
      if (!existsSync(hostDaemon)) throw new VmError(409, `${cfg.superagent} has no daemon/daemon.mjs`)
      const versions = this.offer().versions
      if (request.version && versions.length > 0 && !versions.includes(request.version)) {
        throw new VmError(404, 'No DSH runtime to run the VM on')
      }
      const version = request.version ?? versions.at(-1) ?? hubDshVersion() ?? '0.2.1-rc.5'
      const BOX_HOME = '/home/ubuntu'
      const BOX_WORK = '/home/ubuntu/workspace'
      const BOX_BUNDLE = '/home/ubuntu/.superagent/bundle'
      const BOX_PROFILE = '/home/ubuntu/.dsh/profiles/acp'
      const BOX_HASH = '/home/ubuntu/.superagent/daemon.token.sha256'
      const BOX_DAEMON = `${BOX_BUNDLE}/daemon/daemon.mjs`
      const TOKEN = join(cfg.secrets, `${name}-daemon-token`)
      const steps: string[] = [], step = (text: string) => { steps.push(text); deps.log(`VM ${name}: ${text}`) }
      let made = false
      let saved = false
      try {
        const { providers, defaultModel: model, policy } = await modelsForCreation(cfg)
        assertNoGithubShadow(allow, Boolean(trimmedGithub), policy)

        mkdirSync(cfg.secrets, { recursive: true, mode: 0o700 })
        const token = randomBytes(36).toString('base64url')
        writeFileSync(TOKEN, `${token}\n`, { mode: 0o600 }); chmodSync(TOKEN, 0o600)
        const tokenHashHex = createHash('sha256').update(token).digest('hex')
        const github = !!trimmedGithub

        const command = ['/usr/bin/node', BOX_DAEMON, '--port', '3082', '--token-hash', BOX_HASH, '--profile', 'acp', '--box', name, '--gateway', cfg.gateway]
        const minBootJs = `const fs=require('fs'),cp=require('child_process');(async()=>{while(!fs.existsSync('${BOX_PROFILE}/.ready'))await new Promise(r=>setTimeout(r,200));const k=cp.spawn('/usr/bin/node',${JSON.stringify(command.slice(1))},{stdio:'inherit',env:process.env});k.on('exit',c=>process.exit(c??0))})()`
        const entry = { cmd: ['/usr/bin/node', '-e', minBootJs] }
        const gatewayHost = new URL(cfg.gateway).hostname
        const proxy = `http://${gatewayHost}:7890`

        const spec = {
          name,
          image: chosenImage,
          network: 'allowlist',
          allow: allow.base,
          memoryMB: cfg.memoryMB,
          cpus: 2,
          pids: 512,
          autostart: request.ephemeral ? false : request.autostart ?? true,
          ...(request.ephemeral ? { ephemeral: true } : {}),
          ...entry,
          mounts: [],
          env: {
            HOME: BOX_HOME,
            DSH_PERMISSION_MODE: MIN_PERMISSION_MODE,
            NODE_PATH: '/usr/lib/node_modules',
            LLM_KEY: 'gateway-injected',
            HTTP_PROXY: proxy,
            HTTPS_PROXY: proxy,
            NO_PROXY: `127.0.0.1,localhost,${gatewayHost}`,
            ...github ? { GH_TOKEN: 'gateway-managed', GITHUB_TOKEN: 'gateway-managed', GH_PROMPT_DISABLED: '1' } : {},
          },
        }
        const box = await truebot('POST', '/v1/boxes', spec)
        if (box.status === 200 || box.status === 201) step(`box made with ${deps.truebot?.() ? 'dsh-truebot\'s key' : 'this hub\'s admin token'}`)
        if (box.status !== 200 && box.status !== 201) throw new VmError(box.status === 403 ? 403 : 409, `truebot create answered ${box.status}: ${JSON.stringify(box.body).slice(0, 300)}`)
        made = true
        await applyCreationAllow(name, allow)
        if (String((await truebot('GET', `/v1/boxes/${name}`)).body.state) !== 'running') {
          const started = await truebot('POST', `/v1/boxes/${name}/start`)
          if (started.status !== 200) throw new Error(`truebot start answered ${started.status}`)
        }
        await applyCreationRepo(name, trimmedGithub)

        // Provision /home/ubuntu inside the minimal VM container (0 host mounts).
        const uploadedBundle = await uploadSuperagentBundle(name, cfg.superagent)
        const daemonBytes = !uploadedBundle ? readFileSync(hostDaemon, 'utf8') : ''
        const cordisYml = '# dsh profile root; the tree is composed from the bundles and cordis.patch.yml.\n[]\n'
        const pnpmWsYml = 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n'
        const pkgJson = `${JSON.stringify({ name: 'dsh-profile-acp', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] } } }, null, 2)}\n`
        const patchYml = `# Written by dsh-superagent's VMs page (self-contained minimal VM, 0 host mounts).\n${JSON.stringify([
          { id: 'acp', config: model }, { id: 'agent-default-model', config: model },
          { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers } },
          ...MIN_PERMISSION_PATCH,
          { id: 'llm-deepseek', disabled: true }, { id: 'llm-deepseek-account', disabled: true },
          { id: 'otel', disabled: true }, { id: 'session-telemetry-otel', disabled: true },
          ...MIN_WEB_PATCH,
          MIN_PLUGINS,
        ], null, 2)}\n`
        const minProvisionScript = [
          'set -e',
          `chmod -R u+w ${BOX_BUNDLE} 2>/dev/null || true`,
          `rm -rf ${BOX_BUNDLE}`,
          `mkdir -p ${BOX_BUNDLE}/daemon ${BOX_PROFILE}/node_modules ${BOX_HOME}/.superagent ${BOX_HOME}/.dsh/skills ${BOX_WORK} ${BOX_HOME}/work`,
          uploadedBundle
            ? `tar -xzf /tmp/sa-bundle.tgz -C ${BOX_BUNDLE} && chmod -R u+w ${BOX_BUNDLE} && rm -f /tmp/sa-bundle.tgz`
            : [
                `if [ -d /opt/dsh/superagent ]; then cp -a /opt/dsh/superagent/. ${BOX_BUNDLE}/ && chmod -R u+w ${BOX_BUNDLE}; fi`,
                daemonBytes ? `mkdir -p ${BOX_BUNDLE}/daemon && printf '%s' ${shQuote(b64(daemonBytes))} | base64 -d > ${BOX_DAEMON}` : '',
              ].filter(Boolean).join('\n'),
          `rm -rf ${BOX_BUNDLE}/node_modules`,
          `if [ -d /opt/dsh/superagent/node_modules ]; then ln -sT /opt/dsh/superagent/node_modules ${BOX_BUNDLE}/node_modules; else ln -sT /usr/lib/node_modules ${BOX_BUNDLE}/node_modules; fi`,
          `printf '%s\n' ${shQuote(tokenHashHex)} > ${BOX_HASH}`,
          `chmod 0600 ${BOX_HASH}`,
          `printf '%s' ${shQuote(b64(cordisYml))} | base64 -d > ${BOX_PROFILE}/cordis.yml`,
          `printf '%s' ${shQuote(b64(pnpmWsYml))} | base64 -d > ${BOX_PROFILE}/pnpm-workspace.yaml`,
          `printf '%s' ${shQuote(b64(pkgJson))} | base64 -d > ${BOX_PROFILE}/package.json`,
          `printf '%s' ${shQuote(b64(patchYml))} | base64 -d > ${BOX_PROFILE}/cordis.patch.yml`,
          `chmod 0600 ${BOX_PROFILE}/cordis.patch.yml`,
          minimalProfileScript(),
          githubAuthSnippet(github),
          `touch ${BOX_PROFILE}/.ready`,
        ].join('\n')
        await exec(name, minProvisionScript, true)
        step(`acp profile (models ${Object.keys(providers).join(', ')}, default ${model.provider}/${model.model}) provisioned in box (${chosenImage}, 0 host mounts)`)

        // The daemon claims its own port (--box, through the gateway's control route); this hub reads the claim.
        let port: number | undefined
        for (let i = 0; i < 30 && !port; i++) {
          await sleep(2000)
          const claims = ((await truebot('GET', '/v1/ports')).body?.claims ?? []) as { box: string; ports: { container: number; host: number }[] }[]
          port = claims.find(item => item.box === name)?.ports.find(item => item.container === 3082)?.host
        }
        if (!port) {
          const seen = (await truebot('GET', `/v1/boxes/${name}`)).body, logs = (await truebot('GET', `/v1/boxes/${name}/logs?tail=20`)).body
          throw new Error(`the box did not get its daemon port published (box ${seen?.state}, exit ${seen?.exitCode}; log: ${JSON.stringify(logs).slice(-600)})`)
        }
        step(`daemon port 127.0.0.1:${port}`)
        const env: Environment = {
          id: name,
          root: BOX_WORK,
          transport: { kind: 'truebot', url: cfg.truebot.url, tokenFile: cfg.truebot.tokenFile, box: name },
          repo: { path: bareRepoPath, branch: repoBranch },
          prepare: 'git config user.name "box worker ($(hostname))" && git config user.email worker@example.invalid',
          match: { sources: [], tag: name },
          dsh: { port, tokenFile: TOKEN },
          maxWorkers: request.ephemeral ? 1 : request.maxWorkers ?? 2,
          ...(request.ephemeral ? { ephemeral: request.ephemeral } : {}),
          ...github ? { github: { repository: trimmedGithub! } } : {},
        }
        await deps.saveEnvironments(list => [...list.filter(item => item.id !== name), env])
        saved = true
        invalidateList()
        deps.follow(env)
        let status: Awaited<ReturnType<VmHostDeps['status']>> | undefined
        for (let i = 0; i < 30 && !status; i++) { status = await deps.status(env).catch(() => undefined); if (!status) await sleep(2000) }
        if (!status) throw new Error('the daemon did not answer this hub')
        step(`its daemon answers (VM memory ${status.memory ? Math.round(status.memory.usedBytes / 1048576) : '?'} MiB); added to the execution environments`)
        return { id: name, port, version: status.running?.dsh ?? version, steps }
      } catch (error) {
        return rollbackCreation(name, TOKEN, made, saved, steps, error)
      }
    },
    /** Rebinds (or unbinds when `github` is empty) an idle unprotected Worker VM to a watched GitHub repository. */
    async bind(id: string, github: string) {
      config()
      const env = vm(id), box = String(env.transport.box)
      if (env.ephemeral) throw new VmError(409, `${id} is an ephemeral VM and cannot be rebound`)
      const blocked = deps.blockers(id)
      if (blocked) throw new UserError('vmBusyForBind', { blocker: blocked })
      const trimmed = github.trim()
      if (trimmed && !GITHUB_REPO_SLUG.test(trimmed)) throw new VmError(400, 'A GitHub repository is written owner/name')
      const policy = trimmed ? await serialize(() => syncGateway(emptySync())) : undefined
      let nextRepo = env.repo
      if (trimmed) {
        const shortRepo = trimmed.split('/')[1]!
        const currentRepoName = env.repo.name ?? env.repo.path.split('/').at(-1)!.replace(/\.git$/, '')
        if (shortRepo !== currentRepoName || !existsSync(env.repo.path)) {
          const initialized = await ensureBareRepo(shortRepo, trimmed)
          nextRepo = { path: initialized.path, branch: initialized.branch }
        } else {
          await scrubBareRepoConfig(env.repo.path, trimmed).catch(() => {})
          nextRepo = { ...env.repo, branch: await detectBareBranch(env.repo.path) }
        }
      }
      const currentBox = await truebot('GET', `/v1/boxes/${box}`, undefined, true)
      if (currentBox.status === 404) throw new VmError(404, `Box ${box} for VM ${id} was not found`)
      const rawGrants: string[] = Array.isArray(currentBox.body?.grants) && currentBox.body.grants.length
        ? currentBox.body.grants
          .map((g: { name?: unknown } | string) => typeof g === 'string' ? g : String(g?.name ?? ''))
          .filter(Boolean)
        : Array.isArray(currentBox.body?.allow) ? currentBox.body.allow.map(String) : ['models', 'control']
      const nextAllow = trimmed
        ? Array.from(new Set(['models', 'control', 'github-push', ...rawGrants.filter((g: string) => !shadowsGithubPush(g, policy))]))
        : rawGrants.filter((g: string) => g !== 'github-push')
      const allowRes = await truebot('PUT', `/v1/boxes/${box}/allow`, { allow: nextAllow }, true)
      if (allowRes.status !== 200) {
        throw new VmError(allowRes.status === 403 ? 403 : 409, `truebot allow update answered ${allowRes.status}: ${String(allowRes.body?.error ?? '').slice(0, 200)}`)
      }
      if (String(currentBox.body?.state ?? '') === 'running') {
        const cleanBase = nextRepo.path !== env.repo.path ? `\nrm -rf ${shQuote(`${env.root}/.base`)}` : ''
        await exec(box, `${githubAuthSnippet(!!trimmed)}${cleanBase}`).catch(() => {})
      }
      const nextEnv: Environment = {
        ...env,
        repo: nextRepo,
        ...(trimmed ? { github: { repository: trimmed } } : {}),
      }
      if (!trimmed) delete (nextEnv as { github?: unknown }).github
      await deps.saveEnvironments(list => list.map(item => item.id === id ? nextEnv : item))
      await serialize(() => syncBoxRepo(box, trimmed || null))
      invalidateList()
      const repository = nextRepo.name ?? nextRepo.path.split('/').at(-1)!.replace(/\.git$/, '')
      deps.log(`VM ${id}: ${trimmed ? `bound to GitHub ${trimmed} (${repository})` : 'unbound from GitHub'}`)
      return { id, github: trimmed || null, repository }
    },
    /**
     * Removes the registration and token of a VM deleted outside this hub. Its tickets keep their stage.
     */
    async gone(id: string, reason: string) {
      const cfg = config()
      const env = deps.environments().find(item => item.id === id)
      if (!env) return { id, gone: true as const }
      await deps.saveEnvironments(list => list.filter(item => item.id !== id))
      invalidateList()
      if (env.dsh?.tokenFile.startsWith(`${cfg.secrets}/`)) rmSync(env.dsh.tokenFile, { force: true })
      deps.log(`VM ${id} is gone (${reason}): dropped from the environments`)
      return { id, gone: true as const }
    },
    /** Deletes an idle VM and removes its registration, stream and token. */
    async remove(id: string) {
      const cfg = config(), env = vm(id), box = String(env.transport.box)
      const blocked = deps.blockers(id)
      if (blocked) throw new VmError(409, blocked)
      // No exec into the box first to release its port: truebot releases a deleted box's claims itself (Provisioner 11-13), and
      // that exec could hold the delete (and the page's dialog) for up to its timeout while truebot was slow.
      const deleted = await truebot('DELETE', `/v1/boxes/${box}`)
      if (deleted.status !== 200 && deleted.status !== 404) throw new VmError(deleted.status === 403 ? 403 : 409, `truebot did not delete box ${box} (${deleted.status}: ${String(deleted.body?.error ?? '').slice(0, 200)}); nothing else was changed`)
      await deps.saveEnvironments(list => list.filter(item => item.id !== id))
      invalidateList()
      deps.forget?.(id)
      if (env.dsh?.tokenFile.startsWith(`${cfg.secrets}/`)) rmSync(env.dsh.tokenFile, { force: true })
      deps.log(`VM ${id} deleted (truebot ${deleted.status})`)
      return { id, deleted: true as const, box: deleted.status }
    },
  }
}
export type VmHost = ReturnType<typeof createVmHost>

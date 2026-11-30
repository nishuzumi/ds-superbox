import { execFile, execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import { RemoteEnvironments } from '../src/executor/environments.ts'
import { EnvironmentSchema, SettingsSchema } from '../src/policy.ts'
import { gitEnv } from './fixtures/git.ts'

const directories: string[] = []
afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { force: true, recursive: true })
})

async function fixture(options: { lifetime?: AbortSignal } = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), 'default-branch-sync-'))
  directories.push(stateDir)
  const upstream = join(stateDir, 'upstream.git'), bare = join(stateDir, 'host.git'), author = join(stateDir, 'author')
  const gitConfig = gitEnv({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '0' })
  const git = (...args: string[]) => execFileSync('git', args, { env: gitConfig, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim()
  git('init', '--bare', '-b', 'main', upstream)
  git('init', '-b', 'main', author)
  git('-C', author, 'config', 'user.name', 'Test Author')
  git('-C', author, 'config', 'user.email', 'author@example.invalid')
  const commit = (message: string) => {
    git('-C', author, 'add', '.')
    git('-C', author, 'commit', '--allow-empty', '-m', message)
    return git('-C', author, 'rev-parse', 'HEAD')
  }
  const push = () => git('-C', author, 'push', '--force', upstream, 'main')
  const base = commit('initial')
  push()
  git('clone', '--bare', upstream, bare)
  const vm = (id: string, path = bare, branch = 'main') => EnvironmentSchema.parse({ id, root: join(stateDir, id),
    transport: { kind: 'truebot', box: id }, dsh: { port: 3100, tokenFile: '/tokens/test' },
    match: { tag: id }, repo: { path, branch }, github: { repository: 'acme/widgets' } })
  const first = vm('vm-one'), second = vm('vm-two'), envs = [first, second]
  const checkouts: string[] = []
  const removals: string[] = []
  const reads = vi.fn((file: string, _opts?: { signal?: AbortSignal }) => readFile(file))
  const log = vi.fn()
  const hooks: { check?: (signal: AbortSignal) => Promise<void> } = {}
  const upstreamUrl = { value: pathToFileURL(upstream).href }
  let now = 0
  const remote = new RemoteEnvironments({ stateDir, get: () => undefined, boxReviewer: async () => { throw new Error('unexpected review') },
    log, now: () => now, autoSyncTimeoutMs: 1_000, ...(options.lifetime ? { lifetime: options.lifetime } : {}),
    settings: () => SettingsSchema.parse({ executor: { environments: envs } }),
    createTransport: () => ({ kind: 'local-test', maxWriteBytes: 1 << 20, readFile: reads,
      writeFile: async (file, bytes) => { await mkdir(join(file, '..'), { recursive: true }); await writeFile(file, bytes); return { version: '' } },
      exec: async (argv, options) => {
        if (argv[2]?.includes('ls-remote')) {
          checkouts.push(argv[4]!)
          await hooks.check?.(options!.signal!)
        }
        if (argv[2]?.startsWith('rm -f --')) removals.push(argv[4]!)
        const { promise, resolve, reject } = Promise.withResolvers<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }>()
        execFile(argv[0]!, argv.slice(1), { signal: options?.signal,
          env: { ...gitConfig, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${upstreamUrl.value}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/acme/widgets.git' } },
        (error, stdout, stderr) => typeof error?.code === 'string' ? reject(error) : resolve({ stdout, stderr, exitCode: error?.code ?? 0, timedOut: false }))
        return promise
      } }),
  })
  const prepare = (name: string, signal = new AbortController().signal) => remote.prepare({ id: name,
    execution: { directory: join(first.root, name), name, environment: first.id } } as Ticket, {}, signal)
  const entries = async () => (await readFile(join(stateDir, 'remote', 'sync.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const head = () => git(`--git-dir=${bare}`, 'rev-parse', 'refs/heads/main')
  const advance = (message: string) => { const sha = commit(message); push(); return sha }
  return { stateDir, first, second, envs, vm, bare, author, upstream, base, git, remote, prepare, entries, head, advance, checkouts, removals, reads, log, hooks, upstreamUrl,
    passTime: (ms: number) => { now += ms } }
}

it('prepares from the latest commit, debounces successful checks, and lets a manual sync bypass the TTL', async () => {
  const f = await fixture()
  const next = f.advance('merged')
  expect(await f.prepare('work-one')).toBe(next)
  expect(f.git('-C', join(f.first.root, 'work-one'), 'rev-parse', 'HEAD')).toBe(next)
  const later = f.advance('another merge')
  expect(await f.prepare('work-two')).toBe(next)
  expect(f.checkouts).toHaveLength(1)
  f.passTime(30_000)
  expect(await f.prepare('work-three')).toBe(later)
  const latest = f.advance('manual refresh')
  expect(await f.remote.syncFromGithub(f.first)).toEqual({ before: later, after: latest, commits: 1 })
  expect(f.checkouts).toHaveLength(3)
})

it('restores the returned ticket branch into a fresh ephemeral VM after the default branch advances', async () => {
  const f = await fixture()
  const name = 'cold-ticket'
  const directory = join(f.first.root, name)
  const execution = { name, directory, assignment: '', environment: f.first.id, base: await f.prepare(name) }
  const original = { id: name, execution } as Ticket
  await writeFile(join(directory, 'previous.txt'), 'previous result\n')
  f.git('-C', directory, 'add', 'previous.txt')
  f.git('-C', directory, '-c', 'user.name=Worker', '-c', 'user.email=worker@example.invalid', 'commit', '-m', 'Ticket change')
  const { commit } = await f.remote.fetchResult(original)
  f.advance('unrelated merge')
  f.envs[1] = { ...f.second, ephemeral: { ticketId: name, repository: 'acme/widgets', template: 'sa-repo:0', createdAt: '2026-01-01' } }
  const restored = join(f.second.root, name)
  const resumed = { ...original, execution: { ...execution, environment: f.second.id, directory: restored } }
  expect(await f.remote.prepare(resumed, {}, new AbortController().signal)).toBe(f.base)
  expect(f.git('-C', restored, 'rev-parse', 'HEAD')).toBe(commit)
  expect(f.git('-C', restored, 'symbolic-ref', '--short', 'HEAD')).toBe(name)
  expect(await readFile(join(restored, 'previous.txt'), 'utf8')).toBe('previous result\n')
})

it('checks an unchanged upstream without downloading a bundle and reads the real local head during TTL', async () => {
  const f = await fixture()
  expect(await f.remote.syncFromGithub(f.first, undefined, { force: false, reason: 'pre-prepare' })).toEqual({ before: f.base, after: f.base, commits: 0 })
  expect(f.reads).not.toHaveBeenCalled()
  expect(await f.entries()).toMatchObject([{ unchanged: true, reason: 'pre-prepare' }])
  const next = f.advance('new head')
  f.git(`--git-dir=${f.bare}`, 'fetch', f.upstream, 'main:main')
  expect(await f.remote.syncFromGithub(f.first, undefined, { force: false })).toEqual({ before: next, after: next, commits: 0, skipped: true })
  expect(f.checkouts).toHaveLength(1)
})

it('shares a fetch across VMs, isolates cancellation, and starts a fresh forced check after the active fetch', async () => {
  const f = await fixture()
  const next = f.advance('first merge')
  const downloading = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  f.reads.mockImplementationOnce(async file => { downloading.resolve(); await release.promise; return readFile(file) })
  const active = f.remote.syncFromGithub(f.first, undefined, { force: false })
  await downloading.promise
  const cancel = new AbortController()
  const cancelled = f.remote.syncFromGithub(f.second, cancel.signal, { force: false })
  const shared = f.remote.syncFromGithub(f.second, undefined, { force: false })
  const forced = f.remote.syncFromGithub(f.second)
  const forcedAgain = f.remote.syncFromGithub(f.first)
  try {
    cancel.abort()
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    expect(f.checkouts).toEqual([f.first.root])
    expect(f.advance('second merge')).not.toBe(next)
  } finally { release.resolve() }
  expect(await active).toEqual({ before: f.base, after: next, commits: 1 })
  expect(await shared).toEqual(await active)
  expect(await forced).toEqual({ before: next, after: f.head(), commits: 1 })
  expect(await forcedAgain).toEqual(await forced)
  expect(f.checkouts).toEqual([f.first.root, f.second.root])
  expect(f.reads).toHaveBeenCalledTimes(2)
})

it.each(['network', 'timeout', 'diverged', 'symlink'] as const)('degrades prepare after %s failure without cooling down or importing refused objects', async failure => {
  const f = await fixture()
  let rejected: string | undefined
  let error: RegExp
  switch (failure) {
    case 'network':
      f.upstreamUrl.value = pathToFileURL(join(f.stateDir, 'missing.git')).href
      error = /does not appear to be a git repository/
      break
    case 'timeout':
      f.hooks.check = signal => new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      error = /timeout/i
      break
    case 'diverged':
      f.git('-C', f.author, 'checkout', '--orphan', 'unrelated')
      f.git('-C', f.author, 'branch', '-D', 'main')
      f.git('-C', f.author, 'branch', '-m', 'main')
      rejected = f.advance('diverged')
      error = /does not follow this host/
      break
    case 'symlink':
      await symlink('../outside', join(f.author, 'escape'))
      rejected = f.advance('link outside')
      error = /symbolic links out of the repository/
      break
  }
  expect(await f.prepare('degraded')).toBe(f.base)
  expect(f.log).toHaveBeenCalledWith('warn', expect.stringMatching(error))
  expect(await f.entries()).toMatchObject([{ reason: 'pre-prepare', error: expect.stringMatching(error) }])
  if (failure === 'timeout') {
    await expect(f.remote.syncFromGithub(f.first, undefined, { timeoutMs: 100 })).rejects.toThrow(error)
  } else {
    await expect(f.remote.syncFromGithub(f.first)).rejects.toThrow(error)
  }
  expect(f.head()).toBe(f.base)
  if (rejected) expect(() => f.git(`--git-dir=${f.bare}`, 'cat-file', '-e', rejected!)).toThrow()
  delete f.hooks.check
  f.upstreamUrl.value = pathToFileURL(f.upstream).href
  f.git('-C', f.author, 'reset', '--hard', f.base)
  const fixed = f.advance('safe commit after failure')
  expect(await f.prepare('recovered')).toBe(fixed)
  expect(f.checkouts).toHaveLength(3)
})

it('aborts a launch while waiting for sync and does not start a worktree', async () => {
  const f = await fixture()
  const checking = Promise.withResolvers<void>(), release = Promise.withResolvers<undefined>()
  f.hooks.check = () => { checking.resolve(); return release.promise }
  const launch = new AbortController()
  const work = f.prepare('cancelled', launch.signal)
  await checking.promise
  const shared = f.remote.syncFromGithub(f.second, undefined, { force: false })
  launch.abort()
  try {
    await expect(work).rejects.toMatchObject({ name: 'AbortError' })
    expect(f.log).not.toHaveBeenCalled()
    await expect(f.prepare('already-cancelled', launch.signal)).rejects.toMatchObject({ name: 'AbortError' })
  } finally { release.resolve(undefined) }
  await shared
  await expect(readFile(join(f.first.root, 'cancelled', '.git'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('selects a single online VM per branch, prefers the requesting VM when online, and skips offline groups', async () => {
  const f = await fixture()
  const offline = f.vm('offline', join(f.stateDir, 'offline.git'))
  const branch = f.vm('other-branch', f.bare, 'other')
  f.envs.push(offline, branch)
  f.git(`--git-dir=${f.bare}`, 'branch', 'other', 'main')
  f.git(`--git-dir=${f.upstream}`, 'branch', 'other', 'main')
  await f.remote.syncRepository('ACME/Widgets', { preferredEnvId: f.first.id, online: id => id !== f.first.id && id !== offline.id })
  expect(f.checkouts.sort()).toEqual([branch.root, f.second.root].sort())
  expect(f.log).toHaveBeenCalledWith('warn', expect.stringContaining('no online VM'))
  f.envs.pop()
  await f.remote.syncRepository('acme/widgets', { preferredEnvId: f.second.id, online: id => id !== offline.id })
  expect(f.checkouts.at(-1)).toBe(f.second.root)
  expect(f.checkouts).toHaveLength(3)
})

it('waits to remove remote sync bundles after a readFile timeout, and stays silent without remote cleanup on lifetime abort', async () => {
  const f = await fixture()
  f.advance('timeout during bundle download')
  f.reads.mockImplementationOnce((_file, opts) => new Promise((_, reject) => {
    opts?.signal?.addEventListener('abort', () => reject(opts.signal!.reason), { once: true })
  }))
  await expect(f.remote.syncFromGithub(f.first, undefined, { timeoutMs: 120 })).rejects.toThrow(/timeout/i)
  expect(f.removals).toHaveLength(1)
  expect(await readdir(join(f.first.root, '.superagent'))).toEqual([])

  const lifetime = new AbortController()
  const g = await fixture({ lifetime: lifetime.signal })
  g.advance('shutdown during bundle download')
  const reading = Promise.withResolvers<void>()
  g.reads.mockImplementationOnce((_file, opts) => {
    reading.resolve()
    return new Promise((_, reject) => {
      opts?.signal?.addEventListener('abort', () => reject(opts.signal!.reason), { once: true })
    })
  })
  const running = g.remote.syncRepository('acme/widgets', { signal: lifetime.signal, reason: 'github-merged:9' })
  await reading.promise
  lifetime.abort()
  await running
  expect(g.removals).toEqual([])
  expect(g.log).not.toHaveBeenCalled()
  await expect(readFile(join(g.stateDir, 'remote', 'sync.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
})

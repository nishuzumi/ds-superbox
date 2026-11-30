/** Concurrency, retry, and validation tests for settings saves, pause toggling, and policy synchronization. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { UserError } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { createCredentialStore } from '../src/infra/credentials.ts'
import { credentialHelper, workerGitConfig } from '../src/infra/environment.ts'
import { Setup } from '../src/app/setup.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import { KV } from '../src/kv.ts'
import { policyHistory } from '../src/app/settings-history.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'
import { telegramKind } from '../src/sources/telegram.ts'
import { testMachine } from './fixtures/deployment.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(settle => { resolve = settle })
  return { promise, resolve }
}
const model = { provider: 'worker-provider', model: 'worker-model' }

it('refuses a save of a block that another save changed during its model or account check, and saves nothing of it', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  const llm = (h.ctx as unknown as { llm: { resolveCallConfig: ReturnType<typeof vi.fn> } }).llm
  const check = deferred<unknown>()
  llm.resolveCallConfig.mockImplementationOnce(() => check.promise)
  const executor = store.settings().executor
  const revision = store.blockRevision('executor')
  const slow = settings.save('executor', { ...executor, model, maxWorkers: 5 }, revision, 'panel')
  await settings.save('executor', { ...executor, maxWorkers: 2 }, revision, 'panel')
  check.resolve(model)
  await expect(slow).rejects.toThrow(SettingsConflict)
  expect(store.settings().executor).toMatchObject({ maxWorkers: 2, model: executor.model })
  // An account check that a save of the same Source outruns is refused the same way.
  const accounts = deferred<void>()
  vi.spyOn(Setup.prototype, 'checkAccounts').mockImplementationOnce(() => accounts.promise)
  const github = settings.block('source:github')
  const value = github.value as { enabled: boolean; config: Record<string, unknown> }
  const moved = settings.save('source:github', { ...value, config: { ...value.config, cli: '/opt/bin/gh-other' } }, github.revision,
    'panel')
  await settings.save('source:github', { ...value, config: { ...value.config, pollSeconds: 90 } }, github.revision, 'panel')
  accounts.resolve()
  await expect(moved).rejects.toThrow(SettingsConflict)
  expect(store.settings().sources.github!.config).toMatchObject({ cli: value.config.cli, pollSeconds: 90 })
})

it('records the first change to memory settings relative to defaults in a legacy SQLite snapshot', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  store.saveSettings(store.settings())
  const old = store.settingsHistory(1)[0]!
  const { memoryReflectThreshold, memoryOneOffTtlDays, memorySignalTtlDays, ...legacy } = old.settings.executor
  expect([memoryReflectThreshold, memoryOneOffTtlDays, memorySignalTtlDays]).toEqual([1, 7, 14])
  store.set(KV.settings.version(old.revision), { ...old, settings: { ...old.settings, executor: legacy as typeof old.settings.executor } })
  const next = { ...store.settings().executor, memoryReflectThreshold: 3, memoryOneOffTtlDays: 4, memorySignalTtlDays: 20 }
  await settings.save('executor', next, store.blockRevision('executor'), 'panel')
  const history = policyHistory(store, h.runtime.sources, '')
  expect(history.items[0]?.changes).toEqual([
    { code: 'memoryReflectThreshold', from: 1, to: 3 },
    { code: 'memoryOneOffTtlDays', from: 7, to: 4 },
    { code: 'memorySignalTtlDays', from: 14, to: 20 },
  ])
})

it('allows only management-panel saves to change the global auto-preview mode', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  const { revision } = settings.block('executor')
  const executor = store.settings().executor
  const value = { ...executor, autoPreview: 'all' }
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_settings_save', { block: 'executor', revision, value }))
    .rejects.toThrow(new UserError('panelOnlyEnvironment'))
  expect(store.settings().executor.autoPreview).toBe('off')
  expect(store.blockRevision('executor')).toBe(revision)
  await expect(settings.save('executor', value, revision, 'panel')).resolves.toMatchObject({ saved: true, restarting: false })
  expect(store.settings().executor.autoPreview).toBe('all')
})

it('hot-saves a repository VM policy without repeating GitHub account discovery', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  const source = settings.block('source:github')
  const value = source.value as { enabled: boolean; config: Record<string, unknown> }
  const check = vi.spyOn(Setup.prototype, 'checkAccounts')
  const reload = vi.spyOn(Setup.prototype, 'reload')
  const repo = h.runtime.deployment.repositories[0]!
  const repositories = [{ repository: repo, vmMode: 'per-ticket', ephemeralMax: 1 }]
  try {
    await settings.save('source:github', { ...value, config: { ...value.config, repositories: [{ repository: repo }] } }, source.revision, 'panel')
    check.mockClear(); reload.mockClear()
    const saved = await settings.save('source:github', { ...value, config: { ...value.config, repositories } }, store.blockRevision('source:github'), 'panel')
    expect(saved.restarting).toBe(false)
    expect(store.settings().sources.github!.config.repositories).toEqual(repositories)
    expect(check).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  } finally { check.mockRestore(); reload.mockRestore() }
})

it('hot-saves GitHub webhook settings from the panel and rejects each field from the tool', async () => {
  h = await startRuntime()
  const { settings, store, githubWebhook } = h.runtime
  const { value, revision } = settings.block('source:github')
  const source = value as { enabled: boolean; config: Record<string, unknown> }
  const check = vi.spyOn(Setup.prototype, 'checkAccounts')
  const restart = vi.spyOn(Setup.prototype, 'restart')
  try {
    const manual = { ...source, config: { ...source.config, webhookMode: 'manual', webhookUrl: 'https://hooks.example.test/' } }
    for (const config of [{ webhookMode: 'manual' }, { webhookUrl: manual.config.webhookUrl }]) {
      await expect(settings.save('source:github', { ...source, config: { ...source.config, ...config } }, revision, 'tool'))
        .rejects.toThrow(new UserError('panelOnlyAccounts'))
    }
    expect(store.blockRevision('source:github')).toBe(revision)
    await expect(settings.save('source:github', manual, revision, 'panel')).resolves.toMatchObject({ saved: true, restarting: false })
    expect(githubWebhook.status()).toMatchObject({ mode: 'manual', status: 'ready', secretConfigured: true,
      callbackUrl: 'https://hooks.example.test/orchestrator/webhooks/github' })
    expect(policyHistory(store, h.runtime.sources, '').items[0]?.changes).toEqual([
      { code: 'sourceField', source: 'github', field: 'webhookMode', from: 'off', to: 'manual' },
      { code: 'sourceField', source: 'github', field: 'webhookUrl', from: '', to: 'https://hooks.example.test/' },
    ])
    expect(check).not.toHaveBeenCalled()
    expect(restart).not.toHaveBeenCalled()
  } finally { check.mockRestore(); restart.mockRestore() }
})

it('keeps transient registrations out of settings history and preserves them across an older executor draft', async () => {
  h = await startRuntime()
  const { store, settings } = h.runtime
  const draft = settings.block('executor')
  const history = store.settingsHistory()
  const ephemeral = { id: 'eph-12345678', root: '/work', transport: { kind: 'truebot', box: 'eph-12345678' },
    repo: { path: '/repo.git', branch: 'main' }, dsh: { port: 3100, tokenFile: '/token' }, match: { tag: 'eph-12345678', sources: [] },
    prepare: '', maxWorkers: 1, ephemeral: { ticketId: 'ticket', repository: 'acme/widgets', template: 'sa-repo:0', createdAt: '2026-01-01' } } as const
  const env = { ...ephemeral, match: { ...ephemeral.match, sources: [] } }
  store.saveEphemeralEnvironments([env])
  expect(store.blockRevision('executor')).toBe(draft.revision)
  expect(store.settingsHistory()).toEqual(history)
  await settings.save('executor', { ...store.settings().executor, environments: [], maxWorkers: 2 }, draft.revision, 'panel')
  expect(store.settings().executor.environments).toEqual([env])
  expect(store.settingsHistory()[0]?.settings.executor.environments).toEqual([])
  store.saveEphemeralEnvironments([])
  await settings.save('executor', { ...store.settings().executor, environments: [env] }, store.blockRevision('executor'), 'panel')
  expect(store.settings().executor.environments).toEqual([])
})

it('refuses a Policy sync that a Policy save outran, reports it on sync:feishu, and keeps the save', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  const members = deferred<unknown>()
  vi.mocked(Commands.prototype.lark).mockImplementationOnce(() => members.promise as never)
  const syncing = settings.sync('feishu')
  const policy = store.settings().policy
  const rules = [{ id: 'docs', name: 'Docs', enabled: true, instruction: 'Fix docs' }]
  await settings.save('policy', { ...policy, rules }, store.blockRevision('policy'), 'panel')
  members.resolve({ users: [{ member_id: 'ou_alice', name: 'Alice' }, { member_id: 'ou_new', name: 'New' }], has_more: false })
  await expect(syncing).rejects.toThrow(SettingsConflict)
  expect(h.runtime.health['sync:feishu']).toMatchObject({ state: 'error',
    detail: expect.stringContaining('Policy changed during synchronization') })
  expect(store.settings().policy).toMatchObject({ rules, sources: { feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }] } } })
})

it('syncs a Policy part again after a failed sync, a minute later and then after a wait that doubles, until it succeeds', async () => {
  h = await startRuntime()
  const { settings } = h.runtime
  // The syncs the Runtime runs as it starts finish first.
  await vi.waitFor(() => expect(h!.runtime.health['sync:feishu']).toMatchObject({ state: 'ready' }))
  await h.runtime.idle()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const lark = vi.mocked(Commands.prototype.lark)
    lark.mockRejectedValueOnce(new Error('network down')).mockRejectedValueOnce(new Error('network down'))
    await expect(settings.sync('feishu')).rejects.toThrow('network down')
    expect(h.runtime.health['sync:feishu']).toMatchObject({ state: 'error', detail: expect.stringContaining('network down') })
    const calls = () => lark.mock.calls.filter(([args]) => args.includes('+chat-members-list')).length
    const before = calls()
    await vi.advanceTimersByTimeAsync(60_000)
    // The first retry fails too, so the next waits two minutes.
    expect(calls()).toBe(before + 1)
    lark.mockResolvedValueOnce({ users: [{ member_id: 'ou_alice', name: 'Alice' }], has_more: false })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls()).toBe(before + 1)
    await vi.advanceTimersByTimeAsync(60_000)
    await vi.waitFor(() => expect(h!.runtime.health['sync:feishu']).toMatchObject({ state: 'ready' }))
    expect(calls()).toBe(before + 2)
    // A success ends the retries.
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(calls()).toBe(before + 2)
  } finally { vi.useRealTimers() }
})
it('records nothing for a pause that changes nothing, refuses a sync while setup waits, and names an unknown block', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  const revision = store.blockRevision('pause')
  const inject = h.agents.get(h.runtime.masterId)!.inject
  inject.mockClear()
  expect(await settings.pause(false, 'panel')).toEqual({ paused: false })
  await h.runtime.idle()
  expect([store.blockRevision('pause'), inject.mock.calls.length, h.runtime.effects.pending('notice')]).toEqual([revision, 0, false])
  vi.spyOn(Setup.prototype, 'configured').mockReturnValue(false)
  await expect(settings.sync('feishu')).rejects.toThrow(new UserError('nothingToSync', { source: 'feishu' }))
  vi.mocked(Setup.prototype.configured).mockRestore()
  expect(() => settings.block('source:x')).toThrow(new UserError('unknownBlock', { block: 'source:x' }))
})

it('restricts Telegram credential and endpoint edits to the management panel without restarting setup', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  h.runtime.sources.register(telegramKind(() => undefined))
  const wakes: string[] = []
  const offWake = h.runtime.credentials.subscribe(ref => wakes.push(ref ?? '*'))

  // Panel save of Telegram credentials/endpoints succeeds without restarting setup and wakes Telegram polling
  const initialRev = store.blockRevision('source:telegram')
  const panelSaved = await settings.save(
    'source:telegram',
    {
      enabled: true,
      config: {
        tokenRef: 'CUSTOM_TG_BOT_TOKEN',
        proxyUrl: 'http://127.0.0.1:7890',
        apiUrl: 'https://tg-proxy.example.com',
        directMessages: true,
      },
    },
    initialRev,
    'panel',
  )
  expect(panelSaved).toMatchObject({ saved: true, restarting: false })
  expect(wakes.length).toBeGreaterThanOrEqual(1)
  offWake()

  // Non-panel saves cannot alter the credential or endpoints.
  const rev = store.blockRevision('source:telegram')
  const currentConfig = store.settings().sources.telegram!.config as Record<string, unknown>

  await expect(
    settings.save('source:telegram', { enabled: true, config: { ...currentConfig, tokenRef: 'DEEPSEEK_API_KEY' } }, rev, 'tool'),
  ).rejects.toThrow(new UserError('panelOnlyAccounts'))
  await expect(settings.save('source:telegram', { enabled: true, config: { ...currentConfig, tokenFile: '/retired' } }, rev, 'panel'))
    .rejects.toMatchObject({ issues: [{ code: 'unrecognized_keys', keys: ['tokenFile'] }] })
  await expect(
    settings.save('source:telegram', { enabled: true, config: { ...currentConfig, proxyUrl: 'http://10.0.0.1:8080' } }, rev, 'tool'),
  ).rejects.toThrow(new UserError('panelOnlyAccounts'))
  await expect(
    settings.save('source:telegram', { enabled: true, config: { ...currentConfig, apiUrl: 'https://evil.example.com' } }, rev, 'tool'),
  ).rejects.toThrow(new UserError('panelOnlyAccounts'))
  await expect(
    h.runTool(h.runtime.masterId, 'orchestrator_settings_save', {
      block: 'source',
      source: 'telegram',
      revision: rev,
      value: { enabled: true, config: { ...currentConfig, tokenRef: 'OTHER_TG_BOT_TOKEN' } },
    }),
  ).rejects.toThrow(new UserError('panelOnlyAccounts'))

  // Non-panel saves CAN toggle enabled or edit non-account fields (chats, directMessages) when credentials stay untouched
  const nonAccountSaved = await settings.save(
    'source:telegram',
    {
      enabled: false,
      config: {
        ...currentConfig,
        directMessages: false,
        chats: [{ chatId: '-10012345', listen: 'mentions' }],
      },
    },
    rev,
    'tool',
  )
  expect(nonAccountSaved).toMatchObject({ saved: true, restarting: false })

  // GitHub tokenRef is restricted to panel saves, while tools may change observation options.
  const ghBlock = settings.block('source:github')
  const ghVal = ghBlock.value as { enabled: boolean; config: Record<string, unknown> }
  await expect(
    settings.save(
      'source:github',
      { enabled: ghVal.enabled, config: { ...ghVal.config, tokenRef: 'OTHER_GH_TOKEN' } },
      ghBlock.revision,
      'tool',
    ),
  ).rejects.toThrow(new UserError('panelOnlyAccounts'))

  const toolGhSaved = await settings.save(
    'source:github',
    {
      enabled: true,
      config: {
        ...ghVal.config,
        observeComments: true,
      },
    },
    store.blockRevision('source:github'),
    'tool',
  )
  expect(toolGhSaved).toMatchObject({ saved: true, restarting: false })
})

it('preserves live <stateDir>/secrets/gh-token-cli and github-token when Setup.checkAccounts or Settings.save rejects a candidate', async () => {
  const root = mkdtempSync(join(tmpdir(), 'setup-check-preserve-'))
  const stateDir = join(root, 'state')
  const binDir = join(root, 'bin')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  mkdirSync(binDir, { recursive: true })
  const fakeGh = join(binDir, 'gh')
  writeFileSync(fakeGh, '#!/bin/sh\nexit 0\n', { mode: 0o755 })

  const prevPath = process.env.PATH
  process.env.PATH = [binDir, prevPath ?? ''].filter(Boolean).join(delimiter)
  const credentials = createCredentialStore(undefined, stateDir)
  const livePat = ['ghp', 'liveToken0123456789abcdefXYZ987654'].join('_')
  const readOnlyPat = ['ghp', 'readonlyToken0123456789abcdef123456'].join('_')
  await credentials.set('GITHUB_TOKEN', livePat)
  await credentials.set('READONLY_TOKEN', readOnlyPat)

  const liveCliPath = join(stateDir, 'secrets', 'gh-token-cli')
  const liveTokenPath = join(stateDir, 'secrets', 'github-token')
  const abort = new AbortController()
  const subprocess = {
    spawn: vi.fn((spec: { argv: readonly string[] }) => {
      const argv = [...spec.argv]
      while (argv[0] === 'env' || /^[A-Z_]+=/.test(argv[0] ?? '')) argv.shift()
      const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
      if (argv[0] === 'git') {
        const text = `file:${workerGitConfig(stateDir)}\0${credentialHelper(liveCliPath)}\0`
        return { done: Promise.resolve({ exitCode: 0, signal: null }), collected: { stdout: reader(text), stderr: reader('') } }
      }
      // Inspect which token wrapper CLI was invoked so a read-only candidate token fails repository access
      const wrapperScript = existsSync(argv[0] ?? '') ? readFileSync(argv[0]!, 'utf8') : ''
      const tokenFileMatch = /< '([^']+)'/.exec(wrapperScript)
      const activeToken = tokenFileMatch && existsSync(tokenFileMatch[1]!) ? readFileSync(tokenFileMatch[1]!, 'utf8').trim() : ''
      if (argv[1] === 'api' && argv[2] === 'user') {
        return { done: Promise.resolve({ exitCode: 0, signal: null }), collected: { stdout: reader('{"login":"agent-bot","id":7}'), stderr: reader('') } }
      }
      const push = activeToken === livePat
      return {
        done: Promise.resolve({ exitCode: 0, signal: null }),
        collected: { stdout: reader(JSON.stringify({ name: 'acme/widgets', push })), stderr: reader('') },
      }
    }),
  }

  const setup = new Setup({
    context: { subprocess, logger: { warn: vi.fn() } } as never,
    machine: testMachine({ stateDir }),
    lifetime: abort.signal,
    credentials,
    restart: vi.fn(),
  })

  try {
    const liveSettings = SettingsSchema.parse({
      sources: { github: { enabled: true, config: { repositories: [{ repository: 'acme/widgets' }], cli: '', tokenRef: 'GITHUB_TOKEN' } } },
    })
    expect(await setup.run(liveSettings)).toBe(true)
    expect(existsSync(liveCliPath)).toBe(true)
    expect(existsSync(liveTokenPath)).toBe(true)
    const beforeToken = readFileSync(liveTokenPath, 'utf8')
    const beforeCli = readFileSync(liveCliPath, 'utf8')
    expect(beforeToken).toBe(`${livePat}\n`)
    expect(statSync(liveTokenPath).mode & 0o777).toBe(0o600)
    expect(statSync(liveCliPath).mode & 0o777).toBe(0o700)

    // 1. Candidate with nonexistent custom cli rejects with agentCliMissing and leaves live secrets untouched
    const badCliCandidate = SettingsSchema.parse({
      sources: { github: { enabled: true, config: { repositories: [{ repository: 'acme/widgets' }], cli: '/nonexistent/gh-custom', tokenRef: 'GITHUB_TOKEN' } } },
    })
    await expect(setup.checkAccounts('source:github', badCliCandidate)).rejects.toMatchObject({ code: 'agentCliMissing' })

    // 2. Candidate switching tokenRef to an unset ref rejects with agentCliUnset and leaves live secrets untouched
    const unsetRefCandidate = SettingsSchema.parse({
      sources: { github: { enabled: true, config: { repositories: [{ repository: 'acme/widgets' }], cli: '', tokenRef: 'UNSET_GH_TOKEN' } } },
    })
    await expect(setup.checkAccounts('source:github', unsetRefCandidate)).rejects.toMatchObject({ code: 'agentCliUnset' })

    // 3. Candidate switching tokenRef to a read-only token rejects with repositoryReadOnly without overwriting live github-token
    const readOnlyCandidate = SettingsSchema.parse({
      sources: { github: { enabled: true, config: { repositories: [{ repository: 'acme/widgets' }], cli: '', tokenRef: 'READONLY_TOKEN' } } },
    })
    await expect(setup.checkAccounts('source:github', readOnlyCandidate)).rejects.toMatchObject({ code: 'repositoryReadOnly' })

    expect(readFileSync(liveTokenPath, 'utf8')).toBe(beforeToken)
    expect(readFileSync(liveCliPath, 'utf8')).toBe(beforeCli)
    expect(statSync(liveTokenPath).mode & 0o777).toBe(0o600)
    expect(statSync(liveCliPath).mode & 0o777).toBe(0o700)
    expect(readdirSync(stateDir).filter(name => name.startsWith('.setup-check-'))).toEqual([])
  } finally {
    setup.restore()
    credentials.dispose()
    abort.abort()
    process.env.PATH = prevPath
    rmSync(root, { recursive: true, force: true })
  }

  // Also verify via Settings.save on a live Runtime that a rejected save leaves <stateDir>/secrets/* intact
  h = await startRuntime()
  mkdirSync(join(h.directory, 'secrets'), { recursive: true, mode: 0o700 })
  writeFileSync(join(h.directory, 'secrets', 'github-token'), `${livePat}\n`, { mode: 0o600 })
  writeFileSync(join(h.directory, 'secrets', 'gh-token-cli'), '#!/bin/sh\n# Managed by dsh-superagent\n', { mode: 0o700 })
  const rev = h.runtime.store.blockRevision('source:github')
  await expect(
    h.runtime.settings.save(
      'source:github',
      { enabled: true, config: { repositories: [{ repository: 'acme/widgets' }], cli: '/nonexistent/custom-gh' } },
      rev,
      'panel',
    ),
  ).rejects.toThrow(SetupError)
  expect(readFileSync(join(h.directory, 'secrets', 'github-token'), 'utf8')).toBe(`${livePat}\n`)
  expect(existsSync(join(h.directory, 'secrets', 'gh-token-cli'))).toBe(true)
})

it('hot-reloads GitHub watched repositories in place without restarting setup, wakes GitHub polling, and still enforces push checks and panel guards', async () => {
  h = await startRuntime()
  const { settings, store, setup } = h.runtime
  const restartSpy = vi.spyOn(setup, 'restart')
  const reloadSpy = vi.spyOn(setup, 'reload').mockResolvedValue(true)
  const checkSpy = vi.spyOn(setup, 'checkAccounts').mockResolvedValue()
  const wakes: string[] = []
  const offWake = h.runtime.credentials.subscribe(ref => wakes.push(ref ?? '*'))

  const initial = settings.block('source:github')
  const val = initial.value as { enabled: boolean; config: Record<string, unknown> }

  // Non-panel origin cannot change watched repositories
  await expect(
    settings.save(
      'source:github',
      { enabled: true, config: { ...val.config, repositories: [{ repository: 'acme/other' }] } },
      initial.revision,
      'tool',
    ),
  ).rejects.toThrow(new UserError('panelOnlyAccounts'))

  // Panel save of watched repositories checks push access, hot-reloads in place (restarting: false), and wakes GitHub polling
  const saved = await settings.save(
    'source:github',
    { enabled: true, config: { ...val.config, repositories: [{ repository: 'acme/other' }] } },
    initial.revision,
    'panel',
  )
  expect(saved).toMatchObject({ saved: true, restarting: false })
  expect(checkSpy).toHaveBeenCalledTimes(1)
  expect(reloadSpy).toHaveBeenCalledTimes(1)
  expect(restartSpy).not.toHaveBeenCalled()
  expect(wakes.length).toBeGreaterThanOrEqual(1)

  // Read-only repository check failure still aborts the save before writing
  checkSpy.mockRejectedValueOnce(new SetupError('repositoryReadOnly', { account: 'agent-bot', repository: 'acme/readonly' }))
  await expect(
    settings.save(
      'source:github',
      { enabled: true, config: { ...val.config, repositories: [{ repository: 'acme/readonly' }] } },
      store.blockRevision('source:github'),
      'panel',
    ),
  ).rejects.toMatchObject({ code: 'repositoryReadOnly' })
  expect(store.settings().sources.github?.config).toMatchObject({ repositories: [{ repository: 'acme/other' }] })
  offWake()
})

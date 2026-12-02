import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createVmHost, modelRouteName, VmHostSchema } from '../src/app/vm-host.ts'
import { EnvironmentSchema } from '../src/policy.ts'
import { DaemonWorkers, JobTracker } from '../src/executor/daemon-workers.ts'

const directories: string[] = []
afterEach(() => {
  vi.unstubAllGlobals()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'vm-hot-sync-'))
  directories.push(dir)
  const tokenFile = join(dir, 'admin')
  writeFileSync(tokenFile, 'test-admin')
  writeFileSync(join(dir, 'cordis.patch.yml'), '[]\n')
  const cfg = VmHostSchema.parse({ truebot: { url: 'http://127.0.0.1:3200', tokenFile }, gateway: 'http://172.30.0.1:3427',
    runtimeRoot: dir, secrets: dir, superagent: dir, catalog: dir, repos: dir, defaultModel: { provider: 'openai', model: 'first' } })
  const providers = {
    openai: { api: 'openai-completions', baseURL: 'https://one.example/v1/', apiKeyEnv: 'OPENAI_KEY', models: [{ id: 'first' }, { id: 'next' }] },
    anthropic: { api: 'anthropic-messages', baseURL: 'https://two.example/api', models: [{ id: 'claude' }] },
  }
  const state = { key: `${'test'}-model`, github: `${'ghp'}_rotation-test`, running: 0, stopped: new Set<string>(), protected: new Set<string>(),
    executorModel: { provider: 'openai', model: 'next' }, restartCount: 0 }
  const routes: Record<string, unknown> = { 'model-shared': { upstream: 'https://shared.example' } }
  let group = { rules: ['model-shared'], description: 'Shared model routes' }
  const names = new Set<string>()
  const writes: { path: string; body: unknown }[] = []
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    const path = url.pathname
    if (path === '/v1/policy') return Response.json({ routes, groups: { models: { ...group, builtin: false, overridden: false } } })
    if (path === '/v1/secrets') return Response.json([...names].map(name => ({ name })))
    if (init.method === 'GET' && path.startsWith('/v1/boxes/')) return Response.json({ state: state.stopped.has(path.split('/').at(-1)!) ? 'exited' : 'running' })
    const body = JSON.parse(String(init.body))
    if (path.endsWith('/exec')) {
      if (path === '/v1/boxes/broken/exec') throw new Error(state.key)
      let stdout: string
      const script = String(body.cmd[2])
      if (script.startsWith('for p in ')) { state.restartCount++; stdout = 'dsh ended' }
      else stdout = execFileSync('sh', ['-c', script
        .replace('/usr/bin/node', process.execPath)
        .replace('/home/ubuntu/.dsh/profiles/acp/cordis.patch.yml', join(dir, 'cordis.patch.yml'))
        .replace('/home/ubuntu/.superagent/bundle/lib/web-search.js', join(dir, 'web-search.js'))], { encoding: 'utf8' })
      return Response.json({ stdout, exitCode: 0 })
    }
    if (path.startsWith('/v1/llm-gateway/upstreams/')) return Response.json({}, { status: 404 })
    writes.push({ path, body })
    if (path.endsWith('/repo')) return Response.json({ error: 'route unavailable' }, { status: 404 })
    const name = path.split('/').at(-1)!
    if (path.startsWith('/v1/secrets/')) names.add(name)
    else if (path.startsWith('/v1/rules/routes/')) routes[name] = body
    else if (path === '/v1/rules/groups/models') {
      const extra = Object.keys(body as Record<string, unknown>).filter(key => key !== 'rules' && key !== 'description')
      if (extra.length) return Response.json({ error: `unknown field "${extra[0]}"` }, { status: 400 })
      group = body
    }
    else throw new Error(`Unexpected request ${path}`)
    return Response.json({})
  })
  vi.stubGlobal('fetch', fetch)
  const envs: ReturnType<typeof EnvironmentSchema.parse>[] = []
  function vm(id: string, repository?: string) {
    envs.push(EnvironmentSchema.parse({ id, transport: { kind: 'truebot', box: id }, dsh: { port: 3082, tokenFile },
      repo: { path: '/repo.git', branch: 'main' }, ...(repository ? { github: { repository } } : {}), root: '/work', prepare: '', match: { tag: id } }))
  }
  const log = vi.fn()
  const resolveProviderSecret = vi.fn(async (_id: string, _provider: Record<string, unknown>): Promise<string | undefined> => state.key)
  const host = createVmHost({ config: () => cfg, environments: () => envs, saveEnvironments: async () => {},
    status: async () => ({ memory: null, rssBytes: 0 }), down: () => undefined,
    load: () => envs.map(({ id }) => ({ id, running: state.running, maxWorkers: 1 })), blockers: () => undefined, follow: () => {},
    truebot: () => ({ isProtected: id => state.protected.has(id), request: async () => { throw new Error('expected admin requests') } }),
    providers: () => ({ providers, default: { provider: 'anthropic', model: 'claude' } }), executorModel: () => state.executorModel,
    resolveProviderSecret, resolveGithubToken: async () => state.github, log })
  return { host, vm, state, providers, names, writes, fetch, log, dir, resolveProviderSecret }
}

it('removes forgotten daemon mappings from disk without touching another VM', () => {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-forget-'))
  directories.push(dir)
  const file = join(dir, 'daemon-sessions.json')
  const other = { acp: 'b', cwd: '/work', ticketId: 'two', role: 'worker' }
  writeFileSync(file, JSON.stringify({ 'eph-one/worker-one': { ...other, acp: 'a' }, 'eph-one-more/worker-two': other }))
  const workers = new DaemonWorkers({ stateDir: dir } as never)
  workers.forget('eph-one')
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ 'eph-one-more/worker-two': other })
})
it('uses bounded compatible route names and adds provider routes without dropping shared rules', async () => {
  const t = fixture()
  expect(modelRouteName('demo-provider')).toBe('model-demo-provider')
  const long = 'X'.repeat(70)
  expect(modelRouteName(long)).toMatch(/^[a-z0-9][a-z0-9-]{0,30}$/)
  expect(modelRouteName(long)).not.toBe(modelRouteName(`${long}2`))
  const result = await t.host.syncRuntimeConfig()
  expect(result.routesUpdated).toEqual(['model-openai', 'model-anthropic'])
  expect(result.secretsUpdated).toEqual(['github-token', 'github-basic', 'model-openai', 'model-anthropic'])
  expect(t.resolveProviderSecret).toHaveBeenCalledWith('openai', expect.objectContaining({ apiKeyEnv: 'OPENAI_KEY' }))
  expect(t.fetch).toHaveBeenCalledWith(expect.objectContaining({ pathname: '/v1/llm-gateway/upstreams/model-anthropic' }),
    expect.objectContaining({ method: 'PUT', body: JSON.stringify({ pathPrefix: '/api', models: ['claude'], defaultModel: 'claude' }) }))
  expect(t.writes.slice(3)).toEqual([
    { path: '/v1/rules/routes/model-openai', body: { upstream: 'https://one.example', header: 'authorization', prefix: 'Bearer ', secret: 'model-openai' } },
    { path: '/v1/secrets/model-anthropic', body: { value: t.state.key } },
    { path: '/v1/rules/routes/model-anthropic', body: { upstream: 'https://two.example', header: 'x-api-key', secret: 'model-anthropic' } },
    { path: '/v1/rules/groups/models', body: { rules: ['model-shared', 'model-openai', 'model-anthropic'], description: 'Shared model routes' } },
  ])
  expect(JSON.stringify(result)).not.toContain(t.state.key)
  expect(JSON.stringify(result)).not.toContain(t.state.github)
})

it('syncs GitHub mappings for selected VMs and tolerates older control planes', async () => {
  const t = fixture()
  t.vm('acp', 'acme/widgets')
  t.vm('other', 'acme/other')
  t.vm('protected', 'acme/private')
  t.state.protected.add('protected')
  const result = await t.host.syncRuntimeConfig({ vmIds: ['acp', 'protected'] })
  expect(t.writes.filter(write => write.path.endsWith('/repo'))).toEqual([
    { path: '/v1/boxes/acp/repo', body: { repo: 'acme/widgets' } },
  ])
  expect(result.vms).toEqual([{ id: 'acp', status: 'updated' }, { id: 'protected', status: 'skipped', detail: 'protected' }])
  expect(t.log).not.toHaveBeenCalledWith(expect.stringContaining('repository mapping sync failed'))
})

it('keeps existing keys and skips providers that have no key available', async () => {
  const t = fixture()
  t.state.key = ''
  t.names.add('model-openai')
  const result = await t.host.syncRuntimeConfig()
  expect(result.skippedProviders).toEqual(['anthropic'])
  expect(result.routesUpdated).toEqual(['model-openai'])
})

it('updates the ACP profile on model changes and writes only secrets on credential rotation', async () => {
  const t = fixture()
  t.vm('acp')
  const file = join(t.dir, 'cordis.patch.yml')
  expect((await t.host.syncRuntimeConfig()).vms).toEqual([{ id: 'acp', status: 'updated' }])
  t.providers.openai.baseURL = 'https://changed.example/v2'
  t.providers.openai.models.push({ id: 'added' })
  t.state.executorModel = { provider: 'openai', model: 'added' }
  expect((await t.host.syncRuntimeConfig()).vms).toEqual([{ id: 'acp', status: 'updated' }])
  expect(JSON.parse(readFileSync(file, 'utf8'))).toContainEqual({ id: 'agent-default-model', config: t.state.executorModel })
  const inode = statSync(file).ino
  t.writes.length = 0
  t.state.key += '-rotated'
  t.state.github += '-rotated'
  expect((await t.host.syncRuntimeConfig()).vms).toEqual([{ id: 'acp', status: 'unchanged' }])
  expect(t.writes.map(({ path }) => path)).toEqual(['/v1/secrets/github-token', '/v1/secrets/github-basic', '/v1/secrets/model-openai', '/v1/secrets/model-anthropic'])
  expect(statSync(file).ino).toBe(inode)
  t.writes.length = 0
  expect((await t.host.syncRuntimeConfig()).vms).toEqual([{ id: 'acp', status: 'unchanged' }])
  expect(t.writes).toEqual([])
})

it('atomically patches the Minimal profile, defers a busy reload and reloads once idle', async () => {
  const t = fixture()
  t.vm('minimal')
  const file = join(t.dir, 'cordis.patch.yml')
  const head = '# Profile\n\n# Keep this note\n'
  const workerEnv = { id: 'dsh-superagent-vm-env', name: 'dsh-superagent/vm-env' }
  const webSearch = { id: 'dsh-superagent-web-search', name: 'dsh-superagent/web-search' }
  const other = [{ id: 'otel', disabled: true }, { id: 'llm-deepseek', disabled: true }]
  writeFileSync(file, head + JSON.stringify([...other, { insert: [workerEnv] }, { id: 'acp', config: { keep: true } },
    { id: 'web-search-deepseek', disabled: false }, { id: 'web', config: { searchProvider: 'deepseek', keep: true } }]))
  // The hub can receive model edits before this VM gets the new bundle.
  t.state.running = 1
  await t.host.syncRuntimeConfig()
  const legacy = JSON.parse(readFileSync(file, 'utf8').slice(head.length))
  expect(legacy).toContainEqual({ insert: [workerEnv] })
  expect(legacy).toContainEqual({ id: 'web-search-deepseek', disabled: false })
  writeFileSync(join(t.dir, 'web-search.js'), '')
  const oldInode = statSync(file).ino
  expect((await t.host.syncRuntimeConfig()).vms).toEqual([{ id: 'minimal', status: 'deferred', detail: 'deferred until idle' }])
  const text = readFileSync(file, 'utf8')
  expect(text.startsWith(head)).toBe(true)
  expect(JSON.parse(text.slice(head.length))).toEqual([...other,
    { insert: [workerEnv, webSearch] },
    { id: 'acp', config: { keep: true, ...t.state.executorModel } },
    { id: 'web-search-deepseek', disabled: true },
    { id: 'web', config: { searchProvider: 'model-route', fetchProvider: 'http', keep: true } },
    { id: 'agent-default-model', config: t.state.executorModel },
    { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: expect.objectContaining({ openai: expect.objectContaining({ apiKeyEnv: 'LLM_KEY' }) }) } },
    { id: 'sandbox-policy', config: { mode: 'danger-full-access' } },
    { id: 'approval', config: { policy: 'never' } },
    { id: 'web-deepseek-api', disabled: true },
  ])
  expect(statSync(file).ino).not.toBe(oldInode)
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(await t.host.flushDeferredReload('minimal')).toBe(false)
  expect(t.state.restartCount).toBe(0)
  t.state.running = 0
  expect(await t.host.flushDeferredReload('minimal')).toBe(true)
  expect(await t.host.flushDeferredReload('minimal')).toBe(false)
  const inode = statSync(file).ino
  expect((await t.host.syncRuntimeConfig()).vms).toEqual([{ id: 'minimal', status: 'unchanged' }])
  expect(statSync(file).ino).toBe(inode)
  t.state.executorModel = { provider: 'openai', model: 'first' }
  expect((await t.host.syncRuntimeConfig()).vms).toEqual([{ id: 'minimal', status: 'updated' }])
  expect(t.state.restartCount).toBe(2)
})

it('skips protected and offline VMs and isolates a failure without logging its payload', async () => {
  const t = fixture()
  for (const id of ['protected', 'offline', 'broken', 'healthy']) t.vm(id)
  t.state.protected.add('protected')
  t.state.stopped.add('offline')
  const result = await t.host.syncRuntimeConfig()
  expect(result.vms.map(({ id, status }) => [id, status])).toEqual([
    ['protected', 'skipped'], ['offline', 'skipped'], ['broken', 'failed'], ['healthy', 'updated'],
  ])
  expect(t.fetch.mock.calls.map(([url]) => url.pathname)).not.toContain('/v1/boxes/protected')
  expect(JSON.stringify([result, t.log.mock.calls])).not.toContain(t.state.key)
})

it('coalesces queued scopes while one sync is in progress', async () => {
  const t = fixture()
  for (const id of ['first', 'second', 'third']) t.vm(id)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<string>()
  t.resolveProviderSecret.mockImplementationOnce(() => { entered.resolve(); return release.promise })
  const first = t.host.syncRuntimeConfig({ vmIds: ['first'] })
  await entered.promise
  const second = t.host.syncRuntimeConfig({ vmIds: ['second'] })
  expect(t.host.syncRuntimeConfig({ vmIds: ['third'] })).toBe(second)
  expect(t.fetch.mock.calls.filter(([url]) => url.pathname === '/v1/secrets')).toHaveLength(1)
  release.resolve(t.state.key)
  expect((await first).vms.map(item => item.id)).toEqual(['first'])
  expect((await second).vms.map(item => item.id)).toEqual(['second', 'third'])
})

it('fences new ACP requests until the daemon confirms the idle child exited, skips boxRestarted on planned reload, and resumes queued prompt turns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vm-reload-fence-'))
  directories.push(dir)
  const restarted = vi.fn()
  const idle = vi.fn()
  const env = EnvironmentSchema.parse({ id: 'minimal', transport: { kind: 'truebot', box: 'minimal' },
    dsh: { port: 3082, tokenFile: join(dir, 'token') },
    repo: { path: '/repo.git', branch: 'main' }, root: '/work', prepare: '', match: { tag: 'minimal' } })
  const ticket = { id: 'tk-1', title: 'Test', createdAt: '', updatedAt: '', origin: { triggerId: 'tr', triggerIds: ['tr'] },
    mandate: { strength: 'explicit', basis: { via: 'addressed', source: 'local', scope: {} } }, channels: [], inputs: [], undelivered: [],
    execution: { name: 'fix', directory: '/work/fix', environment: 'minimal', assignment: '' },
    assignments: [{ id: 'a1', state: 'running', createdAt: '', startedAt: '', report: { state: 'waiting', summary: 'paused', at: '' } }] }
  const workers = new DaemonWorkers({ stateDir: dir, lifetime: new AbortController().signal, log: () => {},
    restarted, idle, ticket: (id: string) => id === ticket.id ? ticket as never : undefined,
    environments: () => [env], tools: () => [], system: () => '' } as never)
  const written: { id: string; method: string; params?: Record<string, unknown> }[] = []
  const link = { env, turns: new Map(), pending: new Map(), queues: new Map(), cancelGeneration: new Map(),
    staleJobs: new Set(), jobs: new JobTracker(), nativeTelemetry: new Set(), loaded: new Set(['acp-1']),
    activePeers: new Set(), cancelledTeams: new Set(), teamWaiters: new Map(), policyPending: new Map(),
    activating: 0, boot: 'b1', starts: 1,
    stream: { stream: { write: (frame: string) => { written.push(JSON.parse(frame)) } } } }
  const daemonLink = link as Parameters<DaemonWorkers['rpc']>[0]
  workers['links'].set('minimal', daemonLink)
  workers['map']['minimal/worker-tk-1'] = { acp: 'acp-1', cwd: '/work/fix', ticketId: 'tk-1', role: 'worker' }

  // Busy turn prevents reload
  link.turns.set('acp-1', {})
  const restart = vi.fn(async () => true)
  expect(await workers.reloadWhenIdle('minimal', restart)).toBe(false)
  expect(restart).not.toHaveBeenCalled()
  link.turns.clear()

  // Planned idle reload fences a real prompt(), does NOT call host.restarted on child-exit, and automatically resumes before prompt
  const reloaded = workers.reloadWhenIdle('minimal', restart)
  const prompted = workers.prompt(env, 'worker-tk-1', 'req-1', 'continue work', 'queue')
  await Promise.resolve()
  expect(restart).toHaveBeenCalledOnce()
  expect(written).toEqual([])
  workers['receive'](daemonLink, { daemon: 'child-exit' })
  expect(await reloaded).toBe(true)
  expect(restarted).not.toHaveBeenCalled()
  expect(link.loaded.size).toBe(0)

  // After reload completes, session/resume runs first, then session/prompt
  await vi.waitFor(() => expect(written.map(item => item.method)).toEqual(['session/resume']))
  workers['receive'](daemonLink, { id: written[0]!.id, result: { resumed: true } })
  await prompted
  // While the turn is activating / running, reloadWhenIdle refuses
  expect(await workers.reloadWhenIdle('minimal', restart)).toBe(false)
  await vi.waitFor(() => expect(written.map(item => item.method)).toEqual(['session/resume', 'session/prompt']))
  workers['receive'](daemonLink, { id: written[1]!.id, result: { stopReason: 'end_turn' } })
  await vi.waitFor(() => expect(idle).toHaveBeenCalledWith('tk-1', '', 0, undefined))

  // Unplanned child-exit outside reload still triggers host.restarted
  workers['receive'](daemonLink, { daemon: 'child-exit' })
  expect(restarted).toHaveBeenCalledOnce()
})

it('supports built-in catalog providers, isolates single-provider failures, and clears secret fingerprints', async () => {
  const t = fixture()
  const catalog = {
    anthropic: { defaultBaseURL: 'https://api.anthropic.com', nativeAuthEnv: ['ANTHROPIC_API_KEY'], builtIn: true },
    broken: { defaultBaseURL: 'https://broken.example', builtIn: false },
  }
  const hostProviders: Record<string, any> = {
    anthropic: {},
    broken: { baseURL: 'https://broken.example', models: [{ id: 'bad' }] },
  }
  let anthropicSecret: string | undefined = `${'sk'}-ant-v1`
  const host = createVmHost({
    config: () => VmHostSchema.parse({ truebot: { url: 'http://127.0.0.1:3200', tokenFile: join(t.dir, 'admin') }, gateway: 'http://172.30.0.1:3427',
      runtimeRoot: t.dir, secrets: t.dir, superagent: t.dir, catalog: t.dir, repos: t.dir }),
    environments: () => [EnvironmentSchema.parse({ id: 'acp', transport: { kind: 'truebot', box: 'acp' },
      dsh: { port: 3082, tokenFile: join(t.dir, 'admin') }, repo: { path: '/repo.git', branch: 'main' }, root: '/work', prepare: '', match: { tag: 'acp' } })],
    saveEnvironments: async () => {},
    status: async () => ({ memory: null, rssBytes: 0 }),
    down: () => undefined,
    load: () => [{ id: 'acp', running: 0, maxWorkers: 1 }],
    blockers: () => undefined,
    follow: () => {},
    providers: () => ({ providers: hostProviders, catalog, default: { provider: 'anthropic', model: 'claude-sonnet-4-5' } }),
    resolveProviderSecret: async id => {
      if (id === 'broken') throw new Error('resolver failed')
      return anthropicSecret
    },
    log: t.log,
  })
  const first = await host.syncRuntimeConfig()
  expect(first.skippedProviders).toEqual(['broken'])
  expect(first.routesUpdated).toEqual(['model-anthropic'])
  expect(t.writes.find(w => w.path === '/v1/rules/routes/model-anthropic')?.body).toEqual({
    upstream: 'https://api.anthropic.com', header: 'x-api-key', secret: 'model-anthropic',
  })
  expect(first.vms).toEqual([{ id: 'acp', status: 'updated' }])
  expect(JSON.parse(readFileSync(join(t.dir, 'cordis.patch.yml'), 'utf8'))).toContainEqual({ id: 'agent-default-model', config: { provider: 'anthropic', model: 'claude-sonnet-4-5' } })

  // Clearing secret removes fingerprint so restoring the original value re-pushes it even when names.has(route) is true
  anthropicSecret = undefined
  await host.syncRuntimeConfig()
  t.writes.length = 0
  anthropicSecret = `${'sk'}-ant-v1`
  const restored = await host.syncRuntimeConfig()
  expect(restored.secretsUpdated).toEqual(['model-anthropic'])
})

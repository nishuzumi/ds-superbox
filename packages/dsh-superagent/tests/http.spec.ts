import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { ownerRejection, registerHttp } from '../src/app/http.ts'
import { AgentRegistry } from '../src/app/agents.ts'
import { AgentMemoryStore } from '../src/app/memory.ts'
import { Store } from '../src/app/store.ts'
import { TemplateSessions } from '../src/app/template-sessions.ts'
import { UserError, type Trigger } from '../src/core/index.ts'
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import type { HttpHost } from '../src/app/http.ts'
import { GithubConfigSchema } from '../src/deployment.ts'
import { createCredentialStore } from '../src/infra/credentials.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'
import { sourcePollRunsKey, sourceRequestLogsKey, type SourcePollRun, type SourceRequestLog } from '../src/sources/host.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { xAccountKey, xNewsLiquidKey } from '../src/sources/x.ts'
import { startRuntime } from './fixtures/host.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
/** Mount management HTTP routes on a fake web server and return a request helper that includes default panel headers. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1', connection?: unknown) {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host, port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } },
    ...connection ? { get: (name: string) => name === 'connection' ? connection : undefined } : {} }
  registerHttp(ctx as never, {
    ready: Promise.resolve(),
    agents: { ticketRepository: () => 'default', listIdentities: () => [] },
    memory: { listJournal: () => [] },
    credentials: { resolve: async () => undefined },
    ...runtime,
  } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }).filter(([,
      value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

it('answers each kind of failure with its own status', async () => {
  const saves: unknown[] = []
  const call = serve({
    store: { tickets: { get: () => undefined }, blockRevision: () => 0 },
    sources: { instances: () => [{ id: 'github' }] },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
      if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
      if (args[1] === 'refused') throw new SetupError('agentCliUnset')
      if (args[1] === 'broken') throw new Error('disk full')
      return { saved: true, revision: 1, restarting: false }
    } },
  })
  expect(await call('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await call('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'maxWorkers' }] } })
  expect(await call('PUT', 'settings/source:github', { value: 'refused', revision: 0 })).toMatchObject({ status: 400, body: { setup: { code: 'agentCliUnset', place: 'github' } } })
  expect(await call('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({ status: 500, body: { error: 'disk full' } })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await call('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:feishu', { value: {}, revision: 0 })).toEqual({ status: 404, body: { error: 'Source not found' } })
  expect(saves).toHaveLength(4)
  expect(await call('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(await call('POST', 'executor/pause', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
})

it('decodes path parameters and parses each route\'s query', async () => {
  const seen: unknown[] = []
  const call = serve({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: (filter: unknown, offset: number, limit: number) => { seen.push({ filter, offset, limit }); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { seen.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`)).toMatchObject({ status: 200, body: { context_delivery: 'injected' } })
  // Invalid offsets default to 0, and limits above the route maximum are clamped.
  expect(await call('GET', 'decisions?kind=accept%2Creopen&limit=500&offset=x&window=24h')).toEqual({ status: 200, body: { items: [], next_offset: null } })
  expect(seen).toEqual(['feishu:oc_1:om/root', { filter: { kinds: ['accept', 'reopen'], since: expect.any(String) }, offset: 0, limit: 200 }])
})

it('answers only a same-origin request from the panel on the loopback address', async () => {
  const call = serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: () => true } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
  for (const headers of [{ 'x-orchestrator-request': undefined }, { host: 'evil.example:3082' }, { host: '127.0.0.1:9999' },
    { origin: 'http://evil.example' }, { host: 'localhost:3082', origin: 'http://127.0.0.1:3082' }]) {
    expect(await post(headers), JSON.stringify(headers)).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  expect(await post({ host: 'localhost:3082', origin: 'http://localhost:3082' })).toMatchObject({ status: 200 })
  // Off loopback the routes need DSH's Connection service, which authenticates every request.
  expect(() => serve({}, '172.30.0.11')).toThrow('Orchestrator management off loopback requires the DSH Connection service')
})

it('answers a prompt save that lost a race with 409, and a settings body over 128 KiB with 400', async () => {
  const saves: unknown[] = []
  const call = serve({
    machine: { promptMaxChars: { get: () => 100_000 } },
    store: { atomic: (work: () => unknown) => work(), blockRevision: () => 0 },
    prompts: { save: () => { throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving') } },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: { save: async (...args: unknown[]) => { saves.push(args); return { saved: true, revision: 1, restarting: false } } },
  })
  expect(await call('PUT', 'prompts', { config: {}, baseRevision: 2 }))
    .toEqual({ status: 409, body: { error: 'Prompt version changed to 3; compare the latest version before saving' } })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await call('PUT', 'settings/executor', { value, revision: 0 })).toEqual({ status: 400,
    body: { error: `Request exceeds ${128 * 1024} bytes` } })
  expect(saves).toEqual([])
})

/** A stand-in for DSH's Host Connection: the cookie names the Peer, as the browser and API cookies do. */
const connection = { admit: (req: { headers: Record<string, string | undefined> }) => req.headers.cookie === 'owner' ? { peer: { principal: { kind: 'owner' } } }
  : req.headers.cookie === 'manager' ? { peer: { principal: { kind: 'manager' } } } : { rejection: 401 } }

it('requires DSH owner authentication after the same-origin fence, also off loopback', async () => {
  const call = serve({ store: { settings: () => SettingsSchema.parse({}) } }, '172.30.0.11', connection)
  const state = (headers: Headers) => call('GET', 'nothing-here', undefined, headers).then(reply => reply.status)
  expect(await state({ cookie: undefined })).toBe(401)
  expect(await state({ cookie: 'manager' })).toBe(403)
  // An owner passes on to routing, which knows no such operation.
  expect(await state({ cookie: 'owner' })).toBe(404)
  // The same-origin fence still comes first: the owner's cookie does not help a request that is not from this page.
  expect(await state({ cookie: 'owner', 'x-orchestrator-request': undefined })).toBe(403)
  // With the Connection service the Host is its to fence (trusted hosts), so a DSH Web reached on a LAN address or a
  // forward serves the panel; a page of another origin is still refused, and so is one without the panel's marker.
  expect(await state({ cookie: 'owner', host: '203.0.113.128:3095', origin: 'http://203.0.113.128:3095' })).toBe(404)
  expect(await state({ cookie: 'owner', host: '203.0.113.128:3095', origin: 'http://evil.example' })).toBe(403)
  expect(await state({ cookie: 'owner', host: '203.0.113.128:3095', 'x-orchestrator-request': undefined })).toBe(403)
  expect(await state({ cookie: undefined, host: '203.0.113.128:3095' })).toBe(401)
  expect(ownerRejection(undefined, { headers: {} })).toBe(401)
})

it('serves source poll activity and the latest accepted and filtered arrivals separately', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'source-status-http-'))
  const store = new Store(join(dir, 'db'))
  try {
    const sources = new SourceRegistry(() => SettingsSchema.parse({ sources: { x: { enabled: true, config: {} } } }))
    const call = serve({ store, sources, health: {}, configured: () => false, links: () => () => ({}) }, '127.0.0.1', connection)
    const now = Date.now()
    const activity: SourcePollRun[] = [{
      id: 'run-2', at: new Date(now).toISOString(), durationMs: 50, provider: 'newsliquid', status: 'ok',
      fetched: 2, accepted: 1, excluded: { seen: 0, self: 0, blocked: 0, filtered: 1 },
      streams: [{ stream: 'queries', label: '#router', ok: true, fetched: 2 }],
    }, {
      id: 'run-1', at: new Date(now - 90_000).toISOString(), durationMs: 25, provider: 'newsliquid', status: 'error',
      fetched: 0, accepted: 0, excluded: { seen: 0, self: 0, blocked: 0, filtered: 0 }, streams: [], error: 'X poll failed',
    }]
    store.set(sourcePollRunsKey('x'), activity)
    const requests: SourceRequestLog[] = [{ id: 'request-1', at: activity[0]!.at, capability: 'search', provider: 'newsliquid',
      ok: true, transport: 'http', method: 'POST', target: '/open/twitter_search', statusCode: 200, durationMs: 25,
      request: { body: { query: '#router' } }, response: { success: true, count: 2 } }]
    store.set(sourceRequestLogsKey('x'), requests)
    const actor = { source: 'x', id: 'alice' }
    const accepted: Trigger = {
      id: 'x:accepted', source: 'x', at: new Date(now - 1000).toISOString(), threads: [{ source: 'x', id: '1' }],
      text: 'Router release', human: true, actor, url: 'https://x.com/alice/status/1', meta: { stream: 'queries', query: '#router' },
    }
    const withDisposition = (trigger: Trigger, filtered: boolean) => {
      store.triggers.save(trigger)
      store.triggers.saveDisposition(trigger.id, { at: trigger.at, fanout: [], ...(filtered ? { filtered: { code: 'not_a_member' } } : {}) })
    }
    withDisposition(accepted, false)
    withDisposition({ ...accepted, id: 'x:old', at: new Date(now - 25 * 3600_000).toISOString() }, false)
    for (let i = 0; i < 11; i++) {
      withDisposition({ ...accepted, id: `x:filtered-${i}`, at: new Date(now - i).toISOString(), text: 'Excluded' }, true)
    }
    const owner = { cookie: 'owner' }
    expect(await call('GET', 'sources', undefined, owner)).toMatchObject({ status: 200, body: expect.arrayContaining([expect.objectContaining({
      id: 'x', activity, requests, stats: { received: 12, filtered: 11, lastAt: activity[0]!.at }, recent: [{
        id: accepted.id, at: accepted.at, actor: { ...actor, name: { zh: 'alice', en: 'alice' } }, preview: accepted.text,
        url: accepted.url, stream: 'queries', query: '#router',
      }], filtered: Array.from({ length: 10 }, (_, i) => expect.objectContaining({ id: `x:filtered-${i}`, reason: { code: 'not_a_member' } })),
    })]) })
    for (let i = 0; i < 10; i++) {
      withDisposition({ ...accepted, id: `x:recent-${i}`, at: new Date(now - 100 - i).toISOString() }, false)
    }
    expect(await call('GET', 'sources', undefined, owner)).toMatchObject({ status: 200, body: expect.arrayContaining([
      expect.objectContaining({ id: 'x', recent: Array.from({ length: 10 }, (_, i) => expect.objectContaining({ id: `x:recent-${i}` })) }),
    ]) })
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('refreshes an old X keyword trigger against current mention settings before requeueing it', async () => {
  const h = await startRuntime()
  try {
    const { runtime } = h
    const { store } = runtime
    const settings = store.settings()
    store.saveSettings({ ...settings, sources: { ...settings.sources, x: { enabled: true, config: {
      mentions: true, mentionHandles: [{ handle: 'magpie_router', repository: 'org/router' }],
    } } } })
    const trigger: Trigger = {
      id: 'x:42', source: 'x', at: new Date().toISOString(), threads: [{ source: 'x', id: '42' }],
      text: 'Please help @MAGPIE_ROUTER.', human: true, actor: { source: 'x', id: 'alice' },
      meta: { stream: 'queries', query: 'magpie', defaultRepository: 'org/search' },
    }
    store.triggers.save(trigger)
    store.triggers.saveDisposition(trigger.id, { fanout: [], at: trigger.at, filtered: { code: 'not_a_member' } })
    // Holding state must return queued: false without mutating the stored trigger
    const holdSpy = vi.spyOn(runtime.engine, 'reevaluate').mockReturnValueOnce(false)
    expect(await h.api('POST', 'triggers/x%3A42/requeue'))
      .toEqual({ status: 200, body: { queued: false } })
    expect(store.triggers.get(trigger.id)?.addressed).toBeUndefined()
    holdSpy.mockRestore()

    const reevaluateSpy = vi.spyOn(runtime.engine, 'reevaluate')
    expect(await h.api('POST', 'triggers/x%3A42/requeue'))
      .toEqual({ status: 200, body: { queued: true } })
    expect(reevaluateSpy).toHaveBeenCalledWith(trigger.id)
    expect(store.triggers.get(trigger.id)).toMatchObject({ addressed: 'mention', meta: {
      stream: 'mentions', mentionHandle: 'magpie_router', query: 'magpie', defaultRepository: 'org/router',
    } })
    expect(store.triggers.disposition(trigger.id)?.requeued).toBe(true)
  } finally { await h.stop() }
})

it('requires an owner and the panel origin for speculative promotion and discard', async () => {
  const promote = vi.fn(() => ({ speculative: { state: 'promoted' } }))
  const discard = vi.fn(() => ({ speculative: { state: 'discarded' } }))
  const host = { store: { tickets: { get: () => ({ id: 'draft' }) } }, engine: { promote, discard } }
  const call = serve(host, '127.0.0.1', connection)
  for (const action of ['promote', 'discard']) {
    expect(await call('POST', `tickets/draft/${action}`, {}, { cookie: 'manager' })).toMatchObject({ status: 403 })
    expect(await call('POST', `tickets/draft/${action}`, {}, { cookie: 'owner', origin: 'https://other.example' })).toMatchObject({ status: 403 })
    expect(await serve(host)('POST', `tickets/draft/${action}`, {})).toMatchObject({ status: 401 })
  }
  expect(promote).not.toHaveBeenCalled()
  expect(discard).not.toHaveBeenCalled()
  expect(await call('POST', 'tickets/draft/promote', {}, { cookie: 'owner' })).toMatchObject({ status: 200, body: { promoted: true } })
  expect(await call('POST', 'tickets/draft/discard', { reason: 'Replaced' }, { cookie: 'owner' })).toMatchObject({ status: 200, body: { discarded: true } })
  expect(promote).toHaveBeenCalledWith('draft', 'owner')
  expect(discard).toHaveBeenCalledWith('draft', 'Replaced', 'owner')
})

it('requires owner access for reflection and observation deletion', async () => {
  const worker = 'worker:acme/widgets'
  const path = `agents/${encodeURIComponent(worker)}/memory`
  const reflect = vi.fn(async () => ({ applied: 2, consumed: 3 }))
  const removeObservation = vi.fn((_id: string, observationId: string) => {
    if (observationId !== 'o-existing') throw new UserError('unknownMemoryEntry', { entryId: observationId })
    return { removed: observationId }
  })
  const host = {
    agents: { getIdentity: (id: string) => {
      if (id === worker || id === 'orchestrator') return { id, kind: id === worker ? 'worker' : 'orchestrator' }
      if (id === 'role:audit') return { id, kind: 'role' }
      throw new UserError('unknownAgent', { agent: id })
    } },
    distiller: { reflect }, memory: { removeObservation },
  }
  const call = serve(host, '127.0.0.1', connection)
  for (const [method, route] of [['POST', `${path}/reflect`], ['DELETE', `${path}/observations/o-existing`]] as const) {
    expect(await serve(host)(method, route)).toMatchObject({ status: 401 })
    expect(await call(method, route, undefined, { cookie: 'manager' })).toMatchObject({ status: 403 })
    expect(await call(method, route, undefined, { cookie: 'owner', origin: 'https://other.example' })).toMatchObject({ status: 403 })
  }
  expect(reflect).not.toHaveBeenCalled()
  expect(removeObservation).not.toHaveBeenCalled()
  const owner = { cookie: 'owner' }
  expect(await call('POST', `${path}/reflect`, undefined, owner)).toEqual({ status: 200, body: { applied: 2, consumed: 3 } })
  expect(reflect).toHaveBeenCalledWith(worker, 'manual')
  expect(await call('POST', 'agents/role%3Aaudit/memory/reflect', undefined, owner)).toMatchObject({ status: 400 })
  expect(await call('POST', 'agents/unknown/memory/reflect', undefined, owner)).toMatchObject({ status: 404 })
  expect(await call('DELETE', `${path}/observations/o-existing`, undefined, owner)).toEqual({ status: 200, body: { removed: 'o-existing' } })
  expect(removeObservation).toHaveBeenCalledWith(worker, 'o-existing')
  expect(await call('DELETE', `${path}/observations/o-missing`, undefined, owner)).toMatchObject({ status: 404 })
})

it('routes encoded repository role IDs through management CRUD and memory operations', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scoped-role-http-'))
  const store = new Store(join(dir, 'db'))
  try {
    const memory = new AgentMemoryStore(dir, store.db)
    const agents = new AgentRegistry({ store, memory, repositories: () => ['Acme/Widgets'] })
    const call = serve({ store, memory, agents }, '127.0.0.1', connection)
    const owner = { cookie: 'owner' }
    const id = 'role:Acme/Widgets:frontend'
    const path = `agents/${encodeURIComponent(id)}`
    const role = { id: 'frontend', repo: 'acme/widgets', name: 'Widgets UI', duty: 'Maintain the storefront', write: true, persona: 'Follow local component conventions.' }
    for (const badRepo of ['../bad', './bad', 'acme/..', 'acme/.']) {
      expect(await call('POST', 'agents', { ...role, repo: badRepo }, owner)).toMatchObject({ status: 400 })
    }
    expect(await call('POST', 'agents', role, owner)).toMatchObject({ status: 200, body: { agent: { id, repo: 'Acme/Widgets' } } })
    expect(await call('PUT', path, { name: 'Storefront UI' }, owner)).toMatchObject({ status: 200, body: { agent: { id, name: 'Storefront UI' } } })
    const text = 'Use the storefront layout'
    const [record] = memory.applyEvolution(id, [{ action: 'add', text, reason: 'Review' }])
    expect(await call('GET', `${path}/memory`, undefined, owner)).toMatchObject({ status: 200, body: { agent: { id }, entries: [{ text }] } })
    const removed = await call('DELETE', `${path}/memory/entries/${record!.entryId}`, undefined, owner)
    expect(removed).toMatchObject({ status: 200, body: { journalId: expect.any(String) } })
    expect(await call('POST', `${path}/memory/undo`, { journalId: removed.body.journalId }, owner)).toMatchObject({ status: 200, body: { agentId: id } })
    expect(await call('DELETE', path, undefined, owner)).toMatchObject({ status: 200, body: { deleted: id, archived: expect.any(String) } })
    expect(await call('GET', `${path}/memory`, undefined, owner)).toMatchObject({ status: 404 })
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('persists repository Team toggles behind the same-origin Owner gate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'repo-team-http-'))
  const store = new Store(join(dir, 'db'))
  try {
    const memory = new AgentMemoryStore(dir, store.db)
    const registryHost = { store, memory, repositories: () => ['Acme/A'] }
    const host = { store, memory, agents: new AgentRegistry(registryHost) }
    const call = serve(host, '127.0.0.1', connection)
    const owner = { cookie: 'owner' }
    const route = `agents/${encodeURIComponent('worker:ACME/a')}/team`
    const toggle = { roleId: ' frontend ', enabled: false }
    expect(await call('GET', 'agents', undefined, owner)).toMatchObject({ status: 200, body: { repoDisabledRoles: {} } })
    expect(await serve(host)('PUT', route, toggle)).toMatchObject({ status: 401 })
    expect(await call('PUT', route, toggle, { cookie: 'manager' })).toMatchObject({ status: 403 })
    expect(await call('PUT', route, toggle, { ...owner, origin: 'https://other.example' })).toMatchObject({ status: 403 })
    for (const id of ['role:audit', 'worker:default', 'worker:acme/..', 'acme/a']) {
      expect(await call('PUT', `agents/${encodeURIComponent(id)}/team`, toggle, owner)).toMatchObject({ status: 400 })
    }
    expect(await call('PUT', route, { ...toggle, enabled: 'false' }, owner)).toMatchObject({ status: 400 })
    expect(await call('PUT', route, { ...toggle, extra: true }, owner)).toMatchObject({ status: 400 })
    expect(await call('PUT', route, { roleId: 'audit', enabled: false }, owner)).toMatchObject({ status: 400, body: { code: 'invalidRoleRoster', values: { repo: 'Acme/A' } } })
    expect(await call('PUT', route, toggle, owner)).toEqual({ status: 200, body: { repo: 'Acme/A', disabledRoles: ['frontend'] } })
    const reread = serve({ ...host, agents: new AgentRegistry(registryHost) }, '127.0.0.1', connection)
    expect(await reread('GET', 'agents', undefined, owner)).toMatchObject({ status: 200, body: { repoDisabledRoles: { 'Acme/A': ['frontend'] } } })
    expect(await reread('PUT', route, { ...toggle, enabled: true }, owner)).toEqual({ status: 200, body: { repo: 'Acme/A', disabledRoles: [] } })
    expect(await call('GET', 'agents', undefined, owner)).toMatchObject({ status: 200, body: { repoDisabledRoles: {} } })
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('requires owner and same-origin access for forced VM configuration sync', async () => {
  const result = { routesUpdated: ['model-test'], secretsUpdated: ['model-test'], skippedProviders: [], vms: [{ id: 'vm', status: 'unchanged' }] }
  const syncRuntimeConfig = vi.fn(async () => result)
  const call = serve({ vmHost: { syncRuntimeConfig } }, '127.0.0.1', connection)
  expect(await call('POST', 'vms/sync-config')).toMatchObject({ status: 401 })
  expect(await call('POST', 'vms/sync-config', undefined, { cookie: 'manager' })).toMatchObject({ status: 403 })
  expect(await call('POST', 'vms/sync-config', undefined, { cookie: 'owner', origin: 'https://other.example' })).toMatchObject({ status: 403 })
  expect(syncRuntimeConfig).not.toHaveBeenCalled()
  expect(await call('POST', 'vms/sync-config', undefined, { cookie: 'owner' })).toEqual({ status: 200, body: result })
  expect(syncRuntimeConfig).toHaveBeenCalledWith({ force: true, reason: 'manual' })
})

it('returns 404 for the removed VM dependency installation route and requires owner auth on VM/template write routes even without connection', async () => {
  const call = serve({}, '127.0.0.1', connection)
  expect(await call('POST', 'vms/vm/deps/install', { manager: 'npm' }, { cookie: 'owner' })).toMatchObject({ status: 404 })
  const loopbackNoConn = serve({})
  expect(await loopbackNoConn('POST', 'vms', { name: 'vm1', repo: 'r' })).toMatchObject({ status: 401 })
  expect(await loopbackNoConn('POST', 'vms/vm1/bind', { github: '' })).toMatchObject({ status: 401 })
  expect(await loopbackNoConn('POST', 'template-sessions', {})).toMatchObject({ status: 401 })
  expect(await loopbackNoConn('DELETE', 'template-sessions/s1')).toMatchObject({ status: 401 })
})

it('validates template builder quotas and persists the applied resources', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'template-quota-http-'))
  const store = new Store(join(dir, 'db'))
  try {
    const applied = { memoryMB: 2048, cpus: 1 }
    const createBuilder = vi.fn((_body: unknown) => ({ status: 201, body: { resources: applied } }))
    const release = () => () => {}
    const agent = { ctx: { systemPrompt: { section: release }, tools: { register: release, restrict: release, get: () => undefined } } }
    const deps = {
      context: {
        on: release,
        workspaceRegistry: { create: async () => ({ id: 'ws-builder' }) },
        sessionController: { create: async () => {}, resolveAgent: async () => ({ agent }), rename: async () => {} },
      } as never,
      store,
      stateDir: dir,
      configured: () => true,
      preferredModel: () => undefined,
      adminTruebot: async (_method: string, path: string, body?: unknown) => {
        if (path === '/v1/policy') return { status: 200, body: { limits: { memoryMB: 4096, cpus: 2 } } }
        if (path === '/v1/template-builders') return createBuilder(body)
        return { status: 404, body: {} }
      },
      log: () => {},
    }
    const call = serve({ templateSessions: new TemplateSessions(deps) }, '127.0.0.1', connection)
    const post = (body: unknown) => call('POST', 'template-sessions', body, { cookie: 'owner' })

    for (const [field, value] of [['memoryMB', 255], ['memoryMB', 256.5], ['memoryMB', 65_537], ['cpus', 0.49], ['cpus', 65]] as const) {
      expect(await post({ [field]: value })).toMatchObject({ status: 400, body: { issues: [{ path: field }] } })
    }
    expect(await post({ memoryMB: 4097 })).toMatchObject({ status: 400, body: { error: expect.stringContaining('4096') } })
    expect(await post({ cpus: 2.5 })).toMatchObject({ status: 400, body: { error: expect.stringContaining('between 0.5 and 2') } })
    expect(createBuilder).not.toHaveBeenCalled()

    const requested = { memoryMB: 3072, cpus: 1.5 }
    const response = await post(requested)
    expect(response).toMatchObject({ status: 200, body: { session: applied } })
    const session = response.body.session as { id: string; box: string }
    expect(createBuilder).toHaveBeenCalledExactlyOnceWith({ name: session.box, baseImage: 'sa-repo:0', ...requested })
    expect(new TemplateSessions(deps).get(session.id)).toMatchObject(applied)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('manages X credentials through owner-only same-origin routes and keeps the account limit in state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'http-x-'))
  const store = new Store(join(dir, 'test.sqlite'))
  const cli = join(dir, 'twitter')
  const modeFile = join(dir, 'verified.json')
  const saved = new Map<string, string>()
  const native = {
    resolve: async (ref: string) => saved.get(ref),
    describe: async (ref: string) => ({ configured: saved.has(ref), source: 'file', writable: true }),
    set: vi.fn(async (ref: string, value: string) => {
      if (value === 'test-write-failure') throw new Error(value)
      saved.set(ref, value)
    }),
    unset: async (ref: string) => { saved.delete(ref) },
  }
  const credentials = createCredentialStore({ get: (name: string) => name === 'credentials' ? native : undefined }, dir)
  const wakes = vi.fn()
  credentials.subscribe(wakes)
  const auth = 'test-session-cookie', csrf = 'test-csrf-cookie', invalid = 'test-x-rejection'
  const owner = { cookie: 'owner' }
  const fetchMock = vi.fn()
  try {
    vi.stubGlobal('fetch', fetchMock)
    writeFileSync(modeFile, JSON.stringify({ verified: true }))
    writeFileSync(cli, `#!${process.execPath}
const fs = require('node:fs')
if (process.argv.slice(2).join(' ') !== 'whoami --json') process.exit(1)
if (process.env.TWITTER_AUTH_TOKEN === ${JSON.stringify(invalid)}) {
  console.log(JSON.stringify({ ok: false, schema_version: '1', error: { code: 'not_authenticated', message: process.env.TWITTER_AUTH_TOKEN + ' ' + process.env.TWITTER_CT0 } }))
  process.exit(1)
}
const { verified } = JSON.parse(fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8'))
console.log(JSON.stringify({ ok: true, schema_version: '1', data: { user: { id: '123', username: 'TestAccount', screenName: 'TestAccount', verified } } }))
`, { mode: 0o700 })
    store.saveSettings({ sources: { x: { enabled: false, config: { cli, authTokenRef: 'TEST_AUTH', ct0Ref: 'TEST_CSRF' } } } })
    const limit = { get: () => 1 }
    const host = { store, credentials, configured: () => false, sources: {}, executor: { activeCount: () => 0, environmentLoad: () => [] },
      machine: { stateDir: dir, promptMaxChars: limit, admissionContextMaxPages: limit, admissionContextTimeoutMs: limit } }
    const request = serve(host, '127.0.0.1', connection)
    const endpoint = 'credentials/x'
    for (const [method, path] of [['GET', endpoint], ['PUT', endpoint], ['DELETE', endpoint], ['POST', `${endpoint}/verify`]] as const) {
      expect((await request(method, path)).status).toBe(401)
      expect((await request(method, path, undefined, { cookie: 'manager' })).status).toBe(403)
      expect((await request(method, path, undefined, { ...owner, origin: 'https://evil.example' })).status).toBe(403)
      expect((await request(method, path, undefined, { ...owner, 'x-orchestrator-request': undefined })).status).toBe(403)
    }
    expect((await serve(host)('GET', endpoint)).status).toBe(401)
    expect(await request('GET', endpoint, undefined, owner)).toEqual({ status: 200, body: { configured: false,
      authToken: { ref: 'TEST_AUTH', configured: false, writable: true }, ct0: { ref: 'TEST_CSRF', configured: false, writable: true },
      readProvider: 'cookie', providers: { mentions: 'cookie', search: 'cookie', thread: 'cookie', reply: 'cookie' },
      newsliquid: { ref: 'OPENNEWS_TOKEN', baseUrl: 'https://ai.6551.io', configured: false, writable: true } } })
    expect((await request('POST', `${endpoint}/verify`, undefined, owner)).status).toBe(400)
    expect(await request('PUT', endpoint, { rawCookie: `auth_token=${auth}` }, owner)).toEqual({ status: 400, body: { error: 'Missing ct0 cookie' } })
    expect((await request('PUT', endpoint, { authToken: auth, ct0: csrf, rawCookie: '' }, owner)).status).toBe(400)
    const rejected = await request('PUT', endpoint, { authToken: invalid, ct0: csrf }, owner)
    expect(rejected.status).toBe(502)
    expect(JSON.stringify(rejected)).not.toContain(invalid)
    expect(JSON.stringify(rejected)).not.toContain(csrf)
    expect(native.set).not.toHaveBeenCalled()
    expect(store.get(xAccountKey)).toBeUndefined()
    const configured = await request('PUT', endpoint, { rawCookie: `Cookie: auth_token=${auth}; ct0=${csrf}` }, owner)
    expect(configured).toMatchObject({ status: 200, body: { configured: true, account: {
      handle: 'TestAccount', userId: '123', isBlueVerified: true, maxReplyLength: 4000, checkedAt: expect.any(String) } } })
    expect(await request('GET', endpoint, undefined, owner)).toEqual(configured)
    expect((await request('GET', 'state', undefined, owner)).body.xMaxReplyLength).toBe(4000)
    expect(fetchMock).not.toHaveBeenCalled()
    for (const secret of [auth, csrf]) {
      expect(JSON.stringify(configured)).not.toContain(secret)
      expect(JSON.stringify(store.db.prepare('SELECT value FROM kv').all())).not.toContain(secret)
    }
    expect(saved).toEqual(new Map([['TEST_AUTH', auth], ['TEST_CSRF', csrf]]))
    const writeFailure = await request('PUT', endpoint, { authToken: 'test-replacement', ct0: 'test-write-failure' }, owner)
    expect(writeFailure).toEqual({ status: 502, body: { error: 'X credentials are unavailable' } })
    expect(saved).toEqual(new Map([['TEST_AUTH', auth], ['TEST_CSRF', csrf]]))
    expect(await request('GET', endpoint, undefined, owner)).toEqual(configured)
    writeFileSync(modeFile, JSON.stringify({ verified: false }))
    expect(await request('POST', `${endpoint}/verify`, undefined, owner)).toMatchObject({ status: 200, body: { account: {
      isBlueVerified: false, maxReplyLength: 280 } } })
    expect((await request('GET', 'state', undefined, owner)).body.xMaxReplyLength).toBe(280)
    wakes.mockClear()
    const removed = await request('DELETE', endpoint, undefined, owner)
    expect(removed).toMatchObject({ status: 200, body: { configured: false } })
    expect(removed.body).not.toHaveProperty('account')
    expect((await request('GET', 'state', undefined, owner)).body).not.toHaveProperty('xMaxReplyLength')
    expect(store.get(xAccountKey)).toBeUndefined()
    expect(saved.size).toBe(0)
    expect(wakes).toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
    credentials.dispose()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('verifies and stores NewsLiquid tokens write-only, restores failed changes, and clears only file credentials', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'http-newsliquid-'))
  const store = new Store(join(dir, 'test.sqlite'))
  const token = 'fixture-newsliquid-value', rejectedToken = 'fixture-newsliquid-rejected', failWrite = 'fixture-newsliquid-write-error'
  const ref = 'TEST_NEWSLIQUID', cookie = 'fixture-x-cookie'
  const saved = new Map([['X_AUTH_TOKEN', cookie]])
  let environmentToken: string | undefined
  const native = {
    resolve: async (key: string) => saved.get(key) ?? (key === ref ? environmentToken : undefined),
    describe: async (key: string) => ({ configured: saved.has(key) || (key === ref && !!environmentToken),
      source: key === ref && !saved.has(key) && environmentToken ? 'project-env' : 'file', writable: true }),
    set: vi.fn(async (key: string, value: string) => {
      saved.set(key, value)
      if (value === failWrite) throw new Error(value)
    }),
    unset: vi.fn(async (key: string) => { saved.delete(key) }),
  }
  const credentials = createCredentialStore({ get: (name: string) => name === 'credentials' ? native : undefined }, dir)
  const wakes = vi.fn()
  credentials.subscribe(wakes)
  const config = { readProvider: 'newsliquid', searchProvider: 'cookie', newsliquidTokenRef: ref,
    newsliquidBaseUrl: 'https://news.example///', accountHandle: '@NewsBot' }
  const request = serve({ store, credentials }, '127.0.0.1', connection)
  const endpoint = 'credentials/x/newsliquid'
  const owner = { cookie: 'owner' }
  const user = { data: { id: '42', username: 'NewsBot' } }
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => (
    new Headers(init?.headers).get('Authorization') === `Bearer ${rejectedToken}`
      ? Response.json({ error: rejectedToken }, { status: 401 }) : Response.json(user)
  ))
  vi.stubGlobal('fetch', fetchMock)
  try {
    store.saveSettings({ sources: { x: { enabled: true, config } } })
    for (const [method, path] of [['PUT', endpoint], ['POST', `${endpoint}/verify`], ['DELETE', endpoint]] as const) {
      expect((await request(method, path)).status).toBe(401)
      expect((await request(method, path, undefined, { cookie: 'manager' })).status).toBe(403)
      expect((await request(method, path, undefined, { ...owner, origin: 'https://evil.example' })).status).toBe(403)
    }
    expect(await request('GET', 'credentials/x', undefined, owner)).toMatchObject({ status: 200, body: { configured: false,
      readProvider: 'newsliquid', providers: { mentions: 'newsliquid', search: 'cookie', thread: 'newsliquid', reply: 'cookie' },
      newsliquid: { ref, baseUrl: 'https://news.example', configured: false, writable: true } } })
    expect(await request('POST', `${endpoint}/verify`, undefined, owner)).toMatchObject({ status: 400 })
    expect(await request('PUT', endpoint, { token: `${token}\r\nHeader: x` }, owner)).toEqual({ status: 400, body: { error: 'Invalid NewsLiquid API token format' } })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await request('PUT', endpoint, { token: rejectedToken }, owner)).toEqual({ status: 502, body: { error: 'NewsLiquid rejected the API token' } })
    expect(native.set).not.toHaveBeenCalled()
    expect(store.get(xNewsLiquidKey)).toBeUndefined()

    const started = Promise.withResolvers<void>()
    const validation = Promise.withResolvers<Response>()
    fetchMock.mockImplementationOnce(() => { started.resolve(); return validation.promise })
    const saving = request('PUT', endpoint, { token: ` ${token} ` }, owner)
    await started.promise
    try {
      expect(await request('DELETE', endpoint, undefined, owner)).toMatchObject({ status: 409 })
      expect(await request('POST', 'credentials/x/verify', undefined, owner)).toMatchObject({ status: 409 })
      expect(native.set).not.toHaveBeenCalled()
    } finally { validation.resolve(Response.json(user)) }
    const configured = await saving
    expect(configured).toMatchObject({ status: 200, body: { configured: false, readProvider: 'newsliquid',
      newsliquid: { ref, baseUrl: 'https://news.example', configured: true, writable: true, source: 'file', verifiedAt: expect.any(String) } } })
    expect(configured.body).not.toHaveProperty('account')
    expect(fetchMock).toHaveBeenLastCalledWith('https://news.example/open/twitter_user_info', expect.objectContaining({
      body: JSON.stringify({ username: 'newsbot' }), headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
    }))
    expect(saved.get(ref)).toBe(token)
    expect(wakes).toHaveBeenCalledWith(ref)
    expect(JSON.stringify(configured)).not.toContain(token)
    const verified = store.get(xNewsLiquidKey)
    expect(verified).toEqual({ ref, baseUrl: 'https://news.example', verifiedAt: expect.any(String) })
    expect(store.get(xAccountKey)).toBeUndefined()

    expect(await request('PUT', endpoint, { token: failWrite }, owner)).toEqual({ status: 502, body: { error: 'X credentials are unavailable' } })
    expect(saved.get(ref)).toBe(token)
    expect(store.get(xNewsLiquidKey)).toEqual(verified)
    store.saveSettings({ sources: { x: { enabled: true, config: { ...config, newsliquidBaseUrl: 'https://mirror.example' } } } })
    expect((await request('GET', 'credentials/x', undefined, owner)).body.newsliquid).not.toHaveProperty('verifiedAt')
    expect(await request('POST', `${endpoint}/verify`, undefined, owner)).toMatchObject({ status: 200, body: {
      newsliquid: { baseUrl: 'https://mirror.example', verifiedAt: expect.any(String) } } })
    expect(fetchMock).toHaveBeenLastCalledWith('https://mirror.example/open/twitter_user_info', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
    }))

    wakes.mockClear()
    expect(await request('DELETE', endpoint, undefined, owner)).toMatchObject({ status: 200, body: {
      newsliquid: { configured: false, writable: true }, authToken: { configured: true } } })
    expect(saved).toEqual(new Map([['X_AUTH_TOKEN', cookie]]))
    expect(store.get(xNewsLiquidKey)).toBeUndefined()
    expect(wakes).toHaveBeenCalledWith(ref)

    environmentToken = token
    expect(await request('POST', `${endpoint}/verify`, undefined, owner)).toMatchObject({ status: 200, body: {
      newsliquid: { configured: true, writable: false, source: 'project-env', verifiedAt: expect.any(String) } } })
    expect(await request('DELETE', endpoint, undefined, owner)).toMatchObject({ status: 409 })
    expect(await request('PUT', endpoint, { token: rejectedToken }, owner)).toMatchObject({ status: 409 })
    expect(native.unset).toHaveBeenCalledExactlyOnceWith(ref)
    expect(await credentials.resolve(ref)).toBe(environmentToken)
    expect(JSON.stringify(store.db.prepare('SELECT value FROM kv').all())).not.toContain(token)
  } finally {
    vi.unstubAllGlobals()
    credentials.dispose()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('manages write-only Telegram Bot Token credentials via GET / PUT / DELETE credentials/telegram without ever echoing secret characters', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'http-cred-'))
  const credentials = createCredentialStore(undefined, dir)
  const wakes: string[] = []
  credentials.subscribe(ref => wakes.push(ref ?? '*'))

  let settings = SettingsSchema.parse({})
  const call = serve({
    machine: { stateDir: dir },
    store: { settings: () => settings },
    credentials,
  })

  // Initial GET: unconfigured
  expect(await call('GET', 'credentials/telegram')).toEqual({
    status: 200,
    body: { ref: 'TELEGRAM_BOT_TOKEN', configured: false, writable: true },
  })

  // Invalid PUT is rejected with 400 invalidTelegramToken and NEVER echoes the submitted string
  const invalidSecret = 'not-a-valid-botfather-token-secret-xyz'
  const badRes = await call('PUT', 'credentials/telegram', { token: invalidSecret })
  expect(badRes.status).toBe(400)
  expect(badRes.body.code).toBe('invalidTelegramToken')
  expect(JSON.stringify(badRes.body)).not.toContain(invalidSecret)
  expect(JSON.stringify(badRes.body)).not.toContain('secret-xyz')

  // Valid PUT stores secret, wakes listeners, and returns redacted describe metadata
  const validSecret = ['88776655', 'AAF_ValidBotFatherSecretToken_123456'].join(':')
  const putRes = await call('PUT', 'credentials/telegram', { token: `  ${validSecret} \n` })
  expect(putRes).toEqual({
    status: 200,
    body: { ref: 'TELEGRAM_BOT_TOKEN', configured: true, source: 'file', writable: true },
  })
  expect(JSON.stringify(putRes.body)).not.toContain(validSecret)
  expect(await credentials.resolve('TELEGRAM_BOT_TOKEN')).toBe(validSecret)
  expect(wakes).toContain('TELEGRAM_BOT_TOKEN')

  // Subsequent GET stays strictly redacted
  const getRes = await call('GET', 'credentials/telegram')
  expect(getRes).toEqual({
    status: 200,
    body: { ref: 'TELEGRAM_BOT_TOKEN', configured: true, source: 'file', writable: true },
  })
  expect(JSON.stringify(getRes.body)).not.toContain(validSecret)

  // Custom tokenRef in settings is respected
  settings = SettingsSchema.parse({ sources: { telegram: { enabled: false, config: { tokenRef: 'ALT_TG_TOKEN' } } } })
  expect(await call('GET', 'credentials/telegram')).toEqual({
    status: 200,
    body: { ref: 'ALT_TG_TOKEN', configured: false, writable: true },
  })

  // Switch back to default ref and DELETE
  settings = SettingsSchema.parse({})
  const delRes = await call('DELETE', 'credentials/telegram')
  expect(delRes).toEqual({
    status: 200,
    body: { ref: 'TELEGRAM_BOT_TOKEN', configured: false, writable: true },
  })
  expect(await credentials.resolve('TELEGRAM_BOT_TOKEN')).toBeUndefined()
  credentials.dispose()
})

it('manages write-only GitHub PAT credentials via GET / PUT / DELETE credentials/github, triggers restart, and never echoes secrets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'http-gh-cred-'))
  const credentials = createCredentialStore(undefined, dir)
  let restartCount = 0

  let settings = SettingsSchema.parse({})
  const call = serve({
    machine: { stateDir: dir },
    store: { settings: () => settings },
    credentials,
    setup: { restart: () => { restartCount += 1 } },
  })

  // Enforces CSRF header on credentials/github
  expect(await call('GET', 'credentials/github', undefined, { 'x-orchestrator-request': undefined })).toEqual({
    status: 403,
    body: { error: 'Same-origin management request required' },
  })

  // Initial GET: unconfigured
  expect(await call('GET', 'credentials/github')).toEqual({
    status: 200,
    body: { ref: 'GITHUB_TOKEN', configured: false, writable: true },
  })

  // Invalid PUT is rejected with 400 UserError('invalidGithubToken') and NEVER echoes the submitted token
  const invalidPat = 'ghp_short_bad'
  const badRes = await call('PUT', 'credentials/github', { token: invalidPat })
  expect(badRes).toEqual({
    status: 400,
    body: { error: 'Invalid GitHub Personal Access Token format', code: 'invalidGithubToken', values: {} },
  })
  expect(JSON.stringify(badRes.body)).not.toContain(invalidPat)
  expect(JSON.stringify(badRes.body)).not.toContain('short_bad')
  expect(restartCount).toBe(0)

  // Valid PUT stores secret, schedules setup restart, and never echoes the token
  const validPat = ['github', 'pat', '11ABCDEFG0123456789_secretTokenValueXYZ'].join('_')
  const putRes = await call('PUT', 'credentials/github', { token: `  ${validPat}\n` })
  expect(putRes).toEqual({
    status: 200,
    body: { ok: true, ref: 'GITHUB_TOKEN', configured: true, restarting: true },
  })
  expect(JSON.stringify(putRes.body)).not.toContain(validPat)
  expect(await credentials.resolve('GITHUB_TOKEN')).toBe(validPat)
  expect(restartCount).toBe(1)

  // Subsequent GET returns redacted status metadata
  const getRes = await call('GET', 'credentials/github')
  expect(getRes).toEqual({
    status: 200,
    body: { ref: 'GITHUB_TOKEN', configured: true, source: 'file', writable: true },
  })
  expect(JSON.stringify(getRes.body)).not.toContain(validPat)

  // Respects custom tokenRef in sources.github.config
  settings = SettingsSchema.parse({ sources: { github: { enabled: true, config: { tokenRef: 'CUSTOM_GH_PAT' } } } })
  expect(await call('GET', 'credentials/github')).toEqual({
    status: 200,
    body: { ref: 'CUSTOM_GH_PAT', configured: false, writable: true },
  })

  // Switch back to default ref, simulate materialized wrapper files, and DELETE
  settings = SettingsSchema.parse({})
  mkdirSync(join(dir, 'secrets'), { recursive: true })
  writeFileSync(join(dir, 'secrets', 'github-token'), `${validPat}\n`)
  writeFileSync(join(dir, 'secrets', 'gh-token-cli'), '#!/bin/sh\n')
  const delRes = await call('DELETE', 'credentials/github')
  expect(delRes).toEqual({
    status: 200,
    body: { ok: true, ref: 'GITHUB_TOKEN', configured: false, restarting: true },
  })
  expect(await credentials.resolve('GITHUB_TOKEN')).toBeUndefined()
  expect(existsSync(join(dir, 'secrets', 'github-token'))).toBe(false)
  expect(existsSync(join(dir, 'secrets', 'gh-token-cli'))).toBe(false)
  expect(restartCount).toBe(2)
  credentials.dispose()
})

it('exposes forward-only githubRepos on GET vms without leaking executor.environments repositories', async () => {
  let configured = false
  let deploymentRepos: string[] = []
  let settings = SettingsSchema.parse({
    executor: {
      environments: [
        {
          id: 'vm-legacy',
          root: '/work/legacy',
          transport: { kind: 'truebot', box: 'vm-legacy' },
          dsh: { port: 3100, tokenFile: '/tokens/vm-legacy' },
          repo: { path: '/repos/legacy.git', branch: 'main' },
          prepare: '',
          match: { sources: [], tag: 'vm-legacy' },
          github: { repository: 'nishuzumi/vm-test' },
        },
      ],
    },
    sources: {
      github: { enabled: true, config: { repositories: [] } },
    },
  })
  const call = serve({
    configured: () => configured,
    deployment: {
      get repositories() {
        return deploymentRepos
      },
    } as never,
    store: { settings: () => settings },
  })

  // Unconfigured GitHub Source returns empty githubRepos even when executor.environments has github.repository
  expect(await call('GET', 'vms')).toEqual({
    status: 200,
    body: { configured: false, versions: [], repos: [], githubRepos: [], skills: [], vms: [], repoPolicies: [], templates: [{ image: 'sa-repo:0', builtin: true }] },
  })

  // Configured GitHub Source deduplicates case-insensitively and prefers canonical casing from deployment.repositories
  configured = true
  deploymentRepos = ['Acme/Alpha']
  settings = SettingsSchema.parse({
    sources: {
      github: {
        enabled: true,
        config: {
          repository: 'acme/alpha',
          repositories: [{ repository: 'acme/beta' }, { repository: 'ACME/ALPHA' }],
        },
      },
    },
  })
  expect(await call('GET', 'vms')).toEqual({
    status: 200,
    body: { configured: false, versions: [], repos: [], githubRepos: ['Acme/Alpha', 'acme/beta'], skills: [], vms: [],
      repoPolicies: [{ repository: 'acme/beta' }, { repository: 'ACME/ALPHA' }], templates: [{ image: 'sa-repo:0', builtin: true }],
    },
  })
})

it('checks repository template references against the configured VM host before saving', async () => {
  const save = vi.fn(async () => ({ revision: 1, restarting: false }))
  const listTemplates = vi.fn(async () => [{ image: 'sa-repo:0', builtin: true }, { image: 'sa-tpl-build:v1' }])
  const call = serve({ sources: { instances: () => [{ id: 'github' }] }, settings: { save }, vmHost: { configured: () => true, listTemplates } })
  const request = (template: string) => ({ revision: 0, value: { enabled: true, config: { repositories: [{ repository: 'acme/widgets', template }] } } })
  expect(await call('PUT', 'settings/source:github', request('invalid'))).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:github', request('sa-tpl-missing:v1'))).toMatchObject({ status: 400, body: { error: expect.stringContaining('acme/widgets') } })
  expect(save).not.toHaveBeenCalled()
  expect(await call('PUT', 'settings/source:github', request('sa-tpl-build:v1'))).toMatchObject({ status: 200 })
  expect(await call('PUT', 'settings/source:github', request('sa-repo:0'))).toMatchObject({ status: 200 })
  expect(listTemplates).toHaveBeenCalledTimes(2)
})

it('writes only the matching GitHub repository policy and exposes the compacted row immediately', async () => {
  const h = await startRuntime()
  try {
    const { settings, store } = h.runtime
    const baseline = store.settings()
    const repository = 'Acme/Widgets'
    const neighbor = { repository: 'acme/other', vmMode: 'shared', template: 'sa-repo:0', autoPreview: 'private' }
    const github = { ...baseline.sources.github!, config: GithubConfigSchema.parse({ ...baseline.sources.github!.config,
      repositories: [{ repository }, neighbor], pollSeconds: 90, observeComments: true }) }
    store.saveSettings({ ...baseline, sources: { ...baseline.sources, github } })
    const revision = store.blockRevision('source:github')
    const templates = [{ image: 'sa-repo:0', builtin: true }, { image: 'sa-tpl-build:v1' }]
    const listTemplates = vi.fn(async () => templates)
    const call = serve({ store, settings, configured: () => false, vmHost: {
      configured: () => true, listTemplates, list: async () => [], offer: () => ({ configured: true, versions: [], repos: [], skills: [] }),
    } })
    const policy = { repository, vmMode: 'per-ticket', template: 'sa-tpl-build:v1', autoPreview: 'all' }
    expect(await call('PUT', 'repos/policy', { ...policy, repository: 'acme/WIDGETS', ephemeralMax: 2 }))
      .toEqual({ status: 200, body: { policy, revision: revision + 1 } })
    expect((await call('GET', 'vms')).body.repoPolicies).toEqual([policy, neighbor])
    expect(store.settings().sources.github).toEqual({ ...github, config: { ...github.config, repositories: [policy, neighbor] } })

    const shared = { repository }
    const sharedInput = { repository, vmMode: 'shared', template: 'sa-repo:0', ephemeralMax: 4 }
    expect(await call('PUT', 'repos/policy', sharedInput)).toEqual({ status: 200, body: { policy: shared, revision: revision + 2 } })
    expect(await call('PUT', 'repos/policy', sharedInput)).toEqual({ status: 200, body: { policy: shared, revision: revision + 2 } })
    expect((await call('GET', 'vms')).body.repoPolicies).toEqual([shared, neighbor])

    expect(await call('PUT', 'repos/policy', { repository: 'acme/untracked' }))
      .toEqual({ status: 404, body: { error: '仓库 acme/untracked 不在 GitHub 监听列表中' } })
    expect(await call('PUT', 'repos/policy', { repository, template: 'sa-tpl-missing:v1' })).toEqual({ status: 400,
      body: { error: '仓库 Acme/Widgets 绑定的模版 sa-tpl-missing:v1 不存在或暂时无法读取' } })
    expect(await call('PUT', 'repos/policy', { repository, enabled: false })).toMatchObject({ status: 400,
      body: { issues: [{ message: expect.stringContaining('enabled') }] } })
    expect(store.blockRevision('source:github')).toBe(revision + 2)
    expect(store.settings().sources.github).toEqual({ ...github, config: { ...github.config, repositories: [shared, neighbor] } })

    const concurrent = { ...github, config: { ...github.config, repositories: [shared, neighbor], pollSeconds: 120 } }
    listTemplates.mockImplementationOnce(async () => {
      await settings.save('source:github', concurrent, revision + 2, 'panel')
      return templates
    })
    expect(await call('PUT', 'repos/policy', policy)).toEqual({ status: 409, body: { error: 'Settings changed. Reload before saving.' } })
    expect(store.settings().sources.github).toEqual(concurrent)
    expect(store.blockRevision('source:github')).toBe(revision + 3)

    // Updating one repository must not be blocked when another repository references a template that was removed externally.
    const brokenNeighbor = { repository: 'acme/other', vmMode: 'per-ticket' as const, template: 'sa-tpl-removed:v1' }
    const withBrokenNeighbor = { ...github, config: { ...github.config, repositories: [shared, brokenNeighbor] } }
    store.saveSettings({ ...baseline, sources: { ...baseline.sources, github: withBrokenNeighbor } })
    const revBeforeUnblock = store.blockRevision('source:github')
    expect(await call('PUT', 'repos/policy', policy)).toEqual({ status: 200, body: { policy, revision: revBeforeUnblock + 1 } })
  } finally {
    await h.stop()
  }
})

it('lists accessible GitHub repositories via GET / POST github/repositories with caching, pagination, sorting, and zero secret echo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'http-gh-repos-'))
  const credentials = createCredentialStore(undefined, dir)
  const settings = SettingsSchema.parse({})
  const call = serve({
    machine: { stateDir: dir },
    store: { settings: () => settings },
    credentials,
  })

  // 1. Unconfigured returns { configured: false, repositories: [] } with 200
  expect(await call('GET', 'github/repositories')).toEqual({
    status: 200,
    body: { configured: false, repositories: [] },
  })

  // 2. Invalid token draft on POST returns 400 invalidGithubToken with zero secret echo
  const badDraft = `${'ghp'}_short_bad`
  const badRes = await call('POST', 'github/repositories', { token: badDraft })
  expect(badRes).toEqual({
    status: 400,
    body: { error: 'Invalid GitHub Personal Access Token format', code: 'invalidGithubToken', values: {} },
  })
  expect(JSON.stringify(badRes.body)).not.toContain(badDraft)

  // 3. Valid token draft on POST fetches up to 2 pages, filters invalid names, sorts push:true first, and caches by sha256(token)
  const draftToken = `${'github_pat'}_11DRAFTTOKEN0123456789_secretXYZ`
  const fetchCalls: { url: string; auth?: string }[] = []
  const origFetch = globalThis.fetch
  const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    fetchCalls.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.Authorization })
    if (url.includes('page=2')) {
      return new Response(
        JSON.stringify([
          { full_name: 'org/second-push', private: true, permissions: { push: true } },
          { full_name: 'invalid-repo-name', private: false, permissions: { push: true } },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(
      JSON.stringify([
        { full_name: 'org/read-only', private: false, permissions: { push: false } },
        { full_name: 'nishuzumi/ds-superbox', private: true, permissions: { push: true } },
      ]),
      {
        status: 200,
        headers: {
          'content-type': 'application/json',
          link: '<https://api.github.com/user/repos?page=2>; rel="next"',
        },
      },
    )
  })
  globalThis.fetch = mockFetch as unknown as typeof fetch
  try {
    const postRes = await call('POST', 'github/repositories', { token: `  ${draftToken}  ` })
    expect(postRes).toEqual({
      status: 200,
      body: {
        configured: true,
        repositories: [
          { fullName: 'nishuzumi/ds-superbox', private: true, push: true },
          { fullName: 'org/second-push', private: true, push: true },
          { fullName: 'org/read-only', private: false, push: false },
        ],
      },
    })
    expect(fetchCalls).toHaveLength(2)
    expect(fetchCalls[0]?.auth).toBe(`Bearer ${draftToken}`)

    // Cached within 30s: second call does not hit fetch unless refresh: true
    await call('POST', 'github/repositories', { token: draftToken })
    expect(fetchCalls).toHaveLength(2)
    await call('POST', 'github/repositories', { token: draftToken, refresh: true })
    expect(fetchCalls).toHaveLength(4)

    // Saved credential via GET github/repositories
    const savedToken = `${'ghp'}_SavedTokenValue0123456789abcdefXYZ`
    await credentials.set('GITHUB_TOKEN', savedToken)
    const getRes = await call('GET', 'github/repositories')
    expect(getRes.status).toBe(200)
    expect(getRes.body.configured).toBe(true)
    expect(fetchCalls.at(-2)?.auth).toBe(`Bearer ${savedToken}`)

    // GitHub 401 failure never echoes token plaintext
    const unauthorizedToken = `${'ghp'}_UnauthorizedSecret0123456789abcdef`
    mockFetch.mockImplementationOnce(async () => new Response('{"message":"Bad credentials"}', { status: 401 }))
    const errRes = await call('POST', 'github/repositories', { token: unauthorizedToken })
    expect(errRes.status).toBe(400)
    expect(JSON.stringify(errRes.body)).not.toContain(unauthorizedToken)
  } finally {
    globalThis.fetch = origFetch
    credentials.dispose()
  }
})

it('hot-reloads PUT and DELETE credentials/github with restarting: false when setup is already configured, rolling back invalid tokens', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'http-gh-hot-cred-'))
  const credentials = createCredentialStore(undefined, dir)
  const settings = SettingsSchema.parse({})
  let restartCount = 0
  let reloadCount = 0
  let failCheck = false
  const wakes: string[] = []
  const offWake = credentials.subscribe(ref => wakes.push(ref ?? '*'))

  const call = serve({
    machine: { stateDir: dir },
    store: { settings: () => settings },
    credentials,
    setup: {
      configured: () => true,
      checkAccounts: async () => {
        if (failCheck) throw new SetupError('agentCliSignedOut', { output: '401 Bad credentials' })
      },
      reload: async () => {
        reloadCount += 1
        return true
      },
      restart: () => {
        restartCount += 1
      },
    },
  })

  const firstToken = `${'ghp'}_HotReloadTokenValue0123456789abcdef`
  const putRes = await call('PUT', 'credentials/github', { token: firstToken })
  expect(putRes).toEqual({
    status: 200,
    body: { ok: true, ref: 'GITHUB_TOKEN', configured: true, restarting: false },
  })
  expect(reloadCount).toBe(1)
  expect(restartCount).toBe(0)
  expect(await credentials.resolve('GITHUB_TOKEN')).toBe(firstToken)
  expect(wakes.length).toBeGreaterThanOrEqual(1)

  // Failed checkAccounts rolls back the previous token and does not reload or restart
  failCheck = true
  const rejectedToken = `${'ghp'}_RejectedTokenValue0123456789abcdef`
  const failRes = await call('PUT', 'credentials/github', { token: rejectedToken })
  expect(failRes.status).toBe(400)
  expect(JSON.stringify(failRes.body)).not.toContain(rejectedToken)
  expect(await credentials.resolve('GITHUB_TOKEN')).toBe(firstToken)
  expect(reloadCount).toBe(1)
  expect(restartCount).toBe(0)
  failCheck = false

  // DELETE hot-reloads in place with restarting: false
  mkdirSync(join(dir, 'secrets'), { recursive: true })
  writeFileSync(join(dir, 'secrets', 'github-token'), `${firstToken}\n`)
  writeFileSync(join(dir, 'secrets', 'gh-token-cli'), '#!/bin/sh\n')
  const delRes = await call('DELETE', 'credentials/github')
  expect(delRes).toEqual({
    status: 200,
    body: { ok: true, ref: 'GITHUB_TOKEN', configured: false, restarting: false },
  })
  expect(await credentials.resolve('GITHUB_TOKEN')).toBeUndefined()
  expect(existsSync(join(dir, 'secrets', 'github-token'))).toBe(false)
  expect(existsSync(join(dir, 'secrets', 'gh-token-cli'))).toBe(false)
  expect(reloadCount).toBe(2)
  expect(restartCount).toBe(0)
  offWake()
  credentials.dispose()
})

it('aggregates local threads and non-deleted external tickets in GET tasks/overview and synthesizes history in GET tasks/overview/:key', async () => {
  const localData = new Map<string, unknown>()
  const localState = {
    get: (k: string) => localData.get(k),
    set: (k: string, v: unknown) => { localData.set(k, v) },
    delete: (k: string) => { localData.delete(k) },
    keys: (ns: { prefix: string }) => [...localData.keys()].filter(k => k.startsWith(ns.prefix)),
  }
  const { openThread, appendEntry } = await import('../src/sources/local-store.ts')
  openThread(localState as never, 'lt1', '本地任务卡片', undefined, '2026-11-16T10:00:00.000Z')
  appendEntry(localState as never, 'lt1', {
    id: 'm1', role: 'user', kind: 'task', text: '本地任务卡片详细描述', at: '2026-11-16T10:00:00.000Z',
  })

  const triggers = new Map<string, any>([
    ['trig-local', {
      id: 'trig-local', source: 'local', threads: [{ source: 'local', id: 'lt1' }],
      actor: { source: 'local', id: 'owner' }, human: true, at: '2026-11-16T10:00:00.000Z', text: '本地任务卡片详细描述', meta: {},
    }],
    ['trig-tg-1', {
      id: 'trig-tg-1', source: 'telegram', threads: [{ source: 'telegram', id: 'chat-99' }],
      actor: { source: 'telegram', id: 'u1', username: 'nishuzumi' }, human: true, at: '2026-11-16T11:00:00.000Z', text: '请把组件库换成 Base UI', meta: {},
    }],
    ['trig-tg-2', {
      id: 'trig-tg-2', source: 'telegram', threads: [{ source: 'telegram', id: 'chat-99' }],
      actor: { source: 'telegram', id: 'owner' }, human: true, at: '2026-11-16T11:10:00.000Z', text: '顺便加个单测', meta: { panelFollowUp: true },
    }],
  ])

  const localCoveredTicket = {
    id: 'a'.repeat(32),
    title: '本地任务卡片',
    decisionId: 'd1',
    mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'addressed', addressed: 'direct' }, actor: { source: 'local', id: 'owner' }, scope: 's' },
    channels: [{ source: 'local', thread: 'local:lt1', address: { thread: 'lt1' } }],
    assignments: [{ id: 'as1', state: 'running', createdAt: '2026-11-16T10:01:00.000Z', startedAt: '2026-11-16T10:01:00.000Z',
      report: { state: 'progress', summary: '正在处理本地任务', at: '2026-11-16T10:02:00.000Z' } }],
    inputs: [],
    undelivered: [],
    createdAt: '2026-11-16T10:01:00.000Z',
    updatedAt: '2026-11-16T10:02:00.000Z',
    origin: { triggerId: 'trig-local', triggerIds: ['trig-local'] },
  }
  const telegramTicket = {
    id: 'b'.repeat(32),
    title: 'show-me-you-want: Base UI',
    decisionId: 'd2',
    mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'addressed', addressed: 'direct' }, actor: { source: 'telegram', id: 'u1', username: 'nishuzumi' }, scope: 's' },
    channels: [{ source: 'telegram', thread: 'telegram:chat-99', address: { chatId: '99' } }],
    assignments: [{ id: 'as2', state: 'running', createdAt: '2026-11-16T11:01:00.000Z', startedAt: '2026-11-16T11:01:00.000Z',
      report: { state: 'ready', summary: '已完成 Base UI 迁移并通过测试', at: '2026-11-16T11:05:00.000Z' } }],
    inputs: [{ id: 'inp2', kind: 'trigger', triggerId: 'trig-tg-2', at: '2026-11-16T11:10:00.000Z', human: true }],
    undelivered: [],
    createdAt: '2026-11-16T11:01:00.000Z',
    updatedAt: '2026-11-16T11:10:00.000Z',
    origin: { triggerId: 'trig-tg-1', triggerIds: ['trig-tg-1'] },
    execution: { name: 'base-ui', directory: '/w/base-ui', assignment: '', environment: 'vm-1', repository: 'acme/demo-repo',
      pull: { repository: 'acme/demo-repo', number: 7, url: 'https://github.com/acme/demo-repo/pull/7', state: 'open', checkedAt: '2026-11-16T11:06:00.000Z' } },
  }
  const deletedTicket = {
    ...telegramTicket,
    id: 'c'.repeat(32),
    title: '已撤回的删除工单',
    deleted: { at: '2026-11-16T11:15:00.000Z', by: 'owner', thread: 'telegram:chat-99', reached: { stage: 'ended' }, cleanup: { state: 'done' } },
  }
  const allTickets: any[] = [localCoveredTicket, telegramTicket, deletedTicket]

  const settings = SettingsSchema.parse({
    sources: { telegram: { enabled: true, config: {} }, github: { enabled: true, config: {} } },
  })
  const call = serve({
    store: {
      settings: () => settings,
      get: () => undefined,
      tickets: {
        list: () => allTickets,
        open: () => allTickets.filter(t => !t.deleted),
        get: (id: string) => allTickets.find(t => t.id === id),
      },
      triggers: { get: (id: string) => triggers.get(id), disposition: () => undefined },
      threads: { get: () => undefined },
      decisions: { byThread: () => [] },
      read: { subscribedThreads: () => [] },
    },
    sources: {
      instances: () => [],
      unnamed: () => undefined,
      actor: (_s: string, actor: { id: string; username?: string }) => ({ id: actor.id, ...(actor.username ? { username: actor.username } : {}) }),
    },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    sessions: { modelRetry: () => ({}) },
    local: {
      state: localState,
      config: () => ({ operator: 'owner' }),
    },
  })

  const overviewRes = await call('GET', 'tasks/overview')
  expect(overviewRes.status).toBe(200)
  const items = overviewRes.body.items as Array<{ key: string; source: string; ticketId?: string; pull?: { number: number } }>
  // Local ticket is merged under local:lt1 (not duplicated as ticket:aaa...), and deleted ticket is excluded!
  expect(items.map(i => ({ key: i.key, source: i.source, ticketId: i.ticketId }))).toEqual([
    { key: `ticket:${telegramTicket.id}`, source: 'telegram', ticketId: telegramTicket.id },
    { key: 'local:lt1', source: 'local', ticketId: localCoveredTicket.id },
  ])
  expect(items[0]?.pull).toEqual({ number: 7, url: 'https://github.com/acme/demo-repo/pull/7', state: 'open' })
  expect(overviewRes.body.sources).toEqual(['local', 'telegram', 'github'])

  // Detail for local:<id>
  const localPage = await call('GET', `tasks/overview/${encodeURIComponent('local:lt1')}`)
  expect(localPage.status).toBe(200)
  expect(localPage.body).toMatchObject({
    key: 'local:lt1',
    source: 'local',
    localThreadId: 'lt1',
    column: 'working',
    stageKind: 'working',
  })

  // Detail for ticket:<id> synthesizes chronological origin trigger + report + panel follow-up
  const ticketPage = await call('GET', `tasks/overview/${encodeURIComponent(`ticket:${telegramTicket.id}`)}`)
  expect(ticketPage.status).toBe(200)
  expect((ticketPage.body.entries as Array<{ role: string; actor?: string; text: string }>).map(e => ({
    role: e.role,
    ...(e.actor ? { actor: e.actor } : {}),
    text: e.text,
  }))).toEqual([
    { role: 'user', actor: '@nishuzumi', text: '请把组件库换成 Base UI' },
    { role: 'agent', text: '已完成 Base UI 迁移并通过测试' },
    { role: 'user', text: '顺便加个单测' },
  ])

  const reclaimedAt = '2026-11-16T11:20:00.000Z'
  const vmEphemeral = { repository: telegramTicket.execution.repository, template: 'sa-repo:0', reclaimedAt }
  allTickets[1] = { ...telegramTicket, ended: { at: reclaimedAt, by: 'executor', outcome: 'completed' },
    execution: { ...telegramTicket.execution, environment: 'eph-12345678', ephemeral: vmEphemeral } }
  const url = `tasks/overview/${encodeURIComponent(`ticket:${telegramTicket.id}`)}`
  const endedDetail = (await call('GET', url)).body.latestTicket
  expect(endedDetail).toMatchObject({ vmEphemeral })
  expect(endedDetail).not.toHaveProperty('vm')
  delete allTickets[1].ended
  const reopened = (await call('GET', url)).body.latestTicket
  expect(reopened).toHaveProperty('vmEphemeral.template', 'sa-repo:0')
  expect(reopened).not.toHaveProperty('vmEphemeral.reclaimedAt')
  expect(reopened).not.toHaveProperty('vm')

  // Deleted ticket returns 404
  const deletedPage = await call('GET', `tasks/overview/${encodeURIComponent(`ticket:${deletedTicket.id}`)}`)
  expect(deletedPage.status).toBe(404)
})

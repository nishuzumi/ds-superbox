import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { Store } from '../src/app/store.ts'
import { overview, type GuideSummary } from '../src/app/views/overview.ts'
import { SettingsSchema } from '../src/policy.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { localKind } from '../src/sources/local.ts'
import { SourceRegistry } from '../src/sources/registry.ts'

let directory: string
let store: Store
let sources: SourceRegistry
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-overview-guide-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
  sources = new SourceRegistry(() => store.settings())
  sources.register(localKind(() => undefined))
})
afterEach(() => { vi.useRealTimers(); store?.close(); rmSync(directory, { recursive: true, force: true }) })

const catalog: Awaited<ReturnType<HttpHost['models']>> = {
  default: { provider: 'example', model: 'agent' },
  groups: [{ id: 'example', name: 'Example', models: [{ id: 'agent', name: 'Agent' }] }, { id: 'empty', name: 'Empty', models: [] }],
  routableProviders: ['example'],
  failures: [],
}
const links = () => ({ url: '', label: { zh: '', en: '' } })

function overviewRequests(overrides: Partial<Record<'models' | 'vmHost' | 'configured' | 'deployment', unknown>> = {}) {
  let handler!: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: typeof handler }) => {
    handler = route.handler
    return () => {}
  } } }
  registerHttp(ctx as never, {
    store, sources, ready: Promise.resolve(), health: {}, configured: () => false, links: () => links,
    executor: { activeCount: () => 0 }, models: async () => catalog,
    machine: { vmHost: overrides.vmHost ? '/vm-host.json' : '' }, ...overrides,
  } as unknown as HttpHost)
  return async (query = '') => {
    let status = 0
    let body = ''
    await handler({ method: 'GET', url: `/orchestrator/api/overview${query}`, headers: {
      host: '127.0.0.1:3082', 'x-orchestrator-request': '1',
    } } as unknown as IncomingMessage, {
      writeHead: (code: number) => { status = code }, end: (text: string) => { body = text },
    } as unknown as ServerResponse)
    expect(status, body).toBe(200)
    const parsed: { guide: GuideSummary } = JSON.parse(body)
    return parsed.guide
  }
}

const getOverview = (overrides?: Parameters<typeof overviewRequests>[0]) => overviewRequests(overrides)()

it('bypasses the cached guide when the caller explicitly rechecks', async () => {
  vi.useFakeTimers()
  const models = vi.fn(async () => catalog).mockResolvedValueOnce({ ...catalog, groups: [] })
  const request = overviewRequests({ models })
  expect((await request()).model.ready).toBe(false)
  expect((await request()).model.ready).toBe(false)
  expect((await request('?refresh=1')).model.ready).toBe(true)
  expect((await request()).model.ready).toBe(true)
  expect(models).toHaveBeenCalledTimes(2)
})

it('keeps direct overview callers compatible and excludes the local or paused unconfigured source', () => {
  sources.register(feishuKind)
  store.saveSettings(SettingsSchema.parse({ sources: { feishu: { enabled: true, config: {} } } }))
  expect(overview({ store, sources, links }, { feishu: { state: 'paused', detail: 'unset' } }, 'v1', { running: 0, queued: 0 }).guide).toEqual({
    model: { ready: false, providerCount: 0, gatewaySynced: false },
    source: { ready: false, enabledCount: 0, repoCount: 0 },
    vm: { ready: true, configured: false, runningCount: 0, totalCount: 0, perTicketEnabled: false },
    completedCount: 1, totalSteps: 3,
  })
})

it('counts available providers and runs the guide in local mode', async () => {
  sources.register(feishuKind)
  store.saveSettings(SettingsSchema.parse({ sources: {
    feishu: { enabled: true, config: {} }, github: { enabled: true, config: {} },
  } }))
  expect(await getOverview()).toEqual({
    model: { ready: true, providerCount: 1, defaultModel: 'example/agent', gatewaySynced: true },
    source: { ready: true, enabledCount: 1, repoCount: 0 },
    vm: { ready: true, configured: false, runningCount: 0, totalCount: 0, perTicketEnabled: false },
    completedCount: 3, totalSteps: 3,
  })
})

it('matches gateway routes to usable providers and counts running boxes', async () => {
  const adminTruebot = vi.fn(async (_method: string, path: string) => ({ status: 200,
    body: path === '/v1/policy' ? { routes: { 'model-example': {} } } : [{ state: 'running' }, { state: 'exited' }],
  }))
  store.saveSettings(SettingsSchema.parse({ sources: { github: { enabled: false, config: {
    repositories: [{ repository: 'team/project' }],
  } } } }))
  expect(await getOverview({ vmHost: { adminTruebot }, configured: () => true, deployment: { repositories: ['Team/Project'] } })).toEqual({
    model: { ready: true, providerCount: 1, defaultModel: 'example/agent', gatewaySynced: true },
    source: { ready: true, enabledCount: 0, repoCount: 1 },
    vm: { ready: true, configured: true, runningCount: 1, totalCount: 2, perTicketEnabled: false },
    completedCount: 3, totalSteps: 3,
  })
  expect(adminTruebot).toHaveBeenCalledWith('GET', '/v1/policy', undefined, 1000)
  expect(adminTruebot).toHaveBeenCalledWith('GET', '/v1/boxes', undefined, 1000)
})

it('falls back to configured environments and accepts per-ticket provisioning when Truebot is down', async () => {
  store.saveSettings(SettingsSchema.parse({
    executor: { environments: [{ id: 'vm-one', root: '/work', transport: { kind: 'truebot', box: 'vm-one' },
      repo: { path: '/repo' }, dsh: { port: 3082, tokenFile: '/token' }, match: { tag: 'vm-one' } }] },
    sources: { github: { enabled: false, config: { repositories: [{ repository: 'team/project', vmMode: 'per-ticket' }] } } },
  }))
  const adminTruebot = async () => { throw new Error('offline') }
  const models = () => { throw new Error('catalog unavailable') }
  expect(await getOverview({ vmHost: { adminTruebot }, models })).toEqual({
    model: { ready: false, providerCount: 0, gatewaySynced: false },
    source: { ready: true, enabledCount: 0, repoCount: 1 },
    vm: { ready: true, configured: true, runningCount: 0, totalCount: 1, perTicketEnabled: true },
    completedCount: 2, totalSteps: 3,
  })
})

it('returns when the model catalog hangs and keeps an idle hub step incomplete', async () => {
  vi.useFakeTimers()
  const models = () => Promise.withResolvers<never>().promise
  const adminTruebot = async () => ({ status: 200, body: [] })
  const request = getOverview({ vmHost: { adminTruebot }, models })
  await vi.advanceTimersByTimeAsync(1000)
  expect(await request).toMatchObject({ model: { ready: false, gatewaySynced: false },
    vm: { configured: true, ready: false }, completedCount: 0 })
})

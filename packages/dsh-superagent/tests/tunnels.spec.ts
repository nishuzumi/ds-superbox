import { expect, it, vi } from 'vitest'
import type { GithubWebhookStatusView, VmPreviewTunnelView } from '../src/app/api.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'

const webhook: GithubWebhookStatusView = {
  mode: 'cloudflare', status: 'ready', callbackUrl: 'https://webhook.example.test', cloudflaredAvailable: true,
  secretConfigured: true, lastDeliveryAt: null, lastEvent: null, events: [], deliveryCount: 0, repoHooks: [],
}
const preview = (id: string, box = 'worker') => ({
  id, box, port: 8080, status: 'ready' as const, tunnelHost: 'preview.example.test', createdAt: 1, lastActivityAt: 2, idleTimeoutMs: null,
})
const active = preview('active-1')
const protectedPreview = preview('protected_1', 'protected-box')
const list = (...previews: Omit<VmPreviewTunnelView, 'protected'>[]) => ({ status: 200, body: { cloudflaredAvailable: true, maxPreviews: 10, previews } })
const emptyPreviews = { cloudflaredAvailable: false, maxPreviews: 0, items: [] }
const link = { url: 'https://preview.example.test/guest', expiresAt: null }

type Handler = (request: unknown, response: unknown) => Promise<void>
function serve({ configured = true, mode = 'cloudflare' as GithubWebhookStatusView['mode'], enabled = true, withConnection = true } = {}) {
  const adminTruebot = vi.fn<NonNullable<HttpHost['vmHost']>['adminTruebot']>().mockResolvedValue(list(active, protectedPreview))
  let revision = 3
  const blockRevision = vi.fn(() => revision)
  let github = { enabled, config: { webhookMode: mode, webhookUrl: 'https://manual.example.test' } }
  const save = vi.fn(async (_block: string, value: typeof github) => {
    github = value
    return { revision: ++revision }
  })
  let handler!: Handler
  registerHttp({ webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } },
    get: (name: string) => withConnection && name === 'connection' ? {
      admit: ({ headers }: { headers: Record<string, string> }) => headers.cookie
        ? { peer: { principal: { kind: headers.cookie } } } : { rejection: 401 },
    } : undefined,
  } as never, {
    ready: Promise.resolve(),
    store: { settings: () => ({ sources: { github } }), blockRevision },
    githubWebhook: { status: () => webhook },
    settings: { save },
    vmHost: { configured: () => configured, isProtected: (box: string) => box === 'protected-box', adminTruebot },
  } as unknown as HttpHost)

  async function call(method: string, path: string, body?: unknown, headers: Record<string, string | undefined> = {}) {
    let status = 0, text = ''
    await handler({ method, url: `/orchestrator/api/tunnels${path}`,
      headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1', cookie: 'owner', ...headers },
      async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)) },
    }, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) }
  }
  return { adminTruebot, blockRevision, call, save }
}

it('requires a same-origin owner across the tunnel routes', async () => {
  const { call, adminTruebot, save } = serve()
  for (const [method, path] of [['GET', ''], ['POST', '/previews/active-1/links'], ['DELETE', '/previews/active-1'],
    ['POST', '/webhook/stop'], ['POST', '/stop-all']] as const) {
    expect((await call(method, path, undefined, { cookie: undefined })).status).toBe(401)
    expect((await call(method, path, undefined, { cookie: 'manager' })).status).toBe(403)
    expect((await call(method, path, undefined, { origin: 'https://other.example.test' })).status).toBe(403)
  }
  expect(adminTruebot).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  expect((await serve({ withConnection: false }).call('GET', '')).status).toBe(401)
})

it('lists the Webhook and projected VM previews with protection flags', async () => {
  const { call, adminTruebot } = serve()
  adminTruebot.mockResolvedValueOnce(list({ ...active, ...{ openUrl: link.url } }, protectedPreview))
  expect(await call('GET', '')).toEqual({ status: 200, body: { webhook, previews: {
    configured: true, cloudflaredAvailable: true, maxPreviews: 10,
    items: [{ ...active, protected: false }, { ...protectedPreview, protected: true }],
  } } })
  expect(adminTruebot).toHaveBeenCalledExactlyOnceWith('GET', '/v1/previews', undefined, 5_000)
})

it('lists the Webhook when the VM host is unconfigured', async () => {
  const { call, adminTruebot } = serve({ configured: false })
  expect(await call('GET', '')).toEqual({ status: 200, body: { webhook, previews: { ...emptyPreviews, configured: false } } })
  expect(adminTruebot).not.toHaveBeenCalled()
  expect((await call('POST', '/previews/active-1/links')).status).toBe(409)
  expect((await call('DELETE', '/previews/active-1')).status).toBe(409)
})

it('keeps the Webhook visible when the VM preview list fails', async () => {
  const { call, adminTruebot } = serve()
  adminTruebot.mockResolvedValueOnce({ status: 503, body: {} })
    .mockRejectedValueOnce(new DOMException('aborted', 'TimeoutError'))
    .mockRejectedValueOnce(new Error('transport offline'))
    .mockResolvedValueOnce({ status: 200, body: { previews: null } })
  for (const error of ['VM preview service returned HTTP 503', 'VM preview service timed out',
    'Could not reach VM preview service', 'VM preview service returned an invalid list']) {
    expect(await call('GET', '')).toEqual({ status: 200, body: { webhook, previews: { ...emptyPreviews, configured: true, error } } })
  }
})

it.each([['POST', '/links'], ['DELETE', '']])('validates the preview ID and protection for %s', async (method, suffix) => {
  const { call, adminTruebot } = serve()
  for (const id of ['-bad', 'bad%2Fid', 'a'.repeat(65)]) {
    expect((await call(method, `/previews/${id}${suffix}`)).status).toBe(400)
  }
  expect(adminTruebot).not.toHaveBeenCalled()
  expect((await call(method, `/previews/unknown${suffix}`)).status).toBe(404)
  expect((await call(method, `/previews/protected_1${suffix}`)).status).toBe(403)
  expect(adminTruebot.mock.calls).toEqual(Array.from({ length: 2 }, () => ['GET', '/v1/previews', undefined, 5_000]))
})

it('validates link options and forwards valid input, including an empty body', async () => {
  const { call, adminTruebot } = serve()
  const path = '/previews/active-1/links'
  for (const body of [null, { ttlSeconds: 59 }, { ttlSeconds: 604801 }, { ttlSeconds: '60' }, { reusable: 1 },
    { confirm: null }, { extra: true }]) {
    expect((await call('POST', path, body)).status).toBe(400)
  }
  expect(adminTruebot).not.toHaveBeenCalled()
  for (const body of [undefined, { ttlSeconds: null, confirm: true, reusable: false }, { ttlSeconds: 60 }, { ttlSeconds: 604800 }]) {
    adminTruebot.mockResolvedValueOnce(list(active)).mockResolvedValueOnce({ status: 201, body: link })
    expect(await call('POST', path, body)).toEqual({ status: 200, body: link })
    expect(adminTruebot).toHaveBeenLastCalledWith('POST', `/v1${path}`, body ?? {}, 5_000)
  }
  adminTruebot.mockResolvedValueOnce(list(active)).mockResolvedValueOnce({ status: 409, body: { error: 'preview is starting' } })
  expect((await call('POST', path)).status).toBe(409)
})

it('stops an unprotected preview', async () => {
  const { call, adminTruebot } = serve()
  adminTruebot.mockResolvedValueOnce(list(active)).mockResolvedValueOnce({ status: 200, body: { deleted: true, id: active.id } })
  expect(await call('DELETE', `/previews/${active.id}`)).toEqual({ status: 200, body: { stopped: true, id: active.id } })
  expect(adminTruebot).toHaveBeenLastCalledWith('DELETE', `/v1/previews/${active.id}`, undefined, 5_000)
})

it('turns Cloudflare mode off using the panel settings save and current revision', async () => {
  const { call, blockRevision, save } = serve()
  expect(await call('POST', '/webhook/stop')).toEqual({ status: 200, body: { stopped: true, revision: 4 } })
  expect(blockRevision).toHaveBeenCalledExactlyOnceWith('source:github')
  expect(save).toHaveBeenCalledExactlyOnceWith('source:github', {
    enabled: true, config: { webhookMode: 'off', webhookUrl: 'https://manual.example.test' },
  }, 3, 'panel')
  expect(await call('POST', '/webhook/stop')).toEqual({ status: 200, body: { stopped: false, revision: 4 } })
  expect(save).toHaveBeenCalledTimes(1)
})

it.each(['off', 'manual'] as const)('leaves %s mode alone', async mode => {
  const { call, save } = serve({ mode })
  expect(await call('POST', '/webhook/stop')).toEqual({ status: 200, body: { stopped: false, revision: 3 } })
  expect(save).not.toHaveBeenCalled()
})

it('leaves a disabled GitHub source alone even when webhookMode is cloudflare', async () => {
  const { call, save, adminTruebot } = serve({ enabled: false, mode: 'cloudflare' })
  adminTruebot.mockResolvedValueOnce(list())
  expect(await call('POST', '/webhook/stop')).toEqual({ status: 200, body: { stopped: false, revision: 3 } })
  expect(await call('POST', '/stop-all')).toEqual({ status: 200, body: {
    webhookStopped: false, previewsStopped: [], skippedProtected: [], errors: [],
  } })
  expect(save).not.toHaveBeenCalled()
})

it('stops the Webhook and all writable previews despite an individual failure', async () => {
  const { call, adminTruebot } = serve()
  adminTruebot.mockResolvedValueOnce(list(preview('broken'), protectedPreview, active))
    .mockResolvedValueOnce({ status: 503, body: {} }).mockResolvedValueOnce({ status: 200, body: {} })
  expect(await call('POST', '/stop-all')).toEqual({ status: 200, body: {
    webhookStopped: true, previewsStopped: [active.id], skippedProtected: [protectedPreview.id],
    errors: ['Preview broken: VM preview service returned HTTP 503'],
  } })
  expect(adminTruebot.mock.calls.map(([method, path]) => [method, path])).toEqual([
    ['GET', '/v1/previews'], ['DELETE', '/v1/previews/broken'], ['DELETE', `/v1/previews/${active.id}`],
  ])
})

it('continues stopping previews after the Webhook save fails', async () => {
  const { call, save, adminTruebot } = serve()
  save.mockRejectedValueOnce(new Error('write failed'))
  adminTruebot.mockResolvedValueOnce(list(active)).mockResolvedValueOnce({ status: 200, body: {} })
  expect(await call('POST', '/stop-all')).toEqual({ status: 200, body: {
    webhookStopped: false, previewsStopped: [active.id], skippedProtected: [], errors: ['Webhook: write failed'],
  } })
})

it('reports a failed preview list after stopping the Webhook', async () => {
  const { call, adminTruebot } = serve()
  adminTruebot.mockRejectedValueOnce(new DOMException('aborted', 'TimeoutError'))
  expect(await call('POST', '/stop-all')).toEqual({ status: 200, body: {
    webhookStopped: true, previewsStopped: [], skippedProtected: [], errors: ['Preview list: VM preview service timed out'],
  } })
})

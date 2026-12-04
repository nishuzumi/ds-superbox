import { afterEach, expect, it, vi } from 'vitest'
import type { SourceRequestLog } from '../src/sources/host.ts'
import { sanitizeXRequest } from '../src/sources/x-cli.ts'
import { xNewsLiquidClient } from '../src/sources/x-newsliquid.ts'

const token = 'fixture-news-secret'

afterEach(() => vi.unstubAllGlobals())

it('logs HTTP success, status failures, business failures and network errors, but omits active cancellation', async () => {
  const controller = new AbortController()
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: [
      { id: '42', text: token.repeat(2048), screenName: 'Author', createdAt: '2026-12-01T05:00:00Z' },
    ] }))
    .mockResolvedValueOnce(Response.json({ error: token }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ success: false, error: token }))
    .mockRejectedValueOnce(new Error(token))
    .mockImplementationOnce(async () => { controller.abort(); throw new Error(token) })
  vi.stubGlobal('fetch', fetchMock)
  const log = vi.fn<(entry: Omit<SourceRequestLog, 'id'>) => string>().mockReturnValue('log-id')
  const client = xNewsLiquidClient({ newsliquidTokenRef: 'OPENNEWS_TOKEN' }, async () => token, log)
  const onLogged = vi.fn()

  await client.search(`hello ${token}`, undefined, onLogged)
  await expect(client.mentions('Author')).rejects.toThrow('temporarily unavailable')
  await expect(client.search('query')).rejects.toThrow('invalid response')
  await expect(client.search('query')).rejects.toThrow('temporarily unavailable')
  await expect(client.search('query', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })

  expect(onLogged).toHaveBeenCalledExactlyOnceWith('log-id')
  const entries = log.mock.calls.map(([entry]) => entry)
  expect(entries.map(({ capability, statusCode, ok }) => [capability, statusCode, ok])).toEqual([
    ['search', 200, true], ['mentions', 503, false], ['search', 200, false], ['search', undefined, false],
  ])
  expect(entries[0]).toMatchObject({ method: 'POST', transport: 'http', target: '/open/twitter_search',
    request: { headers: { Authorization: 'Bearer [redacted]' }, body: { query: 'hello [redacted]' } },
    response: { success: true, count: 1, sampleIds: ['42'] } })
  expect(entries.every(({ durationMs, response }) => durationMs >= 0 && JSON.stringify(response).length <= 1024)).toBe(true)
  expect(JSON.stringify(entries)).not.toContain(token)
})

it('redacts nested credentials before bounding the serialized response preview', () => {
  const auth = 'fixture-auth-value'
  const ct0 = 'fixture-csrf-value'
  const proxyPassword = ['fixture', 'proxy', 'value'].join('-')
  const log = sanitizeXRequest({ at: '2026-12-01T05:00:00Z', capability: 'search', provider: 'newsliquid', ok: true,
    transport: 'http', method: 'POST', target: '/open/twitter_search', durationMs: 2,
    request: { body: { nested: [{ auth_token: auth, ct0, token, quote: `echo ${auth} ${ct0}` }] } },
    response: { first: token, large: '\\"'.repeat(1500) },
    error: `GET https://proxy-user:${proxyPassword}@example.test failed with ${token}`,
  }, [token, auth, ct0])
  expect(JSON.stringify(log.response).length).toBeLessThanOrEqual(1024)
  expect(log.request).toEqual({ body: { nested: [{ auth_token: '[redacted]', ct0: '[redacted]', token: '[redacted]', quote: 'echo [redacted] [redacted]' }] } })
  for (const secret of [token, auth, ct0, 'proxy-user', proxyPassword]) expect(JSON.stringify(log)).not.toContain(secret)
})

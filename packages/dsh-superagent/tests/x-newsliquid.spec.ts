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

it('fetches the conversation root tweet when a deep reply chain exceeds the 4-hop walk', async () => {
  const byId: Record<string, Record<string, unknown>> = {
    '100': { idStr: '100', text: 'Original root post', userScreenName: 'root_user', createdAt: '2026-12-01T01:00:00Z', conversationIdStr: '100' },
    '102': { idStr: '102', text: 'Hop 4', userScreenName: 'u2', createdAt: '2026-12-01T01:02:00Z', replyId: '101', conversationIdStr: '100' },
    '103': { idStr: '103', text: 'Hop 3', userScreenName: 'u3', createdAt: '2026-12-01T01:03:00Z', replyId: '102', conversationIdStr: '100' },
    '104': { idStr: '104', text: 'Hop 2', userScreenName: 'u4', createdAt: '2026-12-01T01:04:00Z', replyId: '103', conversationIdStr: '100' },
    '105': { idStr: '105', text: 'Latest reply', userScreenName: 'u5', createdAt: '2026-12-01T01:05:00Z', replyId: '104', conversationIdStr: '100' },
  }
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    const { twId } = JSON.parse(String(init?.body)) as { twId: string }
    return Response.json({ data: byId[twId] })
  })
  vi.stubGlobal('fetch', fetchMock)
  const client = xNewsLiquidClient({ newsliquidTokenRef: 'OPENNEWS_TOKEN' }, async () => token)
  const tweets = await client.thread('105', undefined, '100')
  expect(tweets.map(t => t.id)).toEqual(['100', '102', '103', '104', '105'])
  expect(tweets[0]?.text).toBe('Original root post')
  expect(fetchMock).toHaveBeenCalledTimes(5)

  // Already reached root within 4 hops -> no extra root request
  fetchMock.mockClear()
  const shortChain: Record<string, Record<string, unknown>> = {
    '200': { idStr: '200', text: 'Short root', userScreenName: 'root_user', createdAt: '2026-12-01T01:00:00Z', conversationIdStr: '200' },
    '201': { idStr: '201', text: 'Direct reply', userScreenName: 'u1', createdAt: '2026-12-01T01:01:00Z', replyId: '200', conversationIdStr: '200' },
  }
  fetchMock.mockImplementation(async (_url, init) => {
    const { twId } = JSON.parse(String(init?.body)) as { twId: string }
    return Response.json({ data: shortChain[twId] })
  })
  const shortTweets = await client.thread('201', undefined, '200')
  expect(shortTweets.map(t => t.id)).toEqual(['200', '201'])
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

it('falls back to the conversation root tweet when hop-0 lookup fails without duplicating failed root lookups', async () => {
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    const { twId } = JSON.parse(String(init?.body)) as { twId: string }
    if (twId === '300') {
      return Response.json({ data: { idStr: '300', text: 'Original root post', userScreenName: 'root_user', createdAt: '2026-12-01T01:00:00Z', conversationIdStr: '300' } })
    }
    return Response.json({ error: 'bad request' }, { status: 400 })
  })
  vi.stubGlobal('fetch', fetchMock)
  const client = xNewsLiquidClient({ newsliquidTokenRef: 'OPENNEWS_TOKEN' }, async () => token)

  // Hop 0 fails on reply 305, but root 300 succeeds -> returns [300]
  const tweets = await client.thread('305', undefined, '300')
  expect(tweets.map(t => t.id)).toEqual(['300'])
  expect(tweets[0]?.text).toBe('Original root post')
  expect(fetchMock).toHaveBeenCalledTimes(2)

  // Standalone post where id === rootId fails -> does not retry the same ID twice
  fetchMock.mockClear()
  await expect(client.thread('400', undefined, '400')).rejects.toThrow()
  expect(fetchMock).toHaveBeenCalledTimes(1)

  // Both hop 0 and distinct root fail -> throws the original hop-0 error
  fetchMock.mockClear()
  await expect(client.thread('405', undefined, '400')).rejects.toThrow()
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

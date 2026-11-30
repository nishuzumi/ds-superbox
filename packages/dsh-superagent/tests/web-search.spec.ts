import { WebError, type WebSearchProvider } from '@deepseek-ai/dsh-web'
import { afterEach, expect, it, vi } from 'vitest'
import { apply } from '../src/web-search.ts'

const request = { query: 'release notes' }
const source = { url: 'https://example.com/release', title: 'Release notes' }
const messagesResult = () => Response.json({ content: [
  { type: 'web_search_tool_result', content: [{ type: 'web_search_result', ...source }] },
  { type: 'text', text: 'New release.', citations: [{ type: 'web_search_result_location', ...source, cited_text: 'version 2' }] },
] })
const responsesResult = () => Response.json({ output: [
  { type: 'web_search_call', status: 'completed', action: { sources: [{ url: source.url }] } },
  { type: 'message', content: [{ type: 'output_text', text: 'New release.', annotations: [{ type: 'url_citation', ...source }] }] },
], citations: [source.url, 'https://example.com/changelog', 'file:///untrusted'] })

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks() })

function fixture(provider = 'gateway', profile: Record<string, unknown> = {}, settingsPath: readonly string[] = ['providers', provider]) {
  const route = { provider, model: 'first' }
  const state = { requestContext: () => route, profile }
  const entries = [{ provider, settingsNs: 'active-provider', settingsPath }]
  const credentials = { resolve: vi.fn(async (_ref: string): Promise<{ value: string } | undefined> => ({ value: 'resolved-key' })) }
  const launchEnvironment = { get: vi.fn((_name: string): { value: string } | undefined => undefined) }
  const deepseekAccount = { resolveToken: vi.fn(async (_url: string) => 'account-session') }
  const services: Record<string, unknown> = {
    agents: { currentInitiator: () => ({ session: state }) },
    llm: { listConfigurableProviders: () => entries },
    settings: { describe: () => [{ ns: 'active-provider', value: settingsPath.length ? { providers: { [provider]: state.profile } } : state.profile }] },
    credentials, launchEnvironment, deepseekAccount,
  }
  const registerSearchProvider = vi.fn<(provider: WebSearchProvider) => void>()
  apply({ get: (key: string) => services[key], web: { registerSearchProvider } } as never)
  const searchProvider = registerSearchProvider.mock.calls[0]![0]
  expect(searchProvider.id).toBe('model-route')
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
  vi.stubGlobal('fetch', fetch)
  return { search: searchProvider.search, fetch, state, route, credentials, launchEnvironment, deepseekAccount }
}

it('uses Anthropic Messages and adds result citations without duplicating URLs', async () => {
  const t = fixture('anthropic', { baseURL: 'https://gateway.example/anthropic/v1/', headers: { 'x-route': 'active' } })
  t.fetch.mockImplementationOnce(async () => messagesResult())
  expect(await t.search(request)).toEqual({ sources: [{ ...source, snippet: 'version 2' }], content: 'New release.', truncated: false })
  expect(t.credentials.resolve).toHaveBeenCalledWith('ANTHROPIC_API_KEY')
  const [url, init] = t.fetch.mock.calls[0]!
  expect(url).toBe('https://gateway.example/anthropic/v1/messages')
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', signal: expect.any(AbortSignal) })
  expect(Object.fromEntries(new Headers(init.headers))).toMatchObject({
    'anthropic-version': '2023-06-01', 'x-api-key': 'resolved-key', authorization: 'Bearer resolved-key', 'x-route': 'active',
  })
  expect(JSON.parse(String(init.body))).toMatchObject({ model: 'first',
    messages: [{ role: 'user', content: expect.stringContaining(request.query) }],
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }],
  })
})

it('uses OpenAI Responses and combines action sources, annotations and top-level citations', async () => {
  const t = fixture('openai')
  t.fetch.mockImplementation(async () => responsesResult())
  expect(await t.search(request)).toEqual({ sources: [source, { url: 'https://example.com/changelog' }], content: 'New release.', truncated: false })
  expect(await t.search({ ...request, maxResults: 1 })).toMatchObject({ sources: [source], truncated: true })
  const [url, init] = t.fetch.mock.calls[0]!
  expect(url).toBe('https://api.openai.com/v1/responses')
  expect(new Headers(init.headers).get('authorization')).toBe('Bearer resolved-key')
  expect(JSON.parse(String(init.body))).toMatchObject({ model: 'first', input: expect.stringContaining(request.query),
    tools: [{ type: 'web_search' }], include: ['web_search_call.action.sources'],
  })
})

it('discovers protocol support for each model and endpoint and reuses a working protocol', async () => {
  const t = fixture('gateway', { api: 'openai-completions', baseURL: 'https://gateway.example/api/v1', apiKeyEnv: 'GATEWAY_KEY' })
  t.fetch.mockImplementation(async (url, init) => url.endsWith('/messages') ? messagesResult() :
    JSON.parse(String(init.body)).model === 'second' ? responsesResult() : new Response(null, { status: 404 }))
  await t.search(request)
  await t.search(request)
  t.route.model = 'second'
  await t.search(request)
  t.route.model = 'first'
  t.state.profile.baseURL = 'https://alternate.example/v1'
  await t.search(request)
  expect(t.fetch.mock.calls.map(([url]) => url)).toEqual([
    'https://gateway.example/api/v1/responses', 'https://gateway.example/api/v1/messages', 'https://gateway.example/api/v1/messages',
    'https://gateway.example/api/v1/responses', 'https://alternate.example/v1/responses', 'https://alternate.example/v1/messages',
  ])
})

it('briefly memoizes missing endpoints and gateways that ignore the tool', async () => {
  const t = fixture('gateway', { api: 'custom', baseURL: 'https://gateway.example/v1', apiKeyEnv: 'GATEWAY_KEY' })
  t.fetch.mockImplementation(async url => url.endsWith('/messages') ? new Response(null, { status: 501 }) :
    Response.json({ output: [{ type: 'message', content: [{ text: 'Model-only reply' }] }] }))
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000)
  await expect(t.search(request)).rejects.toMatchObject({ code: 'WEB_PROVIDER_UNAVAILABLE' })
  await expect(t.search(request)).rejects.toBeInstanceOf(WebError)
  expect(t.fetch).toHaveBeenCalledTimes(2)
  clock.mockReturnValue(61_001)
  await expect(t.search(request)).rejects.toMatchObject({ code: 'WEB_PROVIDER_UNAVAILABLE' })
  expect(t.fetch).toHaveBeenCalledTimes(4)
})

it('follows live protocol, endpoint, model and authentication settings for Gemini', async () => {
  const t = fixture('gateway', { api: 'openai-responses', baseURL: 'https://gateway.example/v1', apiKeyEnv: 'OLD_KEY' })
  t.fetch.mockImplementationOnce(async () => responsesResult())
    .mockResolvedValueOnce(Response.json({ candidates: [{ content: { parts: [{ text: 'Grounded answer' }] },
      groundingMetadata: { groundingChunks: [{ web: { uri: source.url, title: source.title } }] },
    }] }))
  await t.search(request)
  t.route.model = 'model/preview'
  t.state.profile = { api: 'google-generative-ai', baseURL: 'https://gemini.example/v1beta/', apiKeyEnv: 'VM_TEST_GEMINI_KEY' }
  t.credentials.resolve.mockResolvedValueOnce(undefined)
  t.launchEnvironment.get.mockReturnValueOnce({ value: 'launch-key' })
  vi.stubEnv('VM_TEST_GEMINI_KEY', 'process-key')
  expect(await t.search(request)).toEqual({ sources: [source], content: 'Grounded answer', truncated: false })
  const [url, init] = t.fetch.mock.calls[1]!
  expect(url).toBe('https://gemini.example/v1beta/models/model%2Fpreview:generateContent')
  expect(new Headers(init.headers).get('x-goog-api-key')).toBe('launch-key')
  expect(JSON.parse(String(init.body))).toMatchObject({ tools: [{ google_search: {} }] })
  expect(t.credentials.resolve.mock.calls).toEqual([['OLD_KEY'], ['VM_TEST_GEMINI_KEY']])
})

it('resolves DeepSeek account authentication for the current endpoint', async () => {
  const t = fixture('deepseek-account', { baseURL: 'https://deepseek.example/anthropic' }, [])
  t.fetch.mockImplementationOnce(async () => messagesResult())
  expect(await t.search(request)).toMatchObject({ sources: [source] })
  expect(t.deepseekAccount.resolveToken).toHaveBeenCalledWith('https://deepseek.example/anthropic')
  expect(new Headers(t.fetch.mock.calls[0]![1].headers).get('x-dsh-auth-token')).toBe('account-session')
  expect(t.credentials.resolve).not.toHaveBeenCalled()
})

it('reports route and upstream errors without including upstream data or caching transient failures', async () => {
  const t = fixture('gateway', { apiKeyEnv: 'VM_TEST_SEARCH_KEY' })
  await expect(t.search(request)).rejects.toMatchObject({ code: 'WEB_PROVIDER_UNAVAILABLE', message: expect.stringContaining('endpoint') })
  t.state.profile.baseURL = 'https://gateway.example/v1'
  t.credentials.resolve.mockResolvedValueOnce(undefined)
  vi.stubEnv('VM_TEST_SEARCH_KEY', undefined)
  await expect(t.search(request)).rejects.toMatchObject({ code: 'WEB_PROVIDER_UNAVAILABLE', message: expect.stringContaining('credential') })
  expect(t.fetch).not.toHaveBeenCalled()
  t.fetch.mockResolvedValueOnce(new Response('secret in upstream response', { status: 429 }))
    .mockImplementationOnce(async () => responsesResult())
  await expect(t.search(request)).rejects.toMatchObject({ code: 'WEB_PROVIDER_FAILED', message: 'Model provider web search returned HTTP 429' })
  expect(await t.search(request)).toMatchObject({ sources: [source, { url: 'https://example.com/changelog' }] })
  expect(t.fetch.mock.calls.map(([url]) => url)).toEqual(['https://gateway.example/v1/responses', 'https://gateway.example/v1/responses'])
})

it('honors caller cancellation before fetch and applies the deadline to an in-flight fetch', async () => {
  const t = fixture('openai')
  await expect(t.search(request, AbortSignal.abort())).rejects.toMatchObject({ code: 'WEB_ABORTED' })
  expect(t.fetch).not.toHaveBeenCalled()
  const timeout = new AbortController()
  const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal)
  t.fetch.mockImplementationOnce(async (_url, init) => {
    timeout.abort(new DOMException('timed out', 'TimeoutError'))
    init.signal?.throwIfAborted()
    throw new Error('fetch signal was not aborted')
  })
  await expect(t.search(request, new AbortController().signal)).rejects.toMatchObject({ code: 'WEB_TIMEOUT' })
  expect(deadline).toHaveBeenCalledWith(30_000)
  expect(t.fetch).toHaveBeenCalledTimes(1)
})

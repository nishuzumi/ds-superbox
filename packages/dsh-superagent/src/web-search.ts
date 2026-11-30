import type { Context } from '@deepseek-ai/cordis'
import { WebError, type WebSearchProvider, type WebSearchSource } from '@deepseek-ai/dsh-web'
import { until } from './executor/background.ts'

export const name = 'dsh-superagent-web-search'
export const inject = ['web']

type Protocol = 'responses' | 'messages' | 'gemini'
const protocols: Readonly<Record<string, Protocol>> = {
  'anthropic-messages': 'messages', 'openai-responses': 'responses', 'google-generative-ai': 'gemini',
}
const builtIns = {
  anthropic: { baseURL: 'https://api.anthropic.com', api: 'anthropic-messages', apiKeyEnv: 'ANTHROPIC_API_KEY' },
  openai: { baseURL: 'https://api.openai.com/v1', api: 'openai-responses', apiKeyEnv: 'OPENAI_API_KEY' },
  google: { baseURL: 'https://generativelanguage.googleapis.com/v1beta', api: 'google-generative-ai', apiKeyEnv: 'GEMINI_API_KEY' },
  'deepseek-official': { baseURL: 'https://api.deepseek.com/anthropic', api: 'anthropic-messages', apiKeyEnv: 'DEEPSEEK_API_KEY' },
}
const TIMEOUT_MS = 30_000
const UNSUPPORTED_MS = 60_000
const trimSlash = (url: string) => url.replace(/\/+$/, '')
const messagesRoot = (url: string) => url.endsWith('/v1') ? url : `${url}/v1`
const unavailable = (message: string) => new WebError(message, 'WEB_PROVIDER_UNAVAILABLE')
const failed = (message: string) => new WebError(message, 'WEB_PROVIDER_FAILED')
const record = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : undefined
const records = (value: unknown): Record<string, unknown>[] => Array.isArray(value)
  ? value.filter((item: unknown): item is Record<string, unknown> => Boolean(record(item))) : []
const text = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined

interface Route {
  provider: string
  model: string
  api?: string
  baseURL: string
  headers: Headers
  key?: string
}

interface ProviderDefaults {
  defaultBaseURL?: string
  nativeAuth?: { env: readonly string[] }
}

async function resolveRoute(ctx: Context): Promise<Route> {
  const session = ctx.get('agents')?.currentInitiator()?.session
  const req = session?.requestContext()
  if (!req?.provider || !req.model) throw unavailable('Web search needs an active session model')
  const { provider, model } = req
  const entry = ctx.get('llm')?.listConfigurableProviders().find(item => item.provider === provider)
  // These catalog defaults are supplied by the ACP runtime, newer than the build-time SDK.
  const defaults = entry as ProviderDefaults | undefined
  const ns = entry?.settingsNs ?? 'llm-pi-ai'
  let profile = record(ctx.get('settings')?.describe().find(item => item.ns === ns)?.value)
  for (const part of entry?.settingsPath ?? ['providers', provider]) {
    profile = profile && Object.hasOwn(profile, part) ? record(profile[part]) : undefined
  }
  const selected = records(profile?.models).find(item => item.id === model)
  const account = provider === 'deepseek-account'
  const fallback = account ? builtIns['deepseek-official'] : Object.hasOwn(builtIns, provider) ? builtIns[provider as keyof typeof builtIns] : undefined
  const api = text(selected?.api) ?? text(profile?.api) ?? fallback?.api
  const url = text(selected?.baseURL) ?? text(profile?.baseURL) ?? defaults?.defaultBaseURL ?? fallback?.baseURL
  const endpoint = url && URL.canParse(url) ? new URL(url) : undefined
  if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw unavailable('The active model provider has no usable web search endpoint')
  }
  const baseURL = trimSlash(endpoint.href)
  const headers = new Headers({ 'content-type': 'application/json' })
  for (const [key, value] of Object.entries({ ...record(profile?.headers), ...record(selected?.headers) })) {
    if (typeof value === 'string') headers.set(key, value)
  }
  const keyEnv = text(profile?.apiKeyEnv)
  if (account && !keyEnv) {
    const service = ctx.get('deepseekAccount' as never) as { resolveToken(url: string): Promise<string | undefined> } | undefined
    const token = await service?.resolveToken(baseURL)
    if (!token) throw unavailable('Web search needs a DeepSeek account token for this endpoint')
    headers.set('x-dsh-auth-token', token)
    return { provider, model, api, baseURL, headers }
  }
  const credentials = ctx.get('credentials' as never) as { resolve(ref: string): Promise<{ value: string } | undefined> } | undefined
  const launch = ctx.get('launchEnvironment' as never) as { get(name: string): { value: string } | undefined } | undefined
  const env = keyEnv ? [keyEnv] : defaults?.nativeAuth?.env.length ? defaults.nativeAuth.env : fallback ? [fallback.apiKeyEnv] : []
  for (const ref of env) {
    const key = (await credentials?.resolve(ref))?.value ?? launch?.get(ref)?.value ?? process.env[ref]
    if (text(key)) return { provider, model, api, baseURL, headers, key }
  }
  if (['authorization', 'x-api-key', 'api-key', 'x-goog-api-key'].some(header => headers.get(header))) {
    return { provider, model, api, baseURL, headers }
  }
  throw unavailable('The active model provider has no credential for web search')
}

function nativeRequest(route: Route, protocol: Protocol, query: string) {
  const { baseURL, model, key } = route
  const headers = new Headers(route.headers)
  const prompt = `Search the web for: ${query}`
  if (protocol === 'messages') {
    if (key) { headers.set('x-api-key', key); headers.set('authorization', `Bearer ${key}`) }
    headers.set('anthropic-version', '2023-06-01')
    return { url: `${messagesRoot(baseURL)}/messages`, headers, body: {
      model, max_tokens: 1024, messages: [{ role: 'user', content: prompt }],
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }],
    } }
  }
  if (protocol === 'gemini') {
    if (key) headers.set('x-goog-api-key', key)
    return { url: `${baseURL}/models/${encodeURIComponent(model)}:generateContent`, headers, body: {
      contents: [{ role: 'user', parts: [{ text: prompt }] }], tools: [{ google_search: {} }],
    } }
  }
  if (key) headers.set('authorization', `Bearer ${key}`)
  return { url: `${baseURL}/responses`, headers, body: {
    model, input: prompt, tools: [{ type: 'web_search' }], include: ['web_search_call.action.sources'],
  } }
}

function parse(protocol: Protocol, data: unknown) {
  const payload = record(data)
  const sources = new Map<string, WebSearchSource>()
  const add = (value: unknown) => {
    const item = record(value)
    const url = text(item?.url ?? item?.uri ?? value)
    if (!url || !/^https?:\/\//i.test(url) || !URL.canParse(url)) return
    const title = text(item?.title)
    const snippet = text(item?.snippet ?? item?.cited_text)
    const previous = sources.get(url)
    sources.set(url, { url, ...(title ? { title } : {}), ...(snippet ? { snippet } : {}), ...previous })
  }
  const answer: string[] = []
  const append = (value: unknown) => { const part = text(value); if (part) answer.push(part) }
  let searched = false
  if (protocol === 'messages') {
    for (const block of records(payload?.content)) {
      if (block.type === 'web_search_tool_result') {
        if (!Array.isArray(block.content)) throw failed('The model provider returned a web search tool error')
        searched = true
        for (const result of block.content) add(result)
      }
      if (block.type === 'text') append(block.text)
      for (const citation of records(block.citations)) add(citation)
    }
  } else if (protocol === 'gemini') {
    for (const candidate of records(payload?.candidates)) {
      const grounding = record(candidate.groundingMetadata)
      if (Array.isArray(grounding?.webSearchQueries) && grounding.webSearchQueries.length) searched = true
      for (const chunk of records(grounding?.groundingChunks)) add(chunk.web)
      for (const part of records(record(candidate.content)?.parts)) append(part.text)
    }
  } else {
    for (const item of records(payload?.output)) {
      if (item.type === 'web_search_call') {
        if (item.status === 'failed') throw failed('The model provider returned a web search tool error')
        if (item.status === 'completed') searched = true
        for (const source of records(record(item.action)?.sources)) add(source)
      }
      for (const part of records(item.content)) {
        append(part.text)
        for (const annotation of records(part.annotations)) if (annotation.type === 'url_citation') add(annotation)
      }
    }
    if (Array.isArray(payload?.citations)) for (const citation of payload.citations) add(citation)
  }
  return searched || sources.size ? { sources: [...sources.values()], content: answer.join('\n') || undefined } : undefined
}

export function apply(ctx: Context) {
  const routeCache = new Map<string, { working?: Protocol; unsupported: Partial<Record<Protocol, number>> }>()
  const provider: WebSearchProvider = {
    id: 'model-route',
    available: () => true,
    async search(request, signal) {
      const timeout = AbortSignal.timeout(TIMEOUT_MS)
      const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout
      try {
        deadline.throwIfAborted()
        const route = await until(resolveRoute(ctx), deadline)
        if (!route) deadline.throwIfAborted()
        if (!route) throw unavailable('The active model provider could not be resolved')
        const protocol = route.api && Object.hasOwn(protocols, route.api) ? protocols[route.api] : undefined
        const key = JSON.stringify([route.provider, route.baseURL, route.model])
        let cache = protocol ? undefined : routeCache.get(key)
        if (!protocol && !cache) {
          if (routeCache.size >= 64) routeCache.delete(routeCache.keys().next().value!)
          routeCache.set(key, cache = { unsupported: {} })
        }
        const order: Protocol[] = protocol ? [protocol] : cache?.working === 'messages' ? ['messages', 'responses'] : ['responses', 'messages']
        for (const attempt of order) {
          if ((cache?.unsupported[attempt] ?? 0) > Date.now()) continue
          const { url, headers, body } = nativeRequest(route, attempt, request.query)
          const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: deadline, redirect: 'error' })
          if (!response.ok) {
            void response.body?.cancel().catch(() => {})
            const unsupported = [404, 405, 501].includes(response.status)
            if (cache && (unsupported || [400, 422].includes(response.status))) {
              if (unsupported) cache.unsupported[attempt] = Date.now() + UNSUPPORTED_MS
              continue
            }
            throw failed(`Model provider web search returned HTTP ${response.status}`)
          }
          const payload: unknown = await response.json().catch(() => undefined)
          deadline.throwIfAborted()
          const result = parse(attempt, payload)
          if (result) {
            if (cache) cache.working = attempt
            const sources = result.sources.slice(0, request.maxResults ?? result.sources.length)
            return { ...result, sources, truncated: sources.length < result.sources.length }
          }
          if (cache) cache.unsupported[attempt] = Date.now() + UNSUPPORTED_MS
        }
        throw unavailable('The active model route did not return a native web search result')
      } catch (error) {
        if (signal?.aborted) throw new WebError('Web search cancelled', 'WEB_ABORTED')
        if (timeout.aborted) throw new WebError('Model provider web search timed out', 'WEB_TIMEOUT')
        if (error instanceof WebError) throw error
        throw failed('Could not complete web search through the active model provider')
      }
    },
  }
  ctx.web.registerSearchProvider(provider)
}

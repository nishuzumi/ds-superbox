/** Read-only X adapter for the NewsLiquid REST API. */
import { sanitizeXRequest, summarizeXResponse, XCliError, type XIdentity, type XRequestLogger, type XThreadTweet, type XTweet } from './x-cli.ts'
import type { SourceRequestCapability } from './host.ts'

export const DEFAULT_NEWSLIQUID_BASE_URL = 'https://ai.6551.io'
export const NEWSLIQUID_TOKEN_VALUE = /^[\x21-\x7e]{8,512}$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const RETRYABLE_HTTP_STATUS = new Set([500, 502, 503, 504])
const TRANSIENT_QUERY_ERROR = /query failed|try again later/i
export function isAllowedNewsLiquidBaseUrl(raw: string): boolean {
  const url = URL.parse(raw.trim())
  if (!url || url.username || url.password || url.search || url.hash) return false
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
}
export const normalizeNewsLiquidBaseUrl = (raw?: string): string => (raw?.trim() || DEFAULT_NEWSLIQUID_BASE_URL).replace(/\/+$/, '')

type Config = { newsliquidTokenRef: string; newsliquidBaseUrl?: string }
type Resolve = (ref: string) => Promise<string | undefined>
const HANDLE = /^@?[A-Za-z0-9_]{1,15}$/
const ID = /^[1-9]\d*$/
const invalidData = () => new XCliError(false, false, 'NewsLiquid returned invalid X data')
const abortError = () => new DOMException('The operation was aborted', 'AbortError')
const transientError = () => new XCliError(false, false, 'NewsLiquid is temporarily unavailable (upstream query failed)')
const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

export async function resolveNewsLiquidToken(ref: string, resolve: Resolve): Promise<string> {
  let token: string | undefined
  try { token = await resolve(ref) }
  catch { throw new XCliError(false, false, 'NewsLiquid API token is unavailable') }
  if (!token) throw new XCliError(false, true, 'Set the NewsLiquid API token before enabling NewsLiquid reading', 'newsliquid')
  if (!NEWSLIQUID_TOKEN_VALUE.test(token)) throw new XCliError(false, false, 'Invalid NewsLiquid API token format')
  return token
}

function isRateLimited(packet?: Record<string, unknown>): boolean {
  return [packet?.code, packet?.errorCode, packet?.status, packet?.message, packet?.msg, packet?.error].some(value => {
    const error = recordOf(value)
    if (error) return [error.code, error.status, error.message].some(rateLimitMarker)
    return rateLimitMarker(value)
  })
}

function rateLimitMarker(value: unknown): boolean {
  return value === 429 || typeof value === 'string' && /(?:\b429\b|rate[\s_-]*limit|too[\s_-]*many[\s_-]*requests)/i.test(value)
}

function isTransientHttp(status: number, packet?: Record<string, unknown>): boolean {
  if (RETRYABLE_HTTP_STATUS.has(status)) return true
  if (status !== 400) return false
  return [packet?.error, recordOf(packet?.error)?.message, packet?.message, packet?.msg]
    .some(value => typeof value === 'string' && TRANSIENT_QUERY_ERROR.test(value))
}

function idOf(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && ID.test(value)) return value
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  }
  return undefined
}

function inputHandle(handle: string): string {
  if (!HANDLE.test(handle)) throw new XCliError(false, false, 'Invalid X handle for NewsLiquid')
  return handle.replace(/^@/, '')
}

function safeHandle(token: string, ...values: unknown[]): string | undefined {
  const handle = values.find(value => typeof value === 'string' && HANDLE.test(value) && !value.includes(token)) as string | undefined
  return handle?.replace(/^@/, '')
}

function tweetAuthorHandle(tweet: Record<string, unknown>, token: string): string | undefined {
  const author = recordOf(tweet.author)
  const user = recordOf(tweet.user)
  return safeHandle(token, tweet.userScreenName, tweet.screenName, author?.screenName, author?.username, user?.screenName, user?.username)
}

function tweetAuthorId(tweet: Record<string, unknown>): string | undefined {
  const author = recordOf(tweet.author)
  const user = recordOf(tweet.user)
  return idOf(tweet.userIdStr, tweet.userId, author?.id, user?.idStr, user?.id)
}

function parseTweet(data: unknown, token: string): XTweet
function parseTweet(data: unknown, token: string, allowMissingHandle: true): XThreadTweet
function parseTweet(data: unknown, token: string, allowMissingHandle = false): XThreadTweet {
  const tweet = recordOf(data)
  if (!tweet) throw invalidData()
  const parent = recordOf(tweet.replyStatus)
  const id = idOf(tweet.idStr, tweet.id, tweet.twId)
  const text = typeof tweet.text === 'string' ? tweet.text : tweet.fullText
  const createdAt = [tweet.createdAtISO, tweet.createdAt].find((value): value is string =>
    typeof value === 'string' && Number.isFinite(Date.parse(value)))
  const authorId = tweetAuthorId(tweet)
  const username = tweetAuthorHandle(tweet, token)
  if (!id || (!allowMissingHandle && !username) || !createdAt || typeof text !== 'string' || id.includes(token) || createdAt.includes(token)) throw invalidData()
  const conversationId = idOf(tweet.conversationIdStr, tweet.conversationId)
  const inReplyToStatusId = idOf(tweet.inReplyToStatusIdStr, tweet.inReplyToStatusId, tweet.replyToStatusId, tweet.replyId, parent?.idStr, parent?.id, parent?.twId)
  return {
    id, createdAt, author: username ? { username } : {}, text: text.replaceAll(token, '[redacted]'.includes(token) ? '█' : '[redacted]'),
    ...conversationId && !conversationId.includes(token) ? { conversationId } : {},
    ...inReplyToStatusId && !inReplyToStatusId.includes(token) ? { inReplyToStatusId } : {},
    ...authorId && !authorId.includes(token) ? { authorId } : {},
  }
}

export function xNewsLiquidClient(config: Config, resolve: Resolve, onRequestLog?: XRequestLogger) {
  const baseUrl = normalizeNewsLiquidBaseUrl(config.newsliquidBaseUrl)

  async function request<T>(capability: SourceRequestCapability, endpoint: string, body: Record<string, unknown>,
    parse: (data: unknown, token: string) => T, signal?: AbortSignal, onLogged?: (id: string) => void): Promise<T> {
    if (!isAllowedNewsLiquidBaseUrl(baseUrl)) throw new XCliError(false, false, 'Invalid NewsLiquid API URL')
    const token = await resolveNewsLiquidToken(config.newsliquidTokenRef, resolve)
    const timeout = AbortSignal.timeout(30_000)
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    if (signal?.aborted) throw abortError()
    const at = Date.now()
    const target = `/open/${endpoint}`
    const url = baseUrl + target
    let response: Response | undefined
    const headers = { Authorization: 'Bearer [redacted]', 'Content-Type': 'application/json' }
    const argSummary = typeof body.mentionUser === 'string' ? `@${body.mentionUser}`
      : typeof body.query === 'string' ? body.query
        : typeof body.twId === 'string' ? body.twId
          : typeof body.userId === 'string' ? `user:${body.userId}`
            : typeof body.username === 'string' ? `@${body.username}` : undefined
    const log = (ok: boolean, data: unknown, error?: string) => {
      if (signal?.aborted || !onRequestLog) return
      const id = onRequestLog(sanitizeXRequest({ capability, at: new Date(at).toISOString(), provider: 'newsliquid', ok,
        transport: 'http', method: 'POST', target, ...(argSummary ? { argSummary } : {}),
        statusCode: response?.status, durationMs: Math.max(0, Date.now() - at),
        request: { url, headers, body }, response: data, error }, [token]))
      if (id) onLogged?.(id)
    }
    try {
      let packet: Record<string, unknown> | undefined
      try {
        response = await fetch(url, {
          method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body), signal: requestSignal, redirect: 'error',
        })
        packet = recordOf(await response.json().catch(() => undefined))
        requestSignal.throwIfAborted()
      } catch {
        if (signal?.aborted) throw abortError()
        if (timeout.aborted) throw new XCliError(false, false, 'NewsLiquid request timed out')
        throw transientError()
      }
      if (response.status === 429 || isRateLimited(packet)) throw new XCliError(true, false, 'NewsLiquid rate limit reached')
      const status = packet?.code ?? packet?.status
      const statusText = typeof status === 'number' || typeof status === 'string' ? String(status) : ''
      if (response.status === 401 || response.status === 403 || /^(?:401|403)$/.test(statusText)) {
        throw new XCliError(false, false, 'NewsLiquid rejected the API token')
      }
      if (!response.ok) {
        if (isTransientHttp(response.status, packet)) throw transientError()
        throw new XCliError(false, false, `NewsLiquid request failed (HTTP ${response.status})`)
      }
      const explicitSuccess = packet?.code === 0 || packet?.code === 200 || packet?.success === true || packet?.ok === true
      const allowEmpty = capability === 'mentions' || capability === 'search'
      const missingData = packet?.data === undefined || (packet.data === null && !(allowEmpty && explicitSuccess))
      if (!packet || packet.success === false || packet.ok === false || packet.error || missingData || /^[45]\d\d$/.test(statusText)) {
        throw new XCliError(false, false, 'NewsLiquid returned an API error or invalid response')
      }
      const result = parse(packet.data, token)
      log(true, { success: true, ...(Array.isArray(packet.data) ? summarizeXResponse(packet.data) : {}) })
      return result
    } catch (error) {
      const message = error instanceof XCliError ? error.message : 'NewsLiquid request failed'
      log(false, { success: false, error: message }, message)
      throw error
    }
  }

  async function userInfo(username: string, signal?: AbortSignal): Promise<XIdentity> {
    return request('identity', 'twitter_user_info', { username: inputHandle(username) }, (data, token) => {
      const user = recordOf(data)
      const userId = idOf(user?.userId, user?.id)
      const handle = safeHandle(token, user?.screenName, user?.username)
      if (!handle || !userId || userId.includes(token)) throw invalidData()
      const isBlueVerified = (user?.isBlueVerified ?? user?.verified) === true
      return { handle, userId, isBlueVerified, maxReplyLength: isBlueVerified ? 4000 : 280 }
    }, signal)
  }

  function search(capability: 'mentions' | 'search', filters: Record<string, unknown>, signal?: AbortSignal, onLogged?: (id: string) => void) {
    return request(capability, 'twitter_search', { ...filters, product: 'Latest', maxResults: 20 }, (data, token) => {
      if (data === null) return []
      if (!Array.isArray(data)) throw invalidData()
      return data.map(item => parseTweet(item, token))
    }, signal, onLogged)
  }

  async function hydrateThreadHandles(tweets: XThreadTweet[], signal?: AbortSignal): Promise<void> {
    const handles = new Map<string, string>()
    for (const tweet of tweets) {
      if (tweet.authorId && tweet.author.username) handles.set(tweet.authorId, tweet.author.username)
    }
    const missing = [...new Set(tweets.flatMap(tweet =>
      !tweet.author.username && tweet.authorId && !handles.has(tweet.authorId) ? [tweet.authorId] : []))].slice(0, 8)
    for (const userId of missing) {
      try {
        const handle = await request('thread', 'twitter_user_by_id', { userId }, (data, token) => {
          const user = recordOf(data)
          return safeHandle(token, user?.screenName, user?.username)
        }, signal)
        if (handle) handles.set(userId, handle)
      } catch (error) {
        if (signal?.aborted) throw error
        if (error instanceof XCliError && !error.message.includes('(HTTP 404)')) break
      }
    }
    for (const tweet of tweets) {
      if (!tweet.author.username && tweet.authorId) {
        const handle = handles.get(tweet.authorId)
        if (handle) tweet.author = { username: handle }
      }
    }
  }

  return {
    userInfo,
    async verify(username = 'X', signal?: AbortSignal): Promise<void> { await userInfo(username, signal) },
    mentions: (handle: string, signal?: AbortSignal, onLogged?: (id: string) => void) =>
      search('mentions', { mentionUser: inputHandle(handle), excludeRetweets: true }, signal, onLogged),
    search: (query: string, signal?: AbortSignal, onLogged?: (id: string) => void) => search('search', { query }, signal, onLogged),
    async thread(id: string, signal?: AbortSignal, rootId?: string): Promise<XThreadTweet[]> {
      if (!ID.test(id)) throw new XCliError(false, false, 'Invalid X post ID for NewsLiquid')
      const visited = new Map<string, XThreadTweet>()
      let next: string | undefined = id
      let firstError: unknown
      let failedId: string | undefined
      for (let hop = 0; hop <= 3 && next && !visited.has(next); hop++) {
        try {
          const tweetId: string = next
          const { data, token, first } = await request('thread', 'twitter_tweet_by_id', { twId: tweetId }, (data, token) => {
            const first = parseTweet(data, token, true)
            if (first.id !== tweetId) throw invalidData()
            return { data, token, first }
          }, signal)
          let tweet = first
          let raw = recordOf(data)
          while (!visited.has(tweet.id)) {
            visited.set(tweet.id, tweet)
            next = tweet.inReplyToStatusId
            raw = recordOf(raw?.replyStatus)
            if (!raw || !next || visited.has(next)) break
            try { tweet = parseTweet(raw, token, true) } catch { break }
            if (tweet.id !== next) break
          }
        } catch (error) {
          if (signal?.aborted) throw error
          failedId = next
          if (!visited.size) firstError = error
          break
        }
      }
      const root = rootId && ID.test(rootId) ? rootId : undefined
      if (root && next && root !== failedId && !visited.has(next) && !visited.has(root) && !signal?.aborted) {
        try {
          const rootTweet = await request('thread', 'twitter_tweet_by_id', { twId: root }, (data, token) => {
            const parsed = parseTweet(data, token, true)
            if (parsed.id !== root) throw invalidData()
            return parsed
          }, signal)
          visited.set(rootTweet.id, rootTweet)
        } catch (error) {
          if (signal?.aborted) throw error
        }
      }
      if (!visited.size) throw firstError ?? invalidData()
      const ordered = [...visited.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      await hydrateThreadHandles(ordered, signal)
      return ordered
    },
  }
}

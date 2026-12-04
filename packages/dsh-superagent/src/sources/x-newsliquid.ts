/** Read-only X adapter for the NewsLiquid REST API. */
import { XCliError, type XIdentity, type XTweet } from './x-cli.ts'

export const DEFAULT_NEWSLIQUID_BASE_URL = 'https://ai.6551.io'
export const NEWSLIQUID_TOKEN_VALUE = /^[\x21-\x7e]{8,512}$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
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
const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

export async function resolveNewsLiquidToken(ref: string, resolve: Resolve): Promise<string> {
  let token: string | undefined
  try { token = await resolve(ref) }
  catch { throw new XCliError(false, false, 'NewsLiquid API token is unavailable') }
  if (!token) throw new XCliError(false, true, 'Set the NewsLiquid API token before enabling NewsLiquid reading')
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

function tweetOf(data: unknown, token: string): XTweet {
  const tweet = recordOf(data)
  if (!tweet) throw invalidData()
  const author = recordOf(tweet.author)
  const user = recordOf(tweet.user)
  const parent = recordOf(tweet.replyStatus)
  const id = idOf(tweet.idStr, tweet.id, tweet.twId)
  const text = typeof tweet.text === 'string' ? tweet.text : tweet.fullText
  const createdAt = [tweet.createdAtISO, tweet.createdAt].find((value): value is string =>
    typeof value === 'string' && Number.isFinite(Date.parse(value)))
  const username = safeHandle(token, tweet.userScreenName, tweet.screenName, author?.screenName, author?.username, user?.screenName, user?.username)
  if (!id || !username || !createdAt || typeof text !== 'string' || id.includes(token) || createdAt.includes(token)) throw invalidData()
  const conversationId = idOf(tweet.conversationIdStr, tweet.conversationId)
  const inReplyToStatusId = idOf(tweet.inReplyToStatusIdStr, tweet.inReplyToStatusId, tweet.replyToStatusId, parent?.idStr, parent?.id, parent?.twId)
  const authorId = idOf(tweet.userIdStr, tweet.userId, author?.id, user?.idStr, user?.id)
  return {
    id, createdAt, author: { username }, text: text.replaceAll(token, '[redacted]'.includes(token) ? '█' : '[redacted]'),
    ...conversationId && !conversationId.includes(token) ? { conversationId } : {},
    ...inReplyToStatusId && !inReplyToStatusId.includes(token) ? { inReplyToStatusId } : {},
    ...authorId && !authorId.includes(token) ? { authorId } : {},
  }
}

export function xNewsLiquidClient(config: Config, resolve: Resolve) {
  const baseUrl = normalizeNewsLiquidBaseUrl(config.newsliquidBaseUrl)
  async function request(endpoint: string, body: Record<string, unknown>, signal?: AbortSignal, allowEmptyNullData = false) {
    if (!isAllowedNewsLiquidBaseUrl(baseUrl)) throw new XCliError(false, false, 'Invalid NewsLiquid API URL')
    const token = await resolveNewsLiquidToken(config.newsliquidTokenRef, resolve)
    const timeout = AbortSignal.timeout(30_000)
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    let response: Response
    let packet: Record<string, unknown> | undefined
    try {
      requestSignal.throwIfAborted()
      response = await fetch(`${baseUrl}/open/${endpoint}`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: requestSignal, redirect: 'error',
      })
      packet = recordOf(await response.json().catch(() => undefined))
      requestSignal.throwIfAborted()
    } catch {
      if (signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError')
      if (timeout.aborted) throw new XCliError(false, false, 'NewsLiquid request timed out')
      throw new XCliError(false, false, 'NewsLiquid request failed')
    }
    if (response.status === 429 || isRateLimited(packet)) throw new XCliError(true, false, 'NewsLiquid rate limit reached')
    const status = packet?.code ?? packet?.status
    const statusText = typeof status === 'number' || typeof status === 'string' ? String(status) : ''
    if (response.status === 401 || response.status === 403 || /^(?:401|403)$/.test(statusText)) {
      throw new XCliError(false, false, 'NewsLiquid rejected the API token')
    }
    if (!response.ok) throw new XCliError(false, false, 'NewsLiquid request failed')
    const explicitSuccess = packet?.code === 0 || packet?.code === 200 || packet?.success === true || packet?.ok === true
    const missingData = packet?.data === undefined || (packet.data === null && !(allowEmptyNullData && explicitSuccess))
    if (!packet || packet.success === false || packet.ok === false || packet.error || missingData || /^[45]\d\d$/.test(statusText)) {
      throw new XCliError(false, false, 'NewsLiquid returned an API error or invalid response')
    }
    return { data: packet.data, token }
  }

  async function userInfo(username: string, signal?: AbortSignal): Promise<XIdentity> {
    const { data, token } = await request('twitter_user_info', { username: inputHandle(username) }, signal)
    const user = recordOf(data)
    const userId = idOf(user?.userId, user?.id)
    const handle = safeHandle(token, user?.screenName, user?.username)
    if (!handle || !userId || userId.includes(token)) throw invalidData()
    const isBlueVerified = (user?.isBlueVerified ?? user?.verified) === true
    return { handle, userId, isBlueVerified, maxReplyLength: isBlueVerified ? 4000 : 280 }
  }

  async function search(filters: Record<string, unknown>, signal?: AbortSignal): Promise<XTweet[]> {
    const { data, token } = await request('twitter_search', { ...filters, product: 'Latest', maxResults: 20 }, signal, true)
    if (data === null) return []
    if (!Array.isArray(data)) throw invalidData()
    return data.map(item => tweetOf(item, token))
  }

  return {
    userInfo,
    async verify(username = 'X', signal?: AbortSignal): Promise<void> { await userInfo(username, signal) },
    mentions: (handle: string, signal?: AbortSignal) => search({ mentionUser: inputHandle(handle), excludeRetweets: true }, signal),
    search: (query: string, signal?: AbortSignal) => search({ query }, signal),
    async thread(id: string, signal?: AbortSignal): Promise<XTweet[]> {
      if (!ID.test(id)) throw new XCliError(false, false, 'Invalid X post ID for NewsLiquid')
      const visited = new Map<string, XTweet>()
      let next: string | undefined = id
      for (let hop = 0; hop <= 3 && next && !visited.has(next); hop++) {
        try {
          const { data, token } = await request('twitter_tweet_by_id', { twId: next }, signal)
          let tweet = tweetOf(data, token)
          if (tweet.id !== next) throw invalidData()
          let raw = recordOf(data)
          while (!visited.has(tweet.id)) {
            visited.set(tweet.id, tweet)
            next = tweet.inReplyToStatusId
            raw = recordOf(raw?.replyStatus)
            if (!raw || !next || visited.has(next)) break
            try { tweet = tweetOf(raw, token) } catch { break }
            if (tweet.id !== next) break
          }
        } catch (error) {
          if (signal?.aborted || !visited.size) throw error
          break
        }
      }
      return [...visited.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    },
  }
}

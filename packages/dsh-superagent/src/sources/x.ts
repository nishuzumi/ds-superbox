/** X source configuration, inbound trigger conversion, and the shared draft/auto reply path. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { isoTime, type ChannelRef, type OutboundMessage, type Trigger } from '../core/index.ts'
import { CREDENTIAL_REF_PATTERN, DEFAULT_X_AUTH_TOKEN_REF, DEFAULT_X_CT0_REF, DEFAULT_X_NEWSLIQUID_TOKEN_REF } from '../infra/credentials.ts'
import { family, record } from '../kv.ts'
import { XCliError, xRunner, X_COOKIE_VALUE, xTextLength, type XIdentity, type XRunner, type XTweet } from './x-cli.ts'
import { parseXCookies } from './x-cookies.ts'
import { sourcePollRunsKey, type SourceContext, type SourcePollRun, type SourcePollStream } from './host.ts'
import { pause } from './poll.ts'
import { isAllowedNewsLiquidBaseUrl, NEWSLIQUID_TOKEN_VALUE, normalizeNewsLiquidBaseUrl, resolveNewsLiquidToken, xNewsLiquidClient } from './x-newsliquid.ts'
import type { SourceRegistry } from './registry.ts'

export const X_SOURCE = 'x'
const handle = z.string().trim().regex(/^@?[A-Za-z0-9_]{1,15}$/)
const blankToUndefined = (value: unknown) => typeof value === 'string' && !value.trim() ? undefined : value
export const normalizeHandle = (value: string): string => value.replace(/^@/, '').toLowerCase()
export const XConfigSchema = z.strictObject({
  cli: z.preprocess(blankToUndefined, z.string().trim().min(1).max(500).optional()),
  authTokenRef: z.string().regex(CREDENTIAL_REF_PATTERN).default(DEFAULT_X_AUTH_TOKEN_REF),
  ct0Ref: z.string().regex(CREDENTIAL_REF_PATTERN).default(DEFAULT_X_CT0_REF),
  proxyUrl: z.preprocess(blankToUndefined, z.url({ protocol: /^https?$/ }).optional()),
  readProvider: z.enum(['cookie', 'newsliquid']).default('cookie'),
  newsliquidTokenRef: z.string().regex(CREDENTIAL_REF_PATTERN).default(DEFAULT_X_NEWSLIQUID_TOKEN_REF),
  newsliquidBaseUrl: z.preprocess(blankToUndefined, z.string().trim().refine(isAllowedNewsLiquidBaseUrl, 'NewsLiquid API URL must use HTTPS (or HTTP for localhost) without credentials, query, or fragment').optional()),
  accountHandle: z.preprocess(blankToUndefined, handle.optional()),
  mentions: z.boolean().default(true),
  queries: z.array(z.strictObject({
    query: z.string().trim().min(1).max(512),
    repository: z.preprocess(blankToUndefined, z.string().trim().regex(/^[\w.-]+(?:\/[\w.-]+)?$/).optional()),
    name: z.preprocess(blankToUndefined, z.string().trim().max(100).optional()),
  })).max(32).default([]),
  pollSeconds: z.number().int().min(30).max(600).default(30),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  blockedHandles: z.array(z.union([handle, z.strictObject({ id: handle })])
    .transform(value => typeof value === 'string' ? { id: value } : value)).max(256).default([]),
  replyMode: z.enum(['draft', 'auto']).default('draft'),
  maxRepliesPerHour: z.number().int().min(1).max(120).default(10),
})
export type XConfig = z.infer<typeof XConfigSchema>
export interface XAccountProfile extends XIdentity { checkedAt: string }
type XCredentialRefs = Pick<XConfig, 'authTokenRef' | 'ct0Ref'>
export const xAccountKey = record<{ refs: XCredentialRefs; account: XAccountProfile }>('x-account-profile')
export function xAccount(cached: { refs: XCredentialRefs; account: XAccountProfile } | undefined, refs: XCredentialRefs) {
  return cached?.refs.authTokenRef === refs.authTokenRef && cached.refs.ct0Ref === refs.ct0Ref ? cached.account : undefined
}
export const xProfile = (identity: XIdentity): XAccountProfile => ({ ...identity, checkedAt: new Date().toISOString() })

type NewsLiquidTarget = { ref: string; baseUrl: string }
export const xNewsLiquidTarget = (config: XConfig): NewsLiquidTarget => ({
  ref: config.newsliquidTokenRef, baseUrl: normalizeNewsLiquidBaseUrl(config.newsliquidBaseUrl),
})
export const xNewsLiquidKey = record<NewsLiquidTarget & { verifiedAt: string }>('x-newsliquid-status')
const xNewsLiquidAccountKey = record<NewsLiquidTarget & { handle: string; account: XAccountProfile }>('x-newsliquid-account-profile')
export function xNewsLiquidStatus<T extends NewsLiquidTarget>(cached: T | undefined, config: XConfig): T | undefined {
  const { ref, baseUrl } = xNewsLiquidTarget(config)
  return cached?.ref === ref && cached.baseUrl === baseUrl ? cached : undefined
}

export const XNewsLiquidTokenInput = z.strictObject({ token: z.string().trim().regex(NEWSLIQUID_TOKEN_VALUE) })

export const XCredentialsInput = z.union([
  z.strictObject({ authToken: z.string().max(4096).regex(X_COOKIE_VALUE), ct0: z.string().max(4096).regex(X_COOKIE_VALUE) }),
  z.strictObject({ rawCookie: z.string().min(1).max(65536) }),
])
export function extractXCookies(raw: string): { authToken: string; ct0: string } {
  const { authToken, ct0, invalid } = parseXCookies(raw)
  if (invalid) throw new XDraftError(400, `Invalid ${invalid} cookie`)
  if (!authToken) throw new XDraftError(400, 'Missing auth_token cookie')
  if (!ct0) throw new XDraftError(400, 'Missing ct0 cookie')
  return { authToken, ct0 }
}
export const XAllowedId = handle
export const XDraftStatus = z.enum(['pending', 'sent', 'discarded'])
export interface XDraft {
  id: string; threadKey: string; ticketId?: string; replyToTweetId: string; conversationId: string; authorHandle: string
  text: string; createdAt: string; status: z.infer<typeof XDraftStatus>; sentAt?: string; sentUrl?: string; error?: string
}
export interface XReplies {
  list(filter?: { threadKey?: string; ticketId?: string; status?: XDraft['status'] }): XDraft[]
  outbound(message: OutboundMessage): Promise<'sent' | 'gone'>
  send(id: string, text?: string): Promise<XDraft>
  discard(id: string): XDraft
}
export const xDraftServices = new WeakMap<SourceRegistry, XReplies>()
const draftKey = family<XDraft>('x-draft:')
const sentKey = record<string[]>('x-sent')
const attemptsKey = record<number[]>('x-send-attempts')
const seenKey = record<string[]>('x-seen-tweets')
const lastSearchAtKey = record<number>('x-last-search-at')
export const X_SEARCH_INTERVAL_MS = 30_000
const triggerId = (id: string) => `x:${id}`
export const tweetUrl = (author: string | undefined, id: string) =>
  author ? `https://x.com/${normalizeHandle(author)}/status/${id}` : `https://x.com/i/status/${id}`
export function runnerFor(ctx: SourceContext, config: XConfig): XRunner {
  const resolve = (ref: string) => ctx.resolveCredential?.(ref) ?? Promise.resolve(undefined)
  const cookieRunner = xRunner(config, resolve)
  if (config.readProvider === 'cookie') return cookieRunner
  const newsliquid = xNewsLiquidClient(config, resolve)
  return {
    whoami: config.accountHandle ? signal => newsliquid.userInfo(config.accountHandle!, signal) : cookieRunner.whoami,
    mentions: newsliquid.mentions, search: newsliquid.search, thread: newsliquid.thread, reply: cookieRunner.reply,
  }
}

/** Compiles comma/Chinese-comma separated keywords into an X OR query while preserving native X search syntax. */
export function compileXSearchQuery(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || /\bOR\b/.test(trimmed)) return trimmed
  const terms: string[] = []
  let current = ''
  let quote: string | undefined
  for (const char of trimmed) {
    if (quote) {
      current += char
      if (char === quote) quote = undefined
    } else if (char === '"' || char === "'") {
      quote = char
      current += char
    } else if (char === ',' || char === '，' || char === '、') {
      const part = current.trim()
      if (part) terms.push(part)
      current = ''
    } else current += char
  }
  const tail = current.trim()
  if (tail) terms.push(tail)
  if (terms.length <= 1) return trimmed
  return terms.map(term => /\s/.test(term) && !/^["'(].*["')]$/.test(term) ? `"${term}"` : term).join(' OR ')
}

async function pollIdentity(ctx: SourceContext, config: XConfig, runner: XRunner, signal?: AbortSignal): Promise<XIdentity | undefined> {
  if (config.readProvider === 'newsliquid' && config.accountHandle) {
    const handle = normalizeHandle(config.accountHandle)
    const cached = xNewsLiquidStatus(ctx.state.get(xNewsLiquidAccountKey), config)
    if (cached?.handle === handle && Date.now() - Date.parse(cached.account.checkedAt) < 3600_000) return cached.account
    const account = xProfile(await runner.whoami(signal))
    signal?.throwIfAborted()
    ctx.state.set(xNewsLiquidAccountKey, { ...xNewsLiquidTarget(config), handle, account })
    return account
  }

  const refs = { authTokenRef: config.authTokenRef, ct0Ref: config.ct0Ref }
  const previous = xAccount(ctx.state.get(xAccountKey), refs)
  if (config.readProvider === 'newsliquid') {
    const cookies = await Promise.all([refs.authTokenRef, refs.ct0Ref].map(ref => ctx.resolveCredential?.(ref)))
      .catch(() => { throw new XCliError() })
    if (!cookies.every(Boolean)) {
      if (!config.mentions || config.queries.length) return undefined
      throw new XCliError(false, true, 'Configure X cookies or set an X handle to monitor mentions with NewsLiquid')
    }
    if (previous || !config.mentions) return previous
  }

  const account = await runner.whoami(signal)
  signal?.throwIfAborted()
  if (previous?.handle !== account.handle || previous.userId !== account.userId || previous.isBlueVerified !== account.isBlueVerified
    || Date.now() - Date.parse(previous.checkedAt) >= 3600_000) {
    ctx.state.set(xAccountKey, { refs, account: xProfile(account) })
  }
  return account
}

export async function pollX(ctx: SourceContext, config: XConfig, runner: XRunner, signal?: AbortSignal, searchIntervalMs = 0): Promise<void> {
  signal?.throwIfAborted()
  const startedAt = Date.now()
  const excluded = { seen: 0, self: 0, blocked: 0, filtered: 0 }
  const streams: SourcePollStream[] = []
  let accepted = 0
  let status: SourcePollRun['status'] = 'ok'
  let errorMessage: string | undefined

  async function readStream(stream: SourcePollStream['stream'], label: string, read: () => Promise<XTweet[]>) {
    const previousSearchAt = searchIntervalMs > 0 ? ctx.state.get(lastSearchAtKey) : undefined
    if (searchIntervalMs > 0) {
      const now = Date.now()
      const waitMs = previousSearchAt !== undefined && previousSearchAt <= now ? searchIntervalMs - (now - previousSearchAt) : 0
      if (waitMs > 0) {
        await pause(waitMs, signal ?? new AbortController().signal)
        signal?.throwIfAborted()
      }
      ctx.state.set(lastSearchAtKey, Date.now())
    }
    try {
      const tweets = await read()
      streams.push({ stream, label, ok: true, fetched: tweets.length })
      return tweets
    } catch (error) {
      if (searchIntervalMs > 0 && error instanceof XCliError && error.missingCredentials) ctx.state.set(lastSearchAtKey, previousSearchAt)
      if (signal?.aborted) throw error
      streams.push({ stream, label, ok: false, fetched: 0, error: error instanceof XCliError ? error.message : 'X poll failed' })
      throw error
    }
  }

  try {
    if (config.readProvider === 'newsliquid' && !config.mentions && !config.queries.length) {
      await resolveNewsLiquidToken(config.newsliquidTokenRef, ref => ctx.resolveCredential?.(ref) ?? Promise.resolve(undefined))
      signal?.throwIfAborted()
      return
    }
    const account = await pollIdentity(ctx, config, runner, signal)
    signal?.throwIfAborted()
    const cookieAccount = config.readProvider === 'newsliquid' && config.accountHandle
      ? xAccount(ctx.state.get(xAccountKey), config) : undefined
    const selfAccounts = [account, cookieAccount].filter((item): item is XIdentity => Boolean(item))
    const seen = new Set(ctx.state.get(seenKey) ?? [])
    const blocked = new Set(config.blockedHandles.map(item => normalizeHandle(item.id)))
    const mentions = config.mentions && account
      ? await readStream('mentions', `@${account.handle.replace(/^@/, '')}`, () => runner.mentions(account.handle, signal)) : []
    const addressed = new Set(mentions.map(tweet => tweet.id))
    const entries = new Map<string, { tweet: XTweet; query?: XConfig['queries'][number] }>(mentions.map(tweet => [tweet.id, { tweet }]))
    let queryFailure: { error: unknown } | undefined
    for (const query of config.queries) {
      signal?.throwIfAborted()
      try {
        const tweets = await readStream('queries', query.name || query.query, () => runner.search(compileXSearchQuery(query.query), signal))
        for (const tweet of tweets) {
          if (!entries.get(tweet.id)?.query) entries.set(tweet.id, { tweet, query })
        }
      } catch (error) {
        if (signal?.aborted) throw error
        if (error instanceof XCliError && (error.rateLimited || error.missingCredentials)) {
          queryFailure = { error }
          break
        }
        queryFailure ??= { error }
      }
    }
    signal?.throwIfAborted()
    for (const { tweet, query } of [...entries.values()].sort((a, b) => Date.parse(a.tweet.createdAt) - Date.parse(b.tweet.createdAt))) {
      signal?.throwIfAborted()
      const authorHandle = normalizeHandle(tweet.author.username)
      if (selfAccounts.some(self => tweet.authorId === self.userId || authorHandle === normalizeHandle(self.handle))) {
        excluded.self++
        continue
      }
      if (blocked.has(authorHandle)) {
        excluded.blocked++
        continue
      }
      if (seen.has(tweet.id) || ctx.triggers.get(triggerId(tweet.id))) {
        excluded.seen++
        continue
      }
      const conversationId = tweet.conversationId ?? tweet.id
      const channel = { source: X_SOURCE, thread: `x:${conversationId}`, address: { conversationId, replyToTweetId: tweet.id, authorHandle } }
      const trigger: Trigger = {
        id: triggerId(tweet.id), source: X_SOURCE, threads: [{ source: X_SOURCE, id: conversationId }],
        actor: { source: X_SOURCE, id: authorHandle, username: authorHandle }, human: true,
        ...addressed.has(tweet.id) ? { addressed: 'mention' as const } : {},
        at: isoTime(new Date(tweet.createdAt).toISOString()), text: tweet.text, channel, url: tweetUrl(authorHandle, tweet.id),
        meta: { stream: query ? 'queries' : 'mentions', ...query ? { query: query.query, ...query.repository ? { defaultRepository: query.repository } : {} } : {},
          ...tweet.inReplyToStatusId ? { parentId: tweet.inReplyToStatusId } : {} },
      }
      const result = await ctx.receive(trigger)
      if (result === 'filtered') excluded.filtered++
      else if (result === 'duplicate') excluded.seen++
      else accepted++
      seen.add(tweet.id)
      ctx.state.set(seenKey, [...seen].slice(-2048))
    }
    signal?.throwIfAborted()
    if (queryFailure) {
      if (streams.some(stream => stream.ok)) status = 'partial'
      throw queryFailure.error
    }
  } catch (error) {
    if (status === 'ok') status = 'error'
    errorMessage = error instanceof XCliError ? error.message : 'X poll failed'
    throw error
  } finally {
    if (!signal?.aborted) {
      const key = sourcePollRunsKey(X_SOURCE)
      // If intake fails mid-run, count only entries with a known outcome.
      const fetched = accepted + excluded.seen + excluded.self + excluded.blocked + excluded.filtered
      const run: SourcePollRun = {
        id: randomUUID(), at: new Date(startedAt).toISOString(), durationMs: Math.max(0, Date.now() - startedAt),
        provider: config.readProvider, status, fetched, accepted, excluded, streams,
        ...(errorMessage !== undefined ? { error: errorMessage } : {}),
      }
      ctx.state.set(key, [run, ...(ctx.state.get(key) ?? [])].slice(0, 30))
    }
  }
}

/** An actionable HTTP error from draft operations. */
export class XDraftError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

const X_URL_RE = /https?:\/\/[^\s<>()[\]"'`]*[^\s<>()[\]"'`.,;:!?]/g
export { xTextLength }

export function truncateXReply(input: string, maxLength = 280): string {
  const text = input.trim()
  if (xTextLength(text) <= maxLength) return text
  const urls = text.match(X_URL_RE) ?? []
  const maxBody = maxLength - xTextLength('…')
  let suffix = ''
  for (const url of urls) {
    if (xTextLength(suffix) + xTextLength(url) + 1 <= maxBody) suffix += `\n${url}`
  }
  let remaining = maxBody - xTextLength(suffix)
  let prefix = ''
  for (const char of text.replace(X_URL_RE, '')) {
    remaining -= xTextLength(char)
    if (remaining < 0) break
    prefix += char
  }
  return `${prefix.trimEnd()}…${suffix}`
}

export function xReplies(ctx: SourceContext, allowed: (channel: ChannelRef) => boolean,
  makeRunner: (config: XConfig) => XRunner = config => runnerFor(ctx, config)): XReplies {
  let sendingId: string | undefined
  const state = ctx.state
  function get(id: string) {
    const draft = state.get(draftKey(id))
    if (!draft) throw new XDraftError(404, 'X draft not found')
    return draft
  }
  function target(channel: ChannelRef) {
    const { conversationId, replyToTweetId, authorHandle } = channel.address
    if (channel.source !== X_SOURCE || !conversationId || !replyToTweetId || !authorHandle || channel.thread !== `x:${conversationId}` || !allowed(channel)) return undefined
    const original = ctx.triggers.get(triggerId(replyToTweetId))?.channel
    if (original?.thread !== channel.thread || original.address.authorHandle !== authorHandle || original.address.replyToTweetId !== replyToTweetId) return undefined
    return { conversationId, replyToTweetId, authorHandle }
  }
  async function deliver(id: string, tweetId: string, text: string, config: XConfig) {
    const sent = state.get(sentKey) ?? []
    if (sent.includes(id)) return undefined
    const now = Date.now()
    const attempts = (state.get(attemptsKey) ?? []).filter(at => now - at < 3600_000)
    if (sendingId || attempts.length >= config.maxRepliesPerHour || now - (attempts.at(-1) ?? -Infinity) < 30_000) {
      throw new XDraftError(429, 'X reply rate limit reached')
    }
    if (!text) throw new XDraftError(400, 'X reply text is empty')
    sendingId = id
    try {
      state.set(attemptsKey, [...attempts, now])
      const url = await makeRunner(config).reply(tweetId, text)
      state.set(sentKey, [...sent, id].slice(-2048))
      return url
    } catch (error) {
      if (error instanceof XCliError && error.rateLimited) throw new XDraftError(429, error.message)
      if (error instanceof XCliError && error.missingCredentials) {
        state.set(attemptsKey, attempts)
        throw new XDraftError(409, 'Configure X cookies (auth_token & ct0) to send replies')
      }
      throw error
    } finally { sendingId = undefined }
  }
  return {
    list(filter: { threadKey?: string; ticketId?: string; status?: XDraft['status'] } = {}): XDraft[] {
      return state.keys(draftKey).flatMap(key => {
        const draft = state.get(key)
        return draft && (!filter.threadKey || draft.threadKey === filter.threadKey) && (!filter.ticketId || draft.ticketId === filter.ticketId)
          && (!filter.status || draft.status === filter.status) ? [draft] : []
      }).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    },
    async outbound(message: OutboundMessage): Promise<'sent' | 'gone'> {
      if (state.get(draftKey(message.id)) || state.get(sentKey)?.includes(message.id)) return 'sent'
      const address = target(message.channel)
      if (!address) return 'gone'
      const config = ctx.config<XConfig>(X_SOURCE)
      if (!config) throw new XDraftError(409, 'The X Source is disabled')
      const text = truncateXReply(message.text, xAccount(state.get(xAccountKey), config)?.maxReplyLength)
      if (config.replyMode === 'draft') {
        state.set(draftKey(message.id), { id: message.id, threadKey: `x:${address.conversationId}`, ...address,
          ...message.ticketId ? { ticketId: message.ticketId } : {}, text, createdAt: new Date().toISOString(), status: 'pending' })
      } else await deliver(message.id, address.replyToTweetId, text, config)
      return 'sent'
    },
    async send(id: string, edit?: string): Promise<XDraft> {
      const draft = get(id)
      if (draft.status === 'sent') return draft
      if (draft.status !== 'pending' || sendingId) throw new XDraftError(409, 'X draft cannot be sent now')
      const config = ctx.config<XConfig>(X_SOURCE)
      if (!config || !target({ source: X_SOURCE, thread: draft.threadKey, address: { conversationId: draft.conversationId,
        replyToTweetId: draft.replyToTweetId, authorHandle: draft.authorHandle } })) throw new XDraftError(409, 'X reply target is unavailable')
      const maxLength = xAccount(state.get(xAccountKey), config)?.maxReplyLength ?? 280
      const text = (edit ?? draft.text).trim()
      if (xTextLength(text) > maxLength) throw new XDraftError(400, `X reply exceeds the ${maxLength}-character limit`)
      try {
        const url = await deliver(id, draft.replyToTweetId, text, config)
        const { error: _error, ...prior } = draft
        const updated: XDraft = { ...prior, text, status: 'sent', sentAt: new Date().toISOString(), ...url ? { sentUrl: url } : {} }
        state.set(draftKey(id), updated)
        return updated
      } catch (error) {
        state.set(draftKey(id), { ...draft, error: error instanceof Error ? error.message : 'X reply failed' })
        throw error
      }
    },
    discard(id: string): XDraft {
      const draft = get(id)
      if (draft.status === 'discarded') return draft
      if (draft.status !== 'pending' || sendingId === id) throw new XDraftError(409, 'X draft cannot be discarded now')
      const updated: XDraft = { ...draft, status: 'discarded' }
      state.set(draftKey(id), updated)
      return updated
    },
  }
}

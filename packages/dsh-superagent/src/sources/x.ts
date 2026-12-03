/** X source configuration, inbound trigger conversion, and the shared draft/auto reply path. */
import { z } from 'zod'
import { isoTime, type ChannelRef, type OutboundMessage, type Trigger } from '../core/index.ts'
import { CREDENTIAL_REF_PATTERN, DEFAULT_X_AUTH_TOKEN_REF, DEFAULT_X_CT0_REF } from '../infra/credentials.ts'
import { family, record } from '../kv.ts'
import { BirdError, birdRunner, X_COOKIE_VALUE, xTextLength, type BirdRunner, type XIdentity, type XTweet } from './x-bird.ts'
import type { SourceContext } from './host.ts'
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
  mentions: z.boolean().default(true),
  queries: z.array(z.strictObject({ query: z.string().trim().min(1).max(512),
    repository: z.string().trim().regex(/^[\w.-]+(?:\/[\w.-]+)?$/), name: z.string().trim().max(100).optional() })).max(32).default([]),
  pollSeconds: z.number().int().min(30).max(600).default(90),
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

export const XCredentialsInput = z.union([
  z.strictObject({ authToken: z.string().max(4096).regex(X_COOKIE_VALUE), ct0: z.string().max(4096).regex(X_COOKIE_VALUE) }),
  z.strictObject({ rawCookie: z.string().min(1).max(65536) }),
])
export function extractXCookies(raw: string): { authToken: string; ct0: string } {
  const values = new Map<string, string>()
  const header = /(?:^|\s)(?:-b|--cookie|-H|--header)(?:[=\t ]+)(?:\$)?(['"])([\s\S]*?)\1/g
  const input = /^\s*curl\s/.test(raw) ? Array.from(raw.matchAll(header), match =>
    /^-(?:H|-header)[=\s]/.test(match[0].trimStart()) && !/^Cookie:/i.test(match[2] ?? '') ? '' : match[2]).join(';') : raw
  const pairs = /(?:^|;)\s*(?:Cookie:[\t ]*)?(auth_token|ct0)=([^;]*)/gi
  for (const match of input.matchAll(pairs)) {
    const name = match[1]!
    if (name !== 'auth_token' && name !== 'ct0') continue
    const value = match[2]!.replace(/^[\t ]+|[\t ]+$/g, '').replace(/^(['"])(.*)\1$/, '$2')
    if (!X_COOKIE_VALUE.test(value) || value.length > 4096 || (values.has(name) && values.get(name) !== value)) {
      throw new XDraftError(400, `Invalid ${name} cookie`)
    }
    values.set(name, value)
  }
  const authToken = values.get('auth_token')
  const ct0 = values.get('ct0')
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
const triggerId = (id: string) => `x:${id}`
export const tweetUrl = (author: string, id: string) => `https://x.com/${normalizeHandle(author)}/status/${id}`
export const runnerFor = (ctx: SourceContext, config: XConfig): BirdRunner => birdRunner(config, ref => ctx.resolveCredential?.(ref) ?? Promise.resolve(undefined))

export async function pollX(ctx: SourceContext, config: XConfig, runner: BirdRunner, signal?: AbortSignal): Promise<void> {
  const account = await runner.whoami(signal)
  signal?.throwIfAborted()
  const previous = xAccount(ctx.state.get(xAccountKey), config)
  if (previous?.handle !== account.handle || previous.userId !== account.userId || previous.isBlueVerified !== account.isBlueVerified
    || Date.now() - Date.parse(previous.checkedAt) >= 3600_000) {
    ctx.state.set(xAccountKey, { refs: { authTokenRef: config.authTokenRef, ct0Ref: config.ct0Ref }, account: xProfile(account) })
  }
  const seen = new Set(ctx.state.get(seenKey) ?? [])
  const blocked = new Set(config.blockedHandles.map(item => normalizeHandle(item.id)))
  const mentions = config.mentions ? await runner.mentions(signal) : []
  const addressed = new Set(mentions.map(tweet => tweet.id))
  const entries = new Map<string, { tweet: XTweet; query?: XConfig['queries'][number] }>(mentions.map(tweet => [tweet.id, { tweet }]))
  for (const query of config.queries) {
    for (const tweet of await runner.search(query.query, signal)) {
      if (!entries.get(tweet.id)?.query) entries.set(tweet.id, { tweet, query })
    }
  }
  for (const { tweet, query } of [...entries.values()].sort((a, b) => Date.parse(a.tweet.createdAt) - Date.parse(b.tweet.createdAt))) {
    signal?.throwIfAborted()
    const authorHandle = normalizeHandle(tweet.author.username)
    if (tweet.authorId === account.userId || authorHandle === normalizeHandle(account.handle) || blocked.has(authorHandle)
      || seen.has(tweet.id) || ctx.triggers.get(triggerId(tweet.id))) continue
    const conversationId = tweet.conversationId ?? tweet.id
    const channel = { source: X_SOURCE, thread: `x:${conversationId}`, address: { conversationId, replyToTweetId: tweet.id, authorHandle } }
    const trigger: Trigger = {
      id: triggerId(tweet.id), source: X_SOURCE, threads: [{ source: X_SOURCE, id: conversationId }],
      actor: { source: X_SOURCE, id: authorHandle, username: authorHandle }, human: true,
      ...addressed.has(tweet.id) ? { addressed: 'mention' as const } : {},
      at: isoTime(new Date(tweet.createdAt).toISOString()), text: tweet.text, channel, url: tweetUrl(authorHandle, tweet.id),
      meta: { stream: query ? 'queries' : 'mentions', ...query ? { query: query.query, defaultRepository: query.repository } : {},
        ...tweet.inReplyToStatusId ? { parentId: tweet.inReplyToStatusId } : {} },
    }
    await ctx.receive(trigger)
    seen.add(tweet.id)
    ctx.state.set(seenKey, [...seen].slice(-2048))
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
  makeRunner: (config: XConfig) => BirdRunner = config => runnerFor(ctx, config)): XReplies {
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
      if (error instanceof BirdError && error.rateLimited) throw new XDraftError(429, error.message)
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

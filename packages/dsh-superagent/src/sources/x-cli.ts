/** Host-only twitter-cli subprocess adapter. Cookies are resolved afresh and passed only in the child environment. */
import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { X_COOKIE_VALUE } from './x-cookies.ts'

const Handle = z.string().regex(/^@?[A-Za-z0-9_]{1,15}$/)
const Id = z.string().regex(/^\d+$/)
const blank = (value: unknown) => value === null || (typeof value === 'string' && !value.trim()) ? undefined : value
const OptionalId = z.preprocess(blank, Id.optional())
const OptionalHandle = z.preprocess(blank, Handle.optional())
const ValidDate = z.string().refine(value => Number.isFinite(Date.parse(value)))
const OptionalDate = z.preprocess(blank, ValidDate.optional())
const StatusUrl = z.string().regex(/^https:\/\/(?:x|twitter)\.com\/(?:i|[A-Za-z0-9_]{1,15})\/status\/\d+$/)
const ErrorEnvelope = z.object({ ok: z.literal(false), error: z.object({ code: z.string().optional() }).optional() })
const Envelope = <T extends z.ZodType>(data: T) => z.object({ ok: z.literal(true), data })
const WhoamiData = Envelope(z.object({
  user: z.object({
    id: Id,
    username: OptionalHandle,
    screenName: OptionalHandle,
    verified: z.boolean().optional(),
  }).refine(user => Boolean(user.screenName ?? user.username)),
}))
const RawTweet = z.object({
  id: Id,
  conversationId: OptionalId,
  inReplyToStatusId: OptionalId,
  text: z.string(),
  createdAtISO: OptionalDate,
  createdAt: OptionalDate,
  author: z.object({
    id: OptionalId,
    screenName: OptionalHandle,
    username: OptionalHandle,
  }).refine(author => Boolean(author.screenName ?? author.username)),
}).refine(tweet => Boolean(tweet.createdAtISO ?? tweet.createdAt))
const TweetsData = Envelope(z.array(RawTweet))
const ReplyData = Envelope(z.object({
  success: z.boolean().optional(),
  id: OptionalId,
  url: StatusUrl.optional(),
}))

export { X_COOKIE_VALUE }
export const xTextLength = (value: string): number => {
  let length = 0
  for (const char of value) length += /[\u0000-\u10ff\u2000-\u200d\u2010-\u201f\u2032-\u2037]/u.test(char) ? 1 : 2
  return length
}
export interface XIdentity { handle: string; userId: string; isBlueVerified: boolean; maxReplyLength: 280 | 4000 }
export interface XTweet {
  id: string
  conversationId?: string
  inReplyToStatusId?: string
  text: string
  createdAt: string
  authorId?: string
  author: { username: string }
}
export type XThreadTweet = Omit<XTweet, 'author'> & { author: { username?: string } }
export interface XRunner {
  whoami(signal?: AbortSignal): Promise<XIdentity>
  mentions(handle: string, signal?: AbortSignal): Promise<XTweet[]>
  search(query: string, signal?: AbortSignal): Promise<XTweet[]>
  thread(id: string, signal?: AbortSignal): Promise<XThreadTweet[]>
  reply(id: string, text: string): Promise<string | undefined>
}

/** A sanitized X provider failure classified for polling backoff or credential setup. */
export class XCliError extends Error {
  constructor(readonly rateLimited = false, readonly missingCredentials = false, message?: string) {
    super(message ?? (missingCredentials ? 'Set both X credential references before enabling the Source' : rateLimited ? 'X rate limit reached' : 'X CLI request failed'))
  }
}

function isRateLimited(stdout: string, stderr: string): boolean {
  try {
    const parsed = ErrorEnvelope.safeParse(JSON.parse(stdout))
    if (parsed.success && parsed.data.error?.code === 'rate_limited') return true
  } catch { /* non-JSON output falls through to text matching */ }
  return /\b429\b|rate.?limit|too many requests/i.test(`${stdout}\n${stderr}`)
}

function parseEnvelope<T>(output: string, schema: z.ZodType<{ ok: true; data: T }>, invalidMessage?: string): T {
  let raw: unknown
  try { raw = JSON.parse(output) }
  catch { throw invalidMessage ? new Error(invalidMessage) : new XCliError() }
  const failure = ErrorEnvelope.safeParse(raw)
  if (failure.success) throw new XCliError(failure.data.error?.code === 'rate_limited')
  const parsed = schema.safeParse(raw)
  if (!parsed.success) throw invalidMessage ? new Error(invalidMessage) : new XCliError()
  return parsed.data.data
}

let fallbackHome: string | undefined
function cliHome(): string {
  const configured = process.env.DSH_HOME?.trim()
  const dir = configured ? join(configured, 'x-cli-home') : (fallbackHome ??= mkdtempSync(join(tmpdir(), 'dsh-x-cli-')))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  return dir
}

export function xRunner(config: { cli?: string; authTokenRef: string; ct0Ref: string; proxyUrl?: string },
  resolve: (ref: string) => Promise<string | undefined>): XRunner {
  async function run(args: string[], signal?: AbortSignal): Promise<string> {
    const [auth, ct0] = await Promise.all([config.authTokenRef, config.ct0Ref].map(ref => resolve(ref))).catch(() => { throw new XCliError() })
    if (!auth || !ct0) throw new XCliError(false, true)
    if (!X_COOKIE_VALUE.test(auth) || !X_COOKIE_VALUE.test(ct0)) throw new XCliError()
    if (args.some(arg => [auth, ct0].some(secret => arg.includes(secret)))) throw new Error('X CLI argument contains an X credential')
    const cli = config.cli ?? 'twitter'
    const proxy = config.proxyUrl
    const home = cliHome()
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: home,
      XDG_CACHE_HOME: home,
      PYTHONUTF8: '1',
      TWITTER_AUTH_TOKEN: auth,
      TWITTER_CT0: ct0,
      ...(proxy ? { TWITTER_PROXY: proxy } : {}),
    }
    const result = Promise.withResolvers<string>()
    execFile(cli, args, { cwd: home, env, signal, timeout: 45_000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        result.reject(signal?.aborted
          ? (signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted', 'AbortError'))
          : new XCliError(isRateLimited(stdout, stderr)))
        return
      }
      result.resolve([auth, ct0].reduce((output, secret) => output.replaceAll(secret, '[redacted]'), stdout))
    })
    return result.promise
  }

  async function tweets(args: string[], signal?: AbortSignal): Promise<XTweet[]> {
    const data = parseEnvelope(await run(args, signal), TweetsData, 'X CLI returned invalid tweet data')
    return data.map(item => ({
      id: item.id,
      ...item.conversationId ? { conversationId: item.conversationId } : {},
      ...item.inReplyToStatusId ? { inReplyToStatusId: item.inReplyToStatusId } : {},
      text: item.text,
      createdAt: (item.createdAtISO ?? item.createdAt)!,
      ...item.author.id ? { authorId: item.author.id } : {},
      author: { username: (item.author.screenName ?? item.author.username)!.replace(/^@/, '') },
    }))
  }

  return {
    async whoami(signal) {
      const data = parseEnvelope(await run(['whoami', '--json'], signal), WhoamiData)
      const { id, screenName, username, verified } = data.user
      const isBlueVerified = Boolean(verified)
      return { handle: (screenName ?? username)!.replace(/^@/, ''), userId: id, isBlueVerified, maxReplyLength: isBlueVerified ? 4000 : 280 }
    },
    mentions(handle, signal) {
      const clean = Handle.parse(handle).replace(/^@/, '')
      return tweets(['search', '--type', 'Latest', '--max', '20', '--exclude', 'retweets', '--json', '--', `@${clean}`], signal)
    },
    search: (query, signal) => tweets(['search', '--type', 'Latest', '--max', '20', '--json', '--', query], signal),
    thread: (id, signal) => tweets(['tweet', Id.parse(id), '--max', '40', '--json'], signal),
    async reply(id, text) {
      const data = parseEnvelope(await run(['reply', '--json', '--', Id.parse(id), text]), ReplyData)
      if (data.success === false) throw new XCliError()
      return data.url ?? (data.id ? `https://x.com/i/status/${data.id}` : undefined)
    },
  }
}

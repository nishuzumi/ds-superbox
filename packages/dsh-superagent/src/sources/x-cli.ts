/** Host-only twitter-cli subprocess adapter. Cookies are resolved afresh and passed only in the child environment. */
import { execFile, type ExecFileException } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { X_COOKIE_VALUE } from './x-cookies.ts'
import type { SourceRequestCapability, SourceRequestLog } from './host.ts'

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
export type XRequestLogger = (entry: Omit<SourceRequestLog, 'id'>) => string | void
type OnLogged = (id: string) => void

export function xProxySecrets(proxy?: string): string[] {
  const url = proxy ? URL.parse(proxy) : null
  return [url?.username, url?.password].flatMap(value => {
    if (!value) return []
    try { return [value, decodeURIComponent(value)] } catch { return [value] }
  })
}

export function sanitizeXRequest(entry: Omit<SourceRequestLog, 'id'>, credentials: readonly (string | undefined)[] = []) {
  const secrets = [...new Set(credentials.flatMap(value => {
    if (!value) return []
    try { return [value, encodeURIComponent(value)] } catch { return [value] }
  }))].sort((a, b) => b.length - a.length)
  const clean = (raw: string) => {
    const value = secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), raw)
      .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
    return secrets.some(secret => value.includes(secret)) ? '' : value
  }
  const scrub = (value: unknown): unknown => {
    if (typeof value === 'string') return clean(value).slice(0, 1024)
    if (Array.isArray(value)) return value.map(scrub)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [clean(key),
      /^(?:authorization|cookie|auth|auth[_-]?token|ct0|token|opennews_token|twitter_auth_token|twitter_ct0|proxyurl)$/i.test(key)
        ? (key === 'Authorization' ? 'Bearer [redacted]' : '[redacted]') : scrub(item)]))
    return value
  }
  const safe = { ...entry, request: scrub(entry.request) as SourceRequestLog['request'],
    ...(entry.argSummary === undefined ? {} : { argSummary: clean(entry.argSummary).slice(0, 120) }),
    ...(entry.error === undefined ? {} : { error: clean(entry.error).slice(0, 512) }),
    ...(entry.outcome?.sentUrl ? { outcome: { ...entry.outcome, sentUrl: clean(entry.outcome.sentUrl) } } : {}),
  }
  if (entry.response === undefined) return safe
  const response = scrub(entry.response)
  const json = JSON.stringify(response)
  let preview = json.slice(0, 1022)
  while (JSON.stringify(preview).length > 1024) preview = preview.slice(0, Math.floor(preview.length / 2))
  return { ...safe, response: json.length <= 1024 ? response : preview }
}

export function summarizeXResponse(value: unknown[]): { count: number; sampleIds: string[] } {
  return { count: value.length, sampleIds: value.slice(0, 5).flatMap(item => {
    const tweet = item as { idStr?: unknown; id?: unknown; twId?: unknown } | null
    const id = tweet?.idStr ?? tweet?.id ?? tweet?.twId
    return typeof id === 'number' || typeof id === 'string' && /^\d+$/.test(id) ? [String(id).slice(0, 32)] : []
  }) }
}

export interface XRunner {
  whoami(signal?: AbortSignal): Promise<XIdentity>
  cookieIdentity?(signal?: AbortSignal): Promise<XIdentity>
  newsIdentity?(handle: string, signal?: AbortSignal): Promise<XIdentity>
  mentions(handle: string, signal?: AbortSignal, onLogged?: OnLogged): Promise<XTweet[]>
  search(query: string, signal?: AbortSignal, onLogged?: OnLogged): Promise<XTweet[]>
  thread(id: string, signal?: AbortSignal, rootId?: string): Promise<XThreadTweet[]>
  reply(id: string, text: string): Promise<string | undefined>
}

/** A sanitized X provider failure classified for polling backoff or credential setup. */
export class XCliError extends Error {
  constructor(readonly rateLimited = false, readonly missingCredentials = false, message?: string,
    readonly provider?: SourceRequestLog['provider']) {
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
  resolve: (ref: string) => Promise<string | undefined>, onRequestLog?: XRequestLogger): XRunner {
  async function run<T>(capability: SourceRequestCapability, args: string[], parse: (output: string) => T,
    signal?: AbortSignal, onLogged?: OnLogged): Promise<T> {
    const [auth, ct0] = await Promise.all([config.authTokenRef, config.ct0Ref].map(ref => resolve(ref))).catch(() => { throw new XCliError() })
    if (!auth || !ct0) throw new XCliError(false, true, undefined, 'cookie')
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
    signal?.throwIfAborted()
    const started = Date.now()
    const target = `twitter ${args[0]}`
    const secrets = [auth, ct0, ...xProxySecrets(proxy)]
    const argSummary = capability === 'reply' ? args.at(-1)
      : capability === 'mentions' || capability === 'search' || capability === 'thread' ? args[1]
        : undefined
    const log = (ok: boolean, exitCode: number | undefined, response: unknown, error?: string, sentUrl?: string) => {
      if (signal?.aborted || !onRequestLog) return
      const id = onRequestLog(sanitizeXRequest({
        at: new Date(started).toISOString(), capability, provider: 'cookie', ok, transport: 'cli', method: 'CLI', target,
        durationMs: Math.max(0, Date.now() - started), exitCode, response, error,
        ...(argSummary ? { argSummary } : {}),
        request: { command: capability === 'reply' ? `${target} ${args.at(-2)} [reply text omitted]` : `twitter ${args.join(' ')}`,
          credentials: { TWITTER_AUTH_TOKEN: '[redacted]', TWITTER_CT0: '[redacted]' } },
        ...(sentUrl ? { outcome: { sentUrl } } : {}),
      }, secrets))
      if (id) onLogged?.(id)
    }
    const result = Promise.withResolvers<{ error: ExecFileException | null; stdout: string; stderr: string }>()
    execFile(cli, args, { cwd: home, env, signal, timeout: 45_000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      result.resolve({ error, stdout, stderr })
    })
    const execution = await result.promise
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted', 'AbortError')
    if (execution.error) {
      const failure = new XCliError(isRateLimited(execution.stdout, execution.stderr))
      const code = execution.error.code
      log(false, typeof code === 'number' ? code : undefined, { ok: false, error: failure.message }, failure.message)
      throw failure
    }
    let data: T
    try {
      data = parse([auth, ct0].reduce((output, secret) => output.replaceAll(secret, '[redacted]'), execution.stdout))
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : 'X CLI request failed'
      log(false, 0, { ok: false, error: message }, message)
      throw failure
    }
    const url = capability === 'reply' && typeof data === 'string' ? data : undefined
    const summary = Array.isArray(data) ? summarizeXResponse(data) : url ? { url } : {}
    log(true, 0, { ok: true, ...summary }, undefined, url)
    return data
  }

  async function tweets(capability: 'mentions' | 'search' | 'thread', args: string[], signal?: AbortSignal, onLogged?: OnLogged): Promise<XTweet[]> {
    const data = await run(capability, args, output => parseEnvelope(output, TweetsData, 'X CLI returned invalid tweet data'), signal, onLogged)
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
      const data = await run('identity', ['whoami', '--json'], output => parseEnvelope(output, WhoamiData), signal)
      const { id, screenName, username, verified } = data.user
      const isBlueVerified = Boolean(verified)
      return { handle: (screenName ?? username)!.replace(/^@/, ''), userId: id, isBlueVerified, maxReplyLength: isBlueVerified ? 4000 : 280 }
    },
    mentions(handle, signal, onLogged) {
      const clean = Handle.parse(handle).replace(/^@/, '')
      return tweets('mentions', ['search', '--type', 'Latest', '--max', '20', '--exclude', 'retweets', '--json', '--', `@${clean}`], signal, onLogged)
    },
    search: (query, signal, onLogged) => tweets('search', ['search', '--type', 'Latest', '--max', '20', '--json', '--', query], signal, onLogged),
    thread: (id, signal) => tweets('thread', ['tweet', Id.parse(id), '--max', '40', '--json'], signal),
    async reply(id, text) {
      return run('reply', ['reply', '--json', '--', Id.parse(id), text], output => {
        const data = parseEnvelope(output, ReplyData)
        if (data.success === false) throw new XCliError()
        return data.url ?? (data.id ? `https://x.com/i/status/${data.id}` : undefined)
      })
    },
  }
}

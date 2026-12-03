/** Host-only Bird subprocess adapter. Cookies are resolved afresh and passed only in the child environment. */
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { createRuntimeQueryIdStore as CreateQueryIdStore, runtimeQueryIds as RuntimeQueryIds } from '@steipete/bird/dist/lib/runtime-query-ids.js'
import type { buildTweetCreateFeatures as BuildTweetFeatures } from '@steipete/bird/dist/lib/twitter-client-features.js'
import { fetch as proxyFetch, ProxyAgent } from 'undici'
import { z } from 'zod'
import { X_COOKIE_VALUE } from './x-cookies.ts'

const require = createRequire(import.meta.url)
const Handle = z.string().regex(/^@?[A-Za-z0-9_]{1,15}$/)
const Id = z.string().regex(/^\d+$/)
const Identity = z.object({ handle: Handle, userId: Id })
const Premium = z.object({ ext_is_blue_verified: z.boolean().optional(), is_blue_verified: z.boolean().optional() })
const NoteTweet = z.object({ tweet_results: z.object({ result: z.object({ rest_id: Id }) }) })
const Note = z.object({ errors: z.array(z.object({ code: z.number().optional() })).optional(),
  data: z.object({ notetweet_create: NoteTweet.nullish(), create_note_tweet: NoteTweet.nullish(), create_tweet: NoteTweet.nullish() }).nullish() })
export { X_COOKIE_VALUE }
export const xTextLength = (value: string): number => {
  let length = 0
  for (const char of value) length += /[\u0000-\u10ff\u2000-\u200d\u2010-\u201f\u2032-\u2037]/u.test(char) ? 1 : 2
  return length
}
export interface XIdentity { handle: string; userId: string; isBlueVerified: boolean; maxReplyLength: 280 | 4000 }
interface XCookies { authToken: string; ct0: string }
const Tweet = z.object({ id: Id, conversationId: Id.optional(), inReplyToStatusId: Id.optional(), text: z.string(),
  createdAt: z.string().refine(value => Number.isFinite(Date.parse(value))), authorId: Id.optional(), author: z.object({ username: Handle }) })
export type XTweet = z.infer<typeof Tweet>
export interface BirdRunner {
  whoami(signal?: AbortSignal): Promise<XIdentity>
  mentions(signal?: AbortSignal): Promise<XTweet[]>
  search(query: string, signal?: AbortSignal): Promise<XTweet[]>
  thread(id: string, signal?: AbortSignal): Promise<XTweet[]>
  reply(id: string, text: string): Promise<string | undefined>
}

/** Carries only fixed messages derived from the subprocess failure class. */
export class BirdError extends Error {
  constructor(readonly rateLimited = false, readonly missingCredentials = false) {
    super(missingCredentials ? 'Set both X credential references before enabling the Source' : rateLimited ? 'X rate limit reached' : 'Bird request failed')
  }
}

export function birdRunner(config: { cli?: string; authTokenRef: string; ct0Ref: string; proxyUrl?: string },
  resolve: (ref: string) => Promise<string | undefined>): BirdRunner {
  async function cookies(): Promise<XCookies> {
    const [auth, ct0] = await Promise.all([config.authTokenRef, config.ct0Ref].map(ref => resolve(ref))).catch(() => { throw new BirdError() })
    if (!auth || !ct0) throw new BirdError(false, true)
    if (!X_COOKIE_VALUE.test(auth) || !X_COOKIE_VALUE.test(ct0)) throw new BirdError()
    return { authToken: auth, ct0 }
  }
  async function run(args: string[], signal?: AbortSignal, credentials?: XCookies): Promise<string> {
    const { authToken: auth, ct0 } = credentials ?? await cookies()
    if (args.slice(1).some(arg => [auth, ct0].some(secret => arg.includes(secret)))) throw new Error('Bird argument contains an X credential')
    const cli = config.cli ?? process.execPath
    const entry = config.cli ? [] : [join(dirname(require.resolve('@steipete/bird')), 'cli.js')]
    const proxy = config.proxyUrl
    const env = { PATH: process.env.PATH, AUTH_TOKEN: auth, CT0: ct0,
      ...(proxy ? { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, NODE_USE_ENV_PROXY: '1' } : {}) }
    const result = Promise.withResolvers<string>()
    execFile(cli, [...entry, ...args], { env, signal, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) { result.reject(new BirdError(/\b429\b|rate.?limit|too many requests/i.test(stderr))); return }
      result.resolve([auth, ct0].reduce((output, secret) => output.replaceAll(secret, '[redacted]'), stdout))
    })
    return result.promise
  }
  async function tweets(args: string[], signal?: AbortSignal): Promise<XTweet[]> {
    const output = await run(args, signal)
    try { return z.array(Tweet).parse(JSON.parse(output)) }
    catch { throw new Error('Bird returned invalid tweet data') }
  }
  async function web<T>(work: (request: (url: string, init?: RequestInit) => Promise<Response>, headers: Record<string, string>) => Promise<T>,
    credentials: XCookies, signal: AbortSignal): Promise<T> {
    let proxy: ProxyAgent | undefined
    try {
      if (config.proxyUrl) proxy = new ProxyAgent(config.proxyUrl)
      const lib = join(dirname(require.resolve('@steipete/bird')), 'lib')
      const { TwitterClientBase } = require(join(lib, 'twitter-client-base.js')) as {
        TwitterClientBase: new (options: { cookies: typeof credentials }) => { getHeaders(): Record<string, string> }
      }
      const headers = new TwitterClientBase({ cookies: credentials }).getHeaders()
      return await work(async (url, init) => {
        const options = { ...init, redirect: 'error' as const, signal }
        return proxy ? await proxyFetch(url, { ...options, dispatcher: proxy } as Parameters<typeof proxyFetch>[1]) as unknown as Response
          : fetch(url, options)
      }, headers)
    } catch (error) { throw error instanceof BirdError ? error : new BirdError() }
    finally { if (proxy) await proxy.destroy().catch(() => {}) }
  }
  return {
    async whoami(signal) {
      const credentials = await cookies()
      const output = await run(['whoami', '--plain'], signal, credentials)
      let identity: z.infer<typeof Identity>
      try {
        identity = output.trimStart().startsWith('{') ? Identity.parse(JSON.parse(output))
          : Identity.parse({ handle: /^user:\s*@([\w]+)\b/m.exec(output)?.[1], userId: /^user_id:\s*(\d+)\b/m.exec(output)?.[1] })
      } catch { throw new BirdError() }
      const timeout = AbortSignal.timeout(5_000)
      const isBlueVerified = await web(async (request, headers) => {
        const urls = [
          'https://x.com/i/api/1.1/account/verify_credentials.json?skip_status=true&include_entities=false&include_ext_is_blue_verified=1',
          'https://x.com/i/api/account/verify_credentials.json?skip_status=true&include_entities=false&include_ext_is_blue_verified=1',
        ]
        for (const url of urls) {
          const response = await request(url, { headers })
          if (!response.ok) continue
          const account = Premium.parse(await response.json())
          const verified = account.ext_is_blue_verified ?? account.is_blue_verified
          if (typeof verified === 'boolean') return verified
        }
        return false
      }, credentials, signal ? AbortSignal.any([signal, timeout]) : timeout).catch(() => false)
      signal?.throwIfAborted()
      return { ...identity, isBlueVerified, maxReplyLength: isBlueVerified ? 4000 : 280 }
    },
    mentions: signal => tweets(['mentions', '--json'], signal),
    search: (query, signal) => tweets(['search', '--json', '--', query], signal),
    thread: (id, signal) => tweets(['thread', '--json', Id.parse(id)], signal),
    async reply(id, text) {
      const replyId = Id.parse(id)
      if (!config.cli && xTextLength(text) > 280) {
        const credentials = await cookies()
        if (text.includes(credentials.authToken) || text.includes(credentials.ct0)) throw new BirdError()
        return web(async (request, headers) => {
          const lib = join(dirname(require.resolve('@steipete/bird')), 'lib')
          const { createRuntimeQueryIdStore, runtimeQueryIds } = require(join(lib, 'runtime-query-ids.js')) as {
            createRuntimeQueryIdStore: typeof CreateQueryIdStore; runtimeQueryIds: typeof RuntimeQueryIds
          }
          const { buildTweetCreateFeatures } = require(join(lib, 'twitter-client-features.js')) as { buildTweetCreateFeatures: typeof BuildTweetFeatures }
          const operation = 'CreateNoteTweet'
          const cachePath = join(dirname(process.env.BIRD_QUERY_IDS_CACHE?.trim() || runtimeQueryIds.cachePath), 'superagent-note-query-id.json')
          const ids = createRuntimeQueryIdStore({ cachePath, fetchImpl: (url, init) => request(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url, init) })
          const cached = await ids.getSnapshotInfo()
          const usedCache = Boolean(cached?.isFresh && cached.snapshot.ids[operation])
          const snapshot = usedCache ? cached : await ids.refresh([operation], { force: true })
          const queryId = snapshot?.snapshot.ids[operation]
          if (!queryId || !/^[A-Za-z0-9_-]+$/.test(queryId)) throw new BirdError()
          const variables = { tweet_text: text, reply: { in_reply_to_tweet_id: replyId, exclude_reply_user_ids: [] },
            dark_request: false, media: { media_entities: [], possibly_sensitive: false }, semantic_annotation_ids: [] }
          const post = (qid: string) => request(`https://x.com/i/api/graphql/${qid}/${operation}`, { method: 'POST', headers,
            body: JSON.stringify({ variables, features: buildTweetCreateFeatures(), queryId: qid }) })
          let response = await post(queryId)
          if (response.status === 404 && usedCache) {
            const refreshed = (await ids.refresh([operation], { force: true }))?.snapshot.ids[operation]
            if (refreshed && /^[A-Za-z0-9_-]+$/.test(refreshed)) response = await post(refreshed)
          }
          if (!response.ok) throw new BirdError(response.status === 429)
          const result = Note.parse(await response.json())
          const tweetId = (result.data?.notetweet_create ?? result.data?.create_note_tweet ?? result.data?.create_tweet)?.tweet_results.result.rest_id
          if (!tweetId || result.errors?.length) throw new BirdError(result.errors?.some(error => error.code === 88 || error.code === 344))
          return `https://x.com/i/status/${tweetId}`
        }, credentials, AbortSignal.timeout(30_000))
      }
      const output = await run(['reply', '--plain', '--', replyId, text])
      return /https:\/\/(?:x|twitter)\.com\/(?:i|[A-Za-z0-9_]{1,15})\/status\/\d+/.exec(output)?.[0]
    },
  }
}

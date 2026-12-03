/** Host-only Bird subprocess adapter. Cookies are resolved afresh and passed only in the child environment. */
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { z } from 'zod'

const require = createRequire(import.meta.url)
const Handle = z.string().regex(/^@?[A-Za-z0-9_]{1,15}$/)
const Id = z.string().regex(/^\d+$/)
const Identity = z.object({ handle: Handle, userId: Id })
const Tweet = z.object({ id: Id, conversationId: Id.optional(), inReplyToStatusId: Id.optional(), text: z.string(),
  createdAt: z.string().refine(value => Number.isFinite(Date.parse(value))), authorId: Id.optional(), author: z.object({ username: Handle }) })
export type XTweet = z.infer<typeof Tweet>
export interface BirdRunner {
  whoami(signal?: AbortSignal): Promise<z.infer<typeof Identity>>
  mentions(signal?: AbortSignal): Promise<XTweet[]>
  search(query: string, signal?: AbortSignal): Promise<XTweet[]>
  thread(id: string, signal?: AbortSignal): Promise<XTweet[]>
  reply(id: string, text: string): Promise<string | undefined>
}

/** Carries only fixed messages derived from the subprocess failure class. */
export class BirdError extends Error {
  constructor(readonly rateLimited = false) { super(rateLimited ? 'X rate limit reached' : 'Bird request failed') }
}

export function birdRunner(config: { cli?: string; authTokenRef: string; ct0Ref: string; proxyUrl?: string },
  resolve: (ref: string) => Promise<string | undefined>): BirdRunner {
  async function run(args: string[], signal?: AbortSignal): Promise<string> {
    const values = await Promise.all([config.authTokenRef, config.ct0Ref].map(ref => resolve(ref))).catch(() => [])
    const [auth, ct0] = values.map(value => value?.trim())
    if (!auth || !ct0) throw new Error('Set both X credential references before enabling the Source')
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
  return {
    async whoami(signal) {
      const output = await run(config.cli ? ['whoami', '--json'] : ['whoami', '--plain'], signal)
      try {
        if (output.trimStart().startsWith('{')) return Identity.parse(JSON.parse(output))
        return Identity.parse({ handle: /^user:\s*@([\w]+)\b/m.exec(output)?.[1], userId: /^user_id:\s*(\d+)\b/m.exec(output)?.[1] })
      } catch { throw new Error('Bird returned invalid account data') }
    },
    mentions: signal => tweets(['mentions', '--json'], signal),
    search: (query, signal) => tweets(['search', '--json', '--', query], signal),
    thread: (id, signal) => tweets(['thread', '--json', Id.parse(id)], signal),
    async reply(id, text) {
      const output = await run(['reply', '--plain', '--', Id.parse(id), text])
      return /https:\/\/(?:x|twitter)\.com\/[\w/]+\/status\/\d+/.exec(output)?.[0]
    },
  }
}

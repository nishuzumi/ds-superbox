import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { SettingsSchema, allowedSender } from '../src/policy.ts'
import type { ChannelRef, OutboundMessage, Trigger } from '../src/core/index.ts'
import type { Family, Key } from '../src/kv.ts'
import type { SourceContext } from '../src/sources/host.ts'
import { birdRunner, type BirdRunner, type XTweet } from '../src/sources/x-bird.ts'
import { compileXSearchQuery, extractXCookies, pollX, truncateXReply, XConfigSchema, xAccountKey, xDraftServices, xReplies, xTextLength } from '../src/sources/x.ts'

function fixture(raw: unknown = {}) {
  const values = new Map<string, unknown>()
  const triggers = new Map<string, Trigger>()
  const config = XConfigSchema.parse(raw)
  const receive = vi.fn((t: Trigger) => { triggers.set(t.id, t) })
  const ctx = {
    config: () => config,
    receive,
    triggers: { get: (id: string) => triggers.get(id) },
    state: { get: <V>(key: Key<V>) => values.get(key) as V | undefined,
      set: <V>(key: Key<V>, value: V) => values.set(key, value),
      keys: <V>(family: Family<V, never>) => [...values.keys()].filter(key => key.startsWith(family.prefix)) as Key<V>[] },
  } as unknown as SourceContext
  const runner = {
    whoami: vi.fn<BirdRunner['whoami']>().mockResolvedValue({ handle: '@MyBot', userId: '11', isBlueVerified: false, maxReplyLength: 280 }),
    mentions: vi.fn<BirdRunner['mentions']>().mockResolvedValue([]), search: vi.fn<BirdRunner['search']>().mockResolvedValue([]),
    thread: vi.fn<BirdRunner['thread']>().mockResolvedValue([]), reply: vi.fn<BirdRunner['reply']>().mockResolvedValue('https://x.com/i/status/99'),
  }
  return { ctx, config, runner, receive, triggers }
}

const tweet = (id: string, username = 'Alice', authorId = '12'): XTweet => ({
  id, conversationId: '1', authorId, author: { username }, createdAt: '2026-12-01T01:00:00Z', text: 'Can you fix #router?',
})

it('uses only child env for both cookies and suppresses subprocess errors and leaked stdout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bird-cli-'))
  const cli = join(dir, 'bird')
  const auth = 'fake-x-session-cookie'
  const ct0 = 'fake-x-csrf-cookie'
  try {
    writeFileSync(cli, `#!/usr/bin/env node
const args = process.argv.slice(2)
const auth = process.env.AUTH_TOKEN
const ct0 = process.env.CT0
if (!auth || !ct0 || args.some(arg => arg.includes(auth) || arg.includes(ct0))) process.exit(2)
if (process.env.HTTP_PROXY !== 'http://127.0.0.1:8080' || process.env.HTTPS_PROXY !== process.env.HTTP_PROXY) process.exit(3)
if (args[0] === 'whoami') console.log(JSON.stringify({ handle: 'robot', userId: '11' }))
else if (args[0] === 'mentions') console.log(JSON.stringify([{ id: '1', createdAt: '2026-12-01T00:00:00Z', author: { username: 'Alice' }, text: auth + ' ' + ct0 }]))
else { console.error('HTTP 429', auth, ct0); process.exit(1) }
`, { mode: 0o700 })
    const resolve = vi.fn(async (ref: string) => ref === 'X_AUTH_TOKEN' ? auth : ct0)
    const runner = birdRunner(XConfigSchema.parse({ cli, proxyUrl: 'http://127.0.0.1:8080' }), resolve)
    expect(XConfigSchema.parse({ cli: '', proxyUrl: '   ' })).toMatchObject({ cli: undefined, proxyUrl: undefined })
    expect((await runner.mentions())[0]?.text).toBe('[redacted] [redacted]')
    await expect(runner.search('#test')).rejects.toMatchObject({ message: 'X rate limit reached', rateLimited: true })
    await expect(runner.reply('1', auth)).rejects.toThrow('Bird argument contains an X credential')
    expect(resolve.mock.calls).toEqual(Array.from({ length: 3 }, () => [['X_AUTH_TOKEN'], ['X_CT0']]).flat())
    expect(() => XConfigSchema.parse({ authToken: auth, ct0 })).toThrow()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it.each([
  'auth_token=first; ct0=second',
  'Cookie: other=discard; ct0="second"; auth_token=\'first\'; other2=discard',
  `curl 'https://x.com' -H 'Cookie: auth_token=first; ct0=second'`,
  `curl 'https://x.com' \\${'\n'}    -b 'ct0=second; unrelated=ignored; auth_token=first'`,
  `curl ^"https://x.com/^" ^\r\n  -b ^"g_state={\\"i_l\\":0}; auth_token=first; ct0=second^"`,
])('extracts exactly the two X cookies from %s', raw => {
  expect(extractXCookies(raw)).toEqual({ authToken: 'first', ct0: 'second' })
})

it.each([
  ['other_auth_token=abc; ct0=second', 'Missing auth_token cookie'],
  ['auth_token=first; other_ct0=abc', 'Missing ct0 cookie'],
  [`curl 'https://x.com' -H 'X-Unrelated: data; auth_token=first; ct0=second'`, 'Missing auth_token cookie'],
  ['auth_token=first; ct0=', 'Invalid ct0 cookie'],
  ['auth_token=first; ct0=some\nvalue', 'Invalid ct0 cookie'],
  ['auth_token=first; auth_token=third; ct0=second', 'Invalid auth_token cookie'],
])('rejects missing, malformed and ambiguous X cookies', (raw, error) => {
  expect(() => extractXCookies(raw)).toThrow(error)
})

it('selects the default CLI for short replies and the discovered CreateNoteTweet operation for long replies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bird-note-'))
  const cli = join(dir, 'fake-node')
  const executable = process.execPath
  const cookie = { authToken: 'test-session-value', ct0: 'test-csrf-value' }
  let rateLimited = false
  let queryVersion = 1
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    if (url.startsWith('https://abs.twimg.com/')) {
      const qid = queryVersion === 1 ? 'mock_note_id' : 'mock_note_id_v2'
      return new Response(`e.exports={queryId:"${qid}",operationName:"CreateNoteTweet"}`)
    }
    if (url.startsWith('https://x.com/i/api/graphql/')) {
      if (url === 'https://x.com/i/api/graphql/mock_note_id/CreateNoteTweet' && queryVersion === 2) {
        return new Response('Not Found', { status: 404 })
      }
      expect(init.headers).toMatchObject({ cookie: `auth_token=${cookie.authToken}; ct0=${cookie.ct0}`, 'x-csrf-token': cookie.ct0,
        authorization: expect.stringMatching(/^Bearer /) })
      expect(init.redirect).toBe('error')
      expect(JSON.parse(String(init.body))).toMatchObject({ variables: {
        tweet_text: '界'.repeat(141), reply: { in_reply_to_tweet_id: '123' } } })
      return rateLimited ? new Response(cookie.authToken, { status: 429 })
        : Response.json({ data: { notetweet_create: { tweet_results: { result: { rest_id: '456' } } } } })
    }
    expect(init.headers).not.toHaveProperty('cookie')
    return new Response('https://abs.twimg.com/responsive-web/client-web/main.js')
  })
  try {
    writeFileSync(cli, `#!${executable}
const [entry, command, plain, dash, id, text] = process.argv.slice(2)
if (!entry.endsWith('/cli.js') || command !== 'reply' || plain !== '--plain' || dash !== '--' || id !== '123' || text.length !== 140) process.exit(1)
console.log('https://x.com/i/status/789')
`, { mode: 0o700 })
    vi.stubEnv('BIRD_QUERY_IDS_CACHE', join(dir, 'ids.json'))
    vi.stubGlobal('fetch', fetchMock)
    process.execPath = cli
    const runner = birdRunner(XConfigSchema.parse({}), async ref => ref === 'X_AUTH_TOKEN' ? cookie.authToken : cookie.ct0)
    expect(await runner.reply('123', '界'.repeat(140))).toBe('https://x.com/i/status/789')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await runner.reply('123', '界'.repeat(141))).toBe('https://x.com/i/status/456')
    queryVersion = 2
    expect(await runner.reply('123', '界'.repeat(141))).toBe('https://x.com/i/status/456')
    rateLimited = true
    await expect(runner.reply('123', '界'.repeat(141))).rejects.toMatchObject({ message: 'X rate limit reached', rateLimited: true })
  } finally {
    process.execPath = executable
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('compiles comma-separated multi-keyword queries into OR expressions and accepts optional repository', () => {
  expect(compileXSearchQuery('ds-superbox, #superbox, super agent')).toBe('ds-superbox OR #superbox OR "super agent"')
  expect(compileXSearchQuery('ds-superbox，#superbox、超级盒子')).toBe('ds-superbox OR #superbox OR 超级盒子')
  expect(compileXSearchQuery('"ds-superbox" OR #superbox -is:retweet')).toBe('"ds-superbox" OR #superbox -is:retweet')
  expect(XConfigSchema.parse({ queries: [{ query: 'ds-superbox, #superbox', repository: '', name: '  ' }] }).queries)
    .toEqual([{ query: 'ds-superbox, #superbox', repository: undefined, name: undefined }])
})

it('checks identity every poll, filters self and blocked accounts, clusters conversations, and restores dedupe from KV', async () => {
  const { ctx, config, runner, receive, triggers } = fixture({ blockedHandles: ['@SpAm'], queries: [{ query: '#router', repository: 'acme/router' }] })
  runner.mentions.mockResolvedValue([tweet('3', 'MyBot'), tweet('4', 'oldName', '11'), tweet('5', 'spam'), tweet('10')])
  runner.search.mockResolvedValue([tweet('10'), tweet('20', 'Bob')])
  await pollX(ctx, config, runner)
  const initialProfile = ctx.state.get(xAccountKey)
  expect(receive.mock.calls.map(([trigger]) => trigger)).toMatchObject([
    { id: 'x:10', threads: [{ source: 'x', id: '1' }], addressed: 'mention', meta: { defaultRepository: 'acme/router' },
      channel: { address: { conversationId: '1', replyToTweetId: '10', authorHandle: 'alice' } }, url: 'https://x.com/alice/status/10' },
    { id: 'x:20', threads: [{ source: 'x', id: '1' }] },
  ])
  const settings = SettingsSchema.parse({ policy: { sources: { x: { allowed: [{ id: '@ALICE' }] } } } })
  expect(allowedSender(settings, triggers.get('x:10')!.actor)?.id).toBe('@ALICE')
  triggers.clear()
  await pollX(ctx, config, runner)
  expect(receive).toHaveBeenCalledTimes(2)
  expect(runner.whoami).toHaveBeenCalledTimes(2)
  expect(ctx.state.get(xAccountKey)).toBe(initialProfile)
  runner.whoami.mockResolvedValue({ handle: '@MyBot', userId: '11', isBlueVerified: true, maxReplyLength: 4000 })
  await pollX(ctx, config, runner)
  expect(ctx.state.get(xAccountKey)?.account.maxReplyLength).toBe(4000)
})

it('auto replies only to recorded targets, truncates with the link intact, honors both budgets, and dedupes across service restarts', async () => {
  const { ctx, config, runner, triggers } = fixture({ replyMode: 'auto', maxRepliesPerHour: 2 })
  runner.mentions.mockResolvedValue([tweet('10')])
  await pollX(ctx, config, runner)
  const channel = triggers.get('x:10')!.channel as ChannelRef
  const message: OutboundMessage = { id: 'msg-1', channel, kind: 'reply', text: `${'界'.repeat(300)} https://github.com/acme/router/pull/2` }
  const replies = xReplies(ctx, () => true, () => runner)
  expect(await replies.outbound({ ...message, channel: { ...channel, address: { ...channel.address, replyToTweetId: '88' } } })).toBe('gone')
  expect(runner.reply).not.toHaveBeenCalled()
  const now = Date.now()
  const time = vi.spyOn(Date, 'now').mockReturnValue(now)
  try {
    expect(await replies.outbound(message)).toBe('sent')
    const [replyId, text] = runner.reply.mock.calls[0]!
    expect(replyId).toBe('10')
    expect(text).toMatch(/…\nhttps:\/\/github\.com\/acme\/router\/pull\/2$/)
    expect(xTextLength(text)).toBeLessThanOrEqual(280)
    expect(xTextLength(truncateXReply('A'.repeat(300)))).toBeLessThanOrEqual(280)
    const withPunct = truncateXReply(`${'A'.repeat(300)} https://x.com/alice/status/10.`)
    expect(xTextLength(withPunct)).toBeLessThanOrEqual(280)
    expect(withPunct).toMatch(/…\nhttps:\/\/x\.com\/alice\/status\/10$/)
    const longWithLink = truncateXReply(`${'界'.repeat(2200)} https://x.com/alice/status/10.`, 4000)
    expect(xTextLength(longWithLink)).toBeGreaterThanOrEqual(3999)
    expect(xTextLength(longWithLink)).toBeLessThanOrEqual(4000)
    expect(longWithLink).toMatch(/…\nhttps:\/\/x\.com\/alice\/status\/10$/)
    expect(await xReplies(ctx, () => true, () => runner).outbound(message)).toBe('sent')
    expect(runner.reply).toHaveBeenCalledTimes(1)
    await expect(replies.outbound({ ...message, id: 'msg-2' })).rejects.toMatchObject({ status: 429 })
    time.mockReturnValue(now + 30_000)
    expect(await replies.outbound({ ...message, id: 'msg-2' })).toBe('sent')
    time.mockReturnValue(now + 60_000)
    await expect(replies.outbound({ ...message, id: 'msg-3' })).rejects.toMatchObject({ status: 429 })
    time.mockReturnValue(now + 3_600_000)
    expect(await replies.outbound({ ...message, id: 'msg-3' })).toBe('sent')
  } finally { time.mockRestore() }
})

it('creates pending drafts, filters them, sends edited text once, and discards without publishing via management routes', async () => {
  const { ctx, config, runner, triggers } = fixture()
  runner.mentions.mockResolvedValue([tweet('10')])
  await pollX(ctx, config, runner)
  const channel = triggers.get('x:10')!.channel!
  const replies = xReplies(ctx, () => true, () => runner)
  const sources = new SourceRegistry(() => SettingsSchema.parse({}))
  xDraftServices.set(sources, replies)
  const mount = vi.fn<(route: { handler: (req: unknown, res: unknown) => Promise<void> }) => () => void>().mockReturnValue(() => {})
  const admission = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
  const dispose = registerHttp({ get: () => admission, webServer: { host: '127.0.0.1', port: 3082, register: mount } } as never,
    { sources, ready: Promise.resolve() } as HttpHost)
  const handler = mount.mock.calls[0]![0].handler
  async function request(method: string, path: string, input?: unknown) {
    let status = 0
    let output = ''
    await handler({ method, url: `/orchestrator/${path}`, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' },
      async *[Symbol.asyncIterator]() { if (input !== undefined) yield Buffer.from(JSON.stringify(input)) } },
    { writeHead: (code: number) => { status = code }, end: (text: string) => { output = text } })
    return { status, body: JSON.parse(output) as unknown }
  }
  try {
    const outbound: OutboundMessage = { id: 'draft:1', channel, kind: 'reply', ticketId: 'ticket-1', text: 'Original text' }
    expect(await replies.outbound(outbound)).toBe('sent')
    await replies.outbound(outbound)
    await replies.outbound({ ...outbound, id: 'draft:2', ticketId: 'ticket-2' })
    expect(runner.reply).not.toHaveBeenCalled()
    expect(await request('GET', 'x/drafts?threadKey=x%3A1&ticketId=ticket-1&status=pending')).toMatchObject({
      status: 200, body: [{ id: 'draft:1', status: 'pending', text: 'Original text', replyToTweetId: '10' }],
    })
    const send = 'api/x/drafts/draft%3A1/send'
    expect(await request('POST', send, { text: 'Hello', replyToTweetId: '99' })).toMatchObject({ status: 400 })
    const edited = `${'A'.repeat(300)} https://x.com/alice/status/10`
    expect(await request('POST', send, { text: edited })).toMatchObject({ status: 400 })
    expect(runner.reply).not.toHaveBeenCalled()
    runner.whoami.mockResolvedValue({ handle: '@MyBot', userId: '11', isBlueVerified: true, maxReplyLength: 4000 })
    await pollX(ctx, config, runner)
    await replies.outbound({ ...outbound, id: 'premium', text: 'A'.repeat(4500) })
    expect(replies.list().find(item => item.id === 'premium')?.text).toBe(`${'A'.repeat(3998)}…`)
    replies.discard('premium')
    const sent = await request('POST', send, { text: edited })
    expect(sent).toMatchObject({ status: 200, body: { status: 'sent', text: edited, sentUrl: 'https://x.com/i/status/99', sentAt: expect.any(String) } })
    expect(await request('POST', send, { text: 'Retry' })).toEqual(sent)
    expect(runner.reply).toHaveBeenCalledExactlyOnceWith('10', edited)
    expect(await request('POST', 'api/x/drafts/draft%3A2/discard')).toMatchObject({ status: 200, body: { status: 'discarded' } })
    expect(await request('POST', 'api/x/drafts/draft%3A2/send')).toMatchObject({ status: 409 })
    expect(await request('GET', 'api/x/drafts?status=pending')).toEqual({ status: 200, body: [] })
  } finally { dispose() }
})

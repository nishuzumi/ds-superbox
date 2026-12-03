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
import { xRunner, type XRunner, type XTweet } from '../src/sources/x-cli.ts'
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
    whoami: vi.fn<XRunner['whoami']>().mockResolvedValue({ handle: 'MyBot', userId: '11', isBlueVerified: false, maxReplyLength: 280 }),
    mentions: vi.fn<XRunner['mentions']>().mockResolvedValue([]), search: vi.fn<XRunner['search']>().mockResolvedValue([]),
    thread: vi.fn<XRunner['thread']>().mockResolvedValue([]), reply: vi.fn<XRunner['reply']>().mockResolvedValue('https://x.com/i/status/99'),
  }
  return { ctx, config, runner, receive, triggers }
}

const tweet = (id: string, username = 'Alice', authorId = '12'): XTweet => ({
  id, conversationId: '1', authorId, author: { username }, createdAt: '2026-12-01T01:00:00Z', text: 'Can you fix #router?',
})

it('uses only isolated child env/home for both cookies and suppresses subprocess errors and leaked stdout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'twitter-cli-'))
  const cli = join(dir, 'twitter')
  const auth = 'fake-x-session-cookie'
  const ct0 = 'fake-x-csrf-cookie'
  const parentHome = process.env.HOME ?? ''
  try {
    writeFileSync(cli, `#!/usr/bin/env node
const args = process.argv.slice(2)
const auth = process.env.TWITTER_AUTH_TOKEN
const ct0 = process.env.TWITTER_CT0
if (!auth || !ct0 || args.some(arg => arg.includes(auth) || arg.includes(ct0))) process.exit(2)
if (process.env.TWITTER_PROXY !== 'http://127.0.0.1:8080' || process.env.PYTHONUTF8 !== '1') process.exit(3)
if (!process.env.HOME || process.env.HOME === ${JSON.stringify(parentHome)} || process.cwd() !== process.env.HOME) process.exit(4)
if (args.join(' ') === 'whoami --json') {
  console.log(JSON.stringify({ ok: true, schema_version: '1', data: { user: { id: '11', username: '', screenName: 'robot', verified: true } } }))
} else if (args.join(' ') === 'search --type Latest --max 20 --exclude retweets --json -- @robot') {
  console.log(JSON.stringify({ ok: true, schema_version: '1', data: [{ id: '1', conversationId: '1', inReplyToStatusId: '', createdAt: '', createdAtISO: '2026-12-01T00:00:00Z', author: { id: '12', username: '', screenName: 'Alice' }, text: auth + ' ' + ct0 }] }))
} else if (args.join(' ') === 'tweet 10 --max 40 --json') {
  console.log(JSON.stringify({ ok: true, schema_version: '1', data: [{ id: '10', createdAtISO: '2026-12-01T00:00:00Z', author: { id: '', screenName: 'Bob' }, text: 'context' }] }))
} else if (args.at(-1) === '#soft-limit') {
  console.log(JSON.stringify({ ok: false, schema_version: '1', error: { code: 'rate_limited', message: auth + ' ' + ct0 } }))
} else {
  console.log(JSON.stringify({ ok: false, schema_version: '1', error: { code: 'rate_limited', message: auth + ' ' + ct0 } }))
  process.exit(1)
}
`, { mode: 0o700 })
    const resolve = vi.fn(async (ref: string) => ref === 'X_AUTH_TOKEN' ? auth : ct0)
    const runner = xRunner(XConfigSchema.parse({ cli, proxyUrl: 'http://127.0.0.1:8080' }), resolve)
    expect(XConfigSchema.parse({ cli: '', proxyUrl: '   ' })).toMatchObject({ cli: undefined, proxyUrl: undefined })
    expect(await runner.whoami()).toEqual({ handle: 'robot', userId: '11', isBlueVerified: true, maxReplyLength: 4000 })
    expect(await runner.mentions('@robot')).toEqual([{
      id: '1', conversationId: '1', text: '[redacted] [redacted]', createdAt: '2026-12-01T00:00:00Z', authorId: '12', author: { username: 'Alice' },
    }])
    expect(await runner.thread('10')).toEqual([{
      id: '10', text: 'context', createdAt: '2026-12-01T00:00:00Z', author: { username: 'Bob' },
    }])
    await expect(runner.search('#soft-limit')).rejects.toMatchObject({ message: 'X rate limit reached', rateLimited: true })
    await expect(runner.search('#test')).rejects.toMatchObject({ message: 'X rate limit reached', rateLimited: true })
    await expect(runner.reply('1', auth)).rejects.toThrow('X CLI argument contains an X credential')
    expect(resolve.mock.calls).toEqual(Array.from({ length: 6 }, () => [['X_AUTH_TOKEN'], ['X_CT0']]).flat())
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

it('routes both short and long replies through twitter-cli without direct Node HTTP requests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'twitter-reply-'))
  const cli = join(dir, 'twitter')
  const cookie = { authToken: 'test-session-value', ct0: 'test-csrf-value' }
  const fetchMock = vi.fn()
  try {
    writeFileSync(cli, `#!${process.execPath}
const [command, jsonFlag, dash, id, text] = process.argv.slice(2)
if (command !== 'reply' || jsonFlag !== '--json' || dash !== '--' || id !== '123') process.exit(1)
if (text === 'rate-limit') {
  console.log(JSON.stringify({ ok: false, schema_version: '1', error: { code: 'rate_limited', message: process.env.TWITTER_AUTH_TOKEN } }))
  process.exit(1)
}
const replyId = text.length > 140 ? '456' : '789'
console.log(JSON.stringify({ ok: true, schema_version: '1', data: { success: true, action: 'reply', id: replyId, replyTo: id, url: 'https://x.com/i/status/' + replyId } }))
`, { mode: 0o700 })
    vi.stubGlobal('fetch', fetchMock)
    const runner = xRunner(XConfigSchema.parse({ cli }), async ref => ref === 'X_AUTH_TOKEN' ? cookie.authToken : cookie.ct0)
    expect(await runner.reply('123', '界'.repeat(140))).toBe('https://x.com/i/status/789')
    expect(await runner.reply('123', '界'.repeat(141))).toBe('https://x.com/i/status/456')
    await expect(runner.reply('123', 'rate-limit')).rejects.toMatchObject({ message: 'X rate limit reached', rateLimited: true })
    expect(fetchMock).not.toHaveBeenCalled()
  } finally {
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

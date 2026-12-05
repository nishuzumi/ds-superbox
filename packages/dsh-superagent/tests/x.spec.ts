import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { SettingsSchema, allowedSender } from '../src/policy.ts'
import type { ChannelRef, OutboundMessage, ReceiveResult, Trigger } from '../src/core/index.ts'
import type { Family, Key } from '../src/kv.ts'
import { sourcePollRunsKey, sourceRequestLogsKey, type Health, type SourceContext, type SourcePollStream } from '../src/sources/host.ts'
import { XCliError, xRunner, type XRunner, type XTweet } from '../src/sources/x-cli.ts'
import { isAllowedNewsLiquidBaseUrl, xNewsLiquidClient } from '../src/sources/x-newsliquid.ts'
import { checkXReplyLength, compileXSearchQuery, extractXCookies, matchMentionInText, pollX, runnerFor, truncateXReply, X_SEARCH_INTERVAL_MS, XConfigSchema, xAccountKey, xDraftServices, xMentionTargets, xProviders, xReplies, xReplyLimitHint, xTextLength } from '../src/sources/x.ts'
import { apply as applyX, xKind } from '../src/x-watch.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function fixture(raw: unknown = {}) {
  const values = new Map<string, unknown>()
  const triggers = new Map<string, Trigger>()
  const config = XConfigSchema.parse(raw)
  const receive = vi.fn((t: Trigger): ReceiveResult | undefined => { triggers.set(t.id, t); return undefined })
  const ctx = {
    config: () => config,
    resolveCredential: async (ref: string) => [config.authTokenRef, config.ct0Ref].includes(ref) ? 'fixture-cookie' : undefined,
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
    const { ctx, config } = fixture({ cli, proxyUrl: 'http://127.0.0.1:8080' })
    ctx.resolveCredential = resolve
    const runner = runnerFor(ctx, config)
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
    const logs = ctx.state.get(sourceRequestLogsKey('x'))!
    expect(logs.map(({ capability, ok, exitCode }) => [capability, ok, exitCode])).toEqual([
      ['search', false, 1], ['search', false, 0], ['thread', true, 0], ['mentions', true, 0], ['identity', true, 0],
    ])
    expect(logs.every(entry => entry.durationMs >= 0)).toBe(true)
    expect(JSON.stringify(logs)).not.toContain(auth)
    expect(JSON.stringify(logs)).not.toContain(ct0)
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

it('records deduplicated poll totals with mutually exclusive intake outcomes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const at = '2026-12-01T02:00:00.000Z'
  vi.setSystemTime(new Date(at))
  const { ctx, config, runner, receive, triggers } = fixture({
    blockedHandles: ['@MyBot', '@SpAm'], queries: [{ query: '#router', name: 'Router' }],
  })
  runner.mentions.mockResolvedValueOnce([tweet('1')])
  await pollX(ctx, config, runner)
  const key = sourcePollRunsKey('x')
  const previous = ctx.state.get(key)![0]

  runner.mentions.mockResolvedValue([tweet('1'), tweet('3', 'MyBot'), tweet('4', 'SPAM'), tweet('5')])
  runner.search.mockResolvedValue([tweet('5'), tweet('6'), tweet('7'), tweet('8')])
  const cached = triggers.get('x:1')!
  triggers.delete(cached.id)
  triggers.set('x:8', { ...cached, id: 'x:8' })
  receive.mockReset()
  receive.mockImplementationOnce(() => {
    vi.setSystemTime(new Date(Date.parse(at) + 250))
    return 'stored'
  })
  receive.mockReturnValueOnce('filtered').mockReturnValueOnce('duplicate')

  await pollX(ctx, config, runner)
  expect(receive.mock.calls.map(([item]) => item.id)).toEqual(['x:5', 'x:6', 'x:7'])
  expect(ctx.state.get(key)).toEqual([{
    id: expect.any(String), at, durationMs: 250, provider: 'cookie', status: 'ok',
    fetched: 8, accepted: 1, excluded: { seen: 4, self: 1, blocked: 1, filtered: 1 },
    streams: [
      { stream: 'mentions', provider: 'cookie', label: '@mybot', ok: true, fetched: 4 },
      { stream: 'queries', provider: 'cookie', label: 'Router', ok: true, fetched: 4 },
    ],
  }, previous])
})

it.each(['whoami', 'mentions', 'search'] as const)('records a sanitized failure from %s', async method => {
  const { ctx, config, runner, receive } = fixture({ mentions: method !== 'search', queries: [{ query: '#router' }] })
  const raw = new Error('Upstream response echoed fixture-cookie and fixture-token')
  runner[method].mockRejectedValueOnce(raw)

  await expect(pollX(ctx, config, runner)).rejects.toBe(raw)
  const streams: SourcePollStream[] = method === 'whoami' ? [] : [{ stream: method === 'mentions' ? 'mentions' : 'queries',
    provider: 'cookie', label: method === 'mentions' ? '@mybot' : '#router', ok: false, fetched: 0, error: 'X poll failed' }]
  if (method === 'mentions') streams.push({ stream: 'queries', provider: 'cookie', label: '#router', ok: true, fetched: 0 })
  expect(ctx.state.get(sourcePollRunsKey('x'))).toEqual([{
    id: expect.any(String), at: expect.any(String), durationMs: expect.any(Number), provider: 'cookie', status: method === 'mentions' ? 'partial' : 'error',
    fetched: 0, accepted: 0, excluded: { seen: 0, self: 0, blocked: 0, filtered: 0 }, streams, error: 'X poll failed',
  }])
  expect(receive).not.toHaveBeenCalled()
})

it('keeps the newest 30 polls and leaves history intact when a poll is cancelled', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { ctx, config, runner } = fixture()
  const start = Date.parse('2026-12-01T02:00:00.000Z')
  for (let i = 0; i < 32; i++) {
    vi.setSystemTime(start + i * 1000)
    await pollX(ctx, config, runner)
  }
  const key = sourcePollRunsKey('x')
  const history = ctx.state.get(key)!
  expect(history.map(run => run.at)).toEqual(Array.from({ length: 30 }, (_, i) => new Date(start + (31 - i) * 1000).toISOString()))
  expect(new Set(history.map(run => run.id)).size).toBe(30)
  const controller = new AbortController()
  runner.mentions.mockImplementationOnce(async () => {
    controller.abort()
    throw new XCliError(true)
  })
  await expect(pollX(ctx, config, runner, controller.signal)).rejects.toMatchObject({ rateLimited: true })
  await expect(pollX(ctx, config, runner, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(ctx.state.get(key)).toBe(history)
  expect(runner.whoami).toHaveBeenCalledTimes(33)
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

const newsToken = 'fixture-newsliquid-token'
const newsUser = { userId: '11', screenName: 'NewsBot', verified: true }
const newsPost = (id: string) => ({
  id, text: `X post ${id}`, userScreenName: 'Alice', userIdStr: '12', conversationId: '1',
  createdAt: `2026-12-0${id}T01:00:00Z`,
})

it('uses the NewsLiquid REST contract and normalizes aliases after decoding JSON', async () => {
  const alternate = { idStr: '9007199254740993', fullText: `Echo: ${newsToken}`, createdAtISO: '2026-12-04T01:00:00Z',
    author: { username: '@Writer', id: 18 }, conversationIdStr: '9007199254740992', replyToStatusId: '3' }
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: newsUser }))
    .mockResolvedValueOnce(Response.json({ data: { id: 1, username: 'X', isBlueVerified: false } }))
    .mockResolvedValueOnce(Response.json({ data: [newsPost('2')] }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: [alternate] }).replace(newsToken, '\\u0066' + newsToken.slice(1))))
  vi.stubGlobal('fetch', fetchMock)
  const resolve = vi.fn(async (_ref: string) => newsToken)
  const client = xNewsLiquidClient({ newsliquidTokenRef: 'ALT_TOKEN', newsliquidBaseUrl: 'https://news.example/api///' }, resolve)
  await expect(client.userInfo('@NewsBot')).resolves.toEqual({ handle: 'NewsBot', userId: '11', isBlueVerified: true, maxReplyLength: 4000 })
  await expect(client.verify()).resolves.toBeUndefined()
  await expect(client.mentions('@NewsBot')).resolves.toEqual([{
    id: '2', text: 'X post 2', createdAt: '2026-12-02T01:00:00Z', author: { username: 'Alice' }, authorId: '12', conversationId: '1',
  }])
  await expect(client.search('#router')).resolves.toEqual([{
    id: '9007199254740993', text: 'Echo: [redacted]', createdAt: '2026-12-04T01:00:00Z', author: { username: 'Writer' },
    authorId: '18', conversationId: '9007199254740992', inReplyToStatusId: '3',
  }])
  expect(fetchMock.mock.calls.map(([url, init]) => [url, JSON.parse(String(init!.body))])).toEqual([
    ['https://news.example/api/open/twitter_user_info', { username: 'NewsBot' }],
    ['https://news.example/api/open/twitter_user_info', { username: 'X' }],
    ['https://news.example/api/open/twitter_search', { mentionUser: 'NewsBot', excludeRetweets: true, product: 'Latest', maxResults: 20 }],
    ['https://news.example/api/open/twitter_search', { query: '#router', product: 'Latest', maxResults: 20 }],
  ])
  for (const [, init] of fetchMock.mock.calls) expect(init).toMatchObject({ method: 'POST', redirect: 'error', signal: expect.any(AbortSignal),
    headers: { Authorization: `Bearer ${newsToken}`, 'Content-Type': 'application/json' } })
  expect(resolve.mock.calls).toEqual(Array.from({ length: 4 }, () => ['ALT_TOKEN']))
})

it('classifies NewsLiquid limits and authentication failures without exposing request or response secrets', async () => {
  const client = xNewsLiquidClient({ newsliquidTokenRef: 'OPENNEWS_TOKEN' }, async () => newsToken)
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(newsToken, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ success: false, error: { code: 'rate_limited', message: newsToken } }))
    .mockResolvedValueOnce(Response.json({ error: newsToken }, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ error: newsToken }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ error: newsToken }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ success: false, message: newsToken, data: newsUser }))
    .mockResolvedValueOnce(new Response(newsToken, { status: 503 }))
    .mockRejectedValueOnce(new Error(`network failure: ${newsToken}`))
    .mockResolvedValueOnce(Response.json({ error: 'query failed, please try again later', success: false }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ data: [{ ...newsPost('1'), id: 'bad id' }] }))
    .mockResolvedValueOnce(Response.json({ data: [{ ...newsPost('1'), createdAt: 'yesterday' }] }))
    .mockResolvedValueOnce(Response.json({ data: [{ ...newsPost('1'), userScreenName: 'bad handle' }] }))
  vi.stubGlobal('fetch', fetchMock)
  const failures = [
    [() => client.search('test'), { rateLimited: true, message: 'NewsLiquid rate limit reached' }],
    [() => client.mentions('NewsBot'), { rateLimited: true, message: 'NewsLiquid rate limit reached' }],
    [() => client.verify(), { message: 'NewsLiquid rejected the API token' }],
    [() => client.verify(), { message: 'NewsLiquid rejected the API token' }],
    [() => client.verify(), { message: 'NewsLiquid request failed (HTTP 400)' }],
    [() => client.verify(), { message: 'NewsLiquid returned an API error or invalid response' }],
    [() => client.verify(), { message: 'NewsLiquid is temporarily unavailable (upstream query failed)' }],
    [() => client.verify(), { message: 'NewsLiquid is temporarily unavailable (upstream query failed)' }],
    [() => client.search('magpie'), { message: 'NewsLiquid is temporarily unavailable (upstream query failed)' }],
    ...Array.from({ length: 3 }, () => [() => client.search('test'), { message: 'NewsLiquid returned invalid X data' }] as const),
  ] as const
  for (const [run, expected] of failures) {
    const error = await run().catch((error: unknown) => error)
    expect(error).toBeInstanceOf(XCliError)
    expect(error).toMatchObject(expected)
    expect(String(error)).not.toContain(newsToken)
  }
  expect(fetchMock).toHaveBeenCalledTimes(failures.length)
  const missing = xNewsLiquidClient({ newsliquidTokenRef: 'OPENNEWS_TOKEN' }, async () => undefined)
  await expect(missing.verify()).rejects.toMatchObject({ missingCredentials: true, message: expect.stringContaining('Set the NewsLiquid API token') })
  const invalid = xNewsLiquidClient({ newsliquidTokenRef: 'OPENNEWS_TOKEN' }, async () => `${newsToken}\r\nInvalid: header`)
  await expect(invalid.verify()).rejects.toThrow('Invalid NewsLiquid API token format')
  expect(fetchMock).toHaveBeenCalledTimes(failures.length)
})

it('reads nested NewsLiquid parents, follows missing parents, and stops cycles before requesting a duplicate', async () => {
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: { ...newsPost('5'), replyStatus: { ...newsPost('4'), replyToStatusId: '3' }, quotedStatus: newsPost('7') } }))
    .mockResolvedValueOnce(Response.json({ data: { ...newsPost('3'), replyStatus: { ...newsPost('2'), inReplyToStatusId: '5' } } }))
  vi.stubGlobal('fetch', fetchMock)
  const client = xNewsLiquidClient({ newsliquidTokenRef: 'OPENNEWS_TOKEN' }, async () => newsToken)
  expect((await client.thread('5')).map(({ id, inReplyToStatusId }) => [id, inReplyToStatusId])).toEqual([
    ['2', '5'], ['3', '2'], ['4', '3'], ['5', '4'],
  ])
  expect(fetchMock.mock.calls.map(([url, init]) => [url, JSON.parse(String(init!.body))])).toEqual([
    ['https://ai.6551.io/open/twitter_tweet_by_id', { twId: '5' }],
    ['https://ai.6551.io/open/twitter_tweet_by_id', { twId: '3' }],
  ])
})

it('caps NewsLiquid parent lookups at three and returns partial context on an upstream failure', async () => {
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    const id = JSON.parse(String(init!.body)).twId as string
    return Response.json({ data: { ...newsPost(id), inReplyToStatusId: String(Number(id) - 1) } })
  })
  vi.stubGlobal('fetch', fetchMock)
  const client = xNewsLiquidClient({ newsliquidTokenRef: 'OPENNEWS_TOKEN' }, async () => newsToken)
  expect((await client.thread('6')).map(post => post.id)).toEqual(['3', '4', '5', '6'])
  expect(fetchMock).toHaveBeenCalledTimes(4)
  fetchMock.mockClear()
    .mockResolvedValueOnce(Response.json({ data: { ...newsPost('2'), inReplyToStatusId: '1' } }))
    .mockRejectedValueOnce(new Error(newsToken))
    .mockResolvedValueOnce(Response.json({ error: newsToken }, { status: 400 }))
  expect((await client.thread('2')).map(post => post.id)).toEqual(['2'])
  await expect(client.thread('2')).rejects.toThrow('NewsLiquid request failed (HTTP 400)')
  const controller = new AbortController()
  fetchMock.mockImplementationOnce(async () => {
    controller.abort(new Error(newsToken))
    return Response.json({ data: newsPost('2') })
  })
  await expect(client.thread('2', controller.signal)).rejects.toMatchObject({ name: 'AbortError', message: 'The operation was aborted' })
  expect(fetchMock).toHaveBeenCalledTimes(4)
})

it('polls NewsLiquid mentions and queries and reads thread context with an explicit handle and no Cookie CLI', async () => {
  const { ctx, config, receive, triggers } = fixture({ readProvider: 'newsliquid', cli: '/nonexistent/twitter', accountHandle: '@NewsBot',
    queries: [{ query: '#router' }] })
  const resolve = vi.fn(async (ref: string) => ref === 'OPENNEWS_TOKEN' ? newsToken : undefined)
  ctx.resolveCredential = resolve
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const body = JSON.parse(String(init!.body))
    if (String(url).endsWith('twitter_user_info')) return Response.json({ data: newsUser })
    if (String(url).endsWith('twitter_tweet_by_id')) return Response.json({ data: newsPost('2') })
    if (body.mentionUser === 'newsbot') return Response.json({ data: [newsPost('2'), { ...newsPost('4'), userIdStr: '11' }] })
    return Response.json({ data: [newsPost('3')] })
  })
  vi.stubGlobal('fetch', fetchMock)
  await pollX(ctx, config, runnerFor(ctx, config))
  expect(ctx.state.get(xAccountKey)).toBeUndefined()
  expect(receive.mock.calls.map(([trigger]) => trigger)).toMatchObject([
    { id: 'x:2', addressed: 'mention', meta: { stream: 'mentions' } },
    { id: 'x:3', meta: { stream: 'queries', query: '#router' } },
  ])
  const kind = xKind(() => ctx, () => xReplies(ctx, () => true))
  const trigger = triggers.get('x:2')!
  expect(await kind.threadContext!.read({} as never, trigger, 'thread', undefined, config)).toMatchObject({ messages: [{ id: '2', text: 'X post 2' }] })
  expect(fetchMock.mock.calls.map(([url]) => String(url).split('/').at(-1))).toEqual([
    'twitter_user_info', 'twitter_search', 'twitter_search', 'twitter_tweet_by_id',
  ])
  expect(resolve.mock.calls.flat()).toContain('OPENNEWS_TOKEN')
})

it('keeps NewsLiquid query-only reading available without a handle and checks idle tokens without HTTP', async () => {
  const { ctx, config, receive } = fixture({ readProvider: 'newsliquid', cli: '/nonexistent/twitter', queries: [{ query: '#router' }] })
  ctx.resolveCredential = async ref => ref === 'OPENNEWS_TOKEN' ? newsToken : undefined
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ data: [newsPost('2')] }))
  vi.stubGlobal('fetch', fetchMock)
  const runner = runnerFor(ctx, config)
  await pollX(ctx, config, runner)
  expect(receive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'x:2', meta: { stream: 'queries', query: '#router' } }))
  expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init!.body)))).toEqual([{ query: '#router', product: 'Latest', maxResults: 20 }])
  await expect(pollX(ctx, { ...config, queries: [] }, runner)).rejects.toMatchObject({
    missingCredentials: true, message: 'Configure X cookies or add at least one X handle to monitor mentions',
  })
  const idle = { ...config, queries: [], mentions: false, accountHandle: 'NewsBot' }
  await pollX(ctx, idle, runnerFor(ctx, idle))
  ctx.resolveCredential = async () => undefined
  await expect(pollX(ctx, idle, runnerFor(ctx, idle))).rejects.toMatchObject({ missingCredentials: true })
  expect(ctx.state.get(sourcePollRunsKey('x'))?.[0]).toMatchObject({
    provider: 'newsliquid', status: 'error', fetched: 0, accepted: 0, streams: [],
    error: 'Set the NewsLiquid API token before enabling NewsLiquid reading',
  })
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

it.each(['auto', 'draft'])('uses the Cookie CLI to send %s replies while reading with NewsLiquid', async replyMode => {
  const dir = mkdtempSync(join(tmpdir(), 'newsliquid-cli-'))
  const cli = join(dir, 'twitter')
  const calls = join(dir, 'calls.log')
  const { ctx, config, triggers } = fixture({ readProvider: 'newsliquid', cli, replyMode })
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ data: [newsPost('2')] }))
  let cookieConfigured = true
  ctx.resolveCredential = async ref => ref === 'OPENNEWS_TOKEN' ? newsToken : cookieConfigured ? `fixture-cookie-${ref}` : undefined
  vi.stubGlobal('fetch', fetchMock)
  try {
    writeFileSync(cli, `#!${process.execPath}
const [command, ...args] = process.argv.slice(2)
require('node:fs').appendFileSync(${JSON.stringify(calls)}, [command, ...args].join(' ') + '\\n')
if (process.env.TWITTER_AUTH_TOKEN !== 'fixture-cookie-X_AUTH_TOKEN' || process.env.TWITTER_CT0 !== 'fixture-cookie-X_CT0') process.exit(1)
if (command === 'whoami') console.log(JSON.stringify({ ok: true, data: { user: { id: '21', screenName: 'CookieBot' } } }))
else if (command === 'reply') console.log(JSON.stringify({ ok: true, data: { success: true, id: '99' } }))
else process.exit(2)
`, { mode: 0o700 })
    await pollX(ctx, config, runnerFor(ctx, config))
    await pollX(ctx, config, runnerFor(ctx, config))
    expect(ctx.state.get(xAccountKey)?.account.handle).toBe('CookieBot')
    expect(readFileSync(calls, 'utf8')).toBe('whoami --json\n')
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).mentionUser)).toEqual(['cookiebot', 'cookiebot'])
    const replies = xReplies(ctx, () => true)
    const message: OutboundMessage = { id: 'reply-1', channel: triggers.get('x:2')!.channel!, kind: 'reply', text: 'Hello' }
    if (replyMode === 'draft') await replies.outbound(message)
    const send = () => replyMode === 'draft' ? replies.send(message.id) : replies.outbound(message)
    cookieConfigured = false
    await expect(send()).rejects.toMatchObject({ status: 409, message: 'Configure X cookies (auth_token & ct0) to send replies' })
    cookieConfigured = true
    const result = await send()
    if (replyMode === 'draft') expect(result).toMatchObject({ status: 'sent', sentUrl: 'https://x.com/i/status/99' })
    else expect(result).toBe('sent')
    expect(readFileSync(calls, 'utf8')).toBe('whoami --json\nreply --json -- 2 Hello\n')
    const replyLog = ctx.state.get(sourceRequestLogsKey('x'))?.[0]
    expect(replyLog).toMatchObject({ capability: 'reply', provider: 'cookie', ok: true, exitCode: 0, argSummary: 'Hello',
      outcome: { sentUrl: 'https://x.com/i/status/99' } })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('enforces HTTPS/loopback-only NewsLiquid URLs without credentials, query, or fragment', async () => {
  for (const ok of ['https://ai.6551.io', 'https://open.newsliquid.com/v1', 'http://127.0.0.1:8080', 'http://localhost:8080', 'http://[::1]:8080']) {
    expect(isAllowedNewsLiquidBaseUrl(ok)).toBe(true)
    expect(XConfigSchema.parse({ newsliquidBaseUrl: ok }).newsliquidBaseUrl).toBe(ok)
  }
  const fetchMock = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetchMock)
  for (const bad of ['http://newsliquid.example', 'http://172.31.0.1:3428', 'https://u:p@ai.6551.io', 'https://ai.6551.io?x=1', 'https://ai.6551.io#frag']) {
    expect(isAllowedNewsLiquidBaseUrl(bad)).toBe(false)
    expect(() => XConfigSchema.parse({ newsliquidBaseUrl: bad })).toThrow()
    const client = xNewsLiquidClient({ newsliquidTokenRef: 'OPENNEWS_TOKEN', newsliquidBaseUrl: bad }, async () => newsToken)
    await expect(client.search('#router')).rejects.toThrow('Invalid NewsLiquid API URL')
  }
  expect(fetchMock).not.toHaveBeenCalled()
})

it('handles NewsLiquid null empty search results, ignores zero sentinel IDs, and parses user aliases', async () => {
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: 200, message: 'success', data: null }))
    .mockResolvedValueOnce(Response.json({ data: null }))
    .mockResolvedValueOnce(Response.json({ data: { id: '50', text: 'root', createdAt: '2026-12-01T00:00:00Z',
      inReplyToStatusId: 0, user: { idStr: '77', username: 'Carol' } } }))
  vi.stubGlobal('fetch', fetchMock)
  const client = xNewsLiquidClient({ newsliquidTokenRef: 'OPENNEWS_TOKEN' }, async () => newsToken)
  expect(await client.search('#empty')).toEqual([])
  await expect(client.search('#bad')).rejects.toThrow('NewsLiquid returned an API error or invalid response')
  expect(await client.thread('50')).toEqual([{
    id: '50', text: 'root', createdAt: '2026-12-01T00:00:00Z', authorId: '77', author: { username: 'Carol' },
  }])
  expect(fetchMock).toHaveBeenCalledTimes(3)
})

it('filters the cookie reply account when monitoring a different handle, clears stale identity, and forwards thread abort signals', async () => {
  const { ctx, config, receive, triggers } = fixture({ readProvider: 'newsliquid', cli: '/nonexistent/twitter', accountHandle: '@NewsBot',
    queries: [{ query: '#router' }] })
  ctx.resolveCredential = async ref => ref === 'OPENNEWS_TOKEN' ? newsToken : 'fixture-cookie'
  ctx.state.set(xAccountKey, { refs: { authTokenRef: 'X_AUTH_TOKEN', ct0Ref: 'X_CT0' },
    account: { handle: 'SupportBot', userId: '30', isBlueVerified: false, maxReplyLength: 280, checkedAt: new Date().toISOString() } })
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init!.body))
    if (body.mentionUser === 'newsbot') return Response.json({ data: [newsPost('2'), { ...newsPost('6'), userScreenName: 'SupportBot', userIdStr: '30' }] })
    return Response.json({ data: [{ ...newsPost('7'), userScreenName: 'other', userIdStr: '30' }] })
  })
  vi.stubGlobal('fetch', fetchMock)
  await pollX(ctx, config, runnerFor(ctx, config))
  expect(receive.mock.calls.map(([trigger]) => trigger.id)).toEqual(['x:2'])

  const stale = fixture({ readProvider: 'newsliquid', cli: '/nonexistent/twitter' })
  stale.ctx.resolveCredential = async ref => ref === 'OPENNEWS_TOKEN' ? newsToken : undefined
  stale.ctx.state.set(xAccountKey, { refs: { authTokenRef: 'X_AUTH_TOKEN', ct0Ref: 'X_CT0' },
    account: { handle: 'RemovedBot', userId: '40', isBlueVerified: false, maxReplyLength: 280, checkedAt: new Date().toISOString() } })
  await expect(pollX(stale.ctx, stale.config, runnerFor(stale.ctx, stale.config))).rejects.toMatchObject({ missingCredentials: true })

  const controller = new AbortController()
  controller.abort()
  const kind = xKind(() => ctx, () => xReplies(ctx, () => true))
  await expect(kind.threadContext!.read({ signal: controller.signal } as never, triggers.get('x:2')!, 'thread', undefined, config))
    .rejects.toMatchObject({ name: 'AbortError' })
})

it('paces consecutive X search requests to at most once every 60 seconds and resolves missing tweet_by_id handles', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(new Date('2026-12-04T12:00:00.000Z'))
  const { ctx: pacedCtx, config: pacedConfig, runner: pacedRunner } = fixture({ queries: [{ query: 'magpie' }] })
  const timestamps: number[] = []
  pacedRunner.mentions.mockImplementation(async () => { timestamps.push(Date.now()); return [] })
  pacedRunner.search.mockImplementation(async () => { timestamps.push(Date.now()); return [] })
  const firstPoll = pollX(pacedCtx, pacedConfig, pacedRunner, undefined, X_SEARCH_INTERVAL_MS)
  await vi.advanceTimersByTimeAsync(59_999)
  expect(timestamps).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  await firstPoll
  expect(timestamps).toEqual([Date.parse('2026-12-04T12:00:00.000Z'), Date.parse('2026-12-04T12:01:00.000Z')])
  expect(XConfigSchema.parse({}).pollSeconds).toBe(60)

  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const body = JSON.parse(String(init!.body))
    if (String(url).endsWith('twitter_tweet_by_id') && body.twId === '20') {
      return Response.json({ data: { id: '20', text: 'child', createdAt: 'Fri Dec 04 07:31:00 +0000 2026', userIdStr: '3579621921', replyId: '19',
        replyStatus: { id: '19', text: 'parent', createdAt: 'Fri Dec 04 07:30:00 +0000 2026', userIdStr: '3579621921', replyId: '18' } } })
    }
    if (String(url).endsWith('twitter_tweet_by_id') && body.twId === '18') {
      return Response.json({ data: { id: '18', text: 'root', createdAt: 'Fri Dec 04 07:29:00 +0000 2026', userIdStr: '999999' } })
    }
    if (String(url).endsWith('twitter_user_by_id') && body.userId === '3579621921') {
      return Response.json({ data: { userId: '3579621921', screenName: 'CarlBovisNature' } })
    }
    return Response.json({ error: 'not found' }, { status: 404 })
  })
  vi.stubGlobal('fetch', fetchMock)
  const { ctx, config } = fixture({ readProvider: 'newsliquid', accountHandle: '@NewsBot' })
  ctx.resolveCredential = async () => newsToken
  const kind = xKind(() => ctx, () => xReplies(ctx, () => true))
  const trigger = { id: 'x:20', channel: { source: 'x', thread: 'x:18', address: { conversationId: '18', replyToTweetId: '20', authorHandle: 'carlbovisnature' } }, meta: {} } as unknown as Trigger
  const context = await kind.threadContext!.read({} as never, trigger, 'thread', undefined, config)
  expect(context.messages).toEqual([
    { id: '18', from: 'id:999999', at: '2026-12-04T07:29:00.000Z', text: 'root', url: 'https://x.com/i/status/18' },
    { id: '19', from: 'CarlBovisNature', at: '2026-12-04T07:30:00.000Z', text: 'parent', url: 'https://x.com/carlbovisnature/status/19', reply_to: '18' },
    { id: '20', from: 'CarlBovisNature', at: '2026-12-04T07:31:00.000Z', text: 'child', url: 'https://x.com/carlbovisnature/status/20', reply_to: '19' },
  ])
  expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('twitter_user_by_id'))).toHaveLength(2)
})

it('delivers fetched mentions and earlier queries even when a later keyword search fails, and short-circuits on rate limits', async () => {
  const { ctx, config, runner, receive } = fixture({ queries: [{ query: '#ok' }, { query: '#fail' }, { query: '#limit' }, { query: '#skipped' }] })
  runner.mentions.mockResolvedValue([tweet('10', 'Alice')])
  runner.search
    .mockResolvedValueOnce([tweet('11', 'Bob')])
    .mockRejectedValueOnce(new XCliError(false, false, 'NewsLiquid is temporarily unavailable (upstream query failed)'))
    .mockRejectedValueOnce(new XCliError(true, false, 'NewsLiquid rate limit reached'))
    .mockResolvedValueOnce([tweet('12', 'Carol')])
  await expect(pollX(ctx, config, runner)).rejects.toMatchObject({ rateLimited: true, message: 'NewsLiquid rate limit reached' })
  expect(runner.search).toHaveBeenCalledTimes(3)
  expect(receive.mock.calls.map(([item]) => item.id)).toEqual(['x:10', 'x:11'])
  expect(ctx.state.get(sourcePollRunsKey('x'))).toEqual([{
    id: expect.any(String), at: expect.any(String), durationMs: expect.any(Number), provider: 'cookie', status: 'partial',
    fetched: 2, accepted: 2, excluded: { seen: 0, self: 0, blocked: 0, filtered: 0 }, error: 'NewsLiquid rate limit reached',
    streams: [
      { stream: 'mentions', provider: 'cookie', label: '@mybot', ok: true, fetched: 1 },
      { stream: 'queries', provider: 'cookie', label: '#ok', ok: true, fetched: 1 },
      { stream: 'queries', provider: 'cookie', label: '#fail', ok: false, fetched: 0, error: 'NewsLiquid is temporarily unavailable (upstream query failed)' },
      { stream: 'queries', provider: 'cookie', label: '#limit', ok: false, fetched: 0, error: 'NewsLiquid rate limit reached' },
    ],
  }])
})

it('inherits the legacy X provider and overrides each read capability independently', () => {
  expect(xProviders(XConfigSchema.parse({}))).toEqual({ mentions: 'cookie', search: 'cookie', thread: 'cookie', reply: 'cookie' })
  expect(xProviders(XConfigSchema.parse({ readProvider: 'newsliquid' })))
    .toEqual({ mentions: 'newsliquid', search: 'newsliquid', thread: 'newsliquid', reply: 'cookie' })
  expect(xProviders(XConfigSchema.parse({ readProvider: 'newsliquid', mentionsProvider: 'cookie', searchProvider: 'cookie', threadProvider: 'cookie' })))
    .toEqual({ mentions: 'cookie', search: 'cookie', thread: 'cookie', reply: 'cookie' })
})

it('routes each mixed-mode request and attributes overlapping intake to the first stream', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'x-mixed-cli-'))
  try {
    const cli = join(dir, 'twitter')
    writeFileSync(cli, `#!/bin/sh\n[ "$1" = search ] || exit 3\ncat <<'JSON'\n${JSON.stringify({ ok: true, data: [tweet('2'), tweet('3'), tweet('4', 'CookieBot', '30')] })}\nJSON\n`, { mode: 0o700 })
    const { ctx, config, receive } = fixture({ cli, accountHandle: 'NewsBot', mentionsProvider: 'newsliquid',
      searchProvider: 'cookie', threadProvider: 'newsliquid', queries: [{ query: '#router' }] })
    ctx.state.set(xAccountKey, { refs: { authTokenRef: 'X_AUTH_TOKEN', ct0Ref: 'X_CT0' },
      account: { handle: 'CookieBot', userId: '30', isBlueVerified: false, maxReplyLength: 280, checkedAt: new Date().toISOString() } })
    ctx.resolveCredential = async ref => ref === 'OPENNEWS_TOKEN' ? newsToken : `fixture-${ref.toLowerCase()}`
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [newsPost('2')] }))
      .mockResolvedValueOnce(Response.json({ data: newsPost('2') }))
    vi.stubGlobal('fetch', fetchMock)
    const runner = runnerFor(ctx, config)
    await pollX(ctx, config, runner)
    expect(receive.mock.calls.map(([post]) => post.id)).toEqual(['x:3', 'x:2'])
    expect((await runner.thread('2')).map(post => post.id)).toEqual(['2'])
    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/open/twitter_search', '/open/twitter_tweet_by_id',
    ])
    const logs = ctx.state.get(sourceRequestLogsKey('x'))!
    expect(logs).toMatchObject([
      { capability: 'thread', provider: 'newsliquid', statusCode: 200 },
      { capability: 'search', provider: 'cookie', exitCode: 0, outcome: { fetched: 3, accepted: 1, excluded: { seen: 1, self: 1, blocked: 0, filtered: 0 } } },
      { capability: 'mentions', provider: 'newsliquid', statusCode: 200, outcome: { fetched: 1, accepted: 1, excluded: { seen: 0, self: 0, blocked: 0, filtered: 0 } } },
    ])
    expect(JSON.stringify(logs)).not.toContain(newsToken)
    ctx.resolveCredential = async ref => ref === 'OPENNEWS_TOKEN' ? newsToken : undefined
    await expect(runnerFor(ctx, config).search('#router')).rejects.toMatchObject({ missingCredentials: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('keeps the Cookie account when the mixed-mode watcher pauses for a missing NewsLiquid token', async () => {
  const { ctx, config } = fixture({ mentionsProvider: 'newsliquid', searchProvider: 'cookie', accountHandle: 'NewsBot', queries: [{ query: '#router' }] })
  const cookie = { refs: { authTokenRef: config.authTokenRef, ct0Ref: config.ct0Ref },
    account: { handle: 'CookieBot', userId: '30', isBlueVerified: false, maxReplyLength: 280 as const, checkedAt: new Date().toISOString() } }
  ctx.state.set(xAccountKey, cookie)
  ctx.resolveCredential = async ref => ref === config.newsliquidTokenRef ? undefined : 'fixture-cookie'
  ctx.configured = () => true
  const report = Promise.withResolvers<Health>()
  ctx.report = (_id, health) => report.resolve(health)
  const fetchMock = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetchMock)
  const cleanup: (() => void | Promise<void>)[] = []
  applyX({ orchestrator: { context: () => ctx, sources: new SourceRegistry(() => SettingsSchema.parse({})) },
    effect: (start: () => () => void | Promise<void>) => { cleanup.push(start()) },
  } as unknown as Parameters<typeof applyX>[0])
  try {
    expect(await report.promise).toEqual({ state: 'paused', detail: 'Set the NewsLiquid API token before enabling NewsLiquid reading' })
    expect(ctx.state.get(xAccountKey)).toBe(cookie)
    expect(ctx.state.get(sourceRequestLogsKey('x'))).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  } finally { for (const dispose of cleanup.reverse()) await dispose() }
})

it('keeps the latest 30 X request logs in order and omits in-flight cancellation', async () => {
  const { ctx, config } = fixture({ searchProvider: 'newsliquid' })
  ctx.resolveCredential = async ref => ref === config.newsliquidTokenRef ? newsToken : undefined
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ data: [] }))
  vi.stubGlobal('fetch', fetchMock)
  const runner = runnerFor(ctx, config)
  for (let index = 0; index < 35; index++) await runner.search(`query-${index}`)
  const key = sourceRequestLogsKey('x')
  const logs = ctx.state.get(key)!
  expect(logs.map(({ request }) => request.body)).toMatchObject(Array.from({ length: 30 }, (_, index) => ({ query: `query-${34 - index}` })))
  const controller = new AbortController()
  fetchMock.mockImplementationOnce(async () => { controller.abort(); return Response.json({ data: [] }) })
  await expect(runner.search('cancelled', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(ctx.state.get(key)).toBe(logs)
})

it('preserves outcome conservation on abort, omits outcome on failed streams, populates argSummary, and clears stale cookie account', async () => {
  const { ctx, config } = fixture({
    mentionsProvider: 'newsliquid', searchProvider: 'newsliquid', accountHandle: 'NewsBot',
    queries: [{ query: 'magpie' }],
  })
  ctx.resolveCredential = async ref => ref === config.newsliquidTokenRef ? newsToken : undefined
  const controller = new AbortController()
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: { id: '55', screenName: 'NewsBot' } }))
    .mockResolvedValueOnce(Response.json({ data: [{ id: '9001', text: '@NewsBot hi', createdAt: '2026-12-04T12:00:00Z', userScreenName: 'alice', userIdStr: '101' }] }))
    .mockImplementationOnce(async () => { controller.abort(); return Response.json({ data: [] }) })
  vi.stubGlobal('fetch', fetchMock)
  await expect(pollX(ctx, config, runnerFor(ctx, config), controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  const logs = ctx.state.get(sourceRequestLogsKey('x')) ?? []
  const mentionLog = logs.find(entry => entry.capability === 'mentions')
  expect(mentionLog?.argSummary).toBe('@newsbot')
  expect(mentionLog?.outcome).toEqual({ fetched: 1 })

  // Failed search stream should not have an empty outcome attached
  const failMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: [] }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ success: false, error: 'query failed' }), { status: 400 }))
  vi.stubGlobal('fetch', failMock)
  await expect(pollX(ctx, config, runnerFor(ctx, config))).rejects.toThrow(/NewsLiquid/)
  const afterFail = ctx.state.get(sourceRequestLogsKey('x')) ?? []
  const failedSearch = afterFail.find(entry => entry.capability === 'search' && !entry.ok)
  expect(failedSearch?.argSummary).toBe('magpie')
  expect(failedSearch?.outcome).toBeUndefined()

  // Missing cookies without accountHandle clears stale cached xAccountKey even when queries keep polling
  const { ctx: ctx2, config: config2 } = fixture({
    mentionsProvider: 'newsliquid', searchProvider: 'newsliquid', queries: [{ query: 'magpie' }],
  })
  ctx2.state.set(xAccountKey, {
    refs: { authTokenRef: config2.authTokenRef, ct0Ref: config2.ct0Ref },
    account: { handle: 'StaleBot', userId: '88', isBlueVerified: true, maxReplyLength: 4000, checkedAt: new Date().toISOString() },
  })
  ctx2.resolveCredential = async ref => ref === config2.newsliquidTokenRef ? newsToken : undefined
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ data: [] })))
  await pollX(ctx2, config2, runnerFor(ctx2, config2))
  expect(ctx2.state.get(xAccountKey)).toBeUndefined()
})

it('normalizes mention targets, keeps the first row and falls back to legacy and Cookie handles', () => {
  const config = XConfigSchema.parse({ accountHandle: '@Legacy', mentionHandles: [
    { handle: ' @SUPERBoxAgent ', repository: ' org/box ', name: ' Box ' }, '@SuperBoxAgent', '@MagpieAI',
  ] })
  expect(config.mentionHandles).toEqual([
    { handle: 'superboxagent', repository: 'org/box', name: 'Box' }, { handle: 'magpieai' },
  ])
  expect(xMentionTargets(config, 'CookieBot')).toEqual([
    { handle: 'superboxagent', repository: 'org/box', name: 'Box' }, { handle: 'magpieai' },
  ])
  expect(xMentionTargets({ ...config, mentionHandles: [] }, 'CookieBot')).toEqual([{ handle: 'legacy' }])
  const empty = XConfigSchema.parse({ accountHandle: ' ' })
  expect(xMentionTargets(empty, '@CookieBot')).toEqual([{ handle: 'cookiebot' }])
  expect(xMentionTargets(empty)).toEqual([])
  expect(XConfigSchema.safeParse({ mentionHandles: Array(17).fill('bot') }).success).toBe(false)
  expect(XConfigSchema.safeParse({ mentionHandles: [{ handle: 'invalid-handle' }] }).success).toBe(false)
})

it.each(['@magpie_router fix this', '请 @magpie_router 实施此', '@MAGPIE_ROUTER.'])('recognizes a monitored X mention in %s', text => {
  const target = { handle: 'magpie_router', repository: 'org/router' }
  expect(matchMentionInText(text, [target])).toEqual(target)
})

it.each(['foo@magpie_router', 'foo@magpie_router.com', '@magpie_router_2'])('does not confuse %s with a monitored handle', text => {
  expect(matchMentionInText(text, [{ handle: 'magpie_router' }])).toBeUndefined()
})

it.each([true, false])('classifies mentions from keyword search with mentions=%s', async mentions => {
  const { ctx, config, runner, receive } = fixture({ mentions,
    mentionHandles: [{ handle: 'magpie_router', repository: 'org/router' }], queries: [{ query: 'magpie', repository: 'org/search' }] })
  runner.search.mockResolvedValue([{ ...tweet('42'), text: 'Please help @magpie_router.' }])
  await pollX(ctx, config, runner)
  const trigger = receive.mock.calls[0]?.[0]
  expect(trigger?.addressed).toBe(mentions ? 'mention' : undefined)
  expect(trigger?.meta).toEqual(mentions
    ? { stream: 'mentions', mentionHandle: 'magpie_router', query: 'magpie', defaultRepository: 'org/router' }
    : { stream: 'queries', query: 'magpie', defaultRepository: 'org/search' })
})

it('defers cross-stream duplicate counting until evaluation and skips Cookie whoami for NewsLiquid-only queries', async () => {
  const { ctx, config } = fixture({
    mentionsProvider: 'newsliquid', searchProvider: 'newsliquid',
    mentionHandles: ['@First', '@Second'], queries: [{ query: 'magpie' }],
  })
  ctx.resolveCredential = async ref => ref === config.newsliquidTokenRef ? newsToken : undefined
  const controller = new AbortController()
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: [newsPost('2')] }))
    .mockResolvedValueOnce(Response.json({ data: [newsPost('2'), newsPost('3')] }))
    .mockImplementationOnce(async () => { controller.abort(); return Response.json({ data: [] }) })
  vi.stubGlobal('fetch', fetchMock)
  await expect(pollX(ctx, config, runnerFor(ctx, config), controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  const logs = ctx.state.get(sourceRequestLogsKey('x')) ?? []
  expect(logs.find(entry => entry.argSummary === '@first')?.outcome).toEqual({ fetched: 1 })
  expect(logs.find(entry => entry.argSummary === '@second')?.outcome).toEqual({ fetched: 2 })

  // mentions: false + searchProvider: 'newsliquid' with cookies configured should not invoke cookieIdentity
  const { ctx: ctx2, config: config2 } = fixture({
    readProvider: 'cookie', searchProvider: 'newsliquid', mentions: false,
    queries: [{ query: 'magpie' }], cli: '/nonexistent/twitter',
  })
  ctx2.resolveCredential = async ref => ref === config2.newsliquidTokenRef ? newsToken : 'fixture-cookie'
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ data: [] })))
  const runner2 = runnerFor(ctx2, config2)
  const cookieIdentity = vi.spyOn(runner2, 'cookieIdentity')
  await pollX(ctx2, config2, runner2)
  expect(cookieIdentity).not.toHaveBeenCalled()
})

it.each([false, true])('paces NewsLiquid mention targets and keyword searches without Cookie (first stream fails: %s)', async fail => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const start = Date.now()
  const { ctx, config, triggers } = fixture({ readProvider: 'newsliquid', cli: '/nonexistent/twitter', mentionHandles: [
    { handle: '@SuperBoxAgent', repository: 'org/box', name: 'Box' }, { handle: '@MagpieAI', repository: 'org/magpie' },
  ], queries: [{ query: 'agent', repository: 'org/keywords' }] })
  ctx.resolveCredential = async ref => ref === config.newsliquidTokenRef ? newsToken : undefined
  const calls: unknown[] = []
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const body = JSON.parse(String(init!.body))
    calls.push([Date.now() - start, new URL(String(url)).pathname, init?.method, body])
    if (body.mentionUser === 'superboxagent') return fail ? Response.json({ error: 'Bad search' }, { status: 400 })
      : Response.json({ data: [newsPost('2')] })
    return Response.json({ data: body.mentionUser ? [newsPost('2'), newsPost('3')] : [newsPost('3'), newsPost('4')] })
  })
  vi.stubGlobal('fetch', fetchMock)
  const runner = runnerFor(ctx, config)
  const cookieIdentity = vi.spyOn(runner, 'cookieIdentity')
  const poll = pollX(ctx, config, runner, undefined, X_SEARCH_INTERVAL_MS)
  const result = fail ? expect(poll).rejects.toThrow(/NewsLiquid/) : expect(poll).resolves.toBeUndefined()
  await vi.advanceTimersByTimeAsync(2 * X_SEARCH_INTERVAL_MS)
  await result
  expect(cookieIdentity).not.toHaveBeenCalled()
  expect(calls).toEqual([
    [0, '/open/twitter_search', 'POST', { mentionUser: 'superboxagent', excludeRetweets: true, product: 'Latest', maxResults: 20 }],
    [60_000, '/open/twitter_search', 'POST', { mentionUser: 'magpieai', excludeRetweets: true, product: 'Latest', maxResults: 20 }],
    [120_000, '/open/twitter_search', 'POST', { query: 'agent', product: 'Latest', maxResults: 20 }],
  ])
  expect(triggers.get('x:2')).toMatchObject({ addressed: 'mention', meta: { stream: 'mentions',
    mentionHandle: fail ? 'magpieai' : 'superboxagent', defaultRepository: fail ? 'org/magpie' : 'org/box' } })
  expect(triggers.get('x:3')).toMatchObject({ addressed: 'mention', meta: { stream: 'mentions',
    mentionHandle: 'magpieai', defaultRepository: 'org/magpie', query: 'agent' } })
  expect(ctx.state.get(sourceRequestLogsKey('x'))?.map(log => log.outcome)).toEqual([
    { fetched: 2, accepted: 1, excluded: { seen: 1, self: 0, blocked: 0, filtered: 0 } },
    { fetched: 2, accepted: fail ? 2 : 1, excluded: { seen: fail ? 0 : 1, self: 0, blocked: 0, filtered: 0 } },
    fail ? undefined : { fetched: 1, accepted: 1, excluded: { seen: 0, self: 0, blocked: 0, filtered: 0 } },
  ])
  expect(ctx.state.get(sourcePollRunsKey('x'))?.[0]).toMatchObject({ status: fail ? 'partial' : 'ok',
    fetched: fail ? 4 : 5, accepted: 3, excluded: { seen: fail ? 1 : 2, self: 0, blocked: 0, filtered: 0 },
    streams: [{ label: 'Box', ok: !fail }, { label: '@magpieai', ok: true }, { label: 'agent', ok: true }] })
})

it('filters the Cookie login account while accepting posts by another monitored handle', async () => {
  const { ctx, config, runner, triggers } = fixture({ mentionHandles: ['@SuperBoxAgent', '@MagpieAI'] })
  runner.whoami.mockResolvedValue({ handle: 'SuperBoxAgent', userId: '11', isBlueVerified: false, maxReplyLength: 280 })
  runner.mentions.mockResolvedValueOnce([tweet('2', 'MagpieAI', '44')]).mockResolvedValueOnce([tweet('3', 'SuperBoxAgent', '11')])
  await pollX(ctx, config, runner)
  expect(runner.mentions.mock.calls.map(([handle]) => handle)).toEqual(['superboxagent', 'magpieai'])
  expect([...triggers.keys()]).toEqual(['x:2'])
  expect(ctx.state.get(xAccountKey)?.account.handle).toBe('SuperBoxAgent')
  expect(ctx.state.get(sourcePollRunsKey('x'))?.[0]).toMatchObject({ fetched: 2, accepted: 1, excluded: { self: 1 } })
})

it('validates X reply length and builds dynamic prompt hints per logged-in account tier', () => {
  const standard = { handle: 'SuperBoxAgent', userId: '11', isBlueVerified: false, maxReplyLength: 280 as const, checkedAt: '2026-12-06T00:00:00Z' }
  const premium = { handle: 'SuperBoxPro', userId: '22', isBlueVerified: true, maxReplyLength: 4000 as const, checkedAt: '2026-12-06T00:00:00Z' }

  expect(() => checkXReplyLength('   \n\t  ', standard)).toThrow('X reply text is empty')
  expect(() => checkXReplyLength('中'.repeat(140), standard)).not.toThrow()
  expect(() => checkXReplyLength('中'.repeat(141), standard)).toThrow(
    /282 weighted characters; maximum is 280 \(~140 Chinese characters\) for @SuperBoxAgent \(standard\)/,
  )
  expect(() => checkXReplyLength('中'.repeat(141), undefined)).toThrow(/maximum is 280.*standard/)
  expect(() => checkXReplyLength('中'.repeat(2000), premium)).not.toThrow()
  expect(() => checkXReplyLength('中'.repeat(2001), premium)).toThrow(
    /4002 weighted characters; maximum is 4000 \(~2000 Chinese characters\) for @SuperBoxPro \(Premium\)/,
  )

  expect(xReplyLimitHint(standard)).toContain('@SuperBoxAgent (standard): at most 280 weighted characters (~140 Chinese characters')
  expect(xReplyLimitHint(premium)).toContain('@SuperBoxPro (Premium): at most 4000 weighted characters (~2000 Chinese characters')
  expect(xReplyLimitHint(undefined)).toContain('at most 280 weighted characters (~140 Chinese characters')

  const { ctx, config } = fixture()
  const settings = SettingsSchema.parse({ sources: { x: { enabled: false, config } } })
  const registry = new SourceRegistry(() => settings)
  const replies = xReplies(ctx, () => true)
  registry.register(xKind(() => ctx, () => replies))
  expect(registry.channelHints()).toEqual([])

  settings.sources.x = { enabled: true, config }
  expect(registry.channelHints()).toEqual([xReplyLimitHint(undefined)])

  ctx.state.set(xAccountKey, { refs: { authTokenRef: config.authTokenRef, ct0Ref: config.ct0Ref }, account: standard })
  expect(registry.channelHints()).toEqual([xReplyLimitHint(standard)])

  const channel: ChannelRef = { source: 'x', thread: 'x:1', address: { conversationId: '1', replyToTweetId: '1', authorHandle: 'alice' } }
  expect(() => registry.validateOutbound({ channel, kind: 'reply', text: '中'.repeat(141) })).toThrow(/@SuperBoxAgent \(standard\)/)
  expect(() => registry.validateOutbound({ channel, kind: 'acknowledgement', text: 'A'.repeat(281) })).toThrow(/281 weighted characters/)
  expect(() => registry.validateOutbound({ channel, kind: 'notice', text: 'A'.repeat(500) })).not.toThrow()

  ctx.state.set(xAccountKey, { refs: { authTokenRef: config.authTokenRef, ct0Ref: config.ct0Ref }, account: premium })
  expect(registry.channelHints()).toEqual([xReplyLimitHint(premium)])
  expect(() => registry.validateOutbound({ channel, kind: 'reply', text: '中'.repeat(500) })).not.toThrow()
  expect(() => registry.validateOutbound({ channel, kind: 'reply', text: '中'.repeat(2001) })).toThrow(/@SuperBoxPro \(Premium\)/)
})

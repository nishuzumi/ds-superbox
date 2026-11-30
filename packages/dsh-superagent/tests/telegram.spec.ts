import { mkdtempSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Mandate, OutboundMessage, ReceiveResult, Thread, Trigger } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { createCredentialStore } from '../src/infra/credentials.ts'
import { KV, type Key } from '../src/kv.ts'
import { settingsPolicy, SettingsSchema } from '../src/policy.ts'
import type { Health, RuntimeOverviewSnapshot, SourceContext } from '../src/sources/host.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import {
  COMMANDS_MENU_BUTTON,
  markdownToTelegramHtml,
  sendTelegramRichText,
  splitTelegramRichMarkdown,
  TelegramActivityTracker,
  TelegramSendBudget,
} from '../src/sources/telegram-dsh-im.ts'
import { callTelegramApi, redactTelegramToken, resolveProxyUrl, TelegramApiError } from '../src/sources/telegram-http.ts'
import {
  ingestTelegramUpdates,
  resolveTelegramToken,
  SOURCE,
  TelegramConfigSchema,
  telegramChannel,
  telegramKind,
  telegramTrigger,
  watchTelegram,
  type TelegramConfig,
  type TelegramUpdate,
} from '../src/sources/telegram.ts'
import { testDeployment } from './fixtures/deployment.ts'

const servers: Server[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

function makeState() {
  const store = new Map<string, unknown>()
  return {
    get: <V>(key: Key<V>) => store.get(key) as V | undefined,
    set: <V>(key: Key<V>, value: V | undefined) => {
      if (value === undefined) store.delete(key)
      else store.set(key, value)
    },
    keys: <V>(family: { prefix: string }) =>
      [...store.keys()].filter(k => k.startsWith(family.prefix)) as Key<V>[],
  }
}

function makeFakeContext(options: {
  configured?: boolean
  getConfig: () => TelegramConfig | undefined
  resolveCredential?: (ref: string) => Promise<string | undefined>
  onWake?: (listener: () => void) => () => void
  onReceive?: (trigger: Trigger) => void
  onReport?: (name: string, entry: Health) => void
  isAllowedSender?: (actor: Trigger['actor']) => boolean
  isTriggerPending?: (triggerId: string, threadKey: string) => boolean
  runtimeOverview?: () => Promise<RuntimeOverviewSnapshot>
}): SourceContext & { received: Trigger[]; reports: Health[]; descriptions: Map<string, unknown> } {
  const state = makeState()
  const received: Trigger[] = []
  const reports: Health[] = []
  const descriptions = new Map<string, unknown>()
  const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
  return {
    deployment: testDeployment(),
    commands,
    ready: Promise.resolve(),
    configured: () => options.configured ?? true,
    config: <C>(kind: string) => (kind === SOURCE ? (options.getConfig() as C | undefined) : undefined),
    receive: async trigger => {
      received.push(trigger)
      options.onReceive?.(trigger)
      return { status: 'queued', fanout: [] } as unknown as ReceiveResult
    },
    atomic: work => work(),
    state,
    threads: {
      get: () => undefined,
      subscribed: () => [],
      describe: (key, desc) => { descriptions.set(key, desc) },
      patch: () => {},
    },
    tickets: {
      get: () => undefined,
      open: () => [],
      bindThread: () => {},
      threadClosed: () => {},
    },
    triggers: {
      get: () => undefined,
      latest: () => undefined,
    },
    notify: () => {},
    report: (name, entry) => {
      reports.push(entry)
      options.onReport?.(name, entry)
    },
    ...(options.resolveCredential ? { resolveCredential: options.resolveCredential } : {}),
    ...(options.onWake ? { onWake: options.onWake } : {}),
    ...(options.isAllowedSender ? { isAllowedSender: options.isAllowedSender } : {}),
    ...(options.isTriggerPending ? { isTriggerPending: options.isTriggerPending } : {}),
    ...(options.runtimeOverview ? { runtimeOverview: options.runtimeOverview } : {}),
    received,
    reports,
    descriptions,
  }
}

describe('Telegram Source plugin (dsh-superagent/telegram-watch)', () => {
  it('is opt-in by default (enabledByDefault: false) and reports sourceOff vs telegramTokenUnset cleanly without getting stuck in starting', async () => {
    const secretToken = '99887766:AA_SecretToken_Value_12345'

    let mode: 'off' | 'unset' | 'ready' = 'off'
    const controller = new AbortController()
    const ctx = makeFakeContext({
      getConfig: () => {
        if (mode === 'off') return undefined
        return TelegramConfigSchema.parse({ pollSeconds: 1 })
      },
      resolveCredential: async () => mode === 'ready' ? secretToken : undefined,
      onReport: (_name, entry) => {
        if (entry.code === 'sourceOff') mode = 'unset'
        else if (entry.code === 'telegramTokenUnset') mode = 'ready'
        else if (entry.state === 'ready') controller.abort()
      },
    })

    const kind = telegramKind(() => ctx)
    expect(kind.enabledByDefault).toBe(false)

    await watchTelegram(ctx, controller.signal, {
      idlePauseMs: 5,
      transport: async ({ url }) => {
        if (url.pathname.endsWith('/getMe')) {
          return { statusCode: 200, body: JSON.stringify({ ok: true, result: { id: 99887766, is_bot: true, username: 'superagent_bot' } }) }
        }
        return { statusCode: 200, body: JSON.stringify({ ok: true, result: [] }) }
      },
    })

    expect(ctx.reports.map(r => [r.state, r.code ?? r.detail])).toEqual([
      ['paused', 'sourceOff'],
      ['paused', 'telegramTokenUnset'],
      ['ready', 'Polling @superagent_bot'],
    ])
  })

  it('ingests private DMs, group @mentions, Forum Topics (message_thread_id), defaultRepository, and serves threadContext.read', async () => {
    const config = TelegramConfigSchema.parse({
      chats: [{ chatId: '-100555666', listen: 'mentions', repository: 'acme/widgets' }],
      otherChats: 'none',
      directMessages: true,
    })
    const ctx = makeFakeContext({ getConfig: () => config })
    const kind = telegramKind(() => ctx)
    const bot = { id: 4200, username: 'helper_bot' }

    const updates: TelegramUpdate[] = [
      // Bot's own message is ignored as a Trigger
      {
        update_id: 10,
        message: {
          message_id: 1,
          date: 1760000000,
          chat: { id: 777, type: 'private' },
          from: { id: 4200, is_bot: true, username: 'helper_bot' },
          text: 'I am the bot',
        },
      },
      // Private DM -> direct: true, addressed: 'direct'
      {
        update_id: 11,
        message: {
          message_id: 2,
          date: 1760000005,
          chat: { id: 777, type: 'private' },
          from: { id: 123456, is_bot: false, username: 'alice_dev' },
          text: 'Please fix the typo in README',
        },
      },
      // Supergroup Forum Topic with @mention + reply_to_message + defaultRepository
      {
        update_id: 12,
        message: {
          message_id: 50,
          message_thread_id: 9,
          date: 1760000010,
          chat: { id: -100555666, type: 'supergroup', title: 'Backend Team' },
          from: { id: 654321, is_bot: false, username: 'bob_eng' },
          caption: '@helper_bot check screenshot caption',
          caption_entities: [{ type: 'mention', offset: 0, length: 11 }],
          reply_to_message: {
            message_id: 48,
            message_thread_id: 9,
            date: 1760000001,
            chat: { id: -100555666, type: 'supergroup', title: 'Backend Team' },
            from: { id: 123456, is_bot: false, username: 'alice_dev' },
            text: 'Root discussion in topic 9',
          },
        },
      },
    ]

    await ingestTelegramUpdates(ctx, updates, bot, config)
    expect(ctx.state.get(KV.telegram.offset)).toBe(13)
    expect(ctx.received).toHaveLength(2)

    const dm = ctx.received[0]!
    expect(dm).toMatchObject({
      id: 'telegram:777:2',
      source: 'telegram',
      addressed: 'direct',
      human: true,
      actor: { source: 'telegram', id: '123456', username: 'alice_dev' },
      threads: [{ source: 'telegram', id: '777' }],
    })

    const topicTrigger = ctx.received[1]!
    expect(topicTrigger).toMatchObject({
      id: 'telegram:-100555666:50',
      source: 'telegram',
      addressed: 'mention',
      human: true,
      actor: { source: 'telegram', id: '654321', username: 'bob_eng' },
      threads: [{ source: 'telegram', id: '-100555666:9' }],
      url: 'https://t.me/c/555666/9/50',
    })
    expect(topicTrigger.meta.defaultRepository).toBe('acme/widgets')
    expect(kind.repliesTo!(topicTrigger)).toBe('telegram:-100555666:48')

    // Read thread context (thread, root, parent)
    const threadPart = await kind.threadContext!.read(ctx.commands, topicTrigger, 'thread', undefined, config)
    expect(threadPart.messages.map(m => [m.id, m.from, m.text])).toEqual([
      ['48', '@alice_dev', 'Root discussion in topic 9'],
      ['50', '@bob_eng', '@helper_bot check screenshot caption'],
    ])
    const rootPart = await kind.threadContext!.read(ctx.commands, topicTrigger, 'root', undefined, config)
    expect(rootPart.messages).toHaveLength(1)
    expect(rootPart.messages[0]!.id).toBe('48')
    const parentPart = await kind.threadContext!.read(ctx.commands, topicTrigger, 'parent', undefined, config)
    expect(parentPart.messages).toHaveLength(1)
    expect(parentPart.messages[0]!.id).toBe('48')
  })

  it('sends replies idempotently with thread/reply parameters and returns gone on 403 or chat not found', async () => {
    const config = TelegramConfigSchema.parse({
      chats: [{ chatId: '-100999', listen: 'mentions' }],
    })
    const ctx = makeFakeContext({ getConfig: () => config, resolveCredential: async () => '112233:AA_SEND_SECRET_TOKEN_123456' })

    const calls: Array<{ method: string; body: Record<string, unknown> }> = []
    let failMode: 'none' | 'blocked' | 'missing' = 'none'
    const kind = telegramKind(() => ctx, {
      transport: async ({ url, body }) => {
        calls.push({ method: url.pathname.split('/').at(-1) ?? '', body: JSON.parse(body) as Record<string, unknown> })
        if (failMode === 'blocked') {
          return { statusCode: 403, body: JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }) }
        }
        if (failMode === 'missing') {
          return { statusCode: 400, body: JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }) }
        }
        return { statusCode: 200, body: JSON.stringify({ ok: true, result: { message_id: 88, date: 1760000100, chat: { id: -100999, type: 'supergroup' }, text: 'Ack' } }) }
      },
    })

    const channel = telegramChannel('-100999', '-100999:7', { messageThreadId: 7, replyToMessageId: 42 })
    const message: OutboundMessage = { id: 'out-1', channel, text: 'Working on it', kind: 'acknowledgement' }
    expect(await kind.channel!.send({ commands: ctx.commands }, message)).toBe('sent')
    // Duplicate send with same outbound.id is a no-op!
    expect(await kind.channel!.send({ commands: ctx.commands }, message)).toBe('sent')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({
      method: 'sendRichMessage',
      body: {
        chat_id: '-100999',
        rich_message: { markdown: 'Working on it' },
        message_thread_id: 7,
        reply_parameters: { message_id: 42, allow_sending_without_reply: true },
      },
    })

    failMode = 'blocked'
    expect(await kind.channel!.send({ commands: ctx.commands }, { id: 'out-2', channel, text: 'Hi', kind: 'reply' })).toBe('gone')
    failMode = 'missing'
    expect(await kind.channel!.send({ commands: ctx.commands }, { id: 'out-3', channel, text: 'Hi', kind: 'reply' })).toBe('gone')
  })

  it('routes requests through an HTTP proxy and strictly redacts bot tokens from all errors and health details', async () => {
    const secret = ['777888999', 'AAH_SUPER_SECRET_BOT_TOKEN_XYZ'].join(':')

    // Stand up a local upstream server and a local HTTP forward proxy
    const upstream = createServer((req, res) => {
      if (req.url?.endsWith('/getMe')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, result: { id: 777888999, username: 'proxied_bot' } }))
        return
      }
      // Deliberately echo the secret URL back in an error body to prove redaction!
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error_code: 502, description: `Upstream gateway error at ${req.url} with token ${secret}` }))
    })
    await new Promise<void>(ok => upstream.listen(0, '127.0.0.1', ok))
    servers.push(upstream)
    const upstreamPort = (upstream.address() as AddressInfo).port

    const proxiedUrls: string[] = []
    const proxy = createServer((req, res) => {
      proxiedUrls.push(req.url ?? '')
      const target = new URL(req.url!)
      const forward = httpRequest(
        { hostname: target.hostname, port: Number(target.port), method: req.method, path: target.pathname + target.search, headers: req.headers },
        upRes => {
          res.writeHead(upRes.statusCode ?? 500, upRes.headers)
          upRes.pipe(res)
        },
      )
      req.pipe(forward)
    })
    await new Promise<void>(ok => proxy.listen(0, '127.0.0.1', ok))
    servers.push(proxy)
    const proxyPort = (proxy.address() as AddressInfo).port

    const me = await callTelegramApi<{ id: number; username: string }>(
      {
        token: secret,
        apiUrl: `http://127.0.0.1:${upstreamPort}`,
        proxyUrl: `http://127.0.0.1:${proxyPort}`,
      },
      'getMe',
    )
    expect(me).toEqual({ id: 777888999, username: 'proxied_bot' })
    expect(proxiedUrls).toHaveLength(1)

    let thrownMessage = ''
    try {
      await callTelegramApi(
        {
          token: secret,
          apiUrl: `http://127.0.0.1:${upstreamPort}`,
          proxyUrl: `http://127.0.0.1:${proxyPort}`,
        },
        'getUpdates',
      )
    } catch (error) {
      thrownMessage = error instanceof Error ? error.message : String(error)
    }
    expect(thrownMessage).toContain('Telegram getUpdates failed')
    expect(thrownMessage).not.toContain(secret)
    expect(thrownMessage).not.toContain('AAH_SUPER_SECRET')
    expect(thrownMessage).toContain('/bot[REDACTED]/getUpdates')
    expect(redactTelegramToken(`GET https://api.telegram.org/bot${secret}/getMe`, secret)).toBe('GET https://api.telegram.org/bot[REDACTED]/getMe')
  })

  it('matches Policy allowed senders by both numeric Telegram user ID and @username in gate and revalidate', () => {
    const config = TelegramConfigSchema.parse({
      chats: [{ chatId: '-100123', listen: 'mentions' }],
      directMessages: true,
    })
    const kind = telegramKind(() => undefined)
    const sources = new SourceRegistry(() => settings)
    sources.register(kind)

    let settings = SettingsSchema.parse({
      sources: { telegram: { enabled: true, config } },
      policy: {
        sources: {
          telegram: {
            allowed: [
              { id: '10001', name: 'Numeric User' },
              { id: '@Alice_Handle', name: 'Alice' },
            ],
            admission: {},
          },
        },
      },
    })
    const validated = sources.validatePolicy(settings.policy.sources)
    expect(validated.telegram!.allowed).toHaveLength(2)

    const bot = { id: 999, username: 'sa_bot' }
    const byIdTrigger = telegramTrigger({
      message_id: 1,
      date: 1760000000,
      chat: { id: 10001, type: 'private' },
      from: { id: 10001, is_bot: false },
      text: 'Fix issue A',
    }, bot, config)!

    const byUsernameTrigger = telegramTrigger({
      message_id: 2,
      date: 1760000001,
      chat: { id: -100123, type: 'supergroup' },
      from: { id: 20002, is_bot: false, username: 'alice_handle' },
      text: '@sa_bot Fix issue B',
      entities: [{ type: 'mention', offset: 0, length: 7 }],
    }, bot, config)!

    const strangerTrigger = telegramTrigger({
      message_id: 3,
      date: 1760000002,
      chat: { id: -100123, type: 'supergroup' },
      from: { id: 30003, is_bot: false, username: 'mallory' },
      text: '@sa_bot Do my bidding',
      entities: [{ type: 'mention', offset: 0, length: 7 }],
    }, bot, config)!

    const policy = settingsPolicy(settings, sources)
    const emptyThread: Thread = { key: 'telegram:10001', ref: { source: 'telegram', id: '10001' }, subscriptions: [], correlated: [], pending: [], createdAt: '', lastAt: '', meta: {} }

    expect(policy.gate(byIdTrigger, emptyThread, [])).toMatchObject({ admissible: true, strength: 'explicit' })
    expect(policy.gate(byUsernameTrigger, emptyThread, [])).toMatchObject({ admissible: true, strength: 'explicit' })
    expect(policy.gate(strangerTrigger, emptyThread, [])).toMatchObject({ admissible: false, reason: 'not_a_member' })

    // Mandate revalidation also honors @username!
    const gate = policy.gate(byUsernameTrigger, emptyThread, [])
    if (!gate.admissible) throw new Error('expected admissible')
    const mandate: Mandate = {
      strength: gate.strength,
      policyVersion: policy.version,
      basis: gate.basis,
      actor: byUsernameTrigger.actor,
      scope: 'Fix issue B',
    }
    expect(policy.revalidate(mandate)).toBe(true)

    // Removing @Alice_Handle revokes the mandate immediately
    settings = SettingsSchema.parse({
      sources: { telegram: { enabled: true, config } },
      policy: { sources: { telegram: { allowed: [{ id: '10001' }], admission: {} } } },
    })
    expect(settingsPolicy(settings, sources).revalidate(mandate)).toBe(false)
  })

  it('enforces https:// on apiUrl except for loopback (127.0.0.1, localhost, ::1) in both schema and API client', async () => {
    expect(TelegramConfigSchema.safeParse({ apiUrl: 'http://example.com' }).success).toBe(false)
    expect(TelegramConfigSchema.safeParse({ apiUrl: 'http://192.0.2.1:8080' }).success).toBe(false)
    expect(TelegramConfigSchema.safeParse({ apiUrl: 'http://127.0.0.1:8080' }).success).toBe(true)
    expect(TelegramConfigSchema.safeParse({ apiUrl: 'http://localhost:8080' }).success).toBe(true)
    expect(TelegramConfigSchema.safeParse({ apiUrl: 'http://[::1]:8080' }).success).toBe(true)
    expect(TelegramConfigSchema.safeParse({ apiUrl: 'https://tg-proxy.example.com' }).success).toBe(true)

    let transportCalled = false
    await expect(
      callTelegramApi(
        {
          token: '123456:ABC-DEF_secret_token_999',
          apiUrl: 'http://example.com',
          transport: async () => {
            transportCalled = true
            return { statusCode: 200, body: '{"ok":true,"result":{}}' }
          },
        },
        'getMe',
      ),
    ).rejects.toThrow('must use https://')
    expect(transportCalled).toBe(false)
  })

  it('loads DSH credentials, scrubs invalid values, wakes immediately, and honors ALL_PROXY', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-cred-'))
    // Simulate DSH's @deepseek-ai/dsh-credentials-local returning { value, source } and emitting reference-updated
    const dshMap = new Map<string, string>()
    const refListeners = new Set<(ref: string) => void>()
    const fakeDshCtx = {
      get: (name: string) => name === 'credentials' ? {
        resolve: async (ref: string) => dshMap.has(ref) ? { value: dshMap.get(ref)!, source: 'file' as const } : undefined,
        describe: async (ref: string) => dshMap.has(ref)
          ? { configured: true, source: 'file' as const, writable: true }
          : { configured: false, writable: true },
        set: async (ref: string, value: string) => {
          dshMap.set(ref, value)
          for (const fn of refListeners) fn(ref)
        },
        unset: async (ref: string) => {
          dshMap.delete(ref)
          for (const fn of refListeners) fn(ref)
        },
      } : undefined,
      on: (event: string, fn: (ref: string) => void) => {
        if (event === 'credentials/reference-updated') refListeners.add(fn)
        return () => { refListeners.delete(fn) }
      },
    }

    const credStore = createCredentialStore(fakeDshCtx, dir)

    const config = TelegramConfigSchema.parse({})
    expect(await resolveTelegramToken({ resolveCredential: ref => credStore.resolve(ref) }, config)).toBeUndefined()

    const credToken1 = '222222:BB_DSH_CREDENTIAL_TOKEN_654321'
    await credStore.set('TELEGRAM_BOT_TOKEN', credToken1)
    const rCred = await resolveTelegramToken({ resolveCredential: ref => credStore.resolve(ref) }, config)
    expect(rCred?.token).toBe(credToken1)

    // 3. Invalid secret value in credential throws a scrubbed error with zero secret characters echoed
    const badSecret = ['sk', 'super-sensitive-non-telegram-secret-999'].join('-')
    dshMap.set('TELEGRAM_BOT_TOKEN', badSecret)
    let badErr = ''
    try {
      await resolveTelegramToken({ resolveCredential: ref => credStore.resolve(ref) }, config)
    } catch (error) {
      badErr = error instanceof Error ? error.message : String(error)
    }
    expect(badErr).toBe('Invalid Telegram credential TELEGRAM_BOT_TOKEN format')
    expect(badErr).not.toContain(badSecret)
    expect(badErr).not.toContain('sk-super-sensitive')
    await credStore.unset('TELEGRAM_BOT_TOKEN')

    // 4. Instant wakeup & hot rotation in watchTelegram (with a huge 60s idlePauseMs to prove wakeup interrupts sleep!)
    const credToken2 = '333333:CC_ROTATED_BOT_TOKEN_987654321'
    const controller = new AbortController()
    const seenUrls: string[] = []
    const ctx = makeFakeContext({
      getConfig: () => TelegramConfigSchema.parse({ pollSeconds: 5 }),
      resolveCredential: ref => credStore.resolve(ref),
      onWake: listener => credStore.subscribe(() => listener()),
      onReport: (_name, entry) => {
        if (entry.code === 'telegramTokenUnset') {
          // Immediately store first token while watchTelegram is about to sleep 60s
          void credStore.set('TELEGRAM_BOT_TOKEN', credToken1)
        } else if (entry.state === 'ready' && entry.detail === 'Polling @first_bot') {
          // Hot-rotate to second token while watchTelegram is running!
          void credStore.set('TELEGRAM_BOT_TOKEN', credToken2)
        } else if (entry.state === 'ready' && entry.detail === 'Polling @second_bot') {
          controller.abort()
        }
      },
    })

    const startedAt = Date.now()
    await watchTelegram(ctx, controller.signal, {
      idlePauseMs: 60_000,
      transport: async ({ url, signal }) => {
        seenUrls.push(url.pathname)
        if (url.pathname === `/bot${credToken1}/getMe`) {
          return { statusCode: 200, body: JSON.stringify({ ok: true, result: { id: 222222, username: 'first_bot' } }) }
        }
        if (url.pathname === `/bot${credToken2}/getMe`) {
          return { statusCode: 200, body: JSON.stringify({ ok: true, result: { id: 333333, username: 'second_bot' } }) }
        }
        if (!url.pathname.endsWith('/getUpdates')) {
          return { statusCode: 200, body: JSON.stringify({ ok: true, result: {} }) }
        }
        // Simulate long-poll that honors signal cancellation on wakeup
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            const err = new Error('The operation was aborted')
            err.name = 'AbortError'
            reject(err)
            return
          }
          signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted')
            err.name = 'AbortError'
            reject(err)
          }, { once: true })
        })
        return { statusCode: 200, body: JSON.stringify({ ok: true, result: [] }) }
      },
    })
    expect(Date.now() - startedAt).toBeLessThan(2000)
    expect(ctx.reports.map(r => [r.state, r.code ?? r.detail])).toEqual([
      ['paused', 'telegramTokenUnset'],
      ['ready', 'Polling @first_bot'],
      ['ready', 'Polling @second_bot'],
    ])
    credStore.dispose()

    // 5. resolveProxyUrl honors ALL_PROXY / all_proxy for http:// and https://
    const prevHttps = process.env.HTTPS_PROXY
    const prevHttp = process.env.HTTP_PROXY
    const prevAll = process.env.ALL_PROXY
    try {
      delete process.env.HTTPS_PROXY
      delete process.env.HTTP_PROXY
      process.env.ALL_PROXY = 'http://127.0.0.1:7897'
      expect(resolveProxyUrl()?.href).toBe('http://127.0.0.1:7897/')
    } finally {
      if (prevHttps === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = prevHttps
      if (prevHttp === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = prevHttp
      if (prevAll === undefined) delete process.env.ALL_PROXY; else process.env.ALL_PROXY = prevAll
    }
  })

  it('splits fenced code blocks cleanly and cascades sendRichMessage -> HTML parse_mode -> plain text without losing chunks', async () => {
    const longCode = `Before\n\`\`\`ts\n${'const ok = a < b && c > d;\n'.repeat(15)}\`\`\`\nAfter`
    const richChunks = splitTelegramRichMarkdown(longCode, 200)
    expect(richChunks.length).toBeGreaterThan(2)
    for (const chunk of richChunks) {
      expect(Array.from(chunk.markdown).length).toBeLessThanOrEqual(200)
      const fences = [...chunk.markdown.matchAll(/^```/gm)]
      expect(fences.length % 2).toBe(0)
    }
    expect(richChunks.map(c => c.source).join('')).toBe(longCode)

    // Verify Markdown -> Telegram HTML rendering for PR links, bold, inline code, and fenced blocks
    const html = markdownToTelegramHtml('已提交 **修复**，详见 [PR #5](https://github.com/a/b/pull/5) 与 `vm1` (`x < y`)')
    expect(html).toBe('已提交 <b>修复</b>，详见 <a href="https://github.com/a/b/pull/5">PR #5</a> 与 <code>vm1</code> (<code>x &lt; y</code>)')

    const token = '445566:AA_RICH_FALLBACK_TOKEN_123456789'
    const budget = new TelegramSendBudget({ retryScaleMs: 1 })
    const sentCalls: Array<{ method: string; body: Record<string, unknown> }> = []
    let mode: '404_to_html' | '400_to_plain' = '404_to_html'

    const transport = async ({ url, body }: { url: URL; body: string }) => {
      const method = url.pathname.split('/').at(-1) ?? ''
      const parsed = JSON.parse(body) as Record<string, unknown>
      sentCalls.push({ method, body: parsed })
      if (method === 'sendRichMessage') {
        return { statusCode: 404, body: JSON.stringify({ ok: false, error_code: 404, description: 'Not Found' }) }
      }
      if (mode === '400_to_plain' && parsed.parse_mode === 'HTML') {
        return { statusCode: 400, body: JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }) }
      }
      return { statusCode: 200, body: JSON.stringify({ ok: true, result: { message_id: sentCalls.length + 100 } }) }
    }

    // 1st send: hits 404 on sendRichMessage -> falls back to HTML sendMessage and memoizes apiUrl!
    const res1 = await sendTelegramRichText(
      { token, apiUrl: 'http://127.0.0.1:18081', transport },
      { chatId: '-1001', messageThreadId: 3, replyToMessageId: 77 },
      '请审阅 [PR #5](https://github.com/a/b/pull/5)（**已完成**）',
      budget,
    )
    expect(res1.presentation).toBe('html')
    expect(sentCalls.map(c => c.method)).toEqual(['sendRichMessage', 'sendMessage'])
    expect(sentCalls[1]!.body).toEqual({
      chat_id: '-1001',
      text: '请审阅 <a href="https://github.com/a/b/pull/5">PR #5</a>（<b>已完成</b>）',
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      message_thread_id: 3,
      reply_parameters: { message_id: 77, allow_sending_without_reply: true },
    })

    // 2nd send on same apiUrl: skips sendRichMessage (memoized 404), tries HTML (400), and lands via plain sendMessage!
    sentCalls.length = 0
    mode = '400_to_plain'
    const res2 = await sendTelegramRichText(
      { token, apiUrl: 'http://127.0.0.1:18081', transport },
      { chatId: '-1001', replyToMessageId: 88 },
      'Raw **markdown** text',
      budget,
    )
    expect(res2.presentation).toBe('plain')
    expect(sentCalls.map(c => [c.method, c.body.parse_mode ?? 'none'])).toEqual([
      ['sendMessage', 'HTML'],
      ['sendMessage', 'none'],
    ])
    expect(sentCalls[1]!.body).toMatchObject({
      chat_id: '-1001',
      text: 'Raw **markdown** text',
      link_preview_options: { is_disabled: true },
      reply_parameters: { message_id: 88, allow_sending_without_reply: true },
    })
  })

  it('retries 429 retry_after within budget, enforces max attempts/wait, checks getWebhookInfo, registers command menus, and diagnoses 409 Conflict', async () => {
    const token = '556677:BB_RATELIMIT_AND_MENU_TOKEN_123456'
    const budget = new TelegramSendBudget({ retryScaleMs: 2, maxSendAttempts: 4, maxRateLimitWaitMs: 60_000 })

    // 1. Retries twice on 429 retry_after and succeeds on attempt 3
    let attempts = 0
    const okResult = await sendTelegramRichText(
      {
        token,
        transport: async () => {
          attempts += 1
          if (attempts < 3) {
            return {
              statusCode: 429,
              body: JSON.stringify({
                ok: false,
                error_code: 429,
                description: 'Too Many Requests: retry after 2',
                parameters: { retry_after: 2 },
              }),
            }
          }
          return { statusCode: 200, body: JSON.stringify({ ok: true, result: { message_id: 501 } }) }
        },
      },
      { chatId: '12345' },
      'Hello after backoff',
      budget,
    )
    expect(attempts).toBe(3)
    expect(okResult.firstMessageId).toBe(501)

    // 2. Fails immediately when retry_after exceeds MAX_RATE_LIMIT_WAIT_MS (60s)
    let overCapErr: TelegramApiError | undefined
    try {
      await sendTelegramRichText(
        {
          token,
          transport: async () => ({
            statusCode: 429,
            body: JSON.stringify({
              ok: false,
              error_code: 429,
              description: 'Too Many Requests: retry after 95',
              parameters: { retry_after: 95 },
            }),
          }),
        },
        { chatId: '12345' },
        'Too long wait',
        budget,
      )
    } catch (error) {
      if (error instanceof TelegramApiError) overCapErr = error
    }
    expect(overCapErr).toBeDefined()
    expect(overCapErr?.retryAfter).toBe(95)
    expect(overCapErr?.message).toContain('rate limited')

    // 3. Startup getWebhookInfo conflict, command menu sync, and 409 Conflict diagnostic in watchTelegram
    let webhookActive = true
    const menuCalls: Array<{ method: string; body: Record<string, unknown> }> = []
    const controller = new AbortController()
    const ctx = makeFakeContext({
      getConfig: () => TelegramConfigSchema.parse({ tokenRef: 'TELEGRAM_BOT_TOKEN', pollSeconds: 1, failuresBeforeError: 1 }),
      resolveCredential: async () => token,
      onReport: (_name, entry) => {
        if (entry.state === 'error' && entry.detail.includes('已配置 Webhook')) {
          webhookActive = false
        } else if (entry.state === 'error' && entry.detail.includes('409 Conflict')) {
          controller.abort()
        }
      },
    })

    await watchTelegram(ctx, controller.signal, {
      idlePauseMs: 5,
      transport: async ({ url, body }) => {
        const method = url.pathname.split('/').at(-1) ?? ''
        const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {}
        if (method === 'getMe') {
          return { statusCode: 200, body: JSON.stringify({ ok: true, result: { id: 556677, username: 'menu_bot' } }) }
        }
        if (method === 'getWebhookInfo') {
          return {
            statusCode: 200,
            body: JSON.stringify({ ok: true, result: { url: webhookActive ? 'https://legacy.example.com/hook' : '' } }),
          }
        }
        if (method === 'setMyCommands' || method === 'setChatMenuButton') {
          menuCalls.push({ method, body: parsed })
          return { statusCode: 200, body: JSON.stringify({ ok: true, result: true }) }
        }
        if (method === 'getUpdates') {
          return {
            statusCode: 409,
            body: JSON.stringify({ ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' }),
          }
        }
        return { statusCode: 200, body: JSON.stringify({ ok: true, result: {} }) }
      },
    })

    expect(ctx.reports.some(r => r.state === 'error' && r.detail.includes('该 Telegram 机器人已配置 Webhook'))).toBe(true)
    expect(ctx.reports.some(r => r.state === 'error' && r.detail.includes('同一 Bot Token 正被另一实例轮询'))).toBe(true)
    expect(menuCalls.map(c => c.method)).toEqual([
      'setMyCommands',
      'setMyCommands',
      'setChatMenuButton',
    ])
    expect(menuCalls[0]!.body.scope).toEqual({ type: 'all_private_chats' })
    expect(menuCalls[1]!.body.scope).toEqual({ type: 'all_group_chats' })
    expect((menuCalls[0]!.body.commands as Array<{ command: string }>).map(c => c.command)).toEqual([
      'start',
      'status',
      'vms',
      'help',
    ])
    expect(menuCalls[2]!.body).toEqual({ menu_button: COMMANDS_MENU_BUTTON })
  })

  it('triggers immediate typing + 👀 reaction, renews typing every interval, stops instantly on channel.send clearing 👀, and degrades silently on 400 reaction errors', async () => {
    const token = '667788:CC_TYPING_REACTION_TOKEN_123456'
    const config = TelegramConfigSchema.parse({ tokenRef: 'TELEGRAM_BOT_TOKEN', directMessages: true })
    let pending = true
    const apiEvents: Array<{ method: string; body: Record<string, unknown> }> = []
    let failReactions = false

    const transport = async ({ url, body }: { url: URL; body: string }) => {
      const method = url.pathname.split('/').at(-1) ?? ''
      const parsed = JSON.parse(body) as Record<string, unknown>
      apiEvents.push({ method, body: parsed })
      if (method === 'setMessageReaction' && failReactions) {
        return { statusCode: 400, body: JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: REACTION_INVALID' }) }
      }
      if (method === 'sendRichMessage' || method === 'sendMessage') {
        return { statusCode: 200, body: JSON.stringify({ ok: true, result: { message_id: 901 } }) }
      }
      return { statusCode: 200, body: JSON.stringify({ ok: true, result: true }) }
    }

    const ctx = makeFakeContext({
      getConfig: () => config,
      resolveCredential: async () => token,
      isAllowedSender: actor => actor.id === '10000001',
      isTriggerPending: () => pending,
    })
    const tracker = new TelegramActivityTracker({ keepaliveIntervalMs: 20, maxDurationMs: 5_000, reactionTimeoutMs: 500 })
    const budget = new TelegramSendBudget({ retryScaleMs: 1 })
    const kind = telegramKind(() => ctx, { transport, tracker, budget })
    const bot = { id: 900, username: 'sample_test_bot' }

    await ingestTelegramUpdates(
      ctx,
      [{
        update_id: 1,
        message: {
          message_id: 55,
          date: 1760000100,
          chat: { id: 10000001, type: 'private' },
          from: { id: 10000001, is_bot: false, username: 'sample_user' },
          text: '目前配置了哪些执行环境（VM）和仓库？',
        },
      }],
      bot,
      config,
      { transport, tracker, budget, token },
    )

    // Wait ~55ms so initial typing + at least 1 renewal tick fire
    await new Promise(resolve => setTimeout(resolve, 55))
    expect(tracker.isActive('10000001')).toBe(true)
    const typingBeforeSend = apiEvents.filter(e => e.method === 'sendChatAction').length
    expect(typingBeforeSend).toBeGreaterThanOrEqual(2)
    expect(apiEvents.find(e => e.method === 'setMessageReaction')?.body).toEqual({
      chat_id: '10000001',
      message_id: 55,
      reaction: [{ type: 'emoji', emoji: '👀' }],
    })

    // Deliver reply via channel.send -> immediately stops typing keepalive and clears 👀 with reaction: []!
    const channel = telegramChannel('10000001', '10000001', { direct: true, replyToMessageId: 55 })
    expect(await kind.channel!.send({ commands: ctx.commands }, {
      id: 'ans-1',
      channel,
      text: '当前有 **2** 台 VM 在线。',
      kind: 'reply',
    })).toBe('sent')
    expect(tracker.isActive('10000001')).toBe(false)
    await new Promise(resolve => setTimeout(resolve, 45))

    const typingAfterSend = apiEvents.filter(e => e.method === 'sendChatAction').length
    expect(typingAfterSend).toBe(typingBeforeSend)
    const reactions = apiEvents.filter(e => e.method === 'setMessageReaction')
    expect(reactions.at(-1)?.body).toEqual({
      chat_id: '10000001',
      message_id: 55,
      reaction: [],
    })

    // Also verify silent degradation when reactions fail with 400 REACTION_INVALID
    failReactions = true
    pending = false
    await ingestTelegramUpdates(
      ctx,
      [{
        update_id: 2,
        message: {
          message_id: 56,
          date: 1760000110,
          chat: { id: 10000001, type: 'private' },
          from: { id: 10000001, is_bot: false },
          text: '再来一条',
        },
      }],
      bot,
      config,
      { transport, tracker, budget, token },
    )
    await new Promise(resolve => setTimeout(resolve, 35))
    expect(tracker.isActive('10000001')).toBe(false)
    expect(ctx.received).toHaveLength(2)
  })

  it('answers /start, /status, /vms in <100ms for allowlisted users while returning zero-secret numeric ID onboarding for unauthorized DMs', async () => {
    const token = '778899:DD_SLASH_GATEWAY_TOKEN_123456'
    const config = TelegramConfigSchema.parse({
      tokenRef: 'TELEGRAM_BOT_TOKEN',
      chats: [{ chatId: '-100777', listen: 'mentions', repository: 'acme/beta' }],
      directMessages: true,
    })
    let overviewCalls = 0
    const sentPayloads: Array<{ chatId: string; markdown: string }> = []

    const transport = async ({ url, body }: { url: URL; body: string }) => {
      const method = url.pathname.split('/').at(-1) ?? ''
      const parsed = JSON.parse(body) as { chat_id?: string; rich_message?: { markdown?: string } }
      if (method === 'sendRichMessage') {
        sentPayloads.push({ chatId: String(parsed.chat_id ?? ''), markdown: String(parsed.rich_message?.markdown ?? '') })
        return { statusCode: 200, body: JSON.stringify({ ok: true, result: { message_id: 700 + sentPayloads.length } }) }
      }
      return { statusCode: 200, body: JSON.stringify({ ok: true, result: true }) }
    }

    const ctx = makeFakeContext({
      getConfig: () => config,
      resolveCredential: async () => token,
      isAllowedSender: actor => actor.id === '10000001',
      runtimeOverview: async () => {
        overviewCalls += 1
        return {
          repositories: ['acme/alpha', 'acme/beta'],
          defaultRepository: 'acme/alpha',
          vms: [
            { id: 'vm1', state: 'running', reachable: true, registered: true, repository: 'acme/alpha', running: 1, maxConcurrent: 2 },
            { id: 'ws-sa-test', state: 'running', reachable: true, registered: true, repository: 'acme/beta', sources: ['local'], running: 0, maxConcurrent: 2 },
            { id: 'sa-dev', state: 'exited', registered: false, protected: true, running: 0 },
          ],
          tickets: {
            working: 1,
            review: 1,
            attention: 0,
            totalOpen: 2,
            recent: [
              { id: 't-101', title: '修复 Telegram 富文本链接', state: 'person/review', prNumber: 5, prUrl: 'https://github.com/acme/alpha/pull/5' },
            ],
          },
        }
      },
    })
    const bot = { id: 900, username: 'sample_test_bot' }

    const startedAt = Date.now()
    await ingestTelegramUpdates(
      ctx,
      [
        // 1. Unauthorized stranger DM /start -> zero internal data leaked, only echoes user's own numeric ID
        {
          update_id: 20,
          message: {
            message_id: 1,
            date: 1760000200,
            chat: { id: 999888777, type: 'private' },
            from: { id: 999888777, is_bot: false, username: 'stranger' },
            text: '/start',
          },
        },
        // 2. Unauthorized stranger DM /status -> silently ignored without calling runtimeOverview or leaking anything
        {
          update_id: 21,
          message: {
            message_id: 2,
            date: 1760000201,
            chat: { id: 999888777, type: 'private' },
            from: { id: 999888777, is_bot: false, username: 'stranger' },
            text: '/status',
          },
        },
        // 3. Command addressed to @other_bot in group -> ignored
        {
          update_id: 22,
          message: {
            message_id: 3,
            date: 1760000202,
            chat: { id: -100777, type: 'supergroup' },
            from: { id: 10000001, is_bot: false },
            text: '/status@another_bot',
          },
        },
        // 4. Allowlisted user /status@sample_test_bot in group -> fast rich overview with PR link & local-only VM note
        {
          update_id: 23,
          message: {
            message_id: 4,
            date: 1760000203,
            chat: { id: -100777, type: 'supergroup' },
            from: { id: 10000001, is_bot: false },
            text: '/status@sample_test_bot',
            entities: [{ type: 'bot_command', offset: 0, length: 22 }],
          },
        },
        // 5. Allowlisted user /vms in DM -> live VM breakdown
        {
          update_id: 24,
          message: {
            message_id: 5,
            date: 1760000204,
            chat: { id: 10000001, type: 'private' },
            from: { id: 10000001, is_bot: false },
            text: '/vms',
          },
        },
      ],
      bot,
      config,
      { transport, token },
    )
    expect(Date.now() - startedAt).toBeLessThan(100)
    // Pure slash commands are handled at gateway without queueing slow LLM evals
    expect(ctx.received).toHaveLength(0)
    expect(ctx.state.get(KV.telegram.offset)).toBe(25)
    // runtimeOverview was ONLY called for the 2 authorized commands, NEVER for the stranger!
    expect(overviewCalls).toBe(2)
    expect(sentPayloads).toHaveLength(3)

    // Stranger /start reply: contains ONLY their own ID, ZERO repo/VM/ticket secrets!
    const strangerReply = sentPayloads[0]!.markdown
    expect(strangerReply).toContain('999888777')
    expect(strangerReply).toContain('Superagent -&gt; 设置 -&gt; 评估 -&gt; Telegram')
    expect(strangerReply).not.toContain('acme/alpha')
    expect(strangerReply).not.toContain('acme/beta')
    expect(strangerReply).not.toContain('vm1')
    expect(strangerReply).not.toContain('sa-dev')
    expect(strangerReply).not.toContain('t-101')

    // Authorized /status reply: includes repos, chat default repo, VM states, local-only note, and clickable PR link
    const statusReply = sentPayloads[1]!.markdown
    expect(statusReply).toContain('acme/alpha')
    expect(statusReply).toContain('`acme/beta`（本群默认）')
    expect(statusReply).toContain('`vm1`：🟢 running')
    expect(statusReply).toContain('`ws-sa-test`：🟢 running')
    expect(statusReply).toContain('仅限 local 本地任务')
    expect(statusReply).toContain('`sa-dev`：⚪️ exited')
    expect(statusReply).toContain('[PR #5](https://github.com/acme/alpha/pull/5)')

    // Authorized /vms reply: includes container reachability and concurrency load
    const vmsReply = sentPayloads[2]!.markdown
    expect(vmsReply).toContain('并发 `1/2`')
    expect(vmsReply).toContain('`sa-dev`')
  })
})

/** Cordis entry point for the opt-in X source and its polling loop. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { record } from './kv.ts'
import { BirdError } from './sources/x-bird.ts'
import { health, sourceContext, type SourceContext } from './sources/host.ts'
import type { ContextMessage, SourceKind } from './sources/kind.ts'
import { pause } from './sources/poll.ts'
import { normalizeHandle, pollX, runnerFor, tweetUrl, xAccountKey, XAllowedId, XConfigSchema, X_SOURCE, xDraftServices, xReplies, type XConfig, type XReplies } from './sources/x.ts'

const CONTEXT = record<{ id: string; at: number; messages: ContextMessage[] }[]>('x-thread-context')

export function xKind(context: () => SourceContext, replies: () => XReplies): SourceKind<XConfig> {
  return {
    kind: X_SOURCE, enabledByDefault: false, health: [X_SOURCE],
    title: { zh: 'X', en: 'X' },
    description: { zh: '接收 X 上的提及和关键词搜索结果，回复已记录的推文。', en: 'Receive X mentions and keyword search results, and reply to recorded posts.' },
    schema: XConfigSchema,
    fields: [
      { key: 'mentions', type: 'switch', label: { zh: '接收提及', en: 'Receive mentions' } },
      { key: 'queries', type: 'rows', label: { zh: '搜索查询', en: 'Search queries' }, columns: [
        { key: 'query', type: 'text', label: { zh: '查询', en: 'Query' } },
        { key: 'repository', type: 'text', label: { zh: '仓库', en: 'Repository' } },
        { key: 'name', type: 'text', optional: true, label: { zh: '名称', en: 'Name' } },
      ] },
      { key: 'blockedHandles', type: 'rows', label: { zh: '屏蔽账号', en: 'Blocked accounts' }, columns: [
        { key: 'id', type: 'text', label: { zh: '账号', en: 'Handle' } },
      ] },
      { key: 'replyMode', type: 'select', label: { zh: '回复模式', en: 'Reply mode' }, options: [
        { value: 'draft', label: { zh: '审核草稿', en: 'Review drafts' } },
        { value: 'auto', label: { zh: '自动回复', en: 'Automatically reply' } },
      ] },
      { key: 'maxRepliesPerHour', type: 'number', min: 1, max: 120, advanced: true, label: { zh: '每小时最多回复', en: 'Maximum replies per hour' } },
      { key: 'pollSeconds', type: 'number', min: 30, max: 600, advanced: true, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / s' } },
      { key: 'failuresBeforeError', type: 'number', min: 1, max: 20, advanced: true, label: { zh: '报错前连续失败次数', en: 'Failures before error' } },
      { key: 'cli', type: 'text', advanced: true, label: { zh: '自定义 Bird CLI', en: 'Custom Bird CLI' } },
      { key: 'authTokenRef', type: 'text', advanced: true, label: { zh: 'Auth Token 凭据引用', en: 'Auth Token credential reference' } },
      { key: 'ct0Ref', type: 'text', advanced: true, label: { zh: 'CT0 凭据引用', en: 'CT0 credential reference' } },
      { key: 'proxyUrl', type: 'text', advanced: true, label: { zh: '代理 URL', en: 'Proxy URL' } },
    ],
    scope: ({ meta }, config) => {
      if (meta.stream === 'mentions' && config.mentions) return { listened: true, observed: false, row: 'mentions' }
      if (meta.stream === 'queries' && config.queries.some(query => query.query === meta.query)) return { listened: true, observed: true, row: 'queries' }
      return { listened: false, reason: 'x_stream_off' }
    },
    channel: {
      allowed: (address, config) => Boolean(address.authorHandle) && !config.blockedHandles.some(item => normalizeHandle(item.id) === normalizeHandle(address.authorHandle!)),
      send: (_host, message) => replies().outbound(message),
      link: address => ({ url: address.authorHandle && address.replyToTweetId ? tweetUrl(address.authorHandle, address.replyToTweetId) : '', label: { zh: 'X 推文', en: 'X post' } }),
    },
    threadContext: {
      messageId: trigger => trigger.channel?.address.replyToTweetId ?? '',
      async read(_commands, trigger, part, _cursor, config) {
        const ctx = context()
        const id = trigger.channel?.address.replyToTweetId
        if (!id) return { messages: [], body: {} }
        const cache = ctx.state.get(CONTEXT) ?? []
        const now = Date.now()
        let messages = cache.find(item => item.id === id && now - item.at < 300_000)?.messages
        if (!messages) {
          messages = (await runnerFor(ctx, config).thread(id)).slice(0, 40).map(tweet => ({
            id: tweet.id, from: tweet.author.username, at: new Date(tweet.createdAt).toISOString(), text: tweet.text.slice(0, 4000),
            url: tweetUrl(tweet.author.username, tweet.id), ...tweet.inReplyToStatusId ? { reply_to: tweet.inReplyToStatusId } : {},
          }))
          const current = ctx.state.get(CONTEXT) ?? []
          ctx.state.set(CONTEXT, [...current.filter(item => item.id !== id), { id, at: now, messages }].slice(-64))
        }
        if (part === 'root') messages = messages.filter(message => message.id === trigger.channel?.address.conversationId)
        if (part === 'parent') messages = messages.filter(message => message.id === trigger.meta.parentId)
        return { messages, body: { messages } }
      },
    },
    policy: {
      schema: z.strictObject({ allowed: z.array(z.strictObject({ id: XAllowedId, name: z.string().max(100).optional() })).default([]) }),
      fields: [{ key: 'allowed', type: 'rows', label: { zh: '可发起工作的 X 账号', en: 'X accounts who may originate work' }, columns: [
        { key: 'id', type: 'text', label: { zh: '账号', en: 'Handle' } },
        { key: 'name', type: 'text', optional: true, label: { zh: '名称', en: 'Name' } },
      ] }],
      explicit: { zh: '在 X 上提及机器人。', en: 'Mention the bot on X.' },
      rows: () => [
        { id: 'mentions', label: { zh: '提及', en: 'Mentions' }, note: { zh: '直接提及机器人。', en: 'Direct mentions of the bot.' }, cells: { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false } },
        { id: 'queries', label: { zh: '搜索', en: 'Search' }, note: { zh: '命中配置的搜索查询。', en: 'Posts matching configured queries.' }, cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: false } },
      ],
    },
  }
}

async function watchX(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  let failures = 0
  let rateFailures = 0
  let readyOnce = false
  let wakePending = false
  let activeAbort: AbortController | undefined
  const unsubscribeWake = ctx.onWake?.(() => {
    wakePending = true
    activeAbort?.abort()
  })
  const waitPause = async (ms: number): Promise<void> => {
    if (signal.aborted || wakePending) {
      wakePending = false
      return
    }
    const wait = new AbortController()
    activeAbort = wait
    const onStop = () => wait.abort()
    signal.addEventListener('abort', onStop, { once: true })
    try { await pause(ms, wait.signal) }
    finally {
      signal.removeEventListener('abort', onStop)
      if (activeAbort === wait) activeAbort = undefined
      wakePending = false
    }
  }
  try {
    while (!signal.aborted) {
      wakePending = false
      const config = ctx.config<XConfig>(X_SOURCE)
      let seconds = config?.pollSeconds ?? 5
      if (!config) {
        ctx.report(X_SOURCE, health('paused', 'sourceOff'))
        failures = rateFailures = 0
        readyOnce = false
        seconds = 5
      } else if (!ctx.configured()) {
        ctx.report(X_SOURCE, health('paused', 'setupPending'))
        failures = rateFailures = 0
        readyOnce = false
        seconds = 5
      } else {
        const poll = new AbortController()
        activeAbort = poll
        try {
          await pollX(ctx, config, runnerFor(ctx, config), AbortSignal.any([signal, poll.signal]))
          failures = rateFailures = 0
          readyOnce = true
          ctx.report(X_SOURCE, { state: 'ready', detail: 'X polling active' })
        } catch (error) {
          if (signal.aborted) return
          if (poll.signal.aborted) continue
          if (error instanceof BirdError && error.missingCredentials) {
            failures = rateFailures = 0
            readyOnce = false
            ctx.state.set(xAccountKey, undefined)
            ctx.report(X_SOURCE, { state: 'paused', detail: error.message })
            await waitPause(seconds * 1000)
            continue
          }
          failures++
          if (error instanceof BirdError && error.rateLimited) seconds = Math.min(3600, seconds * 2 ** Math.min(++rateFailures, 7))
          else rateFailures = 0
          if (!readyOnce || failures >= config.failuresBeforeError) {
            ctx.report(X_SOURCE, health('error', 'pollFailures', { count: String(failures), error: String(error) }))
          }
        } finally { if (activeAbort === poll) activeAbort = undefined }
      }
      await waitPause(seconds * 1000)
    }
  } finally { unsubscribeWake?.() }
}

export const name = 'dsh-superagent-x'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  let source: SourceContext
  let replies: XReplies
  const registry = ctx.orchestrator.sources
  const kind = xKind(() => source, () => replies)
  ctx.effect(() => registry.register(kind), 'x: source kind')
  ctx.effect(() => {
    source = sourceContext(ctx.orchestrator, kind)
    replies = xReplies(source, channel => registry.channelAllowed(channel))
    xDraftServices.set(registry, replies)
    const controller = new AbortController()
    const watching = watchX(source, controller.signal).catch(() => source.report(X_SOURCE, { state: 'error', detail: 'X polling stopped' }))
    return async () => {
      xDraftServices.delete(registry)
      controller.abort()
      await watching
    }
  }, 'x: polling')
}

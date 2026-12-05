/** Cordis entry point for the opt-in X source and its polling loop. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { record } from './kv.ts'
import { XCliError } from './sources/x-cli.ts'
import { health, sourceContext, type SourceContext } from './sources/host.ts'
import type { ContextMessage, SourceKind } from './sources/kind.ts'
import { pause } from './sources/poll.ts'
import { checkXReplyLength, normalizeHandle, pollX, runnerFor, tweetUrl, xAccount, xAccountKey, XAllowedId, XConfigSchema, X_SOURCE, xDraftServices, xNewsLiquidStatus, xNewsLiquidTarget, xProviders, xReplies, xReplyLimitHint, type XConfig, type XReplies } from './sources/x.ts'

const CONTEXT = record<{ id: string; at: number; messages: ContextMessage[]; newsliquid?: { ref: string; baseUrl: string } }[]>('x-thread-context')

export function xKind(context: () => SourceContext, replies: () => XReplies): SourceKind<XConfig> {
  return {
    kind: X_SOURCE, enabledByDefault: false, health: [X_SOURCE],
    title: { zh: 'X', en: 'X' },
    description: { zh: '接收 X 上的提及和关键词搜索结果，回复已记录的推文。', en: 'Receive X mentions and keyword search results, and reply to recorded posts.' },
    schema: XConfigSchema,
    fields: [
      { key: 'readProvider', type: 'select', label: { zh: '读取来源', en: 'Read provider' },
        hint: { zh: '选择如何读取提及、搜索结果和推文串。发送回复始终使用 Cookie。',
          en: 'Choose how to read mentions, search results, and threads. Sending replies always uses cookies.' },
        options: [
          { value: 'cookie', label: { zh: 'Cookie', en: 'Cookies' } },
          { value: 'newsliquid', label: { zh: 'NewsLiquid', en: 'NewsLiquid' } },
        ] },
      ...([
        ['mentionsProvider', '提及通道', 'Mentions provider'],
        ['searchProvider', '搜索通道', 'Search provider'],
        ['threadProvider', '推文上下文通道', 'Thread provider'],
      ] as const).map(([key, zh, en]) => ({ key, type: 'select' as const, label: { zh, en }, options: [
        { value: 'cookie', label: { zh: 'Cookie', en: 'Cookies' } },
        { value: 'newsliquid', label: { zh: 'NewsLiquid', en: 'NewsLiquid' } },
      ] })),
      { key: 'mentions', type: 'switch', label: { zh: '接收提及', en: 'Receive mentions' },
        hint: { zh: '接收直接提及监控账号的推文。', en: 'Receive X posts that directly mention a monitored account.' } },
      { key: 'mentionHandles', type: 'rows', label: { zh: '监控提及的 X 账号', en: 'X handles to monitor for mentions' },
        hint: { zh: '最多填写 16 个账号。使用 NewsLiquid 时可直接查询这些账号的提及。留空时沿用旧单账号配置或 Cookie 登录账号。',
          en: 'Add up to 16 handles. NewsLiquid can read their mentions directly. Leave empty to use the legacy handle or the Cookie account.' },
        columns: [
          { key: 'handle', type: 'text', label: { zh: 'X 账号（如 @my_bot）', en: 'X handle (e.g. @my_bot)' } },
          { key: 'repository', type: 'text', optional: true, label: { zh: '默认仓库（可选）', en: 'Default repository (optional)' } },
          { key: 'name', type: 'text', optional: true, label: { zh: '备注名（可选）', en: 'Label (optional)' } },
        ] },
      { key: 'queries', type: 'rows', label: { zh: '关键词搜索（可选）', en: 'Keyword searches (optional)' },
        hint: { zh: '主动搜未 @ 机器人的推文。单行可填多个关键词并用逗号分隔（如 ds-superbox, #superbox，命中任一即接收），也支持 X 原生搜索语法（如 "foo" OR #bar -is:retweet）；仓库留空则由智能体自动判断归属，点「+ 添加」可配多组规则。',
          en: 'Proactively search posts that do not mention the bot. Enter multiple keywords separated by commas (e.g. ds-superbox, #superbox — matches any) or native X query syntax; leave Repository empty to let the agent infer it.' },
        columns: [
          { key: 'query', type: 'text', label: { zh: '关键词（多个用逗号分隔，如 #superbox, superagent）', en: 'Keywords (comma-separated, e.g. #superbox, superagent)' } },
          { key: 'repository', type: 'text', optional: true, label: { zh: '默认仓库（可选，留空自动判断）', en: 'Repository (optional, auto)' } },
          { key: 'name', type: 'text', optional: true, label: { zh: '备注名（可选）', en: 'Label (optional)' } },
        ] },
      { key: 'blockedHandles', type: 'rows', label: { zh: '屏蔽账号', en: 'Blocked accounts' },
        hint: { zh: '名单里的 X 账号发出的推文会在评估前直接丢弃，不消耗模型额度。', en: 'Posts from these X handles are dropped before assessment and never receive replies.' },
        columns: [
          { key: 'id', type: 'text', label: { zh: 'X 账号（如 @spam_bot）', en: 'X handle (e.g. @spam_bot)' } },
        ] },
      { key: 'replyMode', type: 'select', label: { zh: '回复模式', en: 'Reply mode' },
        hint: { zh: '审核草稿：回复先存入待审列表，由你确认或编辑后再发出；自动回复：按已登录账号上限自动发出（普通 280 / Premium 4,000）。',
          en: 'Review drafts holds replies until you approve or edit them; Automatically reply posts within the detected account limit (280 standard / 4,000 Premium).' },
        options: [
          { value: 'draft', label: { zh: '审核草稿', en: 'Review drafts' } },
          { value: 'auto', label: { zh: '自动回复', en: 'Automatically reply' } },
        ] },
      { key: 'maxRepliesPerHour', type: 'number', min: 1, max: 120, advanced: true, label: { zh: '每小时最多回复', en: 'Maximum replies per hour' } },
      { key: 'pollSeconds', type: 'number', min: 30, max: 600, advanced: true, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / s' },
        hint: { zh: '任意两次搜索（提及、各关键词之间及跨轮次）之间的最小间隔，默认 60 秒。',
          en: 'Minimum interval between consecutive searches (mentions, queries, and rounds), defaulting to 60 seconds.' } },
      { key: 'failuresBeforeError', type: 'number', min: 1, max: 20, advanced: true, label: { zh: '报错前连续失败次数', en: 'Failures before error' } },
      { key: 'cli', type: 'text', advanced: true, label: { zh: '自定义 twitter-cli', en: 'Custom twitter-cli' } },
      { key: 'authTokenRef', type: 'text', advanced: true, label: { zh: 'Auth Token 凭据引用', en: 'Auth Token credential reference' } },
      { key: 'ct0Ref', type: 'text', advanced: true, label: { zh: 'CT0 凭据引用', en: 'CT0 credential reference' } },
      { key: 'proxyUrl', type: 'text', advanced: true, label: { zh: '代理 URL', en: 'Proxy URL' } },
      { key: 'newsliquidTokenRef', type: 'text', advanced: true, label: { zh: 'NewsLiquid Token 凭据引用', en: 'NewsLiquid token credential reference' },
        hint: { zh: '默认使用 OPENNEWS_TOKEN。请在凭据面板保存 Token。', en: 'Defaults to OPENNEWS_TOKEN. Save the token in the credentials panel.' } },
      { key: 'newsliquidBaseUrl', type: 'text', advanced: true, label: { zh: 'NewsLiquid API 地址', en: 'NewsLiquid API URL' },
        hint: { zh: '留空时使用 https://ai.6551.io。', en: 'Leave blank to use https://ai.6551.io.' } },
    ],
    scope: ({ meta }, config) => {
      if (meta.stream === 'mentions' && config.mentions) return { listened: true, observed: false, row: 'mentions' }
      if (meta.stream === 'queries' && config.queries.some(query => query.query === meta.query)) return { listened: true, observed: true, row: 'queries' }
      return { listened: false, reason: 'x_stream_off' }
    },
    channel: {
      allowed: (address, config) => Boolean(address.authorHandle) && !config.blockedHandles.some(item => normalizeHandle(item.id) === normalizeHandle(address.authorHandle!)),
      validate: (message, config) => {
        if (message.kind === 'reply' || message.kind === 'acknowledgement') {
          checkXReplyLength(message.text, xAccount(context()?.state.get(xAccountKey), config))
        }
      },
      replyHint: config => xReplyLimitHint(xAccount(context()?.state.get(xAccountKey), config)),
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
        const newsliquid = xProviders(config).thread === 'newsliquid' ? xNewsLiquidTarget(config) : undefined
        let messages = cache.find(item => item.id === id && now - item.at < 300_000
          && (newsliquid ? xNewsLiquidStatus(item.newsliquid, config) : !item.newsliquid))?.messages
        if (!messages) {
          messages = (await runnerFor(ctx, config).thread(id, _commands?.signal, trigger.channel?.address.conversationId)).slice(0, 40).map(tweet => ({
            id: tweet.id, from: tweet.author.username ?? (tweet.authorId ? `id:${tweet.authorId}` : 'unknown'),
            at: new Date(tweet.createdAt).toISOString(), text: tweet.text.slice(0, 4000),
            url: tweetUrl(tweet.author.username, tweet.id), ...tweet.inReplyToStatusId ? { reply_to: tweet.inReplyToStatusId } : {},
          }))
          const current = ctx.state.get(CONTEXT) ?? []
          ctx.state.set(CONTEXT, [...current.filter(item => item.id !== id), { id, at: now, messages, ...newsliquid ? { newsliquid } : {} }].slice(-64))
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
          await pollX(ctx, config, runnerFor(ctx, config), AbortSignal.any([signal, poll.signal]), config.pollSeconds * 1000)
          failures = rateFailures = 0
          readyOnce = true
          ctx.report(X_SOURCE, health('ready', 'xPollingActive'))
        } catch (error) {
          if (signal.aborted) return
          if (poll.signal.aborted) continue
          if (error instanceof XCliError && error.missingCredentials) {
            failures = rateFailures = 0
            readyOnce = false
            const p = xProviders(config)
            if (error.provider !== 'newsliquid' && ((config.mentions && p.mentions === 'cookie')
              || (config.queries.length > 0 && p.search === 'cookie'))) ctx.state.set(xAccountKey, undefined)
            ctx.report(X_SOURCE, { state: 'paused', detail: error.message })
            await waitPause(seconds * 1000)
            continue
          }
          failures++
          if (error instanceof XCliError && error.rateLimited) seconds = Math.min(3600, seconds * 2 ** Math.min(++rateFailures, 7))
          else rateFailures = 0
          if (!readyOnce || failures >= config.failuresBeforeError) {
            ctx.report(X_SOURCE, health('error', 'pollFailures', {
              count: String(failures), error: error instanceof XCliError ? error.message : 'X poll failed',
            }))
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

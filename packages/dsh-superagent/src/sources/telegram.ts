/**
 * Native Telegram Source (`dsh-superagent/telegram-watch`):
 * - Zero plaintext secrets in config (`tokenRef` resolves live from DSH's native credential store);
 * - Proxy-friendly (`proxyUrl` or `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` over native HTTP/HTTPS forward & `CONNECT` TLS tunneling);
 * - Supports private DMs, groups/supergroups, Forum Topics (`message_thread_id`), per-chat `defaultRepository` routing,
 *   bounded KV thread context (`thread` / `root` / `parent`), idempotent `sendMessage` channel, and numeric ID / `@username` policy matching.
 */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { isoTime, type ChannelRef, type OutboundMessage, type Trigger } from '../core/index.ts'
import { CREDENTIAL_REF_PATTERN, DEFAULT_TELEGRAM_TOKEN_REF } from '../infra/credentials.ts'
import { sameName } from '../infra/text.ts'
import { KV } from '../kv.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { ChannelLink, ContextMessage, SourceKind } from './kind.ts'
import { pause } from './poll.ts'
import {
  callTelegramApi,
  isAllowedTelegramApiUrl,
  redactTelegramToken,
  TelegramApiError,
  validateTelegramTokenValue,
  type TelegramTransport,
} from './telegram-http.ts'
import {
  checkTelegramWebhook,
  formatAuthorizedCommandReply,
  formatTelegramPollError,
  formatUnauthorizedStartReply,
  isPermanentSendFailure,
  parseTelegramGatewayCommand,
  sendTelegramRichText,
  syncTelegramCommandMenu,
  TelegramActivityTracker,
  TelegramSendBudget,
} from './telegram-dsh-im.ts'

export const SOURCE = 'telegram'
export const MAX_THREAD_MESSAGES = 50
export const MAX_SENT_IDS = 500

const ChatRepoPattern = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|[A-Za-z0-9][A-Za-z0-9._-]{0,60})?$/
const ProxyUrlPattern = /^(https?:\/\/\S+)?$/
const TelegramActorPattern = /^([0-9]+|@?[A-Za-z][A-Za-z0-9_]{2,31})$/

export const TelegramConfigSchema = z.object({
  tokenRef: z.string().trim().regex(CREDENTIAL_REF_PATTERN, 'A valid credential variable name').default(DEFAULT_TELEGRAM_TOKEN_REF),
  proxyUrl: z.string().trim().regex(ProxyUrlPattern, 'An http:// or https:// proxy URL').default(''),
  apiUrl: z.string().trim().url()
    .refine(isAllowedTelegramApiUrl, 'Bot API URL must use https:// (or http:// on localhost / 127.0.0.1 / [::1])')
    .default('https://api.telegram.org'),
  chats: z.array(z.object({
    chatId: z.string().trim().regex(/^-[0-9]+$/),
    name: z.string().trim().max(80).optional(),
    listen: z.enum(['mentions', 'all']),
    repository: z.string().trim().regex(ChatRepoPattern).default(''),
  }).strict())
    .refine(chats => new Set(chats.map(chat => chat.chatId)).size === chats.length, 'Duplicate chat IDs')
    .default([]),
  otherChats: z.enum(['none', 'mentions']).default('none'),
  directMessages: z.boolean().default(true),
  pollSeconds: z.number().int().min(1).max(60).default(2),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
}).strict()

export type TelegramConfig = z.infer<typeof TelegramConfigSchema>

export interface TelegramBotIdentity {
  id: number
  username: string
}

export interface TelegramUser {
  id: number
  is_bot?: boolean
  username?: string
  first_name?: string
  last_name?: string
}

export interface TelegramEntity {
  type: string
  offset: number
  length: number
  user?: TelegramUser
}

export interface TelegramChat {
  id: number
  type: 'private' | 'group' | 'supergroup' | 'channel' | string
  title?: string
  username?: string
}

export interface TelegramMessage {
  message_id: number
  message_thread_id?: number
  date: number
  chat: TelegramChat
  from?: TelegramUser
  text?: string
  caption?: string
  entities?: TelegramEntity[]
  caption_entities?: TelegramEntity[]
  reply_to_message?: TelegramMessage
}

export interface TelegramUpdate {
  update_id: number
  message?: TelegramMessage
}

export const telegramTriggerId = (chatId: string | number, messageId: string | number): string =>
  `${SOURCE}:${chatId}:${messageId}`

export const telegramThreadId = (chatId: string | number, messageThreadId?: number, direct = false): string =>
  !direct && messageThreadId ? `${chatId}:${messageThreadId}` : String(chatId)

export function telegramDeepLink(chatId: string, messageId?: string | number, messageThreadId?: string | number): string {
  if (!chatId.startsWith('-100')) return ''
  const internalId = chatId.slice(4)
  if (!internalId || !/^[0-9]+$/.test(internalId)) return ''
  if (messageThreadId && messageId) return `https://t.me/c/${internalId}/${messageThreadId}/${messageId}`
  if (messageId) return `https://t.me/c/${internalId}/${messageId}`
  if (messageThreadId) return `https://t.me/c/${internalId}/${messageThreadId}`
  return ''
}

export function telegramChannel(
  chatId: string | number,
  threadId: string,
  options: { direct?: boolean; messageThreadId?: number; replyToMessageId?: number } = {},
): ChannelRef {
  return {
    source: SOURCE,
    thread: threadId,
    address: {
      chatId: String(chatId),
      ...(options.direct ? { direct: 'true' } : {}),
      ...(options.messageThreadId ? { messageThreadId: String(options.messageThreadId) } : {}),
      ...(options.replyToMessageId ? { replyToMessageId: String(options.replyToMessageId) } : {}),
    },
  }
}

export function telegramLink(address: Record<string, string>): ChannelLink {
  const chatId = address.chatId ?? ''
  const url = telegramDeepLink(chatId, address.replyToMessageId, address.messageThreadId)
  const triggerId = chatId && address.replyToMessageId ? telegramTriggerId(chatId, address.replyToMessageId) : undefined
  const target = address.messageThreadId ? `${chatId} #${address.messageThreadId}` : chatId
  return {
    url,
    label: { zh: `Telegram 会话 ${target}`.trim(), en: `Telegram chat ${target}`.trim() },
    ...(triggerId ? { triggerId } : {}),
  }
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function mentionsBot(text: string, entities: readonly TelegramEntity[], bot: TelegramBotIdentity): boolean {
  for (const entity of entities) {
    if (entity.type === 'text_mention' && entity.user?.id === bot.id) return true
    if ((entity.type === 'mention' || entity.type === 'bot_command') && bot.username) {
      const slice = text.slice(entity.offset, entity.offset + entity.length)
      if (entity.type === 'mention' && sameName(slice, `@${bot.username}`)) return true
      if (entity.type === 'bot_command' && slice.includes('@') && sameName(slice.split('@')[1] ?? '', bot.username)) return true
    }
  }
  if (!bot.username) return false
  return new RegExp(`(^|[^A-Za-z0-9_])@${escapeRegex(bot.username)}(?![A-Za-z0-9_])`, 'i').test(text)
}

function senderLabel(user: TelegramUser | undefined): string {
  if (!user) return 'unknown'
  if (user.username) return `@${user.username.replace(/^@/, '')}`
  return String(user.id)
}

export function toContextMessage(msg: TelegramMessage, botId?: number): ContextMessage {
  const text = (msg.text ?? msg.caption ?? '').trim()
  const isBot = msg.from?.is_bot === true || (botId !== undefined && msg.from?.id === botId)
  const parentId = msg.reply_to_message?.message_id
  return {
    id: String(msg.message_id),
    from: senderLabel(msg.from),
    at: isoTime(new Date(msg.date * 1000).toISOString()),
    text,
    ...(isBot ? { bot: true as const } : {}),
    ...(parentId !== undefined ? { reply_to: String(parentId) } : {}),
  }
}

export function appendThreadMessage(
  state: SourceContext['state'],
  threadId: string,
  entry: ContextMessage,
): void {
  const key = KV.telegram.messages(threadId)
  const current = state.get(key) ?? []
  const existingIdx = current.findIndex(item => item.id === entry.id)
  const next = existingIdx >= 0
    ? current.map((item, idx) => (idx === existingIdx ? entry : item))
    : [...current, entry]
  state.set(key, next.slice(-MAX_THREAD_MESSAGES))
}

export function telegramTrigger(
  message: TelegramMessage,
  bot: TelegramBotIdentity,
  config: TelegramConfig,
): Trigger | undefined {
  if (message.chat.type === 'channel') return undefined
  if (message.from?.id === bot.id) return undefined
  const rawText = message.text ?? message.caption ?? ''
  if (!rawText.trim()) return undefined

  const chatId = String(message.chat.id)
  const direct = message.chat.type === 'private'
  const messageThreadId = !direct && typeof message.message_thread_id === 'number' ? message.message_thread_id : undefined
  const threadId = telegramThreadId(chatId, messageThreadId, direct)
  const entities = message.entities ?? message.caption_entities ?? []
  const repliedToBot = message.reply_to_message?.from?.id === bot.id
  const mentioned = !direct && (repliedToBot || mentionsBot(rawText, entities, bot))
  const addressed: Trigger['addressed'] = direct ? 'direct' : mentioned ? 'mention' : undefined

  const chatRule = !direct ? config.chats.find(item => item.chatId === chatId) : undefined
  const defaultRepository = chatRule?.repository?.trim() || undefined
  const parentMessageId = message.reply_to_message?.message_id
  const url = telegramDeepLink(chatId, message.message_id, messageThreadId)
  const fromId = message.from ? String(message.from.id) : ''
  const username = message.from?.username?.trim() || undefined

  return {
    id: telegramTriggerId(chatId, message.message_id),
    source: SOURCE,
    threads: [{ source: SOURCE, id: threadId }],
    actor: { source: SOURCE, id: fromId, ...(username ? { username } : {}) },
    human: message.from ? message.from.is_bot !== true : false,
    ...(addressed ? { addressed } : {}),
    at: isoTime(new Date(message.date * 1000).toISOString()),
    text: rawText,
    channel: telegramChannel(chatId, threadId, {
      direct,
      ...(messageThreadId !== undefined ? { messageThreadId } : {}),
      replyToMessageId: message.message_id,
    }),
    ...(url ? { url } : {}),
    meta: {
      chatId,
      threadId,
      messageId: String(message.message_id),
      direct,
      ...(messageThreadId !== undefined ? { messageThreadId: String(messageThreadId) } : {}),
      ...(parentMessageId !== undefined ? { parentId: String(parentMessageId) } : {}),
      ...(message.chat.title ? { chatTitle: message.chat.title } : {}),
      ...(username ? { username } : {}),
      ...(defaultRepository ? { defaultRepository } : {}),
    },
  }
}

const normalizeHandleKey = (id: string) => id.trim().replace(/^@/, '').toLowerCase()
const tokenFingerprint = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 12)

/**
 * Resolves the Telegram bot token from DSH credentials on each API call, supporting zero-restart rotation.
 * Throws a scrubbed `TelegramApiError` (never echoing raw secret bytes) if a configured value fails format validation.
 */
export async function resolveTelegramToken(
  ctx: Pick<SourceContext, 'resolveCredential'>,
  config: Pick<TelegramConfig, 'tokenRef'>,
): Promise<{ token: string; sourceKey: string } | undefined> {
  const ref = (config.tokenRef || DEFAULT_TELEGRAM_TOKEN_REF).trim()
  if (ref && ctx.resolveCredential) {
    const raw = await ctx.resolveCredential(ref)
    if (raw !== undefined && raw.trim() !== '') {
      const token = validateTelegramTokenValue(raw, `Telegram credential ${ref}`)
      return { token, sourceKey: `cred:${ref}:${tokenFingerprint(token)}` }
    }
  }
  return undefined
}

export function telegramKind(
  source: () => Pick<SourceContext, 'state' | 'config' | 'resolveCredential'> | undefined,
  options: { transport?: TelegramTransport; budget?: TelegramSendBudget; tracker?: TelegramActivityTracker } = {},
): SourceKind<TelegramConfig> {
  const budget = options.budget ?? new TelegramSendBudget()
  const requireContext = () => {
    const ctx = source()
    if (!ctx) throw new Error('The Telegram Source is not running yet')
    return ctx
  }

  const send = async (outbound: OutboundMessage): Promise<'sent' | 'gone'> => {
    const ctx = requireContext()
    const sentIds = ctx.state.get(KV.telegram.sent) ?? []
    if (sentIds.includes(outbound.id)) return 'sent'

    const config = ctx.config<TelegramConfig>(SOURCE)
    if (!config) throw new Error('The Telegram Source is disabled')
    const resolved = await resolveTelegramToken(ctx, config)
    if (!resolved) throw new Error('Telegram bot token is not configured')
    const chatId = outbound.channel.address.chatId ?? ''
    if (!chatId) return 'gone'

    const messageThreadId = outbound.channel.address.messageThreadId ? Number(outbound.channel.address.messageThreadId) : undefined
    const replyToMessageId = outbound.channel.address.replyToMessageId ? Number(outbound.channel.address.replyToMessageId) : undefined
    const threadId = outbound.channel.thread || telegramThreadId(chatId, messageThreadId, outbound.channel.address.direct === 'true')

    try {
      const sent = await sendTelegramRichText(
        {
          token: resolved.token,
          apiUrl: config.apiUrl,
          proxyUrl: config.proxyUrl,
          ...(options.transport ? { transport: options.transport } : {}),
        },
        {
          chatId,
          ...(messageThreadId && Number.isFinite(messageThreadId) ? { messageThreadId } : {}),
          ...(replyToMessageId && Number.isFinite(replyToMessageId) ? { replyToMessageId } : {}),
        },
        outbound.text,
        budget,
      )
      options.tracker?.complete(threadId)
      ctx.state.set(KV.telegram.sent, [...sentIds, outbound.id].slice(-MAX_SENT_IDS))
      appendThreadMessage(ctx.state, threadId, {
        id: sent.firstMessageId !== undefined ? String(sent.firstMessageId) : outbound.id,
        from: 'agent',
        at: new Date().toISOString(),
        text: outbound.text,
        bot: true,
        ...(replyToMessageId ? { reply_to: String(replyToMessageId) } : {}),
      })
      return 'sent'
    } catch (error) {
      if (error instanceof TelegramApiError && isPermanentSendFailure(error)) {
        options.tracker?.complete(threadId)
        return 'gone'
      }
      throw error
    }
  }

  return {
    kind: SOURCE,
    enabledByDefault: false,
    title: { zh: 'Telegram', en: 'Telegram' },
    description: {
      zh: '通过 Telegram Bot API 长轮询接收私聊、群组与话题（Forum Topic）中的消息，支持 HTTP 代理与群默认目标仓库路由。',
      en: 'Polls private messages, groups, and Forum Topics over the Telegram Bot API, with HTTP proxy support and per-chat default repository routing.',
    },
    schema: TelegramConfigSchema,
    fields: [
      {
        key: 'proxyUrl',
        type: 'text',
        pattern: '(https?://\\S+)?',
        label: { zh: 'HTTP 代理地址（可选）', en: 'HTTP proxy URL (optional)' },
        hint: {
          zh: '例如 http://127.0.0.1:7890；留空时若环境变量设置了 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY 也会自动使用。',
          en: 'For example http://127.0.0.1:7890; when blank, HTTPS_PROXY / HTTP_PROXY / ALL_PROXY from the environment is used if present.',
        },
      },
      {
        key: 'chats',
        type: 'rows',
        label: { zh: '接收的群', en: 'Chats' },
        hint: {
          zh: '群组 / 超级群 ID 以负号开头（如 -1001234567890）。“仅 @ / 回复”接收 @ 或回复机器人的消息；“全部消息”需要关闭机器人的隐私模式（Group Privacy）。',
          en: 'Group / supergroup IDs start with "-" (e.g. -1001234567890). "@ / reply only" receives mentions and replies to the bot; "All" requires Group Privacy turned off in BotFather.',
        },
        columns: [
          { key: 'chatId', type: 'text', label: { zh: '群 ID', en: 'Chat ID' }, pattern: '-[0-9]+' },
          {
            key: 'listen',
            type: 'select',
            label: { zh: '接收', en: 'Receive' },
            options: [
              { value: 'mentions', label: { zh: '仅 @ / 回复', en: '@ / reply only' } },
              { value: 'all', label: { zh: '全部消息', en: 'All' } },
            ],
          },
          {
            key: 'repository',
            type: 'text',
            optional: true,
            pattern: '([A-Za-z0-9_.\\-]+/[A-Za-z0-9_.\\-]+|[A-Za-z0-9][A-Za-z0-9._\\-]{0,60})?',
            label: { zh: '默认目标仓库', en: 'Default repository' },
          },
        ],
      },
      {
        key: 'otherChats',
        type: 'select',
        label: { zh: '其他群', en: 'Other chats' },
        options: [
          { value: 'none', label: { zh: '不接收', en: 'Not received' } },
          { value: 'mentions', label: { zh: '仅 @ / 回复', en: '@ / reply only' } },
        ],
        hint: {
          zh: '机器人已加入但未列在上面的群。“仅 @ / 回复”接收那里 @ 或回复机器人的消息。',
          en: 'Groups the bot joined that are not listed above. "@ / reply only" receives mentions and replies to the bot there.',
        },
      },
      { key: 'directMessages', type: 'switch', label: { zh: '接收私聊', en: 'Direct messages' } },
      {
        key: 'tokenRef',
        type: 'text',
        advanced: true,
        pattern: '[A-Za-z_][A-Za-z0-9_]{0,63}',
        label: { zh: '凭据变量名', en: 'Credential reference' },
        hint: {
          zh: '在 DSH 凭据库（.credentials.yaml）或宿主环境变量中读取的键名，默认 TELEGRAM_BOT_TOKEN。',
          en: 'Key name resolved from DSH credentials (.credentials.yaml) or host environment variables; defaults to TELEGRAM_BOT_TOKEN.',
        },
      },
      {
        key: 'apiUrl',
        type: 'text',
        advanced: true,
        pattern: '(https://\\S+|http://(localhost|127\\.0\\.0\\.1|\\[::1\\])(:[0-9]+)?(/\\S*)?)',
        label: { zh: 'Bot API 地址', en: 'Bot API URL' },
        hint: {
          zh: '默认 https://api.telegram.org，可改为自建 HTTPS Bot API Server 或反代地址（仅本机回环允许 http://）。',
          en: 'Defaults to https://api.telegram.org; may point to a self-hosted HTTPS Bot API server or reverse proxy (http:// is only allowed on loopback).',
        },
      },
      {
        key: 'pollSeconds',
        type: 'number',
        advanced: true,
        min: 1,
        max: 60,
        label: { zh: '轮询等待秒数', en: 'Long-poll timeout / s' },
      },
      {
        key: 'failuresBeforeError',
        type: 'number',
        advanced: true,
        min: 1,
        max: 20,
        label: { zh: '报错前连续失败次数', en: 'Failures before error' },
      },
    ],
    health: [SOURCE],
    scope({ meta }, config) {
      if (meta.direct === true) {
        return config.directMessages
          ? { listened: true, observed: false, row: 'direct' }
          : { listened: false, reason: 'direct_messages_not_allowed' }
      }
      const chat = config.chats.find(item => item.chatId === meta.chatId)
      if (chat) return { listened: true, observed: chat.listen === 'all', row: chat.chatId }
      return config.otherChats === 'mentions'
        ? { listened: true, observed: false, row: 'other' }
        : { listened: false, reason: 'chat_not_allowed' }
    },
    channel: {
      allowed: (address, config) =>
        Boolean(
          (address.direct === 'true'
            ? config.directMessages
            : config.chats.some(item => item.chatId === (address.chatId ?? '')) || config.otherChats === 'mentions'),
        ),
      send: (_host, outbound) => send(outbound),
      link: address => telegramLink(address),
    },
    threadContext: {
      messageId: trigger => String(trigger.meta.messageId ?? ''),
      read: async (_commands, trigger, part) => {
        const ctx = requireContext()
        const threadId = String(trigger.meta.threadId ?? trigger.threads[0]?.id ?? '')
        const chatId = String(trigger.meta.chatId ?? '')
        const stored = ctx.state.get(KV.telegram.messages(threadId)) ?? []
        if (part === 'parent') {
          const parentId = typeof trigger.meta.parentId === 'string' ? trigger.meta.parentId : undefined
          const parent = parentId ? stored.find(item => item.id === parentId) : undefined
          const messages = parent ? [parent] : []
          return { messages, body: { chatId, threadId, messages } }
        }
        const messages = part === 'root' ? stored.slice(0, 1) : stored
        return { messages, body: { chatId, threadId, messages } }
      },
    },
    find: query => {
      const trimmed = query.trim()
      const match = /^telegram:(-?[0-9]+(?::[0-9]+)?)$/.exec(trimmed)
      return { threads: match ? [`${SOURCE}:${match[1]}`] : [], terms: [] }
    },
    repliesTo: trigger => {
      const chatId = typeof trigger.meta.chatId === 'string' ? trigger.meta.chatId : undefined
      const parentId = typeof trigger.meta.parentId === 'string' ? trigger.meta.parentId : undefined
      return chatId && parentId ? telegramTriggerId(chatId, parentId) : undefined
    },
    policy: {
      unnamed: { person: { zh: 'Telegram 用户', en: 'Telegram user' }, bot: { zh: 'Telegram 机器人', en: 'Telegram bot' } },
      schema: z.object({
        allowed: z.array(z.object({
          id: z.string().trim().regex(TelegramActorPattern, 'Numeric Telegram user ID or @username'),
          name: z.string().trim().max(100).optional(),
        }).strict())
          .refine(users => new Set(users.map(user => normalizeHandleKey(user.id))).size === users.length, 'Duplicate Telegram users')
          .default([]),
        bots: z.array(z.object({
          id: z.string().trim().regex(TelegramActorPattern, 'Numeric Telegram bot ID or @username'),
          name: z.string().trim().max(100).optional(),
        }).strict())
          .refine(bots => new Set(bots.map(bot => normalizeHandleKey(bot.id))).size === bots.length, 'Duplicate Telegram bots')
          .optional(),
      }).strict(),
      fields: [
        {
          key: 'allowed',
          type: 'rows',
          label: { zh: '能发起工作的 Telegram 用户', en: 'Telegram users who may originate work' },
          hint: {
            zh: '优先填写稳定的 Telegram 数字用户 ID（如 123456789），也支持填写 @username。',
            en: 'Prefer stable numeric Telegram user IDs (e.g. 123456789); @username handles are also supported.',
          },
          columns: [
            { key: 'id', type: 'text', label: { zh: '用户 ID 或 @username', en: 'User ID or @username' }, pattern: '([0-9]+|@?[A-Za-z][A-Za-z0-9_]{2,31})' },
            { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true },
          ],
        },
        {
          key: 'bots',
          type: 'rows',
          label: { zh: '消息可以成为候选的机器人', en: 'Bots whose messages may become candidates' },
          hint: {
            zh: '名单里的机器人在接收的群里发的消息可成为推断候选；不能发起明确请求。',
            en: 'Messages from listed bots in listened chats may become inferred candidates; they never make explicit requests.',
          },
          columns: [
            { key: 'id', type: 'text', label: { zh: 'Bot ID 或 @username', en: 'Bot ID or @username' }, pattern: '([0-9]+|@?[A-Za-z][A-Za-z0-9_]{2,31})' },
            { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true },
          ],
        },
      ],
      explicit: {
        zh: '名单内的人在群里 @ / 回复机器人，或私聊机器人，总是明确的请求。',
        en: 'Someone on the list who mentions or replies to the bot in a group, or messages it directly, always makes an explicit request.',
      },
      rows(stored) {
        const config = TelegramConfigSchema.parse(stored)
        const mentions = { zh: '仅 @ / 回复', en: '@ / reply only' }
        return [
          ...config.chats.map(chat => ({
            id: chat.chatId,
            label: chat.name || chat.chatId,
            note: chat.listen === 'all' ? { zh: '全部消息', en: 'All' } : mentions,
            cells: { listedUnaddressed: chat.listen === 'all', unlistedAddressed: true, unlistedUnaddressed: chat.listen === 'all' },
          })),
          {
            id: 'other',
            label: { zh: '其他群', en: 'Other chats' },
            note: config.otherChats === 'mentions' ? mentions : { zh: '不接收', en: 'Not received' },
            cells: { listedUnaddressed: false, unlistedAddressed: config.otherChats === 'mentions', unlistedUnaddressed: false },
          },
          {
            id: 'direct',
            label: { zh: '私聊', en: 'Direct messages' },
            note: config.directMessages ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
            cells: { listedUnaddressed: false, unlistedAddressed: config.directMessages, unlistedUnaddressed: false },
          },
        ]
      },
    },
  }
}

export interface TelegramIngestOptions {
  transport?: TelegramTransport
  budget?: TelegramSendBudget
  tracker?: TelegramActivityTracker
  signal?: AbortSignal
  token?: string
}

export async function ingestTelegramUpdates(
  ctx: SourceContext,
  updates: readonly TelegramUpdate[],
  bot: TelegramBotIdentity,
  config: TelegramConfig,
  options: TelegramIngestOptions = {},
): Promise<void> {
  const ordered = [...updates].sort((a, b) => a.update_id - b.update_id)
  let cachedToken = options.token
  let tokenChecked = cachedToken !== undefined
  const getToken = async (): Promise<string | undefined> => {
    if (tokenChecked) return cachedToken
    tokenChecked = true
    cachedToken = (await resolveTelegramToken(ctx, config).catch(() => undefined))?.token
    return cachedToken
  }

  for (const update of ordered) {
    const message = update.message
    if (message && message.chat.type !== 'channel') {
      const direct = message.chat.type === 'private'
      const chatId = String(message.chat.id)
      const messageThreadId = !direct && typeof message.message_thread_id === 'number' ? message.message_thread_id : undefined
      const threadId = telegramThreadId(message.chat.id, messageThreadId, direct)

      if (message.chat.title) {
        const labels = ctx.state.get(KV.sources.labels(SOURCE)) ?? {}
        if (labels[chatId] !== message.chat.title) {
          ctx.state.set(KV.sources.labels(SOURCE), { ...labels, [chatId]: message.chat.title })
        }
      }

      if (message.reply_to_message && (message.reply_to_message.text ?? message.reply_to_message.caption ?? '').trim()) {
        appendThreadMessage(ctx.state, threadId, toContextMessage(message.reply_to_message, bot.id))
      }
      if ((message.text ?? message.caption ?? '').trim()) {
        appendThreadMessage(ctx.state, threadId, toContextMessage(message, bot.id))
      }

      const trigger = telegramTrigger(message, bot, config)
      if (trigger) {
        const chatRule = !direct ? config.chats.find(item => item.chatId === chatId) : undefined
        const parsedCmd = trigger.human ? parseTelegramGatewayCommand(trigger.text, bot.username) : undefined

        if (parsedCmd?.kind === 'other_bot') {
          ctx.state.set(KV.telegram.offset, update.update_id + 1)
          continue
        }

        if (parsedCmd?.kind === 'command' && ctx.isAllowedSender !== undefined) {
          const allowed = ctx.isAllowedSender(trigger.actor)
          const commandScopeAllowed = direct
            ? config.directMessages
            : chatRule
              ? true
              : config.otherChats === 'mentions' && trigger.addressed === 'mention'

          if (allowed && commandScopeAllowed) {
            const token = await getToken()
            if (token) {
              const overview = await ctx.runtimeOverview?.()
              const replyText = formatAuthorizedCommandReply(parsedCmd.command, overview, {
                botUsername: bot.username,
                ...(typeof trigger.meta.defaultRepository === 'string'
                  ? { chatDefaultRepository: trigger.meta.defaultRepository }
                  : {}),
                direct,
              })
              try {
                const sent = await sendTelegramRichText(
                  {
                    token,
                    apiUrl: config.apiUrl,
                    proxyUrl: config.proxyUrl,
                    ...(options.signal ? { signal: options.signal } : {}),
                    ...(options.transport ? { transport: options.transport } : {}),
                  },
                  {
                    chatId,
                    ...(messageThreadId !== undefined ? { messageThreadId } : {}),
                    replyToMessageId: message.message_id,
                  },
                  replyText,
                  options.budget,
                )
                appendThreadMessage(ctx.state, threadId, {
                  id: sent.firstMessageId !== undefined ? String(sent.firstMessageId) : `cmd:${update.update_id}`,
                  from: 'agent',
                  at: new Date().toISOString(),
                  text: replyText,
                  bot: true,
                  reply_to: String(message.message_id),
                })
              } catch (error) {
                if (!(error instanceof TelegramApiError && isPermanentSendFailure(error))) throw error
              }
            }
            ctx.state.set(KV.telegram.offset, update.update_id + 1)
            continue
          }

          if (!allowed) {
            if (direct && config.directMessages && (parsedCmd.command === 'start' || parsedCmd.command === 'help')) {
              const token = await getToken()
              if (token) {
                const replyText = formatUnauthorizedStartReply(trigger.actor.id)
                try {
                  const sent = await sendTelegramRichText(
                    {
                      token,
                      apiUrl: config.apiUrl,
                      proxyUrl: config.proxyUrl,
                      ...(options.signal ? { signal: options.signal } : {}),
                      ...(options.transport ? { transport: options.transport } : {}),
                    },
                    {
                      chatId,
                      replyToMessageId: message.message_id,
                    },
                    replyText,
                    options.budget,
                  )
                  appendThreadMessage(ctx.state, threadId, {
                    id: sent.firstMessageId !== undefined ? String(sent.firstMessageId) : `unauth:${update.update_id}`,
                    from: 'agent',
                    at: new Date().toISOString(),
                    text: replyText,
                    bot: true,
                    reply_to: String(message.message_id),
                  })
                } catch {
                  // Best-effort onboarding reply; never fail update cursor progress on unauthorized DMs.
                }
              }
            }
            ctx.state.set(KV.telegram.offset, update.update_id + 1)
            continue
          }
        }

        const shouldTrackActivity = Boolean(
          options.tracker
          && trigger.human
          && ctx.isAllowedSender?.(trigger.actor) === true
          && (direct
            ? config.directMessages
            : chatRule
              ? chatRule.listen === 'all' || trigger.addressed === 'mention'
              : config.otherChats === 'mentions' && trigger.addressed === 'mention'),
        )
        let receivedDone = false
        if (shouldTrackActivity) {
          const token = await getToken()
          if (token) {
            options.tracker!.start({
              threadId,
              chatId,
              messageId: message.message_id,
              ...(messageThreadId !== undefined ? { messageThreadId } : {}),
              client: {
                token,
                apiUrl: config.apiUrl,
                proxyUrl: config.proxyUrl,
                ...(options.transport ? { transport: options.transport } : {}),
              },
              ...(ctx.isTriggerPending
                ? { isPending: () => !receivedDone || ctx.isTriggerPending!(trigger.id, `${SOURCE}:${threadId}`) }
                : {}),
              ...(options.signal ? { signal: options.signal } : {}),
            })
          }
        }

        const receiveResult = await ctx.receive(trigger)
        receivedDone = true
        if ((receiveResult as { status?: string } | undefined)?.status === 'filtered') {
          options.tracker?.complete(threadId)
        }
        const firstLine = trigger.text.split('\n', 1)[0]!.trim().slice(0, 80)
        const chatTitle = message.chat.title
        ctx.threads.describe(`${SOURCE}:${threadId}`, {
          label: firstLine || chatTitle || threadId,
          ...(trigger.url ? { url: trigger.url } : {}),
          ...(chatTitle ? { facts: { chat: { value: chatTitle } } } : {}),
        })
      }
    }
    ctx.state.set(KV.telegram.offset, update.update_id + 1)
  }
}

export async function watchTelegram(
  ctx: SourceContext,
  signal: AbortSignal,
  options: {
    transport?: TelegramTransport
    idlePauseMs?: number
    budget?: TelegramSendBudget
    tracker?: TelegramActivityTracker
  } = {},
): Promise<void> {
  const idlePauseMs = options.idlePauseMs ?? 1000
  const budget = options.budget ?? new TelegramSendBudget()
  const tracker = options.tracker ?? new TelegramActivityTracker()
  await ctx.ready
  let verified: { key: string; bot: TelegramBotIdentity } | undefined
  let failures = 0
  let wakePending = false
  let activeAbort: AbortController | undefined
  const offWake = ctx.onWake?.(() => {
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
    try {
      await pause(ms, wait.signal)
    } finally {
      signal.removeEventListener('abort', onStop)
      if (activeAbort === wait) activeAbort = undefined
      wakePending = false
    }
  }

  try {
    while (!signal.aborted) {
      wakePending = false
      if (!ctx.configured()) {
        verified = undefined
        failures = 0
        ctx.report(SOURCE, health('paused', 'setupPending'))
        await waitPause(idlePauseMs)
        continue
      }
      const config = ctx.config<TelegramConfig>(SOURCE)
      if (!config) {
        verified = undefined
        failures = 0
        ctx.report(SOURCE, health('paused', 'sourceOff'))
        await waitPause(idlePauseMs)
        continue
      }

      let resolved: { token: string; sourceKey: string } | undefined
      try {
        resolved = await resolveTelegramToken(ctx, config)
      } catch (error) {
        if (signal.aborted) break
        failures += 1
        const safeError = redactTelegramToken(error instanceof Error ? error.message : String(error))
        if (failures >= config.failuresBeforeError || !verified) {
          ctx.report(SOURCE, health('error', 'pollFailures', { count: String(failures), error: safeError }))
        }
        await waitPause(Math.min(10_000, config.pollSeconds * 1000))
        continue
      }

      if (!resolved) {
        verified = undefined
        failures = 0
        ctx.report(SOURCE, health('paused', 'telegramTokenUnset'))
        await waitPause(idlePauseMs)
        continue
      }

      const configKey = `${config.apiUrl}|${resolved.sourceKey}|${config.proxyUrl}`
      try {
        if (verified?.key !== configKey) {
          const handshakeAbort = new AbortController()
          activeAbort = handshakeAbort
          const onHandshakeStop = () => handshakeAbort.abort()
          signal.addEventListener('abort', onHandshakeStop, { once: true })
          try {
            const client = {
              token: resolved.token,
              apiUrl: config.apiUrl,
              proxyUrl: config.proxyUrl,
              signal: handshakeAbort.signal,
              timeoutMs: 15_000,
              ...(options.transport ? { transport: options.transport } : {}),
            }
            const me = await callTelegramApi<{ id: number; username?: string }>(client, 'getMe')
            await checkTelegramWebhook(client)
            try {
              await syncTelegramCommandMenu(client)
            } catch {
              // Command menu registration is best-effort and must not block polling.
            }
            verified = { key: configKey, bot: { id: me.id, username: me.username ?? '' } }
          } finally {
            signal.removeEventListener('abort', onHandshakeStop)
            if (activeAbort === handshakeAbort) activeAbort = undefined
          }
        }
        const { bot } = verified
        const readyDetail = bot.username ? `Polling @${bot.username}` : `Polling bot ${bot.id}`
        ctx.report(SOURCE, { state: 'ready', detail: readyDetail, at: new Date().toISOString() })
        if (signal.aborted) break
        if (wakePending) continue

        const pollAbort = new AbortController()
        activeAbort = pollAbort
        const onStop = () => pollAbort.abort()
        signal.addEventListener('abort', onStop, { once: true })
        let updates: TelegramUpdate[]
        try {
          const offset = ctx.state.get(KV.telegram.offset)
          updates = await callTelegramApi<TelegramUpdate[]>(
            {
              token: resolved.token,
              apiUrl: config.apiUrl,
              proxyUrl: config.proxyUrl,
              signal: pollAbort.signal,
              timeoutMs: (config.pollSeconds + 15) * 1000,
              ...(options.transport ? { transport: options.transport } : {}),
            },
            'getUpdates',
            {
              ...(offset !== undefined ? { offset } : {}),
              timeout: config.pollSeconds,
              allowed_updates: ['message'],
            },
          )
        } finally {
          signal.removeEventListener('abort', onStop)
          if (activeAbort === pollAbort) activeAbort = undefined
        }

        if (Array.isArray(updates) && updates.length > 0) {
          await ingestTelegramUpdates(ctx, updates, bot, config, {
            ...(options.transport ? { transport: options.transport } : {}),
            budget,
            tracker,
            signal,
            token: resolved.token,
          })
        }
        failures = 0
        ctx.report(SOURCE, { state: 'ready', detail: readyDetail, at: new Date().toISOString() })
      } catch (error) {
        if (signal.aborted) break
        if (error instanceof Error && error.name === 'AbortError') {
          wakePending = false
          continue
        }
        failures += 1
        const safeError = formatTelegramPollError(error, resolved.token)
        if (failures >= config.failuresBeforeError || !verified) {
          ctx.report(SOURCE, health('error', 'pollFailures', { count: String(failures), error: safeError }))
        }
        await waitPause(Math.min(10_000, config.pollSeconds * 1000))
      }
    }
  } finally {
    tracker.clearAll()
    offWake?.()
  }
}

export const name = 'dsh-superagent-telegram'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  let source: SourceContext | undefined
  const budget = new TelegramSendBudget()
  const tracker = new TelegramActivityTracker()
  const kind = telegramKind(() => source, { budget, tracker })
  ctx.effect(() => ctx.orchestrator.sources.register(kind), 'telegram: source kind')
  ctx.effect(() => {
    source = sourceContext(ctx.orchestrator, kind)
    const running = source
    const controller = new AbortController()
    const watching = watchTelegram(running, controller.signal, { budget, tracker }).catch((error: unknown) => {
      running.report(SOURCE, { state: 'error', detail: redactTelegramToken(String(error)), at: new Date().toISOString() })
    })
    return async () => { controller.abort(); await watching; source = undefined }
  }, 'telegram: updates')
}

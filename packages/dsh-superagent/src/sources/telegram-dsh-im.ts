/**
 * Telegram protocol helpers, rich Markdown & HTML fallback delivery, per-chat send budget,
 * `429 retry_after` backoff, status reactions (`👀` -> clear / `👎`), typing keepalives,
 * scoped BotCommand menu sync, and fast gateway slash-command responses.
 *
 * Adapted from @xmanrui/dsh-im (MIT License, Copyright (c) 2026 xmanrui).
 */
import { sameName } from '../infra/text.ts'
import type { RuntimeOverviewSnapshot } from './host.ts'
import {
  callTelegramApi,
  redactTelegramToken,
  TelegramApiError,
  validateTelegramApiUrl,
  type TelegramClientOptions,
} from './telegram-http.ts'

export const TELEGRAM_RICH_TEXT_LIMIT = 30_000
export const TELEGRAM_REGULAR_TEXT_LIMIT = 4_000
export const SEND_WINDOW_MS = 60_000
export const DEFAULT_SEND_LIMIT_PER_MINUTE = 20
export const MAX_SEND_ATTEMPTS = 4
export const MAX_RATE_LIMIT_WAIT_MS = 60_000
export const DEFAULT_REACTION_TIMEOUT_MS = 2_000
export const DEFAULT_TYPING_INTERVAL_MS = 4_000
export const DEFAULT_TYPING_MAX_DURATION_MS = 180_000

export const COMMANDS_MENU_BUTTON = Object.freeze({ type: 'commands' as const })

export const TELEGRAM_COMMAND_MENU_SCOPES = Object.freeze({
  private: Object.freeze({ type: 'all_private_chats' as const }),
  group: Object.freeze({ type: 'all_group_chats' as const }),
})

export const TELEGRAM_REACTIONS = Object.freeze({
  processing: '👀',
  success: null,
  error: '👎',
})

export interface TelegramBotCommandItem {
  readonly command: string
  readonly description: string
}

export const SUPERAGENT_TELEGRAM_COMMANDS: readonly TelegramBotCommandItem[] = Object.freeze([
  Object.freeze({ command: 'start', description: '查看机器人连接状态与使用说明' }),
  Object.freeze({ command: 'status', description: '查看实时仓库、VM 执行环境与工单概览' }),
  Object.freeze({ command: 'vms', description: '查看各 VM 容器实时运行状态与负载' }),
  Object.freeze({ command: 'help', description: '查看支持的指令与派单方式' }),
])

const TELEGRAM_COMMAND_NAME = /^[a-z0-9_]{1,32}$/

function validBotCommand(value: TelegramBotCommandItem): boolean {
  return Boolean(value)
    && typeof value === 'object'
    && !Array.isArray(value)
    && typeof value.command === 'string'
    && TELEGRAM_COMMAND_NAME.test(value.command)
    && typeof value.description === 'string'
    && value.description.trim().length >= 1
    && [...value.description].length <= 256
}

export function validateTelegramCommands(
  commands: readonly TelegramBotCommandItem[],
  { allowEmpty = false }: { allowEmpty?: boolean } = {},
): void {
  if (
    !Array.isArray(commands)
    || (!allowEmpty && commands.length === 0)
    || commands.length > 100
    || commands.some(command => !validBotCommand(command))
    || new Set(commands.map(item => item.command)).size !== commands.length
  ) {
    throw new TypeError('Telegram bot commands are invalid')
  }
}

function textValue(value: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError('Telegram message text must be a non-empty string')
  }
  return value
}

function escapedCharacterLength(value: string): number {
  if (value === '&') return 5
  if (value === '<' || value === '>') return 4
  return 1
}

function escapedLength(value: string): number {
  return Array.from(value).reduce((total, character) => total + escapedCharacterLength(character), 0)
}

function preferredCut(points: readonly string[], offset: number, hardEnd: number, limit: number): number {
  const minimum = offset + Math.floor(limit * 0.5)
  for (let index = hardEnd - 1; index >= minimum; index -= 1) {
    if (points[index] === '\n' || points[index] === ' ') return index + 1
  }
  return hardEnd
}

function splitText(
  value: string,
  limit: number,
  characterLength: (character: string) => number = () => 1,
): string[] {
  if (typeof value !== 'string') throw new TypeError('Telegram message text must be a string')
  if (!value) return []
  const points = Array.from(value)
  const chunks: string[] = []
  let offset = 0
  while (offset < points.length) {
    let end = offset
    let length = 0
    while (end < points.length) {
      const nextLength = characterLength(points[end]!)
      if (length + nextLength > limit) break
      length += nextLength
      end += 1
    }
    if (end === offset) throw new Error('Telegram message character exceeds the chunk limit')
    if (end < points.length) end = preferredCut(points, offset, end, limit)
    chunks.push(points.slice(offset, end).join(''))
    offset = end
  }
  return chunks
}

function fenceMarkers(markdown: string): RegExpExecArray[] {
  return [...markdown.matchAll(/^```[^\n]*(?:\n|$)/gm)]
}

function assertCompleteFences(markdown: string): RegExpExecArray[] {
  const markers = fenceMarkers(markdown)
  if (markers.length % 2 !== 0) {
    throw new Error('Telegram Rich Markdown contains an unfinished code fence')
  }
  return markers
}

function escapedMarkdown(value: string): string {
  return Array.from(value, character => {
    if (character === '&') return '&amp;'
    if (character === '<') return '&lt;'
    if (character === '>') return '&gt;'
    return character
  }).join('')
}

function plainRichChunks(source: string, limit: number): Array<{ source: string; markdown: string }> {
  return splitText(source, limit, escapedCharacterLength).map(chunk => ({
    source: chunk,
    markdown: escapedMarkdown(chunk),
  }))
}

function fencedRichChunks(
  source: string,
  opening: string,
  closing: string,
  limit: number,
): Array<{ source: string; markdown: string }> {
  const body = source.slice(opening.length, source.length - closing.length)
  const wrapperLength = escapedLength(opening)
    + Math.max(escapedLength(closing), escapedLength('```'))
    + 1
  const bodyLimit = limit - wrapperLength
  if (bodyLimit < 1) throw new Error('Telegram Rich Markdown code fence exceeds the limit')
  const bodyChunks = splitText(body, bodyLimit, escapedCharacterLength)
  return bodyChunks.map((bodyChunk, index) => {
    const last = index === bodyChunks.length - 1
    const separator = bodyChunk.endsWith('\n') ? '' : '\n'
    const renderedClosing = last ? closing : '```'
    const sourceChunk = `${index === 0 ? opening : ''}${bodyChunk}${last ? closing : ''}`
    const markdown = escapedMarkdown(`${opening}${bodyChunk}${separator}${renderedClosing}`)
    if (Array.from(markdown).length > limit) {
      throw new Error('Telegram Rich Markdown code block exceeds the limit')
    }
    return { source: sourceChunk, markdown }
  })
}

export function splitTelegramRichMarkdown(
  value: string,
  limit = TELEGRAM_RICH_TEXT_LIMIT,
): Array<{ source: string; markdown: string }> {
  if (!Number.isInteger(limit) || limit < 128 || limit > 32_768) {
    throw new TypeError('Telegram Rich Markdown limit is invalid')
  }
  const source = textValue(value)
  const markers = assertCompleteFences(source)
  const complete = escapedMarkdown(source)
  if (Array.from(complete).length <= limit) return [{ source, markdown: complete }]

  const chunks: Array<{ source: string; markdown: string }> = []
  let cursor = 0
  for (let index = 0; index < markers.length; index += 2) {
    const opening = markers[index]!
    const closing = markers[index + 1]!
    const openIdx = opening.index ?? 0
    const closeIdx = closing.index ?? 0
    if (openIdx > cursor) {
      chunks.push(...plainRichChunks(source.slice(cursor, openIdx), limit))
    }
    const end = closeIdx + closing[0].length
    const fenced = source.slice(openIdx, end)
    const rendered = escapedMarkdown(fenced)
    if (Array.from(rendered).length <= limit) {
      chunks.push({ source: fenced, markdown: rendered })
    } else {
      chunks.push(...fencedRichChunks(fenced, opening[0], closing[0], limit))
    }
    cursor = end
  }
  if (cursor < source.length) chunks.push(...plainRichChunks(source.slice(cursor), limit))
  return chunks
}

export function splitTelegramRegularText(
  value: string,
  limit = TELEGRAM_REGULAR_TEXT_LIMIT,
): string[] {
  if (!Number.isInteger(limit) || limit < 1 || limit > 4_096) {
    throw new TypeError('Telegram regular message limit is invalid')
  }
  return splitText(textValue(value), limit, character => character.length)
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function escapeHtmlAttr(value: string): string {
  return escapeHtml(value).replace(/"/g, '&quot;')
}

function formatInlineHtml(segment: string): string {
  const tokenPattern = /`([^`\n]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^\n*]+?)\*\*/g
  let out = ''
  let cursor = 0
  for (const match of segment.matchAll(tokenPattern)) {
    const idx = match.index ?? 0
    if (idx > cursor) out += escapeHtml(segment.slice(cursor, idx))
    if (match[1] !== undefined) {
      out += `<code>${escapeHtml(match[1])}</code>`
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const label = match[2].replace(/\*\*([^\n*]+?)\*\*/g, (_m, inner: string) => `\0B_START\0${inner}\0B_END\0`)
      const escapedLabel = escapeHtml(label)
        .replace(/\0B_START\0/g, '<b>')
        .replace(/\0B_END\0/g, '</b>')
      out += `<a href="${escapeHtmlAttr(match[3])}">${escapedLabel}</a>`
    } else if (match[4] !== undefined) {
      out += `<b>${escapeHtml(match[4])}</b>`
    }
    cursor = idx + match[0].length
  }
  if (cursor < segment.length) out += escapeHtml(segment.slice(cursor))
  return out
}

/** Converts Markdown (` ``` `, `` ` ``, `[label](url)`, `**bold**`) into safe Telegram Bot API HTML. */
export function markdownToTelegramHtml(markdown: string): string {
  const fencePattern = /^```([A-Za-z0-9_+-]*)[ \t]*\n([\s\S]*?)^```[ \t]*(?=\n|$)/gm
  let out = ''
  let cursor = 0
  for (const match of markdown.matchAll(fencePattern)) {
    const idx = match.index ?? 0
    if (idx > cursor) out += formatInlineHtml(markdown.slice(cursor, idx))
    const lang = (match[1] ?? '').trim()
    const code = match[2] ?? ''
    out += lang
      ? `<pre><code class="language-${escapeHtmlAttr(lang)}">${escapeHtml(code)}</code></pre>`
      : `<pre>${escapeHtml(code)}</pre>`
    cursor = idx + match[0].length
  }
  if (cursor < markdown.length) out += formatInlineHtml(markdown.slice(cursor))
  return out
}

export function splitTelegramHtmlMarkdown(
  value: string,
  limit = TELEGRAM_REGULAR_TEXT_LIMIT,
): Array<{ source: string; html: string }> {
  const source = textValue(value)
  const fullHtml = markdownToTelegramHtml(source)
  if (fullHtml.length <= limit) return [{ source, html: fullHtml }]

  const sourceLimit = Math.max(256, Math.floor(limit * 0.65))
  let parts: string[]
  try {
    parts = splitTelegramRichMarkdown(source, sourceLimit).map(item => item.source)
  } catch {
    parts = splitTelegramRegularText(source, sourceLimit)
  }
  const chunks: Array<{ source: string; html: string }> = []
  for (const part of parts) {
    const html = markdownToTelegramHtml(part)
    if (html.length > limit) {
      throw new Error('Converted Telegram HTML chunk exceeds message limit')
    }
    chunks.push({ source: part, html })
  }
  return chunks
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  return err
}

function waitForDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (!(ms > 0)) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError(signal))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function rateLimitRetryAfter(error: unknown): number | null {
  if (!(error instanceof TelegramApiError)) return null
  if (error.errorCode !== 429 && error.statusCode !== 429) return null
  return typeof error.retryAfter === 'number' && Number.isFinite(error.retryAfter) && error.retryAfter >= 0
    ? error.retryAfter
    : 1
}

export interface TelegramSendBudgetOptions {
  sendLimitPerMinute?: number
  sendWindowMs?: number
  maxSendAttempts?: number
  maxRateLimitWaitMs?: number
  /** Milliseconds slept per `retry_after` second (defaults to `1000`; overridable in unit tests). */
  retryScaleMs?: number
}

/**
 * Per-chat message send quota and `429 retry_after` exponential/server-guided retry coordinator,
 * ported from `@xmanrui/dsh-im` `TelegramApi.#sendMessageCall` / `#reserveSendSlot`.
 */
export class TelegramSendBudget {
  private readonly sendLimit: number
  private readonly sendWindowMs: number
  private readonly maxAttempts: number
  private readonly maxRateLimitWaitMs: number
  private readonly retryScaleMs: number
  private readonly sendTimestamps = new Map<string, number[]>()
  private readonly sendQueue = new Map<string, Promise<unknown>>()
  private readonly unsupportedRichUrls = new Set<string>()

  constructor(options: TelegramSendBudgetOptions = {}) {
    this.sendLimit = Number.isInteger(options.sendLimitPerMinute) && (options.sendLimitPerMinute ?? 0) >= 1
      ? options.sendLimitPerMinute!
      : DEFAULT_SEND_LIMIT_PER_MINUTE
    this.sendWindowMs = Number.isInteger(options.sendWindowMs) && (options.sendWindowMs ?? 0) >= 1
      ? options.sendWindowMs!
      : SEND_WINDOW_MS
    this.maxAttempts = Number.isInteger(options.maxSendAttempts) && (options.maxSendAttempts ?? 0) >= 1
      ? options.maxSendAttempts!
      : MAX_SEND_ATTEMPTS
    this.maxRateLimitWaitMs = Number.isInteger(options.maxRateLimitWaitMs) && (options.maxRateLimitWaitMs ?? 0) >= 0
      ? options.maxRateLimitWaitMs!
      : MAX_RATE_LIMIT_WAIT_MS
    this.retryScaleMs = typeof options.retryScaleMs === 'number' && options.retryScaleMs >= 0
      ? options.retryScaleMs
      : 1_000
  }

  isRichUnsupported(apiUrl?: string): boolean {
    return this.unsupportedRichUrls.has(validateTelegramApiUrl(apiUrl))
  }

  markRichUnsupported(apiUrl?: string): void {
    this.unsupportedRichUrls.add(validateTelegramApiUrl(apiUrl))
  }

  async reserveSlot(chatId: string, signal?: AbortSignal): Promise<void> {
    const previous = this.sendQueue.get(chatId) ?? Promise.resolve()
    let release = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const tail = previous.then(() => gate, () => gate)
    this.sendQueue.set(chatId, tail)
    await previous.catch(() => {})
    try {
      await this.waitForBudget(chatId, signal)
    } finally {
      release()
      if (this.sendQueue.get(chatId) === tail) this.sendQueue.delete(chatId)
    }
  }

  private async waitForBudget(chatId: string, signal?: AbortSignal): Promise<void> {
    for (;;) {
      if (signal?.aborted) throw abortError(signal)
      const now = Date.now()
      const recent = (this.sendTimestamps.get(chatId) ?? [])
        .filter(at => now - at < this.sendWindowMs)
      if (recent.length < this.sendLimit) {
        recent.push(now)
        this.sendTimestamps.set(chatId, recent)
        return
      }
      const delayMs = this.sendWindowMs - (now - recent[0]!)
      this.sendTimestamps.set(chatId, recent)
      await waitForDelay(delayMs, signal)
    }
  }

  async callWithRetry<T>(
    chatId: string,
    method: string,
    invoke: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    await this.reserveSlot(chatId, signal)
    let waitedLogicalMs = 0
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await invoke()
      } catch (error) {
        const retryAfter = rateLimitRetryAfter(error)
        if (retryAfter === null) throw error
        const logicalDelayMs = Math.ceil(retryAfter * 1_000)
        if (attempt >= this.maxAttempts || waitedLogicalMs + logicalDelayMs > this.maxRateLimitWaitMs) {
          const apiErr = error as TelegramApiError
          throw new TelegramApiError(
            `Telegram ${method} is rate limited in chat ${chatId}${apiErr.description ? `: ${apiErr.description}` : ''}`,
            {
              ...(apiErr.statusCode !== undefined ? { statusCode: apiErr.statusCode } : { statusCode: 429 }),
              ...(apiErr.errorCode !== undefined ? { errorCode: apiErr.errorCode } : { errorCode: 429 }),
              ...(apiErr.description !== undefined ? { description: apiErr.description } : {}),
              retryAfter,
            },
          )
        }
        waitedLogicalMs += logicalDelayMs
        await waitForDelay(Math.ceil(retryAfter * this.retryScaleMs), signal)
      }
    }
  }
}

export function isPermanentSendFailure(error: TelegramApiError): boolean {
  const code = error.errorCode ?? error.statusCode
  if (code === 403) return true
  if (code === 400 || code === 404) {
    return /chat not found|bot was blocked|user is deactivated|group chat was deactivated|chat_write_forbidden|have no rights to send|not enough rights|message thread not found|topic_deleted|topic_closed|peer_id_invalid/i
      .test(error.description ?? error.message)
  }
  return false
}

function isRichMethodNotFound(error: unknown): boolean {
  if (!(error instanceof TelegramApiError) || isPermanentSendFailure(error)) return false
  return error.errorCode === 404 || error.statusCode === 404
}

function isFormattingRejected(error: unknown): boolean {
  if (!(error instanceof TelegramApiError) || isPermanentSendFailure(error)) return false
  return error.errorCode === 400 || error.statusCode === 400
}

export interface TelegramSendTarget {
  chatId: string | number
  messageThreadId?: number
  replyToMessageId?: number
}

export interface TelegramSentSummary {
  presentation: 'rich_markdown' | 'html' | 'plain'
  messageIds: number[]
  firstMessageId?: number
}

const defaultSendBudget = new TelegramSendBudget()

/**
 * Delivers rich Markdown via `@xmanrui/dsh-im`'s `sendRichMessage` pipeline, falling back on
 * pre-10.3 Bot API `404` or `400` / unclosed fences to safe Telegram HTML (`parse_mode: 'HTML'`),
 * and finally to plain `splitTelegramRegularText` without losing or duplicating delivered chunks.
 */
export async function sendTelegramRichText(
  client: TelegramClientOptions,
  target: TelegramSendTarget,
  text: string,
  budget: TelegramSendBudget = defaultSendBudget,
): Promise<TelegramSentSummary> {
  const chatId = String(target.chatId)
  const threadId = target.messageThreadId && Number.isFinite(target.messageThreadId)
    ? target.messageThreadId
    : undefined
  let replyTo = target.replyToMessageId && Number.isFinite(target.replyToMessageId)
    ? target.replyToMessageId
    : undefined
  const messageIds: number[] = []
  const recordSent = (res: { message_id?: number } | undefined) => {
    if (typeof res?.message_id === 'number' && Number.isSafeInteger(res.message_id)) {
      messageIds.push(res.message_id)
    }
    replyTo = undefined
  }

  let remaining = text

  // Tier 1: Bot API 10.3 `sendRichMessage` (unless `apiUrl` previously answered 404 for it)
  if (!budget.isRichUnsupported(client.apiUrl)) {
    let richChunks: Array<{ source: string; markdown: string }> | undefined
    try {
      richChunks = splitTelegramRichMarkdown(remaining)
    } catch {
      richChunks = undefined
    }
    if (richChunks) {
      let fallbackFromIndex: number | undefined
      for (const [index, chunk] of richChunks.entries()) {
        try {
          const currentReplyTo = replyTo
          const res = await budget.callWithRetry(
            chatId,
            'sendRichMessage',
            () => callTelegramApi<{ message_id?: number }>(client, 'sendRichMessage', {
              chat_id: chatId,
              rich_message: { markdown: chunk.markdown },
              ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
              ...(currentReplyTo !== undefined
                ? { reply_parameters: { message_id: currentReplyTo, allow_sending_without_reply: true } }
                : {}),
            }),
            client.signal,
          )
          recordSent(res)
        } catch (error) {
          if (isRichMethodNotFound(error)) {
            budget.markRichUnsupported(client.apiUrl)
            fallbackFromIndex = index
            break
          }
          if (isFormattingRejected(error)) {
            fallbackFromIndex = index
            break
          }
          throw error
        }
      }
      if (fallbackFromIndex === undefined) {
        return {
          presentation: 'rich_markdown',
          messageIds,
          ...(messageIds[0] !== undefined ? { firstMessageId: messageIds[0] } : {}),
        }
      }
      remaining = richChunks.slice(fallbackFromIndex).map(part => part.source).join('')
    }
  }

  // Tier 2: Safe Telegram HTML (`parse_mode: 'HTML'`)
  let htmlChunks: Array<{ source: string; html: string }> | undefined
  try {
    htmlChunks = splitTelegramHtmlMarkdown(remaining)
  } catch {
    htmlChunks = undefined
  }
  if (htmlChunks) {
    let plainFromIndex: number | undefined
    for (const [index, chunk] of htmlChunks.entries()) {
      try {
        const currentReplyTo = replyTo
        const res = await budget.callWithRetry(
          chatId,
          'sendMessage',
          () => callTelegramApi<{ message_id?: number }>(client, 'sendMessage', {
            chat_id: chatId,
            text: chunk.html,
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
            ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
            ...(currentReplyTo !== undefined
              ? { reply_parameters: { message_id: currentReplyTo, allow_sending_without_reply: true } }
              : {}),
          }),
          client.signal,
        )
        recordSent(res)
      } catch (error) {
        if (isFormattingRejected(error)) {
          plainFromIndex = index
          break
        }
        throw error
      }
    }
    if (plainFromIndex === undefined) {
      return {
        presentation: 'html',
        messageIds,
        ...(messageIds[0] !== undefined ? { firstMessageId: messageIds[0] } : {}),
      }
    }
    remaining = htmlChunks.slice(plainFromIndex).map(part => part.source).join('')
  }

  // Tier 3: Plain UTF-16-safe text (`#sendPlain`)
  const plainChunks = splitTelegramRegularText(remaining)
  for (const chunk of plainChunks) {
    const currentReplyTo = replyTo
    const res = await budget.callWithRetry(
      chatId,
      'sendMessage',
      () => callTelegramApi<{ message_id?: number }>(client, 'sendMessage', {
        chat_id: chatId,
        text: chunk,
        link_preview_options: { is_disabled: true },
        ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
        ...(currentReplyTo !== undefined
          ? { reply_parameters: { message_id: currentReplyTo, allow_sending_without_reply: true } }
          : {}),
      }),
      client.signal,
    )
    recordSent(res)
  }
  return {
    presentation: 'plain',
    messageIds,
    ...(messageIds[0] !== undefined ? { firstMessageId: messageIds[0] } : {}),
  }
}

export interface StatusReactionHandle {
  success(): void
  error(): void
  clear(): void
  settled(): Promise<void>
}

const NOOP_REACTION: StatusReactionHandle = Object.freeze({
  success() {},
  error() {},
  clear() {},
  settled: () => Promise.resolve(),
})

async function runWithTimeout<T>(operation: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T> {
  const signal = AbortSignal.timeout(timeoutMs)
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException('Timed out', 'TimeoutError'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([operation(signal), aborted])
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Starts a non-blocking, serialized status reaction lifecycle (`👀` -> clear `[]` / `👎`),
 * ported from `@xmanrui/dsh-im/src/channels/shared/status-reaction.mjs`.
 * Permission or unsupported-reaction errors are silently absorbed so main processing never fails.
 */
export function beginStatusReaction(options: {
  client: TelegramClientOptions
  chatId: string | number
  messageId: number
  reactions?: { processing: string; success: string | null; error: string | null }
  timeoutMs?: number
}): StatusReactionHandle {
  const {
    client,
    chatId,
    messageId,
    reactions = TELEGRAM_REACTIONS,
    timeoutMs = DEFAULT_REACTION_TIMEOUT_MS,
  } = options
  if (
    !chatId
    || !Number.isSafeInteger(messageId)
    || !reactions.processing
    || !Number.isSafeInteger(timeoutMs)
    || timeoutMs <= 0
  ) {
    return NOOP_REACTION
  }

  let currentReaction: string | null = null
  let terminal = false

  const setReaction = async (emoji: string | null, signal: AbortSignal): Promise<boolean> => {
    try {
      const merged = client.signal ? AbortSignal.any([client.signal, signal]) : signal
      await callTelegramApi(
        { ...client, signal: merged, timeoutMs },
        'setMessageReaction',
        {
          chat_id: String(chatId),
          message_id: messageId,
          reaction: emoji ? [{ type: 'emoji', emoji }] : [],
        },
      )
      return true
    } catch {
      return false
    }
  }

  const transition = async (emoji: string | null): Promise<void> => {
    if (currentReaction !== null && (emoji === null || emoji === '')) {
      currentReaction = null
      await runWithTimeout(sig => setReaction(null, sig), timeoutMs).catch(() => false)
      return
    }
    if (typeof emoji === 'string' && emoji) {
      const ok = await runWithTimeout(sig => setReaction(emoji, sig), timeoutMs).catch(() => false)
      currentReaction = ok ? emoji : null
    }
  }

  let tail: Promise<void> = transition(reactions.processing)
  const finish = (emoji: string | null) => {
    if (terminal) return
    terminal = true
    tail = tail.then(() => transition(emoji), () => transition(emoji))
    void tail.catch(() => undefined)
  }

  return Object.freeze({
    success: () => finish(reactions.success),
    error: () => finish(reactions.error),
    clear: () => finish(null),
    settled: () => tail,
  })
}

export interface TelegramActivityOptions {
  keepaliveIntervalMs?: number
  maxDurationMs?: number
  reactionTimeoutMs?: number
}

interface ActiveConversationEntry {
  readonly reaction: StatusReactionHandle
  readonly stop: (mode: 'success' | 'error' | 'clear') => void
  readonly settled: () => Promise<void>
}

/**
 * Coordinates immediate + periodic (`4,000ms`) `sendChatAction('typing')` heartbeats and `👀` status reactions
 * per Telegram conversation thread until a reply is sent, pending processing settles, or the 3-minute safety cap expires.
 */
export class TelegramActivityTracker {
  private readonly keepaliveIntervalMs: number
  private readonly maxDurationMs: number
  private readonly reactionTimeoutMs: number
  private readonly active = new Map<string, ActiveConversationEntry>()

  constructor(options: TelegramActivityOptions = {}) {
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? DEFAULT_TYPING_INTERVAL_MS
    this.maxDurationMs = options.maxDurationMs ?? DEFAULT_TYPING_MAX_DURATION_MS
    this.reactionTimeoutMs = options.reactionTimeoutMs ?? DEFAULT_REACTION_TIMEOUT_MS
  }

  start(params: {
    threadId: string
    chatId: string | number
    messageId: number
    messageThreadId?: number
    client: TelegramClientOptions
    isPending?: () => boolean
    signal?: AbortSignal
  }): StatusReactionHandle {
    const { threadId, chatId, messageId, messageThreadId, client, isPending, signal } = params
    // Supersede any earlier pending tracker on the same conversation cleanly.
    this.active.get(threadId)?.stop('clear')

    const reaction = beginStatusReaction({
      client,
      chatId,
      messageId,
      timeoutMs: this.reactionTimeoutMs,
    })

    let stopped = false
    let refreshing = false
    const inFlight = new Set<Promise<void>>()
    const startedAt = Date.now()

    const sendTypingOnce = () => {
      if (stopped || refreshing || signal?.aborted) return
      refreshing = true
      const task = callTelegramApi(
        {
          ...client,
          ...(signal ? { signal } : {}),
          timeoutMs: Math.min(5_000, client.timeoutMs ?? 5_000),
        },
        'sendChatAction',
        {
          chat_id: String(chatId),
          action: 'typing',
          ...(messageThreadId !== undefined ? { message_thread_id: messageThreadId } : {}),
        },
      )
        .then(() => undefined, () => undefined)
        .finally(() => {
          refreshing = false
          inFlight.delete(task)
        })
      inFlight.add(task)
    }

    sendTypingOnce()

    const stop = (mode: 'success' | 'error' | 'clear') => {
      if (stopped) return
      stopped = true
      clearInterval(timer)
      signal?.removeEventListener('abort', onAbort)
      if (this.active.get(threadId) === entry) this.active.delete(threadId)
      if (mode === 'success') reaction.success()
      else if (mode === 'error') reaction.error()
      else reaction.clear()
    }

    const onAbort = () => stop('clear')
    if (signal?.aborted) {
      reaction.clear()
      return reaction
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setInterval(() => {
      if (stopped || signal?.aborted) {
        stop('clear')
        return
      }
      if (Date.now() - startedAt >= this.maxDurationMs) {
        stop('success')
        return
      }
      if (isPending && !isPending()) {
        stop('success')
        return
      }
      if (refreshing) return
      sendTypingOnce()
    }, this.keepaliveIntervalMs)
    timer.unref?.()

    const entry: ActiveConversationEntry = {
      reaction,
      stop,
      settled: async () => {
        if (inFlight.size > 0) await Promise.allSettled([...inFlight])
        await reaction.settled()
      },
    }
    this.active.set(threadId, entry)
    return reaction
  }

  /** Immediately stops `typing...` and clears `👀` when an outbound reply is delivered to `threadId`. */
  complete(threadId: string): void {
    this.active.get(threadId)?.stop('success')
  }

  /** Clears all active keepalive timers (for shutdown or test teardown). */
  clearAll(): void {
    for (const entry of [...this.active.values()]) entry.stop('clear')
  }

  isActive(threadId: string): boolean {
    return this.active.has(threadId)
  }

  async settled(threadId?: string): Promise<void> {
    if (threadId !== undefined) {
      await this.active.get(threadId)?.settled()
      return
    }
    await Promise.allSettled([...this.active.values()].map(entry => entry.settled()))
  }
}

/**
 * Verifies no active Webhook blocks `getUpdates` long-polling (`@xmanrui/dsh-im` `#start` check).
 * Tolerates `404` or non-object responses from lightweight unit-test mock transports.
 */
export async function checkTelegramWebhook(client: TelegramClientOptions): Promise<void> {
  let info: unknown
  try {
    info = await callTelegramApi<unknown>(client, 'getWebhookInfo', {})
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error
    if (error instanceof TelegramApiError && (error.errorCode === 404 || error.statusCode === 404)) {
      return
    }
    throw error
  }
  if (info && typeof info === 'object' && !Array.isArray(info)) {
    const url = (info as { url?: unknown }).url
    if (typeof url === 'string' && url.trim().length > 0) {
      throw new TelegramApiError('该 Telegram 机器人已配置 Webhook，请先移除 Webhook 后再使用长轮询', {
        errorCode: 409,
        description: 'Webhook is active',
      })
    }
  }
}

/**
 * Publishes scoped BotCommand menus (`all_private_chats` + `all_group_chats`)
 * and activates the `commands` menu button (`@xmanrui/dsh-im` `#sendCommandMenu`).
 */
export async function syncTelegramCommandMenu(
  client: TelegramClientOptions,
  commands: readonly TelegramBotCommandItem[] = SUPERAGENT_TELEGRAM_COMMANDS,
): Promise<void> {
  validateTelegramCommands(commands)
  for (const scope of [TELEGRAM_COMMAND_MENU_SCOPES.private, TELEGRAM_COMMAND_MENU_SCOPES.group]) {
    await callTelegramApi(client, 'setMyCommands', { commands, scope })
  }
  await callTelegramApi(client, 'setChatMenuButton', { menu_button: COMMANDS_MENU_BUTTON })
}

/** Enriches `409 Conflict` polling errors with an actionable multi-instance diagnostic while scrubbing tokens. */
export function formatTelegramPollError(error: unknown, token?: string): string {
  const raw = redactTelegramToken(error instanceof Error ? error.message : String(error), token)
  const isConflict = (error instanceof TelegramApiError && (error.errorCode === 409 || error.statusCode === 409))
    || /409|terminated by other getUpdates/i.test(raw)
  if (isConflict && !raw.includes('同一 Bot Token 正被另一实例轮询')) {
    return `检测到 409 Conflict：同一 Bot Token 正被另一实例轮询，请关闭其他轮询进程（${raw}）`
  }
  return raw
}

export type TelegramGatewayCommand = 'start' | 'status' | 'vms' | 'help'

const GATEWAY_COMMANDS = new Set<TelegramGatewayCommand>(['start', 'status', 'vms', 'help'])

/**
 * Parses a gateway slash command (`/start`, `/status`, `/vms`, `/help`, optionally with `@bot_username`).
 * Returns `'other_bot'` when explicitly addressed to a different `@username` in a shared group.
 */
export function parseTelegramGatewayCommand(
  rawText: string,
  botUsername?: string,
): { kind: 'command'; command: TelegramGatewayCommand } | { kind: 'other_bot' } | undefined {
  const trimmed = rawText.trim()
  if (!trimmed.startsWith('/')) return undefined
  const match = /^\/([a-z0-9_]{1,32})(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i.exec(trimmed)
  if (!match) return undefined
  const cmd = match[1]!.toLowerCase()
  const targetBot = match[2]
  const rest = (match[3] ?? '').trim()

  if (!GATEWAY_COMMANDS.has(cmd as TelegramGatewayCommand)) return undefined
  if (targetBot) {
    if (botUsername && !sameName(targetBot, botUsername)) return { kind: 'other_bot' }
  }
  // Only pure slash commands (or `/start <deeplink_token>`) are intercepted at the gateway;
  // messages carrying natural-language instructions continue to the orchestrator.
  if (rest.length > 0 && !(cmd === 'start' && /^[A-Za-z0-9_-]{1,64}$/.test(rest))) {
    return undefined
  }
  return { kind: 'command', command: cmd as TelegramGatewayCommand }
}

function vmStateBadge(vm: RuntimeOverviewSnapshot['vms'][number]): string {
  if (vm.state === 'running') {
    return vm.reachable === false ? '🟡 running (不可达)' : '🟢 running'
  }
  if (vm.state === 'exited' || vm.state === 'stopped') return `⚪️ ${vm.state}`
  return `🔸 ${vm.state}`
}

function vmRoutingNote(vm: RuntimeOverviewSnapshot['vms'][number]): string {
  if (vm.registered === false) {
    return vm.protected ? '（受保护独立容器，未接入执行池）' : '（独立容器，未接入执行池）'
  }
  if (vm.sources && vm.sources.length > 0) {
    if (vm.sources.length === 1 && vm.sources[0] === 'local') {
      return '（仅限 local 本地任务）'
    }
    return `（仅限来源: ${vm.sources.join(', ')}）`
  }
  return ''
}

export function formatUnauthorizedStartReply(actorId: string): string {
  return [
    '👋 您好！当前账号尚未加入 Superagent 授权名单。',
    '',
    `您的 Telegram 用户 ID：\`${actorId}\``,
    '',
    '请联系管理员在面板 **Superagent -> 设置 -> 评估 -> Telegram** 的「能发起工作的 Telegram 用户」中添加上述数字 ID 后即可开始协作。',
  ].join('\n')
}

export function formatAuthorizedCommandReply(
  command: TelegramGatewayCommand,
  overview: RuntimeOverviewSnapshot | undefined,
  options: { botUsername?: string; chatDefaultRepository?: string; direct: boolean },
): string {
  const botTag = options.botUsername ? `@${options.botUsername}` : 'Superagent Bot'
  const repos = overview?.repositories ?? []
  const defaultRepo = overview?.defaultRepository
  const allVms = overview?.vms ?? []
  const workerVms = allVms.filter(vm => vm.registered !== false)
  const onlineVms = allVms.filter(vm => vm.state === 'running' && vm.reachable !== false)
  const tickets = overview?.tickets ?? { working: 0, review: 0, attention: 0, totalOpen: 0, recent: [] }

  if (command === 'start' || command === 'help') {
    const repoSummary = repos.length > 0
      ? repos.map(r => (defaultRepo && sameName(r, defaultRepo) ? `\`${r}\`（默认）` : `\`${r}\``)).join('、')
      : '暂未配置 GitHub 仓库'
    const lines = [
      `👋 **Superagent 已就绪**（${botTag}）`,
      '',
      `- **已连接仓库**：${repoSummary}`,
      ...(options.chatDefaultRepository ? [`- **本群默认目标仓库**：\`${options.chatDefaultRepository}\``] : []),
      `- **在线容器 / VM**：${onlineVms.length} / ${allVms.length} 在线（执行池 ${workerVms.length} 台）`,
      `- **活跃工单**：共 ${tickets.totalOpen} 个（执行中 ${tickets.working} · 待审阅 ${tickets.review} · 待人工处理 ${tickets.attention}）`,
      '',
      '**使用方式**：',
      options.direct
        ? '- 直接发送自然语言提问或编码需求即可派单'
        : `- 在群内提及 ${botTag} 或回复机器人消息即可提问或派单`,
      '- `/status` — 查看绑定仓库、VM 执行环境与活跃工单详情',
      '- `/vms` — 查看全部 VM 容器实时运行状态与并发负载',
      '- `/help` — 查看指令与使用说明',
    ]
    return lines.join('\n')
  }

  if (command === 'vms') {
    const lines = [`🖥 **VM 容器与执行环境实时状态**（在线 ${onlineVms.length} / 共 ${allVms.length}）`, '']
    if (allVms.length === 0) {
      lines.push('当前未配置任何 VM 执行环境（任务默认在宿主机本地工作目录运行）。')
      return lines.join('\n')
    }
    for (const vm of allVms) {
      const repoPart = vm.repository ? ` · 仓库 \`${vm.repository}\`` : ''
      const loadPart = vm.registered === false
        ? ''
        : ` · 并发 \`${vm.running}/${vm.maxConcurrent ?? '-'}\``
      const reachPart = vm.reachable !== undefined ? ` · ${vm.reachable ? '可达' : '不可达'}` : ''
      lines.push(`- \`${vm.id}\`：${vmStateBadge(vm)}${reachPart}${repoPart}${loadPart}${vmRoutingNote(vm)}`)
    }
    return lines.join('\n')
  }

  // command === 'status'
  const repoLines = repos.length > 0
    ? repos.map(r => {
        const marks: string[] = []
        if (defaultRepo && sameName(r, defaultRepo)) marks.push('全局默认')
        if (options.chatDefaultRepository && sameName(r, options.chatDefaultRepository)) marks.push('本群默认')
        return `- \`${r}\`${marks.length ? `（${marks.join('，')}）` : ''}`
      })
    : ['- 暂未绑定 GitHub 仓库']

  const vmLines = allVms.length > 0
    ? allVms.map(vm => {
        const repoPart = vm.repository ? ` · 仓库 \`${vm.repository}\`` : ''
        const loadPart = vm.registered === false ? '' : ` · 负载 \`${vm.running}/${vm.maxConcurrent ?? '-'}\``
        return `- \`${vm.id}\`：${vmStateBadge(vm)}${repoPart}${loadPart}${vmRoutingNote(vm)}`
      })
    : ['- 未配置独立 VM 执行环境']

  const ticketLines = tickets.recent.length > 0
    ? tickets.recent.map(item => {
        const prLink = item.prUrl && item.prNumber
          ? ` · [PR #${item.prNumber}](${item.prUrl})`
          : item.prUrl
            ? ` · [PR](${item.prUrl})`
            : ''
        return `- \`${item.id}\` [${item.state}] ${item.title}${prLink}`
      })
    : ['- 当前暂无活跃工单']

  return [
    '📦 **绑定仓库**',
    ...repoLines,
    '',
    `🖥 **VM 执行环境**（在线 ${onlineVms.length}/${allVms.length}）`,
    ...vmLines,
    '',
    `📋 **当前活跃 / 待审工单**（共 ${tickets.totalOpen} 个：执行中 ${tickets.working} · 待审阅 ${tickets.review} · 待处理 ${tickets.attention}）`,
    ...ticketLines,
  ].join('\n')
}

/**
 * Zero-dependency Telegram Bot API client over Node built-in `http` / `https` / `tls`.
 * Supports HTTP/HTTPS forward and CONNECT tunnel proxies,
 * honors `AbortSignal` cancellation, and strictly scrubs bot tokens from every error path.
 */
import * as http from 'node:http'
import * as https from 'node:https'
import type { Duplex } from 'node:stream'
import * as tls from 'node:tls'

export interface TelegramClientOptions {
  /** Bot token resolved from DSH credentials. */
  token: string
  apiUrl?: string
  proxyUrl?: string
  signal?: AbortSignal
  timeoutMs?: number
  /** Optional custom HTTP requester for unit testing without opening sockets. */
  transport?: TelegramTransport
}

export type TelegramTransport = (request: {
  url: URL
  proxy?: URL
  body: string
  signal?: AbortSignal
  timeoutMs: number
}) => Promise<{ statusCode: number; body: string }>

/** Structured error thrown when a Telegram Bot API call fails, with bot tokens scrubbed. */
export class TelegramApiError extends Error {
  readonly statusCode?: number
  readonly errorCode?: number
  readonly description?: string
  readonly retryAfter?: number
  constructor(
    message: string,
    options: { statusCode?: number; errorCode?: number; description?: string; retryAfter?: number } = {},
  ) {
    super(message)
    this.name = 'TelegramApiError'
    if (options.statusCode !== undefined) this.statusCode = options.statusCode
    if (options.errorCode !== undefined) this.errorCode = options.errorCode
    if (options.description !== undefined) this.description = options.description
    if (options.retryAfter !== undefined) this.retryAfter = options.retryAfter
  }
}

/** Scrubs raw/encoded bot tokens and `/bot<token>/` URL segments from any error or diagnostic text. */
export function redactTelegramToken(text: string, token?: string): string {
  let out = text
  const trimmed = token?.trim()
  if (trimmed) {
    out = out.split(trimmed).join('[REDACTED]')
    const encoded = encodeURIComponent(trimmed)
    if (encoded !== trimmed) out = out.split(encoded).join('[REDACTED]')
  }
  return out.replace(/\/bot[^/\s?#"']+(\/|$)/gi, '/bot[REDACTED]$1')
}

export const TELEGRAM_TOKEN_PATTERN = /^\d+:[A-Za-z0-9_-]{20,200}$/

/** Allow `https:` anywhere, and `http:` solely on loopback (`127.0.0.1`, `localhost`, `::1`, `[::1]`) for local test servers. */
export function isAllowedTelegramApiUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return false
  }
  if (parsed.protocol === 'https:') return true
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  }
  return false
}

export function validateTelegramApiUrl(rawUrl?: string): string {
  const base = (rawUrl?.trim() || 'https://api.telegram.org').replace(/\/+$/, '')
  if (!isAllowedTelegramApiUrl(base)) {
    throw new TelegramApiError('Telegram apiUrl must use https:// (http:// is only allowed for localhost / 127.0.0.1 / [::1])')
  }
  return base
}

export function validateTelegramTokenValue(raw: string, sourceLabel = 'Telegram bot token'): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new TelegramApiError(`${sourceLabel} is empty`)
  if (!TELEGRAM_TOKEN_PATTERN.test(trimmed)) {
    throw new TelegramApiError(`Invalid ${sourceLabel} format`)
  }
  return trimmed
}


export function resolveProxyUrl(explicit?: string): URL | undefined {
  if (explicit?.trim()) {
    const parsed = new URL(explicit.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new TelegramApiError(`Unsupported proxy protocol: ${parsed.protocol}`)
    }
    return parsed
  }
  const envCandidates = [
    process.env.HTTPS_PROXY,
    process.env.HTTP_PROXY,
    process.env.https_proxy,
    process.env.http_proxy,
    process.env.ALL_PROXY,
    process.env.all_proxy,
  ]
  for (const candidate of envCandidates) {
    const raw = candidate?.trim()
    if (!raw) continue
    try {
      const parsed = new URL(raw)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed
    } catch {
      // Ignore malformed ambient proxy environment variables unless explicitly set in Source config.
    }
  }
  return undefined
}

function proxyAuthHeader(proxy: URL): Record<string, string> {
  if (!proxy.username && !proxy.password) return {}
  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
  return { 'proxy-authorization': `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}` }
}

function abortError(): Error {
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  return err
}

function openConnectTunnel(proxy: URL, target: URL, timeoutMs: number, signal?: AbortSignal): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return }
    const mod = proxy.protocol === 'https:' ? https : http
    const proxyPort = proxy.port ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80
    const targetPort = target.port ? Number(target.port) : 443
    const authority = `${target.hostname}:${targetPort}`
    const req = mod.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: { host: authority, ...proxyAuthHeader(proxy) },
      timeout: timeoutMs,
    })
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      req.destroy()
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        finish(() => reject(new TelegramApiError(`Proxy CONNECT refused with HTTP ${res.statusCode ?? 0}`)))
        return
      }
      if (head.length > 0) socket.unshift(head)
      finish(() => resolve(socket))
    })
    req.once('timeout', () => {
      req.destroy()
      finish(() => reject(new TelegramApiError(`Proxy CONNECT timed out after ${timeoutMs}ms`)))
    })
    req.once('error', error => finish(() => reject(error)))
    req.end()
  })
}

export const defaultTelegramTransport: TelegramTransport = async ({ url, proxy, body, signal, timeoutMs }) => {
  if (signal?.aborted) throw abortError()
  const payload = Buffer.from(body, 'utf8')
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'content-length': String(payload.byteLength),
  }

  let agentSocket: Duplex | undefined
  if (proxy && url.protocol === 'https:') {
    const rawSocket = await openConnectTunnel(proxy, url, timeoutMs, signal)
    agentSocket = tls.connect({
      socket: rawSocket,
      servername: url.hostname,
    })
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      agentSocket?.destroy()
      reject(abortError())
      return
    }
    let req: http.ClientRequest
    if (proxy && url.protocol === 'http:') {
      const mod = proxy.protocol === 'https:' ? https : http
      const proxyPort = proxy.port ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80
      req = mod.request({
        host: proxy.hostname,
        port: proxyPort,
        method: 'POST',
        path: url.href,
        headers: { ...headers, host: url.host, ...proxyAuthHeader(proxy) },
        timeout: timeoutMs,
      })
    } else if (url.protocol === 'https:') {
      req = https.request({
        hostname: url.hostname,
        port: url.port ? Number(url.port) : 443,
        method: 'POST',
        path: `${url.pathname}${url.search}`,
        headers,
        timeout: timeoutMs,
        ...(agentSocket ? { createConnection: () => agentSocket!, agent: false } : {}),
      })
    } else {
      req = http.request({
        hostname: url.hostname,
        port: url.port ? Number(url.port) : 80,
        method: 'POST',
        path: `${url.pathname}${url.search}`,
        headers,
        timeout: timeoutMs,
      })
    }

    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      req.destroy()
      agentSocket?.destroy()
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      fn()
    }

    req.once('response', res => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      res.once('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        finish(() => resolve({ statusCode: res.statusCode ?? 0, body: text }))
      })
      res.once('error', error => finish(() => reject(error)))
    })
    req.once('timeout', () => {
      req.destroy()
      agentSocket?.destroy()
      finish(() => reject(new TelegramApiError(`Telegram API request timed out after ${timeoutMs}ms`)))
    })
    req.once('error', error => {
      agentSocket?.destroy()
      finish(() => reject(error))
    })
    req.write(payload)
    req.end()
  })
}

export async function callTelegramApi<T>(
  options: TelegramClientOptions,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  if (options.signal?.aborted) throw abortError()
  const base = validateTelegramApiUrl(options.apiUrl)
  const token = validateTelegramTokenValue(options.token)
  const timeoutMs = options.timeoutMs ?? 20_000
  const transport = options.transport ?? defaultTelegramTransport
  try {
    const url = new URL(`${base}/bot${token}/${method}`)
    if (!isAllowedTelegramApiUrl(url.origin)) {
      throw new TelegramApiError('Telegram apiUrl must use https:// (http:// is only allowed for localhost / 127.0.0.1 / [::1])')
    }
    const proxy = resolveProxyUrl(options.proxyUrl)
    const { statusCode, body } = await transport({
      url,
      ...(proxy ? { proxy } : {}),
      body: JSON.stringify(params),
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs,
    })
    let parsed: {
      ok?: boolean
      result?: T
      error_code?: number
      description?: string
      parameters?: { retry_after?: unknown }
    } | undefined
    try { parsed = body ? JSON.parse(body) : undefined } catch { parsed = undefined }
    if (statusCode >= 200 && statusCode < 300 && parsed?.ok === true) {
      return parsed.result as T
    }
    const errorCode = typeof parsed?.error_code === 'number' ? parsed.error_code : statusCode || undefined
    const rawRetry = parsed?.parameters?.retry_after
    const retryAfter = typeof rawRetry === 'number' && Number.isFinite(rawRetry) && rawRetry >= 0
      ? rawRetry
      : undefined
    const rawDesc = typeof parsed?.description === 'string' && parsed.description.trim()
      ? parsed.description.trim()
      : `HTTP ${statusCode || 'error'}`
    const description = redactTelegramToken(rawDesc, token)
    throw new TelegramApiError(
      `Telegram ${method} failed (${errorCode ?? 'error'}): ${description}`,
      {
        statusCode,
        ...(errorCode !== undefined ? { errorCode } : {}),
        description,
        ...(retryAfter !== undefined ? { retryAfter } : {}),
      },
    )
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error
    if (error instanceof TelegramApiError) {
      error.message = redactTelegramToken(error.message, token)
      throw error
    }
    const safe = redactTelegramToken(error instanceof Error ? error.message : String(error), token)
    throw new TelegramApiError(`Telegram ${method} failed: ${safe}`)
  }
}

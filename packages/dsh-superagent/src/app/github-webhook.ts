/** Signed GitHub delivery ingress, isolated Quick Tunnel lifecycle, and repository webhook registration. */
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { request } from 'node:https'
import { isIPv4, type AddressInfo } from 'node:net'
import type { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { executable, type GithubWebhookMode } from '../deployment.ts'
import { CliError, type Commands } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import type { GithubWebhookStatusView } from './api.ts'
import type { Store } from './store.ts'

export const GITHUB_WEBHOOK_PATH = '/orchestrator/webhooks/github'
const TUNNEL_PATH = '/webhooks/github'
const HEALTH_PATH = '/__webhook_health'
const BODY_LIMIT = 1024 * 1024
const REQUIRED_EVENTS = ['issues', 'issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'check_suite', 'check_run']
const EVENTS = [...REQUIRED_EVENTS, 'release']
const TRACKED_EVENTS = new Set(EVENTS)
const HookId = z.object({ id: z.number().int().positive() })
const Hook = HookId.extend({ config: z.object({ url: z.string().optional() }) })
const HookPages = z.array(z.array(Hook))

type RepoHook = GithubWebhookStatusView['repoHooks'][number]

/** Reports a webhook sync selection outside the configured repository list. */
export class GithubWebhookSelectionError extends Error {}
type TunnelChild = ChildProcessByStdio<null, null, Readable>
interface WebhookConfig { mode: GithubWebhookMode; url: string; repositories: string[] }
interface WebhookHost {
  store: Pick<Store, 'get' | 'set' | 'atomic'>
  commands: Pick<Commands, 'withSignal'>
  githubConfigured(): boolean
  wakeSource(id: 'github'): void
  lifetime: AbortSignal
  probe?: typeof probeHealth
}

function manualCallback(base: string): string | null {
  const url = URL.parse(base)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) return null
  const pathname = url.pathname.replace(/\/+$/, '')
  url.pathname = pathname.endsWith(GITHUB_WEBHOOK_PATH) ? pathname : pathname + GITHUB_WEBHOOK_PATH
  return url.href
}

function reply(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function probeHealth(host: string, signal: AbortSignal, attempt: number): Promise<boolean> {
  // Resolve only via DoH to avoid caching a transient NXDOMAIN on the host.
  const resolver = attempt % 2 === 0 ? 'https://cloudflare-dns.com/dns-query' : 'https://dns.google/resolve'
  const dns = await fetch(`${resolver}?name=${host}&type=A`, { headers: { accept: 'application/dns-json' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]) })
  if (!dns.ok) { await dns.body?.cancel(); return false }
  const { Answer } = await dns.json() as { Answer?: { type: number; data: string }[] }
  const ip = Answer?.find(answer => answer.type === 1 && isIPv4(answer.data))?.data
  if (!ip) return false
  const { promise, resolve } = Promise.withResolvers<boolean>()
  const req = request({ host: ip, path: HEALTH_PATH, servername: host, headers: { host },
    signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) }, res => {
    res.resume()
    resolve(res.statusCode === 200)
  })
  req.once('error', () => resolve(false))
  req.end()
  return promise
}

async function tunnelHostname(child: TunnelChild, signal: AbortSignal): Promise<string> {
  const ready = Promise.withResolvers<string>()
  let log = '', hostname: string | undefined, registered = false
  const read = (chunk: Buffer) => {
    log = (log + chunk.toString()).slice(-8192)
    hostname ??= /https:\/\/([a-z0-9-]+\.trycloudflare\.com)(?=[\s|]|$)/.exec(log)?.[1]
    registered ||= log.includes('Registered tunnel connection')
    if (hostname && registered) ready.resolve(hostname)
  }
  const wait = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  const abort = () => ready.reject(new Error('cloudflared did not register a tunnel URL'))
  wait.addEventListener('abort', abort, { once: true })
  child.stderr.on('data', read)
  if (wait.aborted) abort()
  try { return await ready.promise }
  finally {
    wait.removeEventListener('abort', abort)
    child.stderr.off('data', read)
    child.stderr.resume()
  }
}

/** Owns GitHub webhook configuration, delivery admission, and background tunnel registration for one runtime. */
export class GithubWebhookManager {
  private mode: GithubWebhookMode = 'off'
  private manualUrl = ''
  private repositories = new Map<string, string>()
  private phase: GithubWebhookStatusView['status'] = 'off'
  private callbackUrl: string | null = null
  private error?: string
  private readonly deliveries = new Set<string>()
  private lastDeliveryAt: string | null = null
  private lastEvent: string | null = null
  private deliveryCount = 0
  private readonly repoResults = new Map<string, RepoHook>()
  private configScope = new AbortController()
  private tunnelScope?: AbortController
  private tunnelAttempt?: AbortSignal
  private tunnelRun = Promise.resolve()
  private hookQueue: Promise<unknown> = Promise.resolve()

  constructor(private readonly host: WebhookHost) {}

  update({ mode, url, repositories }: WebhookConfig): void {
    if (this.host.lifetime.aborted) return
    const nextRepos = new Map(repositories.map(repo => [repo.toLowerCase(), repo]))
    if (mode === this.mode && url === this.manualUrl && nextRepos.size === this.repositories.size
      && [...nextRepos.keys()].every(repo => this.repositories.has(repo))) return
    const endpointChanged = mode !== this.mode || url !== this.manualUrl
    this.configScope.abort()
    this.configScope = new AbortController()
    if (endpointChanged) this.repoResults.clear()
    else for (const key of this.repoResults.keys()) if (!nextRepos.has(key)) this.repoResults.delete(key)
    this.repositories = nextRepos
    this.manualUrl = url
    const previous = this.mode
    this.mode = mode
    if (mode !== 'off') this.ensureSecret()
    if (mode !== 'cloudflare') {
      this.tunnelScope?.abort()
      this.tunnelScope = undefined
      this.tunnelAttempt = undefined
      this.callbackUrl = mode === 'manual' ? manualCallback(url) : null
      this.phase = mode === 'off' ? 'off' : this.callbackUrl ? 'ready' : 'error'
      this.error = this.phase === 'error' ? 'Set a valid HTTP(S) webhook URL.' : undefined
    } else if (previous !== 'cloudflare') {
      this.phase = 'starting'
      this.callbackUrl = null
      this.error = undefined
      this.tunnelScope = new AbortController()
      const signal = AbortSignal.any([this.tunnelScope.signal, this.host.lifetime])
      this.tunnelRun = this.tunnelRun.then(() => this.runTunnel(signal))
    } else if (this.ready()) {
      this.syncInBackground()
    }
  }

  ready(): boolean { return this.phase === 'ready' && !this.host.lifetime.aborted }

  private repoHook(key: string, repository: string, saved = this.host.store.get(KV.github.webhookHooks)): RepoHook {
    const result = this.repoResults.get(key)
    if (result) return result.repository === repository ? result : { ...result, repository }
    const hook = saved?.[key]
    if (hook?.syncedAt && hook.url === this.callbackUrl) {
      return { repository, status: 'synced', hookId: hook.hookId, syncedAt: hook.syncedAt }
    }
    return { repository, status: 'pending' }
  }

  /** True when the endpoint is ready and every watched repository is synced or verified for this URL. */
  covered(): boolean {
    if (!this.ready() || !this.callbackUrl || this.repositories.size === 0) return false
    const saved = this.host.store.get(KV.github.webhookHooks)
    for (const [key, repository] of this.repositories) {
      const { status } = this.repoHook(key, repository, saved)
      if (status !== 'synced' && status !== 'verified') return false
    }
    return true
  }

  status(): GithubWebhookStatusView {
    const saved = this.host.store.get(KV.github.webhookHooks)
    return {
      mode: this.mode, status: this.phase, callbackUrl: this.callbackUrl,
      cloudflaredAvailable: this.cloudflared() !== undefined,
      secretConfigured: Boolean(this.host.store.get(KV.github.webhookSecret)),
      lastDeliveryAt: this.lastDeliveryAt, lastEvent: this.lastEvent, deliveryCount: this.deliveryCount,
      events: [...EVENTS],
      ...(this.error ? { error: this.error } : {}),
      repoHooks: [...this.repositories].map(([key, repository]) => this.repoHook(key, repository, saved)),
    }
  }

  async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reject = (status: number, error: string) => {
      if (!req.complete) res.setHeader('connection', 'close')
      reply(res, status, { error })
    }
    const active = () => this.mode !== 'off' && !this.host.lifetime.aborted
    if (req.method !== 'POST' || !active()) return reject(404, 'Not found')
    const secret = this.host.store.get(KV.github.webhookSecret)
    if (!secret) return reject(503, 'Webhook secret is missing')
    if (Number(req.headers['content-length']) > BODY_LIMIT) return reject(413, 'Webhook body exceeds 1 MiB')
    const signature = req.headers['x-hub-signature-256']
    if (typeof signature !== 'string' || !/^sha256=[a-fA-F0-9]{64}$/.test(signature)) return reject(401, 'Invalid webhook signature')
    const hmac = createHmac('sha256', secret)
    const chunks: Buffer[] = []
    let size = 0
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        size += chunk.length
        if (size > BODY_LIMIT) return reject(413, 'Webhook body exceeds 1 MiB')
        chunks.push(chunk)
        hmac.update(chunk)
      }
    } catch { if (!res.destroyed) reject(400, 'Could not read webhook body'); return }
    if (!active()) return reject(404, 'Not found')
    if (!timingSafeEqual(hmac.digest(), Buffer.from(signature.slice(7), 'hex'))
      || secret !== this.host.store.get(KV.github.webhookSecret)) return reject(401, 'Invalid webhook signature')
    const delivery = req.headers['x-github-delivery']
    if (typeof delivery !== 'string' || !delivery || delivery.length > 128) return reject(400, 'Invalid GitHub delivery ID')
    if (this.deliveries.has(delivery)) return reply(res, 200, { ok: true, duplicate: true })
    let payload: { repository?: { full_name?: unknown }; hook_id?: unknown; hook?: { events?: unknown } } | null
    try { payload = JSON.parse(Buffer.concat(chunks, size).toString('utf8')) }
    catch { return reject(400, 'The request body is not JSON') }
    this.rememberDelivery(delivery)
    const event = req.headers['x-github-event']
    const repository = payload?.repository?.full_name
    const key = typeof repository === 'string' ? repository.toLowerCase() : undefined
    const canonical = key ? this.repositories.get(key) : undefined
    if (event === 'ping') {
      const now = new Date().toISOString()
      this.lastDeliveryAt = now
      this.lastEvent = 'ping'
      this.deliveryCount++
      if (key && canonical) {
        const hookId = typeof payload?.hook_id === 'number' && Number.isInteger(payload.hook_id) && payload.hook_id > 0 ? payload.hook_id : undefined
        const events = Array.isArray(payload?.hook?.events) ? payload.hook.events.filter((e): e is string => typeof e === 'string') : null
        const missing = events && !events.includes('*') ? REQUIRED_EVENTS.filter(e => !events.includes(e)) : []
        if (missing.length > 0) {
          const wasCovered = this.covered()
          this.repoResults.set(key, { repository: canonical, status: 'error', ...(hookId ? { hookId } : {}),
            error: `GitHub ping received, but missing events: ${missing.join(', ')}` })
          if (wasCovered) this.host.wakeSource('github')
        } else if (events !== null) {
          const current = this.repoHook(key, canonical)
          if (current.status !== 'synced') {
            const id = hookId ?? current.hookId
            this.repoResults.set(key, { repository: canonical, status: 'verified', ...(id !== undefined ? { hookId: id } : {}), syncedAt: now })
          }
        }
      }
      return reply(res, 200, { ok: true, event })
    }
    if (!key || !canonical) {
      return reply(res, 202, { ok: true, ignored: 'unwatched_repository' })
    }
    if (typeof event !== 'string' || !TRACKED_EVENTS.has(event)) return reply(res, 202, { ok: true, ignored: 'untracked_event' })
    const now = new Date().toISOString()
    const current = this.repoHook(key, canonical)
    if (current.status !== 'synced') {
      this.repoResults.set(key, { repository: canonical, status: 'verified',
        ...(current.hookId !== undefined ? { hookId: current.hookId } : {}), syncedAt: now })
    }
    this.lastDeliveryAt = now
    this.lastEvent = event
    this.deliveryCount++
    this.host.wakeSource('github')
    reply(res, 202, { ok: true, accepted: true })
  }

  syncRepos(repositories?: readonly string[]): Promise<GithubWebhookStatusView> {
    return this.enqueueHookWork(async () => {
      await this.sync(repositories)
      return this.status()
    })
  }

  rotateSecret(): Promise<{ secret: string; status: GithubWebhookStatusView }> {
    return this.enqueueHookWork(async () => {
      const { store } = this.host
      const secret = randomBytes(32).toString('hex')
      if (this.host.lifetime.aborted) throw new Error('Webhook manager has stopped')
      store.atomic(() => {
        store.set(KV.github.webhookSecret, secret)
        const hooks = store.get(KV.github.webhookHooks)
        if (hooks) {
          for (const hook of Object.values(hooks)) hook.syncedAt = ''
          store.set(KV.github.webhookHooks, hooks)
        }
      })
      this.repoResults.clear()
      await this.sync()
      if (!this.covered()) this.host.wakeSource('github')
      return { secret, status: this.status() }
    })
  }

  async stop(): Promise<void> {
    this.mode = 'off'
    this.phase = 'off'
    this.callbackUrl = null
    this.configScope.abort()
    this.tunnelScope?.abort()
    await Promise.allSettled([this.tunnelRun, this.hookQueue])
  }

  private rememberDelivery(id: string): void {
    this.deliveries.add(id)
    if (this.deliveries.size > 1000) this.deliveries.delete(this.deliveries.values().next().value!)
  }

  private ensureSecret(): string {
    const { store } = this.host
    const existing = store.get(KV.github.webhookSecret)
    if (existing) return existing
    const secret = randomBytes(32).toString('hex')
    store.set(KV.github.webhookSecret, secret)
    return secret
  }

  private cloudflared(): string | undefined {
    try { return executable(process.env.CLOUDFLARED_BIN || 'cloudflared', process.env.PATH ?? '') }
    catch { return undefined }
  }

  private enqueueHookWork<T>(work: () => Promise<T>): Promise<T> {
    const running = this.hookQueue.then(work)
    this.hookQueue = running.catch(() => {})
    return running
  }

  private syncInBackground(): void { void this.syncRepos().catch(() => {}) }

  private async sync(repositories?: readonly string[]): Promise<void> {
    let selected = this.repositories
    if (repositories !== undefined) {
      if (repositories.length === 0) throw new GithubWebhookSelectionError('Select at least one watched GitHub repository')
      selected = new Map()
      for (const requested of repositories) {
        const key = requested.toLowerCase()
        const repository = this.repositories.get(key)
        if (repository === undefined) throw new GithubWebhookSelectionError(`GitHub repository is not watched: ${requested}`)
        selected.set(key, repository)
      }
    }
    const url = this.callbackUrl
    if (!this.ready() || !url) return
    const signals = [this.host.lifetime, this.configScope.signal]
    if (this.tunnelAttempt) signals.push(this.tunnelAttempt)
    const signal = AbortSignal.any(signals)
    const secret = this.ensureSecret()
    const saved = this.host.store.get(KV.github.webhookHooks) ?? {}
    for (const [key, repository] of selected) {
      if (signal.aborted) return
      try {
        if (!this.host.githubConfigured()) throw new Error('GitHub is not configured')
        const cli = this.host.commands.withSignal(signal)
        const path = `repos/${repository}/hooks`
        const options = { active: true, events: EVENTS, config: { url, secret, content_type: 'json' } }
        const send = async (method: 'POST' | 'PATCH', id?: number) => {
          const endpoint = id === undefined ? path : `${path}/${id}`
          const body = method === 'POST' ? { name: 'web', ...options } : options
          return HookId.parse(await cli.gh(['api', '--method', method, endpoint, '--input', '-'], JSON.stringify(body))).id
        }
        let hookId: number | undefined
        if (saved[key]) {
          try { hookId = await send('PATCH', saved[key].hookId) }
          catch (error) { if (!(error instanceof CliError && error.code === 404)) throw error }
        }
        if (hookId === undefined) {
          signal.throwIfAborted()
          const pages = HookPages.parse(await cli.gh(['api', path, '--paginate', '--slurp']))
          const oldUrl = saved[key]?.url
          const existing = pages.flat().find(hook => hook.config.url === url || (oldUrl !== undefined && hook.config.url === oldUrl))
          hookId = existing ? await send('PATCH', existing.id) : await send('POST')
        }
        if (signal.aborted) return
        const syncedAt = new Date().toISOString()
        saved[key] = { hookId, url, syncedAt }
        this.host.store.set(KV.github.webhookHooks, saved)
        this.repoResults.set(key, { repository, status: 'synced', hookId, syncedAt })
      } catch (error) {
        if (signal.aborted) return
        const code = error instanceof CliError ? error.code : undefined
        const manual = code === 403 || code === 404
        if (manual && this.repoResults.get(key)?.status === 'verified') continue
        this.repoResults.set(key, { repository, status: manual ? 'manual_required' : 'error',
          error: manual ? `GitHub denied webhook management (HTTP ${code}). Configure this hook manually or grant repository webhook write access.`
            : `Could not sync this GitHub webhook${code ? ` (HTTP ${code})` : ''}.` })
      }
    }
  }

  private async runTunnel(signal: AbortSignal): Promise<void> {
    let retry = 1000
    while (!signal.aborted) {
      this.phase = 'starting'
      this.error = undefined
      const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
        if (req.method === 'GET' && req.url === HEALTH_PATH) { res.writeHead(200); res.end('ok'); return }
        if (req.method === 'POST' && req.url === TUNNEL_PATH) {
          void this.handleHttp(req, res).catch(() => { if (!res.headersSent) reply(res, 503, { error: 'Webhook unavailable' }) })
          return
        }
        res.writeHead(404); res.end()
      })
      let child: TunnelChild | undefined, exited: Promise<void> | undefined, readyAt = 0
      const attempt = new AbortController()
      const work = AbortSignal.any([signal, attempt.signal])
      try {
        const bin = this.cloudflared()
        if (!bin) throw new Error('cloudflared is unavailable')
        const listening = once(server, 'listening', { signal })
        server.listen({ port: 0, host: '127.0.0.1', signal })
        await listening
        const { port } = server.address() as AddressInfo
        child = spawn(bin, ['tunnel', '--url', `http://127.0.0.1:${port}`, '--protocol', process.env.CLOUDFLARED_PROTOCOL || 'http2', '--no-autoupdate'],
          { stdio: ['ignore', 'ignore', 'pipe'] })
        child.once('error', () => attempt.abort(new Error('cloudflared could not start')))
        child.once('exit', () => attempt.abort(new Error('cloudflared exited')))
        const closedChild = Promise.withResolvers<void>()
        child.once('close', closedChild.resolve)
        exited = closedChild.promise
        const hostname = await tunnelHostname(child, work)
        await delay(2500, undefined, { signal: work })
        const health = AbortSignal.any([work, AbortSignal.timeout(25_000)])
        try {
          for (let i = 0; ; i++) {
            health.throwIfAborted()
            if (await (this.host.probe ?? probeHealth)(hostname, health, i).catch(() => false)) break
            await delay(500, undefined, { signal: health })
          }
          health.throwIfAborted()
        } catch { throw new Error('cloudflared tunnel did not become healthy') }
        this.tunnelAttempt = work
        this.callbackUrl = `https://${hostname}${TUNNEL_PATH}`
        this.phase = 'ready'
        readyAt = Date.now()
        this.repoResults.clear()
        this.host.wakeSource('github')
        this.syncInBackground()
        await once(child, 'exit', { signal: work })
        throw new Error('cloudflared exited')
      } catch (error) {
        if (!signal.aborted) {
          this.tunnelAttempt = undefined
          this.callbackUrl = null
          this.phase = 'error'
          const cause: unknown = attempt.signal.reason ?? error
          this.error = cause instanceof Error ? cause.message : 'Could not start the webhook tunnel'
          this.repoResults.clear()
          this.host.wakeSource('github')
        }
      } finally {
        attempt.abort()
        const closed = Promise.withResolvers<void>()
        server.close(() => closed.resolve())
        server.closeAllConnections()
        if (child?.pid && child.exitCode === null && child.signalCode === null) {
          const proc = child
          const kill = setTimeout(() => { proc.kill('SIGKILL') }, 2000)
          proc.kill('SIGTERM')
          await exited
          clearTimeout(kill)
        }
        await closed.promise
      }
      if (readyAt && Date.now() - readyAt >= 30_000) retry = 1000
      await delay(retry, undefined, { signal, ref: false }).catch(() => {})
      retry = Math.min(retry * 2, 30_000)
    }
  }
}

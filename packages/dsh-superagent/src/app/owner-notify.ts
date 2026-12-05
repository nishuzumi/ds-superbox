import { z } from 'zod'
import { isActiveSpeculative, latestReport, liveTicket, ticketStage, type Ticket } from '../core/index.ts'
import { CREDENTIAL_REF_PATTERN, type CredentialStore } from '../infra/credentials.ts'
import { record } from '../kv.ts'
import type { Health } from '../sources/host.ts'
import type { Store } from './store.ts'
import { redactWatchdogText } from './watchdog.ts'

const httpUrl = z.string().trim().refine(value => {
  if (!value) return true
  if (!/^https?:\/\//i.test(value)) return false
  const url = URL.parse(value)
  return !!url && url.href.startsWith(`${url.origin}/`)
}, 'Expected an HTTP(S) URL without embedded credentials')
const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
const barkRef = 'BARK_DEVICE_KEY'
const webhookRef = 'OWNER_WEBHOOK_TOKEN'
const credentialRef = (fallback: string) => z.string().regex(CREDENTIAL_REF_PATTERN)
  .refine(ref => ref === fallback || ref.startsWith(`OWNER_NOTIFY_${fallback === barkRef ? 'BARK' : 'WEBHOOK'}_`),
    'Expected a credential reference reserved for this notification target')
const secret = z.string().trim().min(1).refine(value => !/[\p{Cc}]/u.test(value), 'Invalid credential')
const configSchema = z.object({
  enabled: z.boolean().default(false),
  bark: z.object({ enabled: z.boolean().default(true), serverUrl: httpUrl.default('https://api.day.app'), keyRef: credentialRef(barkRef).default(barkRef) }).prefault({}),
  webhook: z.object({ enabled: z.boolean().default(false), url: httpUrl.default(''), tokenRef: credentialRef(webhookRef).default(webhookRef) }).prefault({}),
  panelUrl: httpUrl.default(''),
  quietHours: z.object({ enabled: z.boolean().default(false), start: clock.default('23:00'), end: clock.default('08:00') }).prefault({}),
})
export const ownerNotifyUpdateSchema = configSchema.extend({
  barkDeviceKey: secret.optional(), clearBarkKey: z.boolean().optional(),
  webhookToken: secret.optional(), clearWebhookToken: z.boolean().optional(),
}).refine(input => !(input.barkDeviceKey && input.clearBarkKey) && !(input.webhookToken && input.clearWebhookToken),
  'Set or clear each credential in one request')
export const ownerNotifyTestSchema = z.object({
  target: z.enum(['bark', 'webhook']), serverUrl: httpUrl.optional(), barkDeviceKey: secret.optional(), clearBarkKey: z.boolean().optional(),
  url: httpUrl.optional(), webhookToken: secret.optional(), clearWebhookToken: z.boolean().optional(), panelUrl: httpUrl.optional(),
})
export type OwnerNotifyConfig = z.output<typeof configSchema>
export type OwnerNotifyUpdate = z.input<typeof ownerNotifyUpdateSchema>
export type OwnerNotifyTest = z.input<typeof ownerNotifyTestSchema>
export type OwnerNotifyResult = { ok: boolean; status?: number; durationMs: number; error?: string }
export type OwnerNotifyView = OwnerNotifyConfig & {
  bark: { keyConfigured: boolean; keyMasked?: string; keyWritable: boolean }
  webhook: { tokenConfigured: boolean; tokenMasked?: string; tokenWritable: boolean }
}
/** HTTP error raised when a notification credential cannot be updated. */
export class OwnerNotifyError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}
const isCredentialWritable = (status: { writable: boolean; source?: string }) =>
  status.writable && (status.source === undefined || status.source === 'file')

type Notification = { event: string; title: string; body: string; url?: string }
type NotifyState = { recent: number[]; sent: Record<string, number> }
const CONFIG = record<OwnerNotifyConfig>('owner-notify:config')
const STATE = record<NotifyState>('owner-notify:state')
const HOUR = 60 * 60 * 1000
const titles = { blocked: '工单受阻', failed: '工单失败', answer: '工单待回复' }
const mask = (value: string) => `••••${value.length > 4 ? value.slice(-4) : ''}`
export type OwnerNotifyTicketAction = keyof typeof titles
const clean = (text: string) => Array.from(redactWatchdogText(text.replace(/[\p{Cc}\p{Cf}]/gu, ' ')).trim()).slice(0, 240).join('')

export function ownerNotifyTicketAction(ticket: Ticket | undefined): OwnerNotifyTicketAction | undefined {
  if (!ticket || ticket.deleted || !liveTicket(ticket) || isActiveSpeculative(ticket)) return
  const stage = ticketStage(ticket)
  if (stage.stage === 'person' && Object.hasOwn(titles, stage.action)) return stage.action as OwnerNotifyTicketAction
}

/** Stores owner-only notification settings and gates best-effort delivery of actionable events. */
export class OwnerNotify {
  private writes: Promise<unknown> = Promise.resolve()

  constructor(private readonly store: Store, private readonly credentials: CredentialStore) {}

  private config(): OwnerNotifyConfig { return this.store.get(CONFIG) ?? configSchema.parse({}) }

  async get(): Promise<OwnerNotifyView> {
    await this.writes
    return this.view(this.config())
  }

  private async view(config: OwnerNotifyConfig): Promise<OwnerNotifyView> {
    try {
      const [key, keyStatus, token, tokenStatus] = await Promise.all([
        this.credentials.resolve(config.bark.keyRef),
        this.credentials.describe(config.bark.keyRef),
        this.credentials.resolve(config.webhook.tokenRef),
        this.credentials.describe(config.webhook.tokenRef),
      ])
      return { ...config,
        bark: { ...config.bark, keyConfigured: !!key, keyWritable: isCredentialWritable(keyStatus), ...key ? { keyMasked: mask(key) } : {} },
        webhook: { ...config.webhook, tokenConfigured: !!token, tokenWritable: isCredentialWritable(tokenStatus), ...token ? { tokenMasked: mask(token) } : {} } }
    } catch { throw new Error('Notification credentials are unavailable') }
  }

  put(raw: z.output<typeof ownerNotifyUpdateSchema>): Promise<OwnerNotifyView> {
    const { barkDeviceKey, clearBarkKey, webhookToken, clearWebhookToken, ...config } = raw
    const write = this.writes.then(async () => {
      const undo: (() => Promise<void>)[] = []
      try {
        for (const [ref, value, clear] of [
          [config.bark.keyRef, barkDeviceKey, clearBarkKey], [config.webhook.tokenRef, webhookToken, clearWebhookToken],
        ] as const) {
          if (!value && !clear) continue
          const status = await this.credentials.describe(ref)
          if (!isCredentialWritable(status)) throw new OwnerNotifyError(409, 'Credential is read-only')
          const old = status.configured && status.source === 'file' ? await this.credentials.resolve(ref) : undefined
          if (clear && !old) continue
          undo.push(() => old ? this.credentials.set(ref, old) : this.credentials.unset(ref))
          if (value) await this.credentials.set(ref, value)
          else await this.credentials.unset(ref)
        }
        const view = await this.view(config)
        this.store.set(CONFIG, config)
        return view
      } catch (error) {
        for (const restore of undo.reverse()) await restore().catch(() => {})
        if (error instanceof OwnerNotifyError) throw error
        throw new Error('Could not save notification settings or credentials')
      }
    })
    this.writes = write.catch(() => {})
    return write
  }

  async test(input: OwnerNotifyTest): Promise<OwnerNotifyResult> {
    await this.writes
    const config = this.config()
    const url = input.panelUrl ?? config.panelUrl
    return this.send(input.target, config, { event: 'test', title: 'SuperAgent 通知测试', body: '通知通道已连通', ...url ? { url } : {} }, Date.now(), input)
  }

  ticket(ticket: Ticket, previous: OwnerNotifyTicketAction | undefined): void {
    const action = ownerNotifyTicketAction(ticket)
    if (!action || action === previous) return
    const report = latestReport(ticket)
    const scope = `ticket:${ticket.id}:${action}`
    this.background(() => this.deliver(`${scope}:${report?.at || ticket.updatedAt}`, (config) => ({
      event: `ticket.${action}`, title: `${titles[action]}：${clean(ticket.title)}`,
      body: clean(ticket.attention?.question || report?.summary || ''),
      ...config.panelUrl ? { url: config.panelUrl } : {},
    }), scope))
  }

  health(name: string, item: Health, previous?: Health): void {
    if (name === 'evals' || name.startsWith('sync:')) return
    const key = `problem:${name}`
    if (item.state === previous?.state) return
    if (item.state === 'ready') {
      this.background(() => {
        const state = this.store.get(STATE)
        if (!state || !Object.hasOwn(state.sent, key)) return
        delete state.sent[key]
        this.store.set(STATE, state)
      })
    } else if (item.state === 'error') {
      this.background(() => this.deliver(key, (config) => ({
        event: 'problem', title: `系统故障：${clean(name)}`, body: clean(item.detail),
        ...config.panelUrl ? { url: config.panelUrl } : {},
      })))
    }
  }

  private background(run: () => void | Promise<void>): void {
    void Promise.resolve().then(run).catch(() => {})
  }

  private async deliver(key: string, message: (config: OwnerNotifyConfig) => Notification, scope = key): Promise<void> {
    const config = this.config()
    const targets = (['bark', 'webhook'] as const).filter(target => config[target].enabled &&
      (target === 'bark' ? config.bark.serverUrl : config.webhook.url))
    if (!config.enabled || !targets.length) return
    const now = Date.now()
    const date = new Date(now)
    const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    const { enabled, start, end } = config.quietHours
    if (enabled && (start <= end ? time >= start && time < end : time >= start || time < end)) return
    const notification = message(config)
    // Reserve before the first await so concurrent events share the same limits.
    const state = this.store.get(STATE) ?? { recent: [], sent: {} }
    const recent = state.recent.filter(at => at > now - HOUR)
    if (recent.length >= 3 || [key, scope].some(id => (state.sent[id] ?? -Infinity) > now - 6 * HOUR)) return
    const sent = Object.fromEntries(Object.entries(state.sent).filter(([, at]) => at > now - 6 * HOUR))
    this.store.set(STATE, { recent: [...recent, now], sent: { ...sent, [key]: now, [scope]: now } })
    await Promise.all(targets.map(target => this.send(target, config, notification, now)))
  }

  private async send(target: OwnerNotifyTest['target'], config: OwnerNotifyConfig, notification: Notification, at: number,
    override?: OwnerNotifyTest): Promise<OwnerNotifyResult> {
    const started = Date.now()
    const result = (ok: boolean, extra?: Omit<OwnerNotifyResult, 'ok' | 'durationMs'>): OwnerNotifyResult =>
      ({ ok, durationMs: Date.now() - started, ...extra })
    try {
      const savedEndpoint = target === 'bark' ? config.bark.serverUrl : config.webhook.url
      const rawOverride = target === 'bark' ? override?.serverUrl : override?.url
      const endpoint = rawOverride ?? savedEndpoint
      if (!endpoint) return result(false, { error: 'Notification URL is missing' })
      // Never send a stored write-only credential to an unsaved override destination.
      const sameEndpoint = !rawOverride || (!!savedEndpoint && URL.parse(rawOverride)?.href === URL.parse(savedEndpoint)?.href)
      const canUseStoredSecret = !override || (!!savedEndpoint && sameEndpoint)
      const url = new URL(endpoint)
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      const { event, ...content } = notification
      let body: object
      if (target === 'bark') {
        const key = override?.barkDeviceKey ?? (!override?.clearBarkKey && canUseStoredSecret ? await this.credentials.resolve(config.bark.keyRef) : undefined)
        if (!key) return result(false, { error: !canUseStoredSecret ? 'Provide the Bark device key to test a new server URL' : 'Bark device key is missing' })
        url.pathname = `${url.pathname.replace(/\/+$/, '')}/push`
        url.search = ''
        url.hash = ''
        body = { device_key: key, ...content, group: 'superagent' }
      } else {
        const token = override?.webhookToken ?? (!override?.clearWebhookToken && canUseStoredSecret ? await this.credentials.resolve(config.webhook.tokenRef) : undefined)
        if (token) headers.Authorization = `Bearer ${token}`
        body = { event, ...content, at: new Date(at).toISOString() }
      }
      const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(8000) })
      void response.body?.cancel().catch(() => {})
      return result(response.ok, { status: response.status, ...response.ok ? {} : { error: 'Notification endpoint rejected the request' } })
    } catch (error) {
      return result(false, { error: error instanceof Error && error.name === 'TimeoutError' ? 'Notification timed out' : 'Notification request failed' })
    }
  }
}

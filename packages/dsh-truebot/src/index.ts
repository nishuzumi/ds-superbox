/**
 * dsh-truebot (v0.2.1): truebot's boxes (VMs), network rules, write-only secrets, ports/egress, and interactive PTY
 * terminals managed from DSH.
 *   - the `truebot` service: truebot's API with this plugin's scoped key (`keyFile`, scope boxes: boxes, start/stop,
 *     delete, grants, logs, ports; NEVER secrets, rules, exec or files). Used by `truebot_*` agent tools and vm-host.ts;
 *   - Web console routes (`/truebot/api/*` and `/truebot/ws`): this DSH's owner only, same-origin, using `panelKeyFile`
 *     (scope admin, falling back to `keyFile` when unset), while strictly enforcing `protect` in memory before truebot.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Duplex } from 'node:stream'
import { Service, type Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'

export const name = 'dsh-truebot'
export const inject = ['tools', 'webServer']
export interface TruebotConfig {
  url: string
  keyFile: string
  panelKeyFile?: string
  grants: string[]
  protect: string[]
}
export const Config: s<TruebotConfig> = s.object({
  url: s.string().default('http://127.0.0.1:3200').description("truebot's API."),
  keyFile: s.string().required().description("A file holding this plugin's truebot key (scope boxes), readable only by this DSH. Used by agent tools and vm-host."),
  panelKeyFile: s.string().description("Optional file holding an admin-scoped truebot key used exclusively by the owner-only Web console (/truebot/api and /truebot/ws)."),
  grants: s.array(s.string()).default(['models', 'control', 'github-push']).description('The grants an agent tool (or unprivileged panel) may give here.'),
  protect: s.array(s.string()).default([]).description('Boxes listed only: never started, stopped, changed, accessed via terminal/files, or deleted from here.'),
}) as never

/** A refused truebot request, with its HTTP status. */
export class TruebotError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

const BOX = /^[a-z0-9][a-z0-9-]{1,30}$/
const AGENT_BOX = /^[a-z][a-z0-9-]{1,30}$/
const RULE_NAME = /^[a-z0-9][a-z0-9-]{0,30}$/
const SECRET_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/
const TEMPLATE_REF = /^[a-z0-9][a-z0-9._:-]{0,120}$/
const RULE_TYPES = ['groups', 'domains', 'routes', 'destinations'] as const
const PREVIEW_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const VNC_DEFAULT_PORT = 5900
const boxName = z.string().regex(AGENT_BOX, 'a box name: a lower-case letter, then lower-case letters, digits or -')
const panelBoxName = z.string().regex(BOX, 'a box name: lower-case letters, digits or -')

const repoSlug = z.string().max(120).regex(/^(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/)
const reservedEnvKeys = new Set('PATH HOME USER SHELL TERM HTTP_PROXY HTTPS_PROXY NO_PROXY SSL_CERT_FILE REQUESTS_CA_BUNDLE NODE_EXTRA_CA_CERTS GIT_SSL_CAINFO DSH_PERMISSION_MODE NODE_PATH LLM_KEY GH_TOKEN GITHUB_TOKEN GH_PROMPT_DISABLED'.split(' '))
const repoEnvKey = z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/).refine(key => !reservedEnvKeys.has(key), 'reserved environment variable')
const repoEnvUpdate = z.strictObject({
  value: z.string().max(8192).refine(value => !value.includes('\0'), 'must not contain NUL').optional(),
  sensitive: z.boolean().optional(),
  note: z.string().max(160).optional(),
})
const upstreamId = z.string().regex(RULE_NAME)
const gatewayKeyId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
const modelName = z.string().min(1).max(200)
const modelNames = z.array(modelName).max(200)
const upstreamUpdate = z.strictObject({
  label: z.string().trim().min(1).max(120).optional(),
  upstream: z.url({ protocol: /^https?$/ }).max(2048).optional(),
  pathPrefix: z.string().max(256).regex(/^(?:\/[^?#\s\\]*)?$/).optional(),
  header: z.string().max(80).regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/).optional(),
  prefix: z.string().max(120).regex(/^[^\x00-\x1f\x7f]*$/).optional(),
  secret: z.string().regex(SECRET_NAME).optional(),
  apiKey: z.string().min(1).max(8192).optional(),
  models: modelNames.optional(),
  defaultModel: modelName.nullable().optional(),
  enabled: z.boolean().optional(),
})
const gatewayKeyFields = {
  name: z.string().trim().min(1).max(120),
  upstreamId,
  allowedModels: modelNames.optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
}
const gatewayKeyCreate = z.strictObject({
  ...gatewayKeyFields,
  repo: repoSlug,
  injectToRepoEnv: z.strictObject({ baseUrlKey: repoEnvKey.optional(), apiKeyKey: repoEnvKey.optional() }).optional(),
})
const gatewayKeyUpdate = z.strictObject({ ...gatewayKeyFields, enabled: z.boolean() }).partial()

type DshCatalog = {
  default?: { provider: string; model: string }
  groups: Array<{ id: string; name: string; models: Array<{ id: string }> }>
}
type GatewayUpstream = {
  id: string; source: 'synced' | 'custom'; upstream: string; label: string; models: string[]; defaultModel?: string | null
}

// Keep this ID stable across upgrades and aligned with SuperAgent's modelRouteName.
function modelRouteName(providerId: string): string {
  const route = `model-${providerId.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`
  return route.length <= 31 ? route : `${route.slice(0, 23)}-${createHash('sha256').update(providerId).digest('hex').slice(0, 7)}`
}

function repoEnvPath(owner: string, repo: string, key: string): string {
  repoSlug.parse(`${owner}/${repo}`)
  return `/v1/repo-envs/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${repoEnvKey.parse(key)}`
}

function queryPath(path: string, query: URLSearchParams, keys: readonly string[]): string {
  const selected = new URLSearchParams()
  for (const key of keys) {
    const value = query.get(key)
    if (value === null) continue
    selected.set(key, key === 'repo' ? repoSlug.parse(value) : value)
  }
  return selected.size ? `${path}?${selected}` : path
}

export interface BoxView {
  name: string
  protected: boolean
  blocked?: string
  state: string
  image: string
  docker?: boolean
  repo?: string | null
  allow: string[]
  grants?: { name: string; expiresAt?: string }[]
  local?: { domains: any[]; destinations: any[] }
  deny?: string[]
  ip?: string | null
  network?: string
  cpus?: number | null
  pids?: number | null
  memoryMB: number | null
  mounts?: { src: string; dst: string; readonly: boolean }[]
  autostart?: boolean
  exitCode?: number | null
  startedAt: string | null
  ports: { container: number; host: number }[]
}

function cleanContainerPath(raw: string): { normalized: string; encoded: string } {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed.startsWith('/')) throw new TruebotError(400, 'file path must start with /')
  const parts = trimmed.split('/').filter(Boolean)
  if (parts.some(seg => seg === '.' || seg === '..' || seg.includes('\0'))) {
    throw new TruebotError(400, 'file path must not contain . or .. segments')
  }
  return {
    normalized: '/' + parts.join('/'),
    encoded: parts.map(encodeURIComponent).join('/'),
  }
}

/** truebot's API: scoped key for agent tools & vm-host, optional panelKeyFile for the owner-only Web console. */
export class Truebot extends Service {
  constructor(ctx: Context, private readonly config: TruebotConfig) { super(ctx, 'truebot') }
  get grants(): readonly string[] { return this.config.grants }
  get hasPanelKey(): boolean { return Boolean(this.config.panelKeyFile) }
  isProtected(name: string): boolean { return this.config.protect.includes(name) }

  private readScopedKey(): string { return readFileSync(this.config.keyFile, 'utf8').trim() }
  readPanelKey(): string { return readFileSync(this.config.panelKeyFile || this.config.keyFile, 'utf8').trim() }

  /** The box a non-GET path or create body would touch, if any. */
  private targetBox(path: string, body?: unknown): string | undefined {
    let clean: string
    try { clean = new URL(path, this.config.url).pathname } catch { clean = path.split('?')[0]! }
    const match = /^\/v1\/boxes\/([^/]+)/.exec(clean)
    if (match) { try { return decodeURIComponent(match[1]!) } catch { return match[1]! } }
    if ((clean === '/v1/boxes' || clean === '/v1/boxes/') && body && typeof body === 'object' && typeof (body as { name?: unknown }).name === 'string') {
      return (body as { name: string }).name
    }
    return undefined
  }

  /** Refuses any change or inside-box access to a protected box. */
  private changeable(name: string, schema: z.ZodString = boxName): string {
    const box = schema.parse(name)
    if (this.isProtected(box)) throw new TruebotError(403, `${box} is protected here: listed only, never changed`)
    return box
  }

  private async fetchJson(panel: boolean, method: string, path: string, body: unknown, timeoutMs: number) {
    if (method.toUpperCase() !== 'GET') {
      const box = this.targetBox(path, body)
      if (box && this.isProtected(box)) return { status: 403, body: { error: `${box} is protected here: listed only, never changed` } }
    }
    const key = panel ? this.readPanelKey() : this.readScopedKey()
    const res = await fetch(new URL(path, this.config.url), {
      method,
      signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    let value: unknown
    try { value = text ? JSON.parse(text) : {} } catch { value = { error: text.slice(0, 300) } }
    return { status: res.status, body: value }
  }

  /** Agent/service request using the scoped key. */
  request(method: string, path: string, body?: unknown, timeoutMs = 60_000): Promise<{ status: number; body: any }> {
    return this.fetchJson(false, method, path, body, timeoutMs)
  }

  /** Owner Web console JSON request using `panelKeyFile` (or `keyFile` when unset). Protected boxes are still strictly refused. */
  private async panelCall(method: string, path: string, body?: unknown, timeoutMs = 60_000): Promise<any> {
    const { status, body: value } = await this.fetchJson(true, method, path, body, timeoutMs)
    if (status < 200 || status >= 300) {
      if (status === 401) {
        throw new TruebotError(401, 'Truebot 控制面鉴权失败（401）：dsh-truebot 的 keyFile/panelKeyFile 与当前 sa-control Token 不匹配，请核对是否指向同一 Truebot 数据目录')
      }
      const error = value && typeof value === 'object' && 'error' in value ? value.error : undefined
      throw new TruebotError(status, String(error ?? `truebot ${method} ${path}: ${status}`).slice(0, 300))
    }
    return value
  }

  private async call(method: string, path: string, body?: unknown): Promise<any> {
    const r = await this.request(method, path, body)
    if (r.status < 200 || r.status >= 300) throw new TruebotError(r.status, `truebot ${method} ${path}: ${r.status} ${String(r.body?.error ?? '').slice(0, 300)}`)
    return r.body
  }

  /** Why dsh-superagent says this box's VM may not be deleted yet, or undefined. */
  blocker(name: string): string | undefined {
    const orchestrator = (typeof this.ctx.get === 'function' ? this.ctx.get('orchestrator') : undefined) as { vmDeleteBlocker?(box: string): string | undefined } | undefined
    return orchestrator?.vmDeleteBlocker?.(name)
  }

  templateBlocker(ref: string): string | undefined {
    const orchestrator = (typeof this.ctx.get === 'function' ? this.ctx.get('orchestrator') : undefined) as { templateDeleteBlocker?(image: string): string | undefined } | undefined
    return orchestrator?.templateDeleteBlocker?.(ref)
  }

  private view(box: any, ports: Map<string, { container: number; host: number }[]>): BoxView {
    const name = String(box.name)
    const blocked = this.blocker(name)
    const published = ports.get(name) ?? (Array.isArray(box.ports) ? box.ports : [])
    return {
      name,
      protected: this.config.protect.includes(name),
      ...(blocked ? { blocked } : {}),
      state: String(box.state ?? 'unknown'),
      image: String(box.image ?? ''),
      ...(typeof box.docker === 'boolean' ? { docker: box.docker } : {}),
      ...(typeof box.repo === 'string' || box.repo === null ? { repo: box.repo } : {}),
      allow: Array.isArray(box.allow) ? box.allow.map(String) : [],
      grants: Array.isArray(box.grants) ? box.grants : undefined,
      local: box.local ?? { domains: [], destinations: [] },
      deny: Array.isArray(box.deny) ? box.deny.map(String) : [],
      ip: box.ip ?? null,
      network: box.network ? String(box.network) : undefined,
      cpus: box.resources?.cpus ?? null,
      pids: box.resources?.pids ?? null,
      memoryMB: box.resources?.memoryMB ?? null,
      mounts: Array.isArray(box.mounts) ? box.mounts : [],
      autostart: typeof box.autostart === 'boolean' ? box.autostart : undefined,
      exitCode: typeof box.exitCode === 'number' ? box.exitCode : null,
      startedAt: box.startedAt ?? null,
      ports: published,
    }
  }

  private async portsByBox(usePanel = false): Promise<Map<string, { container: number; host: number }[]>> {
    const fetchPorts = usePanel ? this.panelCall('GET', '/v1/ports') : this.call('GET', '/v1/ports')
    const claims = ((await fetchPorts.catch(() => ({ claims: [] })))?.claims ?? []) as { box: string; ports: { container: number; host: number }[] }[]
    return new Map(claims.map(claim => [claim.box, claim.ports ?? []]))
  }

  private redactLogs(raw: unknown): string {
    return String(raw ?? '').replace(/([?&]token=)[A-Za-z0-9._-]+/g, '$1<hidden>')
  }

  /** Refreshes the orchestrator's VM list after a box mutation. */
  private invalidateBoxesCache(): void {
    const orchestrator = (typeof this.ctx.get === 'function' ? this.ctx.get('orchestrator') : undefined) as { vmHost?: { invalidateList?(): void } } | undefined
    orchestrator?.vmHost?.invalidateList?.()
  }

  // ---- Agent-scoped methods (always use keyFile) ----
  async list(): Promise<BoxView[]> {
    const [boxes, ports] = await Promise.all([this.call('GET', '/v1/boxes'), this.portsByBox(false)])
    return ((Array.isArray(boxes) ? boxes : boxes?.boxes ?? []) as any[]).map(box => this.view(box, ports)).sort((a, b) => a.name.localeCompare(b.name))
  }
  async status(name: string): Promise<BoxView> {
    const [box, ports] = await Promise.all([this.call('GET', `/v1/boxes/${boxName.parse(name)}`), this.portsByBox(false)])
    return this.view(box, ports)
  }
  async logs(name: string, tail = 100): Promise<string> {
    const r = await this.call('GET', `/v1/boxes/${boxName.parse(name)}/logs?tail=${Math.max(1, Math.min(2000, Math.round(tail)))}`)
    return this.redactLogs(r?.logs)
  }
  async start(name: string): Promise<BoxView> {
    const box = this.changeable(name)
    await this.call('POST', `/v1/boxes/${box}/start`)
    this.invalidateBoxesCache()
    return this.status(box)
  }
  async stop(name: string): Promise<BoxView> {
    const box = this.changeable(name)
    await this.call('POST', `/v1/boxes/${box}/stop`)
    this.invalidateBoxesCache()
    return this.status(box)
  }
  async remove(name: string): Promise<{ name: string; deleted: true }> {
    const box = this.changeable(name)
    const blocked = this.blocker(box)
    if (blocked) throw new TruebotError(409, blocked)
    await this.call('DELETE', `/v1/boxes/${box}`)
    this.invalidateBoxesCache()
    return { name, deleted: true }
  }
  async setAllow(name: string, allow: string[]): Promise<BoxView> {
    const bad = allow.filter(grant => !this.config.grants.includes(grant))
    if (bad.length) throw new TruebotError(400, `not grantable here: ${bad.join(', ')}`)
    const box = this.changeable(name)
    await this.call('PUT', `/v1/boxes/${box}/allow`, { allow })
    this.invalidateBoxesCache()
    return this.status(box)
  }
  async setAutostart(name: string, autostart: boolean): Promise<BoxView> {
    const box = this.changeable(name)
    const updated = await this.call('PUT', `/v1/boxes/${encodeURIComponent(box)}/autostart`, { autostart: Boolean(autostart) })
    this.invalidateBoxesCache()
    const current = await this.status(box)
    return typeof current.autostart === 'boolean'
      ? current
      : { ...current, autostart: typeof updated?.autostart === 'boolean' ? updated.autostart : Boolean(autostart) }
  }
  async create(spec: { name: string; image: string; allow: string[]; autostart?: boolean }): Promise<BoxView> {
    const bad = spec.allow.filter(grant => !this.config.grants.includes(grant))
    if (bad.length) throw new TruebotError(400, `not grantable here: ${bad.join(', ')}`)
    const box = this.changeable(spec.name)
    await this.call('POST', '/v1/boxes', {
      name: box,
      image: spec.image,
      network: 'allowlist',
      allow: spec.allow,
      autostart: spec.autostart ?? true,
    })
    this.invalidateBoxesCache()
    return this.status(box)
  }

  // ---- Owner Web console methods (use panelKeyFile when configured, always enforce protect) ----
  async panelList(): Promise<BoxView[]> {
    const [boxes, ports] = await Promise.all([this.panelCall('GET', '/v1/boxes'), this.portsByBox(true)])
    return ((Array.isArray(boxes) ? boxes : boxes?.boxes ?? []) as any[]).map(box => this.view(box, ports)).sort((a, b) => a.name.localeCompare(b.name))
  }
  async panelStatus(name: string): Promise<BoxView> {
    const boxId = panelBoxName.parse(name)
    const [box, ports] = await Promise.all([this.panelCall('GET', `/v1/boxes/${boxId}`), this.portsByBox(true)])
    return this.view(box, ports)
  }
  async panelLogs(name: string, tail = 200): Promise<string> {
    const boxId = panelBoxName.parse(name)
    const r = await this.panelCall('GET', `/v1/boxes/${boxId}/logs?tail=${Math.max(1, Math.min(2000, Math.round(tail)))}`)
    return this.redactLogs(r?.logs)
  }
  async panelStart(name: string): Promise<BoxView> {
    const box = this.changeable(name, panelBoxName)
    await this.panelCall('POST', `/v1/boxes/${box}/start`)
    this.invalidateBoxesCache()
    return this.panelStatus(box)
  }
  async panelStop(name: string): Promise<BoxView> {
    const box = this.changeable(name, panelBoxName)
    await this.panelCall('POST', `/v1/boxes/${box}/stop`)
    this.invalidateBoxesCache()
    return this.panelStatus(box)
  }
  async panelRemove(name: string): Promise<{ name: string; deleted: true }> {
    const box = this.changeable(name, panelBoxName)
    const blocked = this.blocker(box)
    if (blocked) throw new TruebotError(409, blocked)
    await this.panelCall('DELETE', `/v1/boxes/${box}`)
    this.invalidateBoxesCache()
    return { name: box, deleted: true }
  }
  async panelCreate(raw: unknown): Promise<BoxView> {
    const parsed = z.object({
      name: panelBoxName,
      image: z.string().min(1).max(120),
      network: z.enum(['none', 'allowlist']).default('allowlist'),
      allow: z.array(z.string().regex(RULE_NAME)).max(32).default([]),
      memoryMB: z.number().int().min(64).max(65536).optional(),
      cpus: z.number().min(0.1).max(64).optional(),
      pids: z.number().int().min(16).max(65536).optional(),
      autostart: z.boolean().default(true),
    }).strict().parse(raw)
    const box = this.changeable(parsed.name, panelBoxName)
    if (!this.hasPanelKey) {
      const bad = parsed.allow.filter(grant => !this.config.grants.includes(grant))
      if (bad.length) throw new TruebotError(400, `not grantable here: ${bad.join(', ')}`)
    }
    await this.panelCall('POST', '/v1/boxes', { ...parsed, name: box })
    this.invalidateBoxesCache()
    return this.panelStatus(box)
  }
  async panelSetAllow(name: string, allow: string[]): Promise<BoxView> {
    const box = this.changeable(name, panelBoxName)
    if (!this.hasPanelKey) {
      const bad = allow.filter(grant => !this.config.grants.includes(grant))
      if (bad.length) throw new TruebotError(400, `not grantable here: ${bad.join(', ')}`)
    } else {
      for (const item of allow) if (!RULE_NAME.test(item)) throw new TruebotError(400, `bad rule name: ${item}`)
    }
    await this.panelCall('PUT', `/v1/boxes/${box}/allow`, { allow })
    this.invalidateBoxesCache()
    return this.panelStatus(box)
  }
  async panelSetAutostart(name: string, autostart: boolean): Promise<BoxView> {
    const box = this.changeable(name, panelBoxName)
    const updated = await this.panelCall('PUT', `/v1/boxes/${encodeURIComponent(box)}/autostart`, { autostart: Boolean(autostart) })
    this.invalidateBoxesCache()
    const current = await this.panelStatus(box)
    return typeof current.autostart === 'boolean'
      ? current
      : { ...current, autostart: typeof updated?.autostart === 'boolean' ? updated.autostart : Boolean(autostart) }
  }
  async panelSetOverride(name: string, body: unknown): Promise<BoxView> {
    const box = this.changeable(name, panelBoxName)
    await this.panelCall('PUT', `/v1/boxes/${box}/override`, body)
    this.invalidateBoxesCache()
    return this.panelStatus(box)
  }
  async panelReadFiles(name: string, rawPath: string, listFlag: boolean): Promise<unknown> {
    const box = this.changeable(name, panelBoxName)
    const { normalized } = cleanContainerPath(rawPath || '/')
    const key = this.readPanelKey()
    const target = new URL(`/v1/boxes/${box}/files?path=${encodeURIComponent(normalized)}${listFlag ? '&list=1' : ''}`, this.config.url)
    const res = await fetch(target, {
      method: 'GET',
      signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${key}` },
    })
    if (res.status < 200 || res.status >= 300) {
      const text = await res.text()
      let msg = text
      try { msg = JSON.parse(text)?.error ?? text } catch { /* plain text */ }
      throw new TruebotError(res.status, String(msg).slice(0, 300))
    }
    if (listFlag) return await res.json()
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.byteLength > 2 * 1024 * 1024) throw new TruebotError(413, 'file exceeds 2 MB preview limit')
    return { path: normalized, size: buf.byteLength, content: buf.toString('utf8') }
  }
  async panelWriteFile(name: string, body: unknown): Promise<unknown> {
    const box = this.changeable(name, panelBoxName)
    const parsed = z.object({ path: z.string().min(1), content: z.string() }).strict().parse(body)
    const { normalized } = cleanContainerPath(parsed.path)
    const bytes = Buffer.from(parsed.content, 'utf8')
    if (bytes.byteLength > 2 * 1024 * 1024) throw new TruebotError(413, 'file content exceeds 2 MB limit')
    const key = this.readPanelKey()
    const res = await fetch(new URL(`/v1/boxes/${box}/files?path=${encodeURIComponent(normalized)}`, this.config.url), {
      method: 'PUT',
      signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/octet-stream' },
      body: bytes,
    })
    const text = await res.text()
    let value: any
    try { value = text ? JSON.parse(text) : {} } catch { value = { error: text.slice(0, 300) } }
    if (res.status < 200 || res.status >= 300) throw new TruebotError(res.status, String(value?.error ?? res.status).slice(0, 300))
    return { path: normalized, ...value }
  }
  async panelPolicy(): Promise<unknown> { return this.panelCall('GET', '/v1/policy') }
  async panelPutRule(type: string, ruleName: string, body: unknown): Promise<unknown> {
    if (!RULE_TYPES.includes(type as any)) throw new TruebotError(400, 'rule type must be groups, domains, routes or destinations')
    if (!RULE_NAME.test(ruleName)) throw new TruebotError(400, 'rule name must match [a-z0-9][a-z0-9-]{0,30}')
    const clean = body && typeof body === 'object' && !Array.isArray(body) ? { ...(body as Record<string, unknown>) } : body
    if (clean && typeof clean === 'object') {
      delete (clean as Record<string, unknown>).source
      delete (clean as Record<string, unknown>).builtin
      delete (clean as Record<string, unknown>).overridden
    }
    return this.panelCall('PUT', `/v1/rules/${type}/${ruleName}`, clean)
  }
  async panelDeleteRule(type: string, ruleName: string): Promise<unknown> {
    if (!RULE_TYPES.includes(type as any)) throw new TruebotError(400, 'rule type must be groups, domains, routes or destinations')
    if (!RULE_NAME.test(ruleName)) throw new TruebotError(400, 'rule name must match [a-z0-9][a-z0-9-]{0,30}')
    return this.panelCall('DELETE', `/v1/rules/${type}/${ruleName}`)
  }
  async panelSecrets(): Promise<unknown> { return this.panelCall('GET', '/v1/secrets') }
  async panelPutSecret(secretName: string, body: unknown): Promise<unknown> {
    if (!SECRET_NAME.test(secretName)) throw new TruebotError(400, 'secret name must match [a-z0-9][a-z0-9-]{0,40}')
    const { value } = z.object({ value: z.string().min(1).max(8192) }).strict().parse(body)
    return this.panelCall('PUT', `/v1/secrets/${secretName}`, { value })
  }
  async panelDeleteSecret(secretName: string): Promise<unknown> {
    if (!SECRET_NAME.test(secretName)) throw new TruebotError(400, 'secret name must match [a-z0-9][a-z0-9-]{0,40}')
    return this.panelCall('DELETE', `/v1/secrets/${secretName}`)
  }
  async panelSetBoxRepo(name: string, body: unknown): Promise<unknown> {
    const box = this.changeable(name, panelBoxName)
    return this.panelCall('PUT', `/v1/boxes/${box}/repo`, z.strictObject({ repo: repoSlug.nullable() }).parse(body))
  }
  async panelRepoEnvs(query: URLSearchParams): Promise<unknown> {
    return this.panelCall('GET', queryPath('/v1/repo-envs', query, ['repo']))
  }
  async panelPutRepoEnv(owner: string, repo: string, key: string, body: unknown): Promise<unknown> {
    return this.panelCall('PUT', repoEnvPath(owner, repo, key), repoEnvUpdate.parse(body))
  }
  async panelDeleteRepoEnv(owner: string, repo: string, key: string): Promise<unknown> {
    return this.panelCall('DELETE', repoEnvPath(owner, repo, key))
  }
  async panelLlmGateway(): Promise<unknown> {
    const gateway = await this.panelCall('GET', '/v1/llm-gateway')
    let catalog: DshCatalog | undefined
    try {
      const controller = this.ctx.get?.('sessionController') as { modelCatalog?(): Promise<DshCatalog> } | undefined
      catalog = await controller?.modelCatalog?.()
    } catch { /* The DSH catalog is optional. */ }
    const providers = (catalog?.groups ?? []).map(group => ({
      id: group.id, routeId: modelRouteName(group.id), name: group.name, models: group.models.map(model => model.id),
    }))
    const byRoute = new Map(providers.map(provider => [provider.routeId, provider]))
    const upstreams = (gateway.upstreams as GatewayUpstream[] | undefined)?.map(upstream => {
      const provider = byRoute.get(upstream.id)
      if (upstream.source !== 'synced' || !provider) return upstream
      const selected = catalog?.default
      return {
        ...upstream,
        label: (upstream.label === upstream.id || upstream.label === provider.id) && provider.name.trim() ? provider.name : upstream.label,
        models: [...new Set([...(upstream.models ?? []), ...provider.models])],
        defaultModel: upstream.defaultModel === undefined && selected?.provider === provider.id ? selected.model : upstream.defaultModel,
      }
    })
    return { ...gateway, upstreams, dshCatalog: { default: catalog?.default, providers } }
  }
  async panelPutLlmUpstream(id: string, body: unknown): Promise<unknown> {
    const name = upstreamId.parse(id)
    const update = upstreamUpdate.parse(body)
    if (update.upstream === undefined) {
      if (!name.startsWith('model-')) throw new TruebotError(400, 'upstream is required')
      const gateway = await this.panelCall('GET', '/v1/llm-gateway')
      const current = (gateway.upstreams as GatewayUpstream[] | undefined)?.find(entry => entry.id === name && entry.source === 'synced')
      if (!current) throw new TruebotError(400, 'upstream is required')
    }
    return this.panelCall('PUT', `/v1/llm-gateway/upstreams/${name}`, update)
  }
  async panelDeleteLlmUpstream(id: string): Promise<unknown> {
    return this.panelCall('DELETE', `/v1/llm-gateway/upstreams/${upstreamId.parse(id)}`)
  }
  async panelCreateLlmKey(body: unknown): Promise<unknown> {
    return this.panelCall('POST', '/v1/llm-gateway/keys', gatewayKeyCreate.parse(body))
  }
  async panelUpdateLlmKey(id: string, body: unknown): Promise<unknown> {
    return this.panelCall('PATCH', `/v1/llm-gateway/keys/${gatewayKeyId.parse(id)}`, gatewayKeyUpdate.parse(body))
  }
  async panelDeleteLlmKey(id: string): Promise<unknown> {
    return this.panelCall('DELETE', `/v1/llm-gateway/keys/${gatewayKeyId.parse(id)}`)
  }
  async panelPorts(): Promise<unknown> { return this.panelCall('GET', '/v1/ports') }
  /** Listening ports inside the box (`kind: 'vnc' | 'http'`); protected boxes are not looked into. */
  async panelBoxPorts(name: string): Promise<unknown> {
    const box = this.changeable(name, panelBoxName)
    return this.panelCall('GET', `/v1/boxes/${box}/ports`)
  }
  async panelPreviews(): Promise<unknown> { return this.panelCall('GET', '/v1/previews') }
  async panelBoxPreviews(name: string): Promise<unknown> {
    const box = this.changeable(name, panelBoxName)
    return this.panelCall('GET', `/v1/boxes/${box}/previews`)
  }
  async panelStartPreview(name: string, body: unknown): Promise<unknown> {
    const box = this.changeable(name, panelBoxName)
    const { port } = z.object({ port: z.number().int().min(1).max(65535) }).strict().parse(body)
    return this.panelCall('POST', `/v1/boxes/${box}/previews`, { port })
  }
  /** Refuses a preview id that is malformed, unknown, or belongs to a protected box. */
  private async changeablePreview(id: string): Promise<string> {
    if (!PREVIEW_ID.test(id)) throw new TruebotError(400, 'preview id must match [A-Za-z0-9][A-Za-z0-9_-]{0,63}')
    const list = await this.panelCall('GET', '/v1/previews')
    const found = (Array.isArray(list?.previews) ? list.previews : []).find((preview: { id?: unknown }) => preview?.id === id)
    if (!found) throw new TruebotError(404, `no such preview: ${id}`)
    const box = String(found.box)
    if (this.isProtected(box)) throw new TruebotError(403, `${box} is protected here: listed only, never changed`)
    return encodeURIComponent(id)
  }
  async panelPreviewLink(id: string, body: unknown): Promise<unknown> {
    const parsed = z.object({
      ttlSeconds: z.number().int().min(60).max(604_800).nullable().optional(),
      confirm: z.boolean().optional(),
      reusable: z.boolean().optional(),
    }).strict().parse(body)
    return this.panelCall('POST', `/v1/previews/${await this.changeablePreview(id)}/links`, parsed)
  }
  async panelStopPreview(id: string): Promise<unknown> {
    return this.panelCall('DELETE', `/v1/previews/${await this.changeablePreview(id)}`)
  }
  async panelEgress(query: URLSearchParams): Promise<unknown> {
    const requested = query.get('limit')?.trim()
    const limit = requested ? Number(requested) : 200
    const q = new URLSearchParams({ limit: String(Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.round(limit))) : 200) })
    for (const key of ['filter', 'box', 'action', 'kind', 'q', 'target', 'from', 'to', 'windowFrom', 'windowTo', 'slices']) {
      const value = query.get(key)
      if (value !== null) q.set(key, value)
    }
    return this.panelCall('GET', `/v1/egress?${q.toString()}`)
  }
  async panelTemplates(): Promise<unknown> { return this.panelCall('GET', '/v1/templates') }
  async panelDeleteTemplate(ref: string): Promise<unknown> {
    if (!TEMPLATE_REF.test(ref)) throw new TruebotError(400, 'template ref must match [a-z0-9][a-z0-9._:-]{0,120}')
    if (!ref.startsWith('sa-tpl-')) throw new TruebotError(400, 'only custom sa-tpl-* templates may be deleted')
    const blocked = this.templateBlocker(ref)
    if (blocked) throw new TruebotError(409, blocked)
    return this.panelCall('DELETE', `/v1/templates/${encodeURIComponent(ref)}`)
  }
  async panelSetTemplateAllow(ref: string, allow: string[]): Promise<unknown> {
    if (!TEMPLATE_REF.test(ref) || !ref.startsWith('sa-tpl-')) throw new TruebotError(400, 'Only custom sa-tpl-* templates have editable network rules')
    if (!Array.isArray(allow) || allow.length > 16 || allow.some(rule => typeof rule !== 'string' || !RULE_NAME.test(rule))) {
      throw new TruebotError(400, 'allow must contain at most 16 valid rule names')
    }
    return this.panelCall('PUT', `/v1/templates/${encodeURIComponent(ref)}/allow`, { allow })
  }
}

interface Approval {
  request(req: { agent: unknown; toolName: string; callId?: string; reason?: string; displayReason?: string; signal: AbortSignal }): Promise<string>
}
interface Tool<S extends z.ZodType> {
  name: string
  description: string
  schema: S
  change?: (args: z.infer<S>) => string
  run: (args: z.infer<S>) => Promise<unknown>
}
const tool = <S extends z.ZodType>(definition: Tool<S>) => definition as unknown as Tool<z.ZodType>

function tools(truebot: Truebot): Tool<z.ZodType>[] {
  const grant = z.enum(['models', 'control', 'github-push'])
  return [
    tool({ name: 'truebot_list', description: "List truebot's boxes (VMs): name, state, image, grants, memory limit, published ports.", schema: z.object({}).strict(), run: () => truebot.list() }),
    tool({ name: 'truebot_status', description: "One box's state, image, grants and published ports.", schema: z.object({ name: boxName }).strict(), run: args => truebot.status(args.name) }),
    tool({ name: 'truebot_logs', description: "The last lines of a box's output (login tokens hidden).", schema: z.object({ name: boxName, tail: z.number().int().min(1).max(2000).default(100) }).strict(),
      run: async args => ({ name: args.name, logs: await truebot.logs(args.name, args.tail) }) }),
    tool({ name: 'truebot_start', description: 'Start a stopped box. Asks the person first.', schema: z.object({ name: boxName }).strict(),
      change: args => `启动 VM ${args.name}`, run: args => truebot.start(args.name) }),
    tool({ name: 'truebot_stop', description: 'Stop a box; its work stops until it is started again. Asks the person first.', schema: z.object({ name: boxName }).strict(),
      change: args => `停止 VM ${args.name}（里面在跑的工作会中断）`, run: args => truebot.stop(args.name) }),
    tool({ name: 'truebot_delete', description: 'Delete a box for good. Asks the person first.', schema: z.object({ name: boxName }).strict(),
      change: args => `删除 VM ${args.name}（不能恢复）`, run: args => truebot.remove(args.name) }),
    tool({ name: 'truebot_set_allow', description: "Replace a box's grants (what it may reach through the gateway): models, control, github-push. Asks the person first.",
      schema: z.object({ name: boxName, allow: z.array(grant).max(3) }).strict(), change: args => `把 VM ${args.name} 的出网授权改成 ${args.allow.join(', ') || '（无）'}`, run: args => truebot.setAllow(args.name, args.allow) }),
    tool({ name: 'truebot_autostart', description: 'Set whether a box automatically starts after a host or Docker reboot (autostart). Asks the person first.',
      schema: z.object({ name: boxName, autostart: z.boolean() }).strict(), change: args => `将 VM ${args.name} 的随宿主自启设为${args.autostart ? '开启' : '关闭'}`, run: args => truebot.setAutostart(args.name, args.autostart) }),
    tool({ name: 'truebot_create', description: 'Create a plain box (no mounts) from an allowed image (autostart enabled by default). A VM bound to a repository is made on the Superagent VMs page. Asks the person first.',
      schema: z.object({ name: boxName, image: z.string().regex(/^[a-z0-9][a-z0-9._-]*:[A-Za-z0-9._-]+$/), allow: z.array(grant).max(3).default(['models']), autostart: z.boolean().default(true) }).strict(),
      change: args => `新建 VM ${args.name}（镜像 ${args.image}，授权 ${args.allow.join(', ')}，随宿主自启：${args.autostart ? '是' : '否'}）`, run: args => truebot.create(args) }),
  ]
}

interface ConnectionLike {
  admit?(req: IncomingMessage): { rejection: number } | { peer: { principal: { kind: string } } }
  admitConnection?(req: IncomingMessage): { rejection: number } | { peer: { principal: { kind: string } }; release(): Promise<void> }
}

/** The VM page's own HTTP request: same-origin, with marker header, from this DSH's owner. */
function admitted(ctx: Context, req: IncomingMessage): number | undefined {
  const host = req.headers.host, origin = req.headers.origin
  if (typeof host !== 'string' || req.headers['x-truebot-request'] !== '1' || (origin !== undefined && origin !== `http://${host}` && origin !== `https://${host}`)) return 403
  const connection = (typeof ctx.get === 'function' ? ctx.get('connection') : undefined) as ConnectionLike | undefined
  if (!connection?.admit) return 401
  const admission = connection.admit(req)
  if ('rejection' in admission) return admission.rejection
  return admission.peer.principal.kind === 'owner' ? undefined : 403
}

/** Browser WebSocket upgrade admission: mandatory same-origin Origin + owner principal. */
function admitWsUpgrade(ctx: Context, req: IncomingMessage): { rejection: number } | { release: () => void } {
  const host = req.headers.host, origin = req.headers.origin
  if (typeof host !== 'string' || !host || (origin !== `http://${host}` && origin !== `https://${host}`)) {
    return { rejection: 403 }
  }
  const connection = (typeof ctx.get === 'function' ? ctx.get('connection') : undefined) as ConnectionLike | undefined
  if (!connection) return { rejection: 401 }
  if (typeof connection.admitConnection === 'function') {
    const adm = connection.admitConnection(req)
    if ('rejection' in adm) return { rejection: adm.rejection }
    if (adm.peer.principal.kind !== 'owner') {
      void Promise.resolve(adm.release()).catch(() => {})
      return { rejection: 403 }
    }
    let released = false
    return { release: () => { if (!released) { released = true; void Promise.resolve(adm.release()).catch(() => {}) } } }
  }
  if (typeof connection.admit === 'function') {
    const adm = connection.admit(req)
    if ('rejection' in adm) return { rejection: adm.rejection }
    return adm.peer.principal.kind === 'owner' ? { release: () => {} } : { rejection: 403 }
  }
  return { rejection: 401 }
}

function rejectSocket(socket: Duplex, status: number, message: string): void {
  const reason = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 404 ? 'Not Found' : status === 409 ? 'Conflict' : 'Bad Request'
  const body = JSON.stringify({ error: message })
  try {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`)
  } catch { /* socket already gone */ }
  socket.destroy()
}

const json = (res: ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

const readBody = (req: IncomingMessage, maxBytes = 16384): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buf.length
      if (size > maxBytes) { reject(new TruebotError(413, 'too large')); req.destroy() }
      else chunks.push(buf)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      try { resolve(text ? JSON.parse(text) : {}) } catch { reject(new TruebotError(400, 'not JSON')) }
    })
    req.on('error', reject)
  })

function rawApiPathProblem(rawUrl: string): boolean {
  const pathPart = rawUrl.split('?')[0] ?? ''
  if (pathPart.includes('\\') || /%2f|%5c|%00/i.test(pathPart)) return true
  const segs = pathPart.split('/').filter(Boolean)
  for (const s of segs) {
    let dec = s
    try { dec = decodeURIComponent(s) } catch { return true }
    if (dec === '.' || dec === '..' || dec.includes('/') || dec.includes('\\') || /[\x00-\x1f\x7f]/.test(dec)) return true
  }
  return false
}

export function apply(ctx: Context, config: TruebotConfig): void {
  const truebot = new Truebot(ctx, config)
  for (const item of tools(truebot)) {
    ctx.effect(() => (ctx as unknown as { tools: { register(definition: object): () => void } }).tools.register({
      name: item.name,
      description: item.description,
      parameters: JSON.parse(JSON.stringify(z.toJSONSchema(item.schema))),
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (raw: unknown, execution: { agent?: unknown; callId?: string; signal: AbortSignal }) => {
        let args: unknown
        try { args = item.schema.parse(raw) } catch (error) { return { error: error instanceof z.ZodError ? error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ') : String(error) } }
        if (item.change) {
          const approval = (typeof ctx.get === 'function' ? ctx.get('approval') : undefined) as Approval | undefined
          if (!approval || !execution.agent) return { refused: 'No one can confirm a change to a VM here; nothing was changed.' }
          const outcome = await approval.request({ agent: execution.agent, toolName: item.name, ...(execution.callId ? { callId: execution.callId } : {}), reason: item.change(args), displayReason: item.change(args), signal: execution.signal })
          if (outcome !== 'allowed-once') return { refused: `The person did not allow it (${outcome}); nothing was changed.` }
        }
        try { return await item.run(args) } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
      },
    }), `dsh-truebot: tool ${item.name}`)
  }

  type RouteFn = (params: string[], body: (maxBytes?: number) => Promise<any>, url: URL) => Promise<unknown>
  const routes: Record<string, RouteFn> = {
    'GET boxes': () => truebot.panelList(),
    'POST boxes': (_p, body) => body().then(b => truebot.panelCreate(b)),
    'GET boxes/:name': ([name]) => truebot.panelStatus(name!),
    'GET boxes/:name/logs': ([name], _b, url) => truebot.panelLogs(name!, Number(url.searchParams.get('tail') ?? 200) || 200).then(logs => ({ logs })),
    'POST boxes/:name/start': ([name]) => truebot.panelStart(name!),
    'POST boxes/:name/stop': ([name]) => truebot.panelStop(name!),
    'POST boxes/:name/delete': ([name]) => truebot.panelRemove(name!),
    'POST boxes/:name/allow': async ([name], body) => truebot.panelSetAllow(name!, z.object({ allow: z.array(z.string()).max(32) }).strict().parse(await body()).allow),
    'PUT boxes/:name/autostart': async ([name], body) => truebot.panelSetAutostart(name!, z.object({ autostart: z.boolean() }).strict().parse(await body()).autostart),
    'POST boxes/:name/autostart': async ([name], body) => truebot.panelSetAutostart(name!, z.object({ autostart: z.boolean() }).strict().parse(await body()).autostart),
    'PUT boxes/:name/override': async ([name], body) => truebot.panelSetOverride(name!, await body()),
    'GET boxes/:name/files': ([name], _b, url) => truebot.panelReadFiles(name!, url.searchParams.get('path') ?? '/', url.searchParams.get('list') === '1' || url.searchParams.get('list') === 'true'),
    'PUT boxes/:name/files': async ([name], body) => truebot.panelWriteFile(name!, await body(2_200_000)),
    'GET grants': async () => ({ grants: truebot.grants }),
    'GET policy': () => truebot.panelPolicy(),
    'PUT rules/:type/:name': async ([type, ruleName], body) => truebot.panelPutRule(type!, ruleName!, await body()),
    'DELETE rules/:type/:name': ([type, ruleName]) => truebot.panelDeleteRule(type!, ruleName!),
    'GET secrets': () => truebot.panelSecrets(),
    'PUT secrets/:name': async ([secretName], body) => truebot.panelPutSecret(secretName!, await body()),
    'DELETE secrets/:name': ([secretName]) => truebot.panelDeleteSecret(secretName!),
    'GET ports': () => truebot.panelPorts(),
    'GET boxes/:name/ports': ([name]) => truebot.panelBoxPorts(name!),
    'GET boxes/:name/previews': ([name]) => truebot.panelBoxPreviews(name!),
    'POST boxes/:name/previews': async ([name], body) => truebot.panelStartPreview(name!, await body()),
    'GET previews': () => truebot.panelPreviews(),
    'POST previews/:id/links': async ([id], body) => truebot.panelPreviewLink(id!, await body()),
    'DELETE previews/:id': ([id]) => truebot.panelStopPreview(id!),
    'GET egress': (_p, _b, url) => truebot.panelEgress(url.searchParams),
    'GET templates': () => truebot.panelTemplates(),
    'DELETE templates/:ref': ([ref]) => truebot.panelDeleteTemplate(ref!),
    'PUT templates/:ref/allow': async ([ref], body) => truebot.panelSetTemplateAllow(ref!, z.object({ allow: z.array(z.string()) }).strict().parse(await body()).allow),
    'PUT boxes/:name/repo': async ([name], body) => truebot.panelSetBoxRepo(name!, await body()),
    'GET repo-envs': (_p, _b, url) => truebot.panelRepoEnvs(url.searchParams),
    'PUT repo-envs/:owner/:repo/:key': async ([owner, repo, key], body) => truebot.panelPutRepoEnv(owner!, repo!, key!, await body(64 * 1024)),
    'DELETE repo-envs/:owner/:repo/:key': ([owner, repo, key]) => truebot.panelDeleteRepoEnv(owner!, repo!, key!),
    'GET llm-gateway': () => truebot.panelLlmGateway(),
    'PUT llm-gateway/upstreams/:id': async ([id], body) => truebot.panelPutLlmUpstream(id!, await body(256 * 1024)),
    'DELETE llm-gateway/upstreams/:id': ([id]) => truebot.panelDeleteLlmUpstream(id!),
    'POST llm-gateway/keys': async (_p, body) => truebot.panelCreateLlmKey(await body(256 * 1024)),
    'PATCH llm-gateway/keys/:id': async ([id], body) => truebot.panelUpdateLlmKey(id!, await body(256 * 1024)),
    'DELETE llm-gateway/keys/:id': ([id]) => truebot.panelDeleteLlmKey(id!),
  }

  const webServer = (ctx as unknown as {
    webServer: {
      register(route: object): () => void
      registerUpgrade?(route: { path: string; handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void }): () => void
    }
  }).webServer

  ctx.effect(() => webServer.register({
    kind: 'prefix',
    path: '/truebot',
    handler: async (req: IncomingMessage, res: ServerResponse) => {
      const rawUrl = req.url ?? '/'
      if (rawUrl.split('?')[0]?.startsWith('/truebot/api/') && rawApiPathProblem(rawUrl)) {
        json(res, 400, { error: 'Malformed request path' })
        return
      }
      const url = URL.parse(rawUrl, 'http://x')
      if (!url?.pathname.startsWith('/truebot/api/')) { res.writeHead(404); res.end(); return }
      const refused = admitted(ctx, req)
      if (refused) {
        json(res, refused, { error: refused === 403 ? 'Owner access required (same origin)' : 'DSH 登录已失效（401），请重新打开 dsh web 启动日志中的登录链接' })
        return
      }
      if (rawApiPathProblem(rawUrl)) { json(res, 400, { error: 'Malformed request path' }); return }
      const path = url.pathname.slice('/truebot/api/'.length).split('/').filter(Boolean)
      let routeKey: string
      let params: string[] = []
      if (path[0] === 'boxes' && path.length >= 2) {
        params = [decodeURIComponent(path[1]!)]
        routeKey = `${req.method ?? 'GET'} boxes/:name${path.length > 2 ? '/' + path.slice(2).join('/') : ''}`
      } else if (path[0] === 'rules' && path.length === 3) {
        params = [decodeURIComponent(path[1]!), decodeURIComponent(path[2]!)]
        routeKey = `${req.method ?? 'GET'} rules/:type/:name`
      } else if (path[0] === 'secrets' && path.length === 2) {
        params = [decodeURIComponent(path[1]!)]
        routeKey = `${req.method ?? 'GET'} secrets/:name`
      } else if (path[0] === 'templates' && (path.length === 2 || (path.length === 3 && path[2] === 'allow'))) {
        params = [decodeURIComponent(path[1]!)]
        routeKey = `${req.method ?? 'GET'} templates/:ref${path.length === 3 ? '/allow' : ''}`
      } else if (path[0] === 'previews' && (path.length === 2 || (path.length === 3 && path[2] === 'links'))) {
        params = [decodeURIComponent(path[1]!)]
        routeKey = `${req.method ?? 'GET'} previews/:id${path.length === 3 ? '/links' : ''}`
      } else if (path[0] === 'repo-envs' && path.length === 4) {
        params = path.slice(1).map(decodeURIComponent)
        routeKey = `${req.method ?? 'GET'} repo-envs/:owner/:repo/:key`
      } else if (path[0] === 'llm-gateway' && path.length === 3 && (path[1] === 'upstreams' || path[1] === 'keys')) {
        params = [decodeURIComponent(path[2]!)]
        routeKey = `${req.method ?? 'GET'} llm-gateway/${path[1]}/:id`
      } else {
        routeKey = `${req.method ?? 'GET'} ${path.join('/')}`
      }
      const run = routes[routeKey]
      if (!run) { json(res, 404, { error: 'Unknown operation' }); return }
      try {
        json(res, 200, await run(params, (max = 16384) => readBody(req, max), url))
      } catch (error) {
        json(res, error instanceof TruebotError ? error.status : error instanceof z.ZodError ? 400 : 500, { error: error instanceof Error ? error.message : String(error) })
      }
    },
  }), 'dsh-truebot: /truebot/api')

  if (typeof webServer.registerUpgrade === 'function') {
    ctx.effect(() => webServer.registerUpgrade!({
      path: '/truebot/ws',
      handler: (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
        const adm = admitWsUpgrade(ctx, req)
        if ('rejection' in adm) { rejectSocket(clientSocket, adm.rejection, adm.rejection === 401 ? 'Authentication required' : 'Owner access required (same origin)'); return }
        const release = adm.release
        clientSocket.once('close', release)
        clientSocket.on('error', () => release())

        const url = new URL(req.url ?? '/', 'http://x')
        const rawBox = url.searchParams.get('box') ?? ''
        const parsedBox = panelBoxName.safeParse(rawBox)
        if (!parsedBox.success) { rejectSocket(clientSocket, 400, 'Invalid box name'); return }
        const box = parsedBox.data
        if (truebot.isProtected(box)) { rejectSocket(clientSocket, 403, `${box} is protected here: listed only, never changed`); return }
        const wsKey = req.headers['sec-websocket-key']
        if (req.headers.upgrade?.toLowerCase() !== 'websocket' || typeof wsKey !== 'string' || !wsKey) {
          rejectSocket(clientSocket, 400, 'Expected WebSocket upgrade')
          return
        }
        // One bridge, two upstreams: `kind=terminal` (PTY, default) or `kind=vnc` (RFB; `viewOnly` is enforced upstream).
        const kind = url.searchParams.get('kind') ?? 'terminal'
        let upstreamPath: string
        if (kind === 'terminal') {
          const cols = Math.min(Math.max(Number(url.searchParams.get('cols') ?? 80) || 80, 10), 500)
          const rows = Math.min(Math.max(Number(url.searchParams.get('rows') ?? 24) || 24, 2), 200)
          upstreamPath = `/v1/boxes/${encodeURIComponent(box)}/terminal?cols=${cols}&rows=${rows}`
        } else if (kind === 'vnc') {
          const rawPort = url.searchParams.get('port')
          const port = rawPort === null ? VNC_DEFAULT_PORT : Number(rawPort)
          if (!Number.isInteger(port) || port < 1 || port > 65535) { rejectSocket(clientSocket, 400, 'VNC port must be an integer 1-65535'); return }
          const viewOnly = url.searchParams.get('viewOnly') === '0' ? '0' : '1'
          upstreamPath = `/v1/boxes/${encodeURIComponent(box)}/vnc?port=${port}&viewOnly=${viewOnly}`
        } else {
          rejectSocket(clientSocket, 400, 'kind must be terminal or vnc')
          return
        }
        const label = kind === 'vnc' ? 'Desktop' : 'Terminal'
        // noVNC asks for the `binary` subprotocol; the browser fails the handshake unless the 101 echoes upstream's choice.
        const subprotocol = req.headers['sec-websocket-protocol']

        let panelKey: string
        try { panelKey = truebot.readPanelKey() } catch { rejectSocket(clientSocket, 500, 'Panel key unavailable'); return }

        const target = new URL(upstreamPath, config.url)
        const reqFn = target.protocol === 'https:' ? httpsRequest : httpRequest
        const upReq = reqFn(target, {
          method: 'GET',
          headers: {
            host: target.host,
            connection: 'Upgrade',
            upgrade: 'websocket',
            'sec-websocket-version': '13',
            'sec-websocket-key': wsKey,
            ...(typeof subprotocol === 'string' && subprotocol ? { 'sec-websocket-protocol': subprotocol } : {}),
            authorization: `Bearer ${panelKey}`,
          },
        })
        let bridged = false
        clientSocket.once('close', () => { if (!bridged) upReq.destroy() })
        upReq.on('upgrade', (upRes, upSocket, upHead) => {
          if (clientSocket.destroyed || !clientSocket.writable) { upSocket.destroy(); return }
          bridged = true
          const accept = upRes.headers['sec-websocket-accept']
          if (!accept) { upSocket.destroy(); rejectSocket(clientSocket, 502, 'Invalid upstream WebSocket handshake'); return }
          const chosen = upRes.headers['sec-websocket-protocol']
          try {
            clientSocket.write(
              `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n` +
              `${typeof chosen === 'string' && chosen ? `Sec-WebSocket-Protocol: ${chosen}\r\n` : ''}\r\n`,
            )
            if (upHead?.length) clientSocket.write(upHead)
            if (head?.length) upSocket.write(head)
          } catch {
            upSocket.destroy()
            clientSocket.destroy()
            return
          }
          const closeBoth = () => {
            if (!upSocket.destroyed) upSocket.destroy()
            if (!clientSocket.destroyed) clientSocket.destroy()
          }
          upSocket.on('error', closeBoth)
          upSocket.once('close', closeBoth)
          clientSocket.on('error', closeBoth)
          clientSocket.once('close', closeBoth)
          upSocket.pipe(clientSocket)
          clientSocket.pipe(upSocket)
        })
        upReq.on('response', upRes => {
          const chunks: Buffer[] = []
          upRes.on('data', (c: Buffer) => chunks.push(c))
          upRes.on('end', () => {
            let msg = `${label} unavailable (${upRes.statusCode ?? 502})`
            try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.error ?? msg } catch { /* ignore */ }
            rejectSocket(clientSocket, upRes.statusCode ?? 502, String(msg))
          })
        })
        upReq.on('error', err => {
          if (!bridged) rejectSocket(clientSocket, 502, `Upstream ${label.toLowerCase()} connection failed: ${err.message}`)
        })
        upReq.end()
      },
    }), 'dsh-truebot: /truebot/ws')
  }

  ctx.logger.info('dsh-truebot ready: the VM 管理 console, /truebot/ws terminal + desktop bridge, and truebot_* tools')
}

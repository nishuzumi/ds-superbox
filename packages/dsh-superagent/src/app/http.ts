/** Loopback-only management HTTP routes with same-origin enforcement for the web panel. */
import { BASE_VM_TEMPLATE, modelRouteName, VmAllowSchema, VmError, type VmHost } from './vm-host.ts'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { THREAD_FILTERS, TICKET_FILTERS, type AgentMemoryView, type Api, type ApiResponse, type GithubRepositoriesView, type GithubRepositoryOption,
  type RouteParams, type TaskOverviewEntry, type TaskOverviewSummary } from './api.ts'
import { GITHUB_WEBHOOK_PATH, GithubWebhookSelectionError, type GithubWebhookManager } from './github-webhook.ts'
import type { AgentRegistry } from './agents.ts'
import { type AgentMemoryStore, MAX_INLINE_CHARS, rankBm25 } from './memory.ts'
import type { ExperienceDistiller } from './memory-distill.ts'
import { ROLE_LIMIT } from './roles.ts'
import { sourceSkills } from './context.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import { PromptConflict, SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInParts, defaultPrompts, savePrompts, type Prompts }
  from './prompts.ts'
import { policyVersion, type Settings as SettingsValue } from '../policy.ts'
import { createHash, randomUUID } from 'node:crypto'
import { appendEntry, entriesOf, hasThread, LOCAL_TEXT_MAX, localTrigger, openThread, SOURCE as LOCAL, summaries, threadOf,
  type LocalEntry, type LocalKanbanColumn, type LocalStageKind, type LocalThread, type LocalTicketDetail, type TicketTeamActivitySummary } from '../sources/local-store.ts'
import { KV } from '../kv.ts'
import { watchdogTicketView } from './views/tickets.ts'
import type { LocalConfig } from '../sources/local.ts'
import type { SourceContext } from '../sources/host.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import type { Setup } from './setup.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { threadKey, UserError, type Engine, type EngineForPeople, type Ticket, type TicketStage, ticketStage } from '../core/index.ts'
import { BASE_VM_TEMPLATE_IMAGE, compactRepoPolicy, GITHUB_REPO_SLUG, GithubAccountsSchema, githubTokenRefOf, readRepoPolicies,
  removeGithubTokenCli, RepoVmPolicySchema, type Deployment, type Machine, type RepoVmPolicy } from '../deployment.ts'
import { canonicalRepoOf } from '../executor/environments.ts'
import type { DshExecutor } from '../executor/dsh.ts'
import { CREDENTIAL_REF_PATTERN, DEFAULT_TELEGRAM_TOKEN_REF, isValidGithubToken, type CredentialStore } from '../infra/credentials.ts'
import type { Commands } from '../infra/commands.ts'
import type { Health } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { TELEGRAM_TOKEN_PATTERN } from '../sources/telegram-http.ts'
import { XCliError, xRunner } from '../sources/x-cli.ts'
import { xNewsLiquidClient } from '../sources/x-newsliquid.ts'
import { extractXCookies, matchMentionInText, xAccount, xAccountKey, XConfigSchema, XCredentialsInput, XDraftError, XDraftStatus, xDraftServices,
  xMentionTargets, xNewsLiquidKey, xNewsLiquidStatus, xNewsLiquidTarget, XNewsLiquidTokenInput, xProfile, xProviders, xRequestLogger, type XAccountProfile, type XConfig } from '../sources/x.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import { snapshot, ticketLine, type LinkTarget, type Snapshot, type ViewHost } from './views/records.ts'
import type { Variable } from './execution-environment.ts'
import { policyHistory } from './settings-history.ts'
import { overview, type GuideSummary } from './views/overview.ts'
import { settingsView } from './views/settings.ts'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { executorLoad, ticketDetail, ticketList } from './views/tickets.ts'
import { readTimelineSession, ticketTimeline } from './views/timeline.ts'
import { OwnerNotifyError, ownerNotifyTestSchema, ownerNotifyUpdateSchema, type OwnerNotify } from './owner-notify.ts'
import type { TemplateSessions } from './template-sessions.ts'

const CreateAgentBody = z.object({
  id: z.string().trim().min(1).max(40),
  repo: z.string().trim().regex(GITHUB_REPO_SLUG).optional(),
  name: z.string().trim().min(1).max(ROLE_LIMIT.name),
  duty: z.string().trim().min(1).max(ROLE_LIMIT.duty),
  write: z.boolean(),
  persona: z.string().trim().min(1).max(ROLE_LIMIT.persona),
}).strict()
const UpdateAgentBody = z.object({
  name: z.string().trim().min(1).max(ROLE_LIMIT.name).optional(),
  duty: z.string().trim().min(1).max(ROLE_LIMIT.duty).optional(),
  write: z.boolean().optional(),
  persona: z.string().trim().min(1).max(ROLE_LIMIT.persona).optional(),
  reset: z.boolean().optional(),
}).strict()
const UndoMemoryBody = z.object({ journalId: z.string().trim().min(1).max(64) }).strict()

export interface HttpHost {
  readonly store: Store
  /** Feishu message links resolved since startup, used by search to match AppLink URLs. */
  readonly sourceLinks: Pick<TextCache, 'entries'>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery' | 'prompt'>
  readonly settings: Pick<Settings, 'view' | 'save' | 'pause' | 'sync' | 'refreshLabels'>
  readonly engine: EngineForPeople & Partial<Pick<Engine, 'promote' | 'discard'>>
  readonly executor: Pick<DshExecutor, 'activeCount' | 'cleanupDeleted' | 'environmentLoad'>
  readonly health: Record<string, Health>
  readonly machine: Machine
  readonly masterId: string
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  readonly feishuProblem?: SetupProblem | undefined
  /** The Local Source's view of the application: its stored conversations and the way to hand it a Trigger. */
  readonly local: Pick<SourceContext, 'state' | 'receive' | 'config' | 'threads'>
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  checkSetup(): void
  requestPass(): void
  models(): Promise<ModelCatalog>
  /** Static Agent identity registry (agents.ts). */
  readonly agents: AgentRegistry
  /** Per-identity experience memory store (memory.ts). */
  readonly memory: AgentMemoryStore
  readonly distiller: Pick<ExperienceDistiller, 'reflect'>
  /** The VMs page (vm-host.ts, stage 4). */
  readonly vmHost?: VmHost
  /** Environment template builder sessions (template-sessions.ts). */
  readonly templateSessions?: TemplateSessions
  /** Host credential store adapter for write-only Source secrets (e.g. Telegram Bot Token, GitHub Token). */
  readonly credentials: CredentialStore
  readonly ownerNotify: OwnerNotify
  /** Subprocess runner for fallback custom GitHub CLI repository queries. */
  readonly commands?: Pick<Commands, 'gh'> & Partial<Pick<Commands, 'withSignal'>>
  readonly githubWebhook: Pick<GithubWebhookManager, 'handleHttp' | 'status' | 'syncRepos' | 'rotateSecret'>
  /** Setup service used to hot-reload or schedule a restart when GitHub credentials change. */
  readonly setup?: Pick<Setup, 'restart'> & Partial<Pick<Setup, 'configured' | 'reload' | 'checkAccounts'>>
  /** A person's message sent straight into a ticket (Runtime.followUp). */
  followUp(ticketId: string, text: string, actor: string): Promise<{ sent: true; ticketId: string; thread: string; messageId: string; resumed: boolean }>
}
/**
 * Represents a client-facing 400 or 404 error raised during management route parsing or lookup.
 * Route handlers throw it when request bodies are malformed or target records are missing, and registerHttp serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 403 | 404 | 409 | 502 | 504, message: string) { super(message) } }
async function readBody(req: IncomingMessage, maxBytes = 128 * 1024, allowEmpty = false): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  if (allowEmpty && size === 0) return undefined
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
/**
 * The panel's own request: its marker header and an Origin, if any, of the Host it was sent to. Without DSH's Connection
 * service the Host must be loopback on this port; with it (`anyHost`), the service fences the Host against the trusted hosts
 * and admits only the owner (checked next), so a DSH Web server reached on a LAN address, or through a forward, works too.
 */
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, port: number, anyHost = false): boolean {
  const host = req.headers.host
  if (typeof host !== 'string' || !host) return false
  if (!anyHost && host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false
  const origin = req.headers.origin
  return req.headers['x-orchestrator-request'] === '1' && (origin === undefined || origin === `http://${host}` || origin === `https://${host}`)
}
/** Maps errors to HTTP status codes and structured payloads that the panel localizes in the interface language. */
function failure(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, { error: `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, issues }]
  }
  if (error instanceof SetupError) return [400, { error: error.message, setup: error.problem }]
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof OwnerNotifyError) return [error.status, { error: error.message }]
  if (error instanceof XDraftError) return [error.status, { error: error.message }]
  if (error instanceof GithubWebhookSelectionError) return [400, { error: error.message }]
  if (error instanceof VmError) return [error.status, { error: error.message }]
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict) return [409, { error: error.message }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

function machineView({ stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }: Machine) {
  return { stateDir, promptMaxChars: promptMaxChars.get(), admissionContextMaxPages: admissionContextMaxPages.get(),
    admissionContextTimeoutMs: admissionContextTimeoutMs.get() }
}
function setupView(runtime: HttpHost) {
  const resolved = runtime.configured() ? runtime.deployment : undefined
  return {
    machine: machineView(runtime.machine), problem: runtime.setupProblem ?? null, feishuProblem: runtime.feishuProblem ?? null,
    accounts: resolved ? { repository: resolved.repository, repositories: resolved.repositories, agent: resolved.github.login, feishu: resolved.feishu ? { appId: resolved.feishu.appId, brand: resolved.feishu.brand, botId: resolved.feishu.botId, name: resolved.feishu.name } : null } : null,
  }
}
/** Build the `/orchestrator/api/state` response consumed by the management panel and `scripts/dsh-superagent status` (`docs/006-deployment.md`). */
export function stateView(runtime: HttpHost) {
  const settings = runtime.store.settings()
  const config = XConfigSchema.safeParse(settings.sources.x?.config ?? {})
  const profile = config.success ? xAccount(runtime.store.get(xAccountKey), config.data) : undefined
  return { setup: setupView(runtime), load: { ...executorLoad(runtime.store, runtime.executor.activeCount()),
    maxWorkers: settings.executor.maxWorkers, vms: runtime.executor.environmentLoad() },
    masterId: runtime.masterId, paused: settings.paused, health: runtime.health,
    pendingXDraftCount: xDraftServices.get(runtime.sources)?.list({ status: 'pending' }).length ?? 0,
    ...(profile ? { xMaxReplyLength: profile.maxReplyLength } : {}) }
}
const views = (runtime: HttpHost): ViewHost => ({ store: runtime.store, sources: runtime.sources, links: runtime.links(),
  ...(runtime.configured?.() ? { repositories: runtime.deployment.repositories } : {}) })
const setupState = (runtime: HttpHost): SetupState => ({ deployment: runtime.configured() ? runtime.deployment : undefined,
  problem: runtime.setupProblem, feishuProblem: runtime.feishuProblem })
export type StateView = ReturnType<typeof stateView>
function buildTicketTeamActivity(runtime: HttpHost, ticket: Ticket): TicketTeamActivitySummary | undefined {
  const dState = typeof runtime.store.get === 'function' ? runtime.store.get(KV.dispatch.ticket(ticket.id)) : undefined
  const { agents, memory } = runtime
  const repo = agents.ticketRepository(ticket)
  const workerAgentId = `worker:${repo}`
  const workerName = repo === 'default' ? '默认本地工作区' : (repo.split('/')[1] ?? repo)

  const roles: TicketTeamActivitySummary['roles'] = []
  if (dState) {
    const rosterById = new Map(dState.roster.map(r => [r.id, r]))
    const orderedIds: string[] = []
    for (const step of dState.plan?.steps ?? []) {
      if (!orderedIds.includes(step.role)) orderedIds.push(step.role)
    }
    for (const spawnedId of Object.keys(dState.agents ?? {})) {
      if (!orderedIds.includes(spawnedId)) orderedIds.push(spawnedId)
    }
    const lastAudit = dState.audits.at(-1)
    for (const roleId of orderedIds) {
      const def = rosterById.get(roleId)
      const step = dState.plan?.steps.find(s => s.role === roleId)
      const member = dState.agents?.[roleId]
      const agentId = member?.identity ?? agents.roleAgentId(roleId, repo)
      const spawned = Boolean(member)
      const isAuditor = def ? !def.write : roleId === 'audit'
      roles.push({
        agentId,
        roleId,
        name: def?.name ?? roleId,
        kind: 'role',
        write: def ? def.write : !isAuditor,
        ...(step?.task ? { task: step.task } : {}),
        spawned,
        ...(isAuditor && lastAudit
          ? {
              auditPassed: lastAudit.passed,
              ...(lastAudit.problems.length ? { auditProblems: lastAudit.problems } : {}),
            }
          : {}),
      })
    }
  }

  const distilledJournal = memory.listJournal({ ticketId: ticket.id, limit: 30 })
    .filter((j): j is typeof j & { action: 'add' | 'revise' } => (j.action === 'add' || j.action === 'revise') && Boolean(j.after?.text))
  const identityNames = distilledJournal.length > 0
    ? new Map(agents.listIdentities().map(i => [i.id, i.name]))
    : undefined
  const distilled: TicketTeamActivitySummary['distilled'] = distilledJournal
    .map(j => ({
      journalId: j.journalId,
      agentId: j.agentId,
      agentName: identityNames?.get(j.agentId) ?? j.agentId,
      action: j.action,
      text: j.after!.text,
      reason: j.reason,
      at: j.at,
      undone: j.undone,
    }))

  if (roles.length === 0 && distilled.length === 0) return undefined
  const lastAudit = dState?.audits.at(-1)
  return {
    workerAgentId,
    workerName,
    roles,
    auditsCount: dState?.audits.length ?? 0,
    latestAuditPassed: lastAudit ? lastAudit.passed : null,
    distilled,
  }
}

function agentMemoryViewOf(runtime: HttpHost, rawId: string, query: { q?: string; topic?: string }): AgentMemoryView {
  const { agents, memory } = runtime
  const identity = agents.getIdentity(rawId)
  const mem = memory.readAgentMemory(identity.id)
  const topics = memory.listTopics(identity.id)
  const q = query.q?.trim() ?? ''
  const entries = q
    ? rankBm25(mem.entries, item => `${item.text} ${item.sources.join(' ')}`, q).map(({ item, score }) => ({
        ...item,
        score: Number(score.toFixed(4)),
      }))
    : mem.entries.slice().reverse()
  const topicHits = q ? memory.searchTopics(q, identity.id, 12).map(({ slug, snippet, chars }) => ({ slug, snippet, chars })) : []
  const selectedTopic = query.topic?.trim() ? (memory.readTopic(identity.id, query.topic.trim()) ?? null) : undefined
  const journal = memory.listJournal({ agentId: identity.id, limit: 40 }).map(j => ({
    journalId: j.journalId,
    at: j.at,
    agentId: j.agentId,
    action: j.action,
    entryId: j.entryId,
    ...(j.before?.text ? { beforeText: j.before.text } : {}),
    ...(j.after?.text ? { afterText: j.after.text } : {}),
    ...(j.topic?.slug ? { topicSlug: j.topic.slug } : {}),
    ...(j.ticketId ? { ticketId: j.ticketId } : {}),
    ...(j.repository ? { repository: j.repository } : {}),
    reason: j.reason,
    undone: j.undone,
    ...(j.undoneAt ? { undoneAt: j.undoneAt } : {}),
  }))
  return {
    agent: identity,
    inlineChars: mem.inlineChars,
    inlineLimit: MAX_INLINE_CHARS,
    entries,
    observations: memory.readObservations(identity.id).reverse(),
    lastReflectedAt: runtime.store.get(KV.distill.reflect(identity.id))?.lastAt ?? null,
    topics,
    topicHits,
    ...(selectedTopic !== undefined ? { selectedTopic } : {}),
    journal,
    ...identity.kind === 'orchestrator' ? { frozen: memory.composeForOrchestrator() }
      : identity.kind === 'worker' ? { frozen: memory.composeForWorker(identity.repo) } : {},
  }
}

/** Builds a ticket's detail view; `environment` is empty while waiting for setup because it requires the resolved deployment. */
function ticketPage(runtime: HttpHost, id: string) {
  const detail = ticketDetail(views(runtime), id), ticket = runtime.store.tickets.get(id)
  if (!detail || !ticket) throw new RouteError(404, 'Ticket not found')
  const teamActivity = buildTicketTeamActivity(runtime, ticket)
  const watchdog = watchdogTicketView(runtime.store, ticket)
  return {
    ...detail,
    environment: runtime.configured() ? runtime.ticketEnvironment(ticket) : [],
    ...(teamActivity ? { teamActivity } : {}),
    ...(watchdog ? { watchdog } : {}),
  }
}
export type TicketPageView = ReturnType<typeof ticketPage>
function promptsView(runtime: HttpHost, revision: number | undefined, offset: number) {
  const current = runtime.prompts.current()
  const shown = revision === undefined || revision === current.revision ? current : runtime.prompts.version(revision)
  // Each built-in part with the key of its text, which an override records as its base, and for the overrides shown whose
  // built-in text changed since, the text they were edited from when known.
  const parts = Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) }))
  return { masterId: runtime.masterId, current: shown, defaults: defaultPrompts(), sections: TEAM_SECTIONS, skillName: SKILL_NAME.source,
    builtin: Object.keys(sourceSkills), skillPrefix: SKILL_PREFIX, parts, defaultChanged: runtime.prompts.defaultChanged(shown.config),
    ...runtime.sessions.status(), ...runtime.prompts.history(offset) }
}
export type PromptsView = ReturnType<typeof promptsView>

interface Input<K extends keyof Api> {
  params: RouteParams<K>; query: Record<string, string>; body: (maxBytes?: number, allowEmpty?: boolean) => Promise<unknown>
}
type Routes = { [K in keyof Api]: (input: Input<K>) => ApiResponse<K> | Promise<ApiResponse<K>> }
const offset = z.coerce.number().int().nonnegative().catch(0)
const limit = (fallback: number, max: number) => z.coerce.number().int().positive().catch(fallback).transform(value => Math.min(max, value))
/** A withdrawal: the requests' Threads (`<source>:<id>`), or tickets whose request it is; `by` names who withdrew them. */
const WithdrawRequest = z.object({ threads: z.array(z.string().min(3).max(200)).max(50).default([]), tickets: z.array(z.string().regex(/^[0-9a-f]{32}$/)).max(50).default([]),
  by: z.string().trim().regex(/^[A-Za-z0-9._-]{1,64}$/).default('person') }).strict()
const TicketsQuery = z.object({ state: z.enum(TICKET_FILTERS).catch('open'), offset, limit: limit(20, 1000) })
const ThreadsQuery = z.object({ filter: z.enum(THREAD_FILTERS).catch('subscribed'), offset, limit: limit(20, 1000) })
const ThreadQuery = z.object({ limit: limit(50, 100), before: z.string().regex(/^[^|]+\|.+$/, 'Expected timestamp|id cursor').optional(), around: z.string().optional() })
const DecisionsQuery = z.object({ kind: z.string().default(''), window: z.literal('24h').optional().catch(undefined), offset,
  limit: limit(30, 200) })
const count = z.coerce.number().int().nonnegative()
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor']), SourceBlock])
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })
const LocalId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)
const LocalText = z.string().trim().min(1).max(LOCAL_TEXT_MAX)
const NewTask = z.object({
  text: LocalText,
  title: z.string().trim().max(200).optional(),
  repository: z.string().trim().max(200).optional(),
  environment: z.string().trim().max(100).optional(),
}).strict()
const NewMessage = z.object({ text: LocalText }).strict()

export function configuredGithubRepos(runtime: Pick<HttpHost, 'configured' | 'deployment' | 'store'>): string[] {
  const canonical = runtime.configured() ? (runtime.deployment.repositories ?? []) : []
  const canonicalByLower = new Map<string, string>()
  for (const repo of canonical) {
    const trimmed = repo.trim()
    if (trimmed && GITHUB_REPO_SLUG.test(trimmed)) canonicalByLower.set(trimmed.toLowerCase(), trimmed)
  }
  const seen = new Set<string>()
  const out: string[] = []
  const push = (raw: unknown) => {
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    if (!trimmed || !GITHUB_REPO_SLUG.test(trimmed)) return
    const lower = trimmed.toLowerCase()
    if (seen.has(lower)) return
    seen.add(lower)
    out.push(canonicalByLower.get(lower) ?? trimmed)
  }
  for (const repo of canonical) push(repo)
  const cfg = (runtime.store.settings().sources.github?.config ?? {}) as Record<string, unknown>
  if (Array.isArray(cfg.repositories)) {
    for (const item of cfg.repositories) push((item as { repository?: unknown } | null)?.repository)
  }
  return out
}

/** Stores an operator's message in a local conversation and hands the Engine its Trigger; the entry is stored first so the panel shows it even while the pass is pending. */
export async function submitLocal(runtime: HttpHost, thread: string, text: string, kind: LocalEntry['kind']): Promise<string> {
  const config = runtime.local.config<LocalConfig>(LOCAL)
  if (!config) throw new RouteError(409, 'The Local Source is off or not installed; enable it under Sources')
  const entry: LocalEntry = { id: `m${randomUUID().replaceAll('-', '').slice(0, 12)}`, role: 'user', kind, text, at: new Date().toISOString() }
  appendEntry(runtime.local.state, thread, entry)
  const stored = threadOf(runtime.local.state, thread)
  await runtime.local.receive(localTrigger(thread, entry, config.operator, stored ? { repository: stored.repository, environment: stored.environment } : undefined))
  runtime.requestPass()
  return entry.id
}

/** Opens a conversation for `text` and hands the Engine its first message. */
export async function createTask(
  runtime: HttpHost,
  text: string,
  title?: string,
  target?: { repository?: string; environment?: string },
): Promise<{ id: string; entry: string }> {
  const id = randomUUID().replaceAll('-', '').slice(0, 10)
  openThread(runtime.local.state, id, text, title, new Date().toISOString(), target)
  const entry = await submitLocal(runtime, id, text, 'task')
  runtime.local.threads.describe(`${LOCAL}:${id}`, { label: threadOf(runtime.local.state, id)?.title ?? id })
  return { id, entry }
}

type BoardClassifyOptions = {
  includeTeamActivity?: boolean
  environments?: SettingsValue['executor']['environments']
}

function classifyTicketForBoard(runtime: HttpHost, view: Snapshot, ticket: Ticket, fallbackRepo?: string, options?: BoardClassifyOptions): {
  column: LocalKanbanColumn
  stageKind: LocalStageKind
  detail: LocalTicketDetail
} {
  const stageInfo = ticketStage(ticket)
  const line = ticketLine(view, ticket)
  let column: LocalKanbanColumn = 'working'
  let stageKind: LocalStageKind = 'working'
  if (stageInfo.stage === 'ended') {
    column = 'done'
    stageKind = ticket.ended?.outcome === 'completed' ? 'done' : 'ended'
  } else if (stageInfo.stage === 'person') {
    column = 'confirm'
    stageKind = stageInfo.action === 'review' ? 'review' : stageInfo.action === 'answer' ? 'answer' : 'blocked'
  } else if (stageInfo.stage === 'working' && stageInfo.action === 'queued') {
    column = 'queued'
    stageKind = 'queued'
  } else if (stageInfo.stage === 'idle') {
    column = 'working'
    stageKind = 'idle'
  }
  const vm = ticket.execution?.ephemeral ? line.vm : line.vm ?? ticket.execution?.environment
  const environments = options?.environments ?? runtime.store.settings().executor.environments ?? []
  const envObj = vm ? environments.find(e => e.id === vm) : undefined
  const repository = ticket.execution?.repository ?? (envObj ? canonicalRepoOf(envObj) : undefined) ?? fallbackRepo
  const pull = line.pull ?? (ticket.execution?.pull
    ? { number: ticket.execution.pull.number, url: ticket.execution.pull.url, state: ticket.execution.pull.state }
    : undefined)
  const teamActivity = options?.includeTeamActivity === false ? undefined : buildTicketTeamActivity(runtime, ticket)
  const watchdog = watchdogTicketView(runtime.store, ticket)
  const detail: LocalTicketDetail = {
    id: ticket.id,
    ended: ticket.ended?.outcome ?? null,
    column,
    stageKind,
    summary: line.summary,
    ...(ticket.attention?.question ? { question: ticket.attention.question } : {}),
    ...(vm ? { vm } : {}),
    ...(line.vmEphemeral ? { vmEphemeral: line.vmEphemeral } : {}),
    ...(repository ? { repository } : {}),
    ...(pull ? { pull } : {}),
    ...(line.sessionId ? { sessionId: line.sessionId } : {}),
    canAccept: Boolean(line.actions.accept),
    canPromote: line.actions.promote,
    canDiscard: line.actions.discard,
    ...(ticket.speculative ? { speculative: ticket.speculative } : {}),
    ...(teamActivity ? { teamActivity } : {}),
    ...(watchdog ? { watchdog } : {}),
  }
  return { column, stageKind, detail }
}

function indexTicketsByLocalThread(runtime: HttpHost, allTickets: readonly Ticket[]): Map<string, Ticket[]> {
  const byThread = new Map<string, Ticket[]>()
  const add = (threadId: string, ticket: Ticket) => {
    const list = byThread.get(threadId)
    if (list) {
      if (!list.includes(ticket)) list.push(ticket)
    } else {
      byThread.set(threadId, [ticket])
    }
  }
  for (const item of allTickets) {
    if (item.deleted) continue
    let matchedLocal = false
    for (const channel of item.channels) {
      if (channel.source !== LOCAL) continue
      const raw = channel.thread || channel.address.thread
      if (!raw) continue
      const id = raw.startsWith(`${LOCAL}:`) ? raw.slice(LOCAL.length + 1) : raw
      if (id) {
        add(id, item)
        matchedLocal = true
      }
    }
    if (!matchedLocal) {
      const origin = runtime.store.triggers?.get?.(item.origin.triggerId)
      for (const ref of origin?.threads ?? []) {
        if (ref.source === LOCAL && ref.id) add(ref.id, item)
      }
    }
  }
  return byThread
}

function classifyLocalThread(
  runtime: HttpHost,
  view: Snapshot,
  thread: LocalThread,
  allTickets: readonly Ticket[],
  options?: BoardClassifyOptions & { byLocalThread?: Map<string, Ticket[]> },
) {
  const matching = (options?.byLocalThread
    ? [...(options.byLocalThread.get(thread.id) ?? [])]
    : allTickets.filter(item => !item.deleted && (
        item.channels.some(channel => channel.source === LOCAL && (channel.thread === thread.id || channel.address.thread === thread.id || channel.thread === `${LOCAL}:${thread.id}`))
        || Boolean(runtime.store.triggers?.get?.(item.origin.triggerId)?.threads.some(ref => ref.source === LOCAL && ref.id === thread.id))
      )))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const tickets = matching.map(item => ({ id: item.id, ended: item.ended?.outcome ?? null }))
  const latest = matching[0]
  if (latest) {
    const { column, stageKind, detail } = classifyTicketForBoard(runtime, view, latest, thread.repository, options)
    return { column, stageKind, tickets, latestTicket: detail, latestUpdatedAt: latest.updatedAt }
  }
  const engineThread = runtime.store.threads.get(`${LOCAL}:${thread.id}`)
  const entries = entriesOf(runtime.local.state, thread.id)
  const hasAgentReply = entries.some(entry => entry.role === 'agent')
  if (engineThread?.evaluating) return { column: 'working' as const, stageKind: 'evaluating' as const, tickets }
  if (hasAgentReply && !engineThread?.pending.length) return { column: 'done' as const, stageKind: 'replied' as const, tickets }
  return { column: 'queued' as const, stageKind: 'evaluating' as const, tickets }
}

const vmHostOf = (runtime: HttpHost): VmHost => { if (!runtime.vmHost) throw new RouteError(404, 'No VMs page here'); return runtime.vmHost }
const templateSessionsOf = (runtime: HttpHost): TemplateSessions => {
  if (!runtime.templateSessions) throw new RouteError(404, 'No template sessions service here')
  return runtime.templateSessions
}
function xConfig(settings: SettingsValue): XConfig {
  return XConfigSchema.parse(settings.sources.x?.config ?? {})
}

function xCredentialRoutes(runtime: HttpHost) {
  const { credentials, store } = runtime
  const log = xRequestLogger(store)
  let busy = false
  const config = () => xConfig(store.settings())
  async function read(ref: string) {
    const { configured, source, writable } = await credentials.describe(ref)
    return { ref, configured, ...(source ? { source } : {}), writable: writable && credentials.native === true }
  }
  async function describe(refs = config()) {
    const target = xNewsLiquidTarget(refs)
    const [authToken, ct0, token] = await Promise.all([read(refs.authTokenRef), read(refs.ct0Ref), read(target.ref)])
    const configured = authToken.configured && ct0.configured
    const account = configured && !busy ? xAccount(store.get(xAccountKey), refs) : undefined
    const verified = token.configured && !busy ? xNewsLiquidStatus(store.get(xNewsLiquidKey), refs) : undefined
    return { configured, authToken, ct0, ...(account ? { account } : {}), readProvider: refs.readProvider,
      providers: xProviders(refs),
      newsliquid: { ...token, baseUrl: target.baseUrl, writable: token.writable && (!token.source || token.source === 'file')
        && token.ref !== refs.authTokenRef && token.ref !== refs.ct0Ref,
        ...(verified ? { verifiedAt: verified.verifiedAt } : {}) } }
  }
  async function safe<T>(work: () => Promise<T>): Promise<T> {
    try { return await work() }
    catch (error) {
      if (error instanceof RouteError || error instanceof XDraftError) throw error
      throw new RouteError(502, 'X credentials are unavailable')
    }
  }
  const exclusive = (work: () => Promise<void>) => safe(async () => {
    if (busy) throw new RouteError(409, 'An X credential operation is already in progress')
    busy = true
    try { await work() }
    finally { busy = false }
    return describe()
  })
  async function verify(refs: XConfig, resolve: CredentialStore['resolve']): Promise<XAccountProfile> {
    try { return xProfile(await xRunner(refs, resolve, log).whoami()) }
    catch (error) {
      if (error instanceof XCliError && error.missingCredentials) throw new RouteError(400, 'Configure both X cookies first')
      throw new RouteError(502, 'X account verification failed. Check the cookies and X connection.')
    }
  }
  function assertCurrent(refs: XConfig, mutating = false) {
    const current = config()
    if (current.authTokenRef !== refs.authTokenRef || current.ct0Ref !== refs.ct0Ref
      || (mutating && (refs.authTokenRef === current.newsliquidTokenRef || refs.ct0Ref === current.newsliquidTokenRef))) {
      throw new RouteError(409, 'X credential references changed. Try again.')
    }
  }
  const update = (method: 'verify' | 'delete' | { authToken: string; ct0: string }) => exclusive(async () => {
    const current = config()
    const refs = { authTokenRef: current.authTokenRef, ct0Ref: current.ct0Ref }
    const slots = await Promise.all([read(refs.authTokenRef), read(refs.ct0Ref)])
    if (method === 'verify') {
      if (!slots.every(slot => slot.configured)) throw new RouteError(400, 'Configure both X cookies first')
      const account = await verify(current, ref => credentials.resolve(ref))
      assertCurrent(current)
      store.set(xAccountKey, { refs, account })
    } else {
      if (refs.authTokenRef === current.newsliquidTokenRef || refs.ct0Ref === current.newsliquidTokenRef) {
        throw new RouteError(409, 'Use separate credential references for X cookies and NewsLiquid')
      }
      const writable = method === 'delete'
        ? slots.filter(slot => slot.configured && slot.source === 'file' && slot.writable)
        : slots.filter(slot => slot.writable)
      let account: XAccountProfile | undefined
      if (method === 'delete') {
        if (!writable.length && slots.some(slot => slot.configured)) {
          throw new RouteError(409, 'X credentials come from environment variables and cannot be cleared here')
        }
      } else {
        if (refs.authTokenRef === refs.ct0Ref) throw new RouteError(400, 'Use distinct references for auth_token and ct0')
        if (writable.length !== 2) throw new RouteError(409, 'Both X credential references must be writable in DSH')
        account = await verify(current, async ref => ref === refs.authTokenRef ? method.authToken : method.ct0)
      }
      assertCurrent(current, true)
      const original = await Promise.all(writable.map(slot => slot.source === 'file' ? credentials.resolve(slot.ref) : undefined))
      let changed = 0
      try {
        for (const slot of writable) {
          changed++
          if (method !== 'delete') await credentials.set(slot.ref, slot.ref === refs.authTokenRef ? method.authToken : method.ct0)
          else await credentials.unset(slot.ref)
        }
        assertCurrent(current, true)
        if (account) store.set(xAccountKey, { refs, account })
        else store.delete(xAccountKey)
      } catch (error) {
        let rollbackFailed = false
        for (let index = changed - 1; index >= 0; index--) {
          const { ref } = writable[index]!
          const value = original[index]
          try { if (value === undefined) await credentials.unset(ref); else await credentials.set(ref, value) }
          catch { rollbackFailed = true }
        }
        if (rollbackFailed) throw new RouteError(502, 'X credential update could not be fully restored')
        throw error
      } finally { if (changed > 0) credentials.wake(refs.authTokenRef) }
    }
  })
  const updateNewsLiquid = (method: 'verify' | 'delete' | { token: string }) => exclusive(async () => {
    const current = config()
    const target = xNewsLiquidTarget(current)
    const { ref } = target
    const status = await credentials.describe(ref)
    if (method !== 'verify') {
      if (ref === current.authTokenRef || ref === current.ct0Ref) throw new RouteError(409, 'Use a separate credential reference for NewsLiquid')
      if (status.source && status.source !== 'file') throw new RouteError(409, 'The NewsLiquid token comes from an environment variable and is read-only')
      if ((method !== 'delete' || status.configured) && (!status.writable || !credentials.native)) {
        throw new RouteError(409, 'The NewsLiquid credential reference must be writable in DSH')
      }
    }
    const verifyHandle = (cfg: XConfig) => xMentionTargets(cfg)[0]?.handle
    const currentHandle = verifyHandle(current)
    const assertTarget = () => {
      const latest = config()
      if (!xNewsLiquidStatus(target, latest) || (method !== 'delete' && currentHandle !== verifyHandle(latest))
        || (method !== 'verify' && (ref === latest.authTokenRef || ref === latest.ct0Ref))) {
        throw new RouteError(409, 'NewsLiquid credential settings changed. Try again.')
      }
    }
    if (method !== 'delete') {
      const resolve = method === 'verify' ? (key: string) => credentials.resolve(key) : async () => method.token
      try { await xNewsLiquidClient(current, resolve, log).verify(currentHandle) }
      catch (error) {
        if (error instanceof XCliError) throw new RouteError(error.missingCredentials ? 400 : 502, error.message)
        throw new RouteError(502, 'NewsLiquid token verification failed')
      }
    }
    const verified = { ...target, verifiedAt: new Date().toISOString() }
    if (method === 'verify' || (method === 'delete' && !status.configured)) {
      assertTarget()
      if (method === 'verify') store.set(xNewsLiquidKey, verified)
      else store.delete(xNewsLiquidKey)
      return
    }
    const original = status.source === 'file' ? await credentials.resolve(ref) : undefined
    assertTarget()
    try {
      if (method === 'delete') await credentials.unset(ref)
      else await credentials.set(ref, method.token)
      assertTarget()
      if (method === 'delete') store.delete(xNewsLiquidKey)
      else store.set(xNewsLiquidKey, verified)
    } catch (error) {
      try { if (original === undefined) await credentials.unset(ref); else await credentials.set(ref, original) }
      catch { throw new RouteError(502, 'The NewsLiquid credential update could not be fully restored') }
      throw error
    } finally { credentials.wake(ref) }
  })
  return { get: () => safe(() => describe()), update, updateNewsLiquid }
}
function telegramTokenRef(runtime: HttpHost): string {
  const raw = (runtime.store.settings().sources.telegram?.config as Record<string, unknown> | undefined)?.tokenRef
  if (typeof raw === 'string' && CREDENTIAL_REF_PATTERN.test(raw.trim())) return raw.trim()
  return DEFAULT_TELEGRAM_TOKEN_REF
}
async function describeTelegramCredential(runtime: HttpHost) {
  const store = runtime.credentials
  const ref = telegramTokenRef(runtime)
  const info = await store.describe(ref)
  return {
    ref,
    configured: info.configured,
    ...(info.configured && info.source ? { source: info.source } : {}),
    writable: info.writable,
  }
}
async function describeGithubCredential(runtime: HttpHost) {
  const store = runtime.credentials
  const ref = githubTokenRefOf(runtime.store.settings())
  const info = await store.describe(ref)
  return {
    ref,
    configured: info.configured,
    ...(info.configured && info.source ? { source: info.source } : {}),
    writable: info.writable,
  }
}

const GITHUB_REPOS_PATH = 'user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member'
const GITHUB_REPOS_URL = `https://api.github.com/${GITHUB_REPOS_PATH}`
const GITHUB_REPOS_TTL_MS = 30_000
const GithubReposBody = z.object({ token: z.string().optional(), refresh: z.boolean().optional() }).strict()
const GithubWebhookSyncBody = z.object({ repositories: z.array(z.string()).optional() }).strict().optional()
const githubReposCache = new WeakMap<HttpHost, Map<string, { expiresAt: number; repositories: GithubRepositoryOption[] }>>()

function repoCacheOf(runtime: HttpHost) {
  let cache = githubReposCache.get(runtime)
  if (!cache) {
    cache = new Map()
    githubReposCache.set(runtime, cache)
  }
  return cache
}

function parseGithubRepositories(items: unknown): GithubRepositoryOption[] {
  if (!Array.isArray(items)) return []
  const seen = new Set<string>()
  const out: GithubRepositoryOption[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const rec = item as { full_name?: unknown; private?: unknown; permissions?: { push?: unknown } | null }
    const fullName = typeof rec.full_name === 'string' ? rec.full_name.trim() : ''
    if (!fullName || !GITHUB_REPO_SLUG.test(fullName)) continue
    const lower = fullName.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push({
      fullName,
      private: Boolean(rec.private),
      push: Boolean(rec.permissions?.push ?? true),
    })
  }
  out.sort((a, b) => Number(b.push) - Number(a.push))
  return out
}

function nextGithubLink(header: string | null | undefined): string | undefined {
  if (!header) return undefined
  for (const part of header.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part)
    const candidate = match?.[1]?.trim()
    if (candidate && candidate.startsWith('https://api.github.com/')) return candidate
  }
  return undefined
}

async function fetchGithubReposPage(url: string, token: string): Promise<{ items: unknown[]; next?: string }> {
  let res: Response
  try {
    res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'dsh-superagent',
      },
      signal: AbortSignal.timeout(10_000),
    })
  } catch {
    throw new RouteError(400, '无法连接 GitHub API 读取仓库列表，请检查网络后重试')
  }
  if (!res.ok) {
    if (res.status === 401) throw new RouteError(400, 'GitHub Token 身份验证失败（HTTP 401），请检查 Token 是否有效')
    if (res.status === 403) throw new RouteError(400, 'GitHub Token 权限不足或触发限流（HTTP 403）')
    throw new RouteError(400, `GitHub 仓库列表读取失败（HTTP ${res.status}）`)
  }
  let data: unknown
  try {
    data = await res.json()
  } catch {
    throw new RouteError(400, 'GitHub API 返回了无效的响应格式')
  }
  const next = nextGithubLink(res.headers?.get?.('link'))
  return { items: Array.isArray(data) ? data : [], ...(next ? { next } : {}) }
}

async function fetchGithubReposByToken(token: string): Promise<GithubRepositoryOption[]> {
  const first = await fetchGithubReposPage(GITHUB_REPOS_URL, token)
  const combined = [...first.items]
  if (first.next) {
    const second = await fetchGithubReposPage(first.next, token)
    combined.push(...second.items)
  }
  return parseGithubRepositories(combined)
}

async function listGithubRepositories(
  runtime: HttpHost,
  options?: { token?: string; refresh?: boolean },
): Promise<GithubRepositoriesView> {
  const cache = repoCacheOf(runtime)
  const refresh = Boolean(options?.refresh)
  const readCached = (key: string): GithubRepositoryOption[] | undefined => {
    if (refresh) return undefined
    const hit = cache.get(key)
    if (!hit) return undefined
    if (hit.expiresAt <= Date.now()) {
      cache.delete(key)
      return undefined
    }
    return hit.repositories
  }
  const writeCached = (key: string, repositories: GithubRepositoryOption[]) => {
    const nowMs = Date.now()
    if (cache.size >= 32) {
      for (const [k, entry] of cache) {
        if (entry.expiresAt <= nowMs) cache.delete(k)
      }
    }
    cache.set(key, { expiresAt: nowMs + GITHUB_REPOS_TTL_MS, repositories })
  }

  const rawDraft = typeof options?.token === 'string' ? options.token.trim() : ''
  if (rawDraft.length > 0) {
    if (!isValidGithubToken(rawDraft)) throw new UserError('invalidGithubToken')
    const cacheKey = `token:${createHash('sha256').update(rawDraft, 'utf8').digest('hex')}`
    const cached = readCached(cacheKey)
    if (cached) return { configured: true, repositories: cached }
    const repositories = await fetchGithubReposByToken(rawDraft)
    writeCached(cacheKey, repositories)
    return { configured: true, repositories }
  }

  const rawConfig = (runtime.store.settings().sources.github?.config ?? {}) as Record<string, unknown>
  const customCli = typeof rawConfig.cli === 'string' ? rawConfig.cli.trim() : ''
  if (!customCli) {
    const resolvedToken = (await runtime.credentials.resolve(githubTokenRefOf(runtime.store.settings())))?.trim() ?? ''
    if (!resolvedToken) return { configured: false, repositories: [] }
    const cacheKey = `token:${createHash('sha256').update(resolvedToken, 'utf8').digest('hex')}`
    const cached = readCached(cacheKey)
    if (cached) return { configured: true, repositories: cached }
    const repositories = await fetchGithubReposByToken(resolvedToken)
    writeCached(cacheKey, repositories)
    return { configured: true, repositories }
  }

  if (runtime.configured?.() && runtime.deployment?.github?.cli && runtime.commands) {
    const cliKey = `cli:${runtime.deployment.github.cli}`
    const cached = readCached(cliKey)
    if (cached) return { configured: true, repositories: cached }
    const runner = runtime.commands.withSignal ? runtime.commands.withSignal(AbortSignal.timeout(10_000)) : runtime.commands
    let rawItems: unknown
    try {
      rawItems = await runner.gh<unknown>(['api', GITHUB_REPOS_PATH])
    } catch {
      throw new RouteError(400, '自定义 GitHub CLI 读取仓库列表失败')
    }
    const repositories = parseGithubRepositories(rawItems)
    writeCached(cliKey, repositories)
    return { configured: true, repositories }
  }

  return { configured: false, repositories: [] }
}

const GUIDE_READ_TIMEOUT_MS = 1000
const GUIDE_CACHE_TTL_MS = 4000

async function guideCatalog(runtime: HttpHost): Promise<ModelCatalog | undefined> {
  const { promise, resolve } = Promise.withResolvers<undefined>()
  const timer = setTimeout(resolve, GUIDE_READ_TIMEOUT_MS, undefined)
  try {
    return await Promise.race([runtime.models(), promise])
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

async function overviewGuide(runtime: HttpHost, settings: SettingsValue) {
  const configured = Boolean(runtime.machine.vmHost)
  const host = configured ? runtime.vmHost : undefined
  const read = async (path: string): Promise<unknown> => {
    try {
      const result = await host?.adminTruebot('GET', path, undefined, GUIDE_READ_TIMEOUT_MS)
      return result?.status === 200 ? result.body : undefined
    } catch {
      return undefined
    }
  }
  const [catalog, policy, boxes] = await Promise.all([guideCatalog(runtime), read('/v1/policy'), read('/v1/boxes')])
  const providers = catalog?.groups.filter(group => group.models.length > 0) ?? []
  const selection = catalog?.default
  const routes = policy && typeof policy === 'object' && 'routes' in policy ? policy.routes : undefined
  const gatewaySynced = configured ? Boolean(routes && typeof routes === 'object'
    && providers.some(provider => Object.hasOwn(routes, modelRouteName(provider.id)))) : providers.length > 0
  const model: GuideSummary['model'] = {
    ready: providers.length > 0,
    providerCount: providers.length,
    ...(selection?.provider && selection.model ? { defaultModel: `${selection.provider}/${selection.model}` } : {}),
    gatewaySynced,
  }
  const perTicketEnabled = configured && readRepoPolicies(settings).some(policy => policy.vmMode === 'per-ticket')
  const runningCount = Array.isArray(boxes) ? boxes.filter(box => box?.state === 'running').length : 0
  const totalCount = !configured ? 0 : Array.isArray(boxes) ? boxes.length
    : settings.executor.environments?.filter(env => env.dsh && env.transport.kind === 'truebot').length ?? 0
  const vm: GuideSummary['vm'] = { configured, runningCount, totalCount, perTicketEnabled,
    ready: !configured || runningCount > 0 || perTicketEnabled }
  return { model, vm, repoCount: configuredGithubRepos(runtime).length }
}

const previewId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const PreviewLinkBody = z.strictObject({
  ttlSeconds: z.number().min(60).max(604800).nullable().optional(),
  confirm: z.boolean().optional(),
  reusable: z.boolean().optional(),
}).default({})
const PreviewList = z.object({
  cloudflaredAvailable: z.boolean(),
  maxPreviews: z.number().int().nonnegative(),
  previews: z.array(z.object({
    id: z.string().regex(previewId), box: z.string().min(1), port: z.number().int(),
    status: z.enum(['starting', 'ready']), tunnelHost: z.string().nullable(),
    createdAt: z.number(), lastActivityAt: z.number(), idleTimeoutMs: z.number().nullable(),
  })),
})
const PreviewLink = z.object({ url: z.string(), expiresAt: z.number().nullable().optional() })

async function previewRequest(host: VmHost, method: string, path: string, expected: number, body?: unknown) {
  const reply = await host.adminTruebot(method, path, body, 5_000).catch((error: unknown) => {
    if (error instanceof Error && error.name === 'TimeoutError') throw new RouteError(504, 'VM preview service timed out')
    throw new RouteError(502, 'Could not reach VM preview service')
  })
  if (reply.status === expected) return reply.body as unknown
  const status = reply.status
  throw new RouteError(method !== 'GET' && (status === 400 || status === 403 || status === 404 || status === 409) ? status : 502,
    `VM preview service returned HTTP ${status}`)
}

async function listPreviews(host: VmHost) {
  const parsed = PreviewList.safeParse(await previewRequest(host, 'GET', '/v1/previews', 200))
  if (!parsed.success) throw new RouteError(502, 'VM preview service returned an invalid list')
  return parsed.data
}

async function assertPreviewWritable(host: VmHost, id: string) {
  const { previews } = await listPreviews(host)
  const found = previews.find(item => item.id === id)
  if (!found) throw new RouteError(404, 'Preview not found')
  if (host.isProtected(found.box)) throw new RouteError(403, 'Preview belongs to a protected VM')
}

function routes(ctx: Context, runtime: HttpHost): Routes {
  const { store } = runtime
  const xCredentials = xCredentialRoutes(runtime)
  const xDrafts = () => {
    const service = xDraftServices.get(runtime.sources)
    if (!service) throw new RouteError(404, 'The X Source is not installed')
    return service
  }
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const previewHost = (id: string) => {
    if (!previewId.test(id)) throw new RouteError(400, 'Invalid preview ID')
    const host = runtime.vmHost
    if (!host?.configured()) throw new RouteError(409, 'VM host is not configured')
    return host
  }
  const stopWebhookTunnel = async () => {
    const github = store.settings().sources.github
    const revision = store.blockRevision('source:github')
    if (!github?.enabled || github.config.webhookMode !== 'cloudflare') return { stopped: false, revision }
    const saved = await runtime.settings.save('source:github', { ...github, config: { ...github.config, webhookMode: 'off' } }, revision, 'panel')
    return { stopped: true, revision: saved.revision }
  }
  const assertRepoPolicyTemplatesExist = async (policies: readonly RepoVmPolicy[]) => {
    const host = runtime.vmHost
    if (!host?.configured() || !policies.some(policy => policy.template && policy.template !== BASE_VM_TEMPLATE_IMAGE)) return
    const templates = await host.listTemplates()
    const missing = policies.find(policy => policy.template && policy.template !== BASE_VM_TEMPLATE_IMAGE
      && !templates.some(template => template.image === policy.template))
    if (missing) throw new RouteError(400, `仓库 ${missing.repository} 绑定的模版 ${missing.template} 不存在或暂时无法读取`)
  }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  type GuideSnapshot = Awaited<ReturnType<typeof overviewGuide>>
  let guideCache: { at: number; value: GuideSnapshot } | undefined
  let guidePending: Promise<GuideSnapshot> | undefined
  const invalidateGuide = () => { guideCache = undefined; guidePending = undefined }
  const cachedGuide = (settings: SettingsValue): Promise<GuideSnapshot> => {
    const now = Date.now()
    if (guideCache && now - guideCache.at < GUIDE_CACHE_TTL_MS) return Promise.resolve(guideCache.value)
    if (!guidePending) {
      const flight = overviewGuide(runtime, settings).then(value => {
        if (guidePending === flight) guideCache = { at: Date.now(), value }
        return value
      }).finally(() => {
        if (guidePending === flight) guidePending = undefined
      })
      guidePending = flight
    }
    return guidePending
  }
  return {
    'GET state': () => stateView(runtime),
    'GET x/drafts': ({ query }) => xDraftServices.get(runtime.sources)?.list({
      ...(query.threadKey ? { threadKey: query.threadKey } : {}), ...(query.ticketId ? { ticketId: query.ticketId } : {}),
      ...(query.status !== undefined ? { status: XDraftStatus.parse(query.status) } : {}),
    }) ?? [],
    'POST x/drafts/:id/send': async ({ params, body }) => {
      const input = z.strictObject({ text: z.string().trim().min(1).max(16_384).optional() }).parse((await body(65_536, true)) ?? {})
      return xDrafts().send(params.id, input.text)
    },
    'POST x/drafts/:id/discard': ({ params }) => xDrafts().discard(params.id),
    'GET overview': async ({ query }) => {
      const settings = store.settings()
      if (query.refresh === '1') invalidateGuide()
      const guide = await cachedGuide(settings)
      return overview(views(runtime), runtime.health, policyVersion(settings), executorLoad(store, runtime.executor.activeCount()),
        runtime.setupProblem ?? runtime.feishuProblem, guide)
    },
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks),
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    'GET settings': () => settingsView(store, runtime.sources, runtime.health, setupState(runtime), runtime.machine.stateDir),
    'GET notifications': () => runtime.ownerNotify.get(),
    'PUT notifications': async ({ body }) => runtime.ownerNotify.put(ownerNotifyUpdateSchema.parse(await body())),
    'POST notifications/test': async ({ body }) => runtime.ownerNotify.test(ownerNotifyTestSchema.parse(await body())),
    'GET credentials/x': xCredentials.get,
    'PUT credentials/x': async ({ body }) => {
      const input = XCredentialsInput.safeParse(await body(131072))
      if (!input.success) throw new RouteError(400, 'Provide authToken and ct0, or rawCookie')
      return xCredentials.update('rawCookie' in input.data ? extractXCookies(input.data.rawCookie) : input.data)
    },
    'POST credentials/x/verify': () => xCredentials.update('verify'),
    'DELETE credentials/x': () => xCredentials.update('delete'),
    'PUT credentials/x/newsliquid': async ({ body }) => {
      const input = XNewsLiquidTokenInput.safeParse(await body(8192))
      if (!input.success) throw new RouteError(400, 'Invalid NewsLiquid API token format')
      return xCredentials.updateNewsLiquid(input.data)
    },
    'POST credentials/x/newsliquid/verify': () => xCredentials.updateNewsLiquid('verify'),
    'DELETE credentials/x/newsliquid': () => xCredentials.updateNewsLiquid('delete'),
    'GET credentials/telegram': () => describeTelegramCredential(runtime),
    'PUT credentials/telegram': async ({ body }) => {
      const raw = await body(8192)
      const token = raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as { token?: unknown }).token === 'string'
        ? (raw as { token: string }).token.trim()
        : ''
      if (!TELEGRAM_TOKEN_PATTERN.test(token)) throw new UserError('invalidTelegramToken')
      const credStore = runtime.credentials
      await credStore.set(telegramTokenRef(runtime), token)
      return describeTelegramCredential(runtime)
    },
    'DELETE credentials/telegram': async () => {
      const credStore = runtime.credentials
      await credStore.unset(telegramTokenRef(runtime))
      return describeTelegramCredential(runtime)
    },
    'GET credentials/github': () => describeGithubCredential(runtime),
    'PUT credentials/github': async ({ body }) => {
      const raw = await body(8192)
      const token = raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as { token?: unknown }).token === 'string'
        ? (raw as { token: string }).token.trim()
        : ''
      if (!isValidGithubToken(token)) throw new UserError('invalidGithubToken')
      const credStore = runtime.credentials
      const ref = githubTokenRefOf(runtime.store.settings())
      if (runtime.setup?.configured?.() && runtime.setup.reload) {
        const previous = await credStore.resolve(ref)
        await credStore.set(ref, token)
        if (runtime.setup.checkAccounts) {
          try {
            await runtime.setup.checkAccounts('source:github', store.settings())
          } catch (error) {
            if (previous !== undefined) await credStore.set(ref, previous)
            else await credStore.unset(ref)
            throw error
          }
        }
        const reloaded = await runtime.setup.reload(store.settings())
        githubReposCache.get(runtime)?.clear()
        credStore.wake(ref)
        return { ok: true, ref, configured: true, restarting: !reloaded }
      }
      await credStore.set(ref, token)
      githubReposCache.get(runtime)?.clear()
      runtime.setup?.restart()
      return { ok: true, ref, configured: true, restarting: true }
    },
    'DELETE credentials/github': async () => {
      const credStore = runtime.credentials
      const ref = githubTokenRefOf(runtime.store.settings())
      await credStore.unset(ref)
      githubReposCache.get(runtime)?.clear()
      if (runtime.machine?.stateDir) removeGithubTokenCli(runtime.machine.stateDir)
      if (runtime.setup?.configured?.() && runtime.setup.reload) {
        const reloaded = await runtime.setup.reload(store.settings())
        credStore.wake(ref)
        return { ok: true, ref, configured: false, restarting: !reloaded }
      }
      runtime.setup?.restart()
      return { ok: true, ref, configured: false, restarting: true }
    },
    'GET github/repositories': ({ query }) => listGithubRepositories(runtime, { refresh: query.refresh === '1' }),
    'POST github/repositories': async ({ body }) => listGithubRepositories(runtime, GithubReposBody.parse(await body(8192))),
    'GET github/webhook': () => runtime.githubWebhook.status(),
    'POST github/webhook/sync': async ({ body }) => {
      const input = GithubWebhookSyncBody.parse(await body(undefined, true))
      return runtime.githubWebhook.syncRepos(input?.repositories)
    },
    'POST github/webhook/rotate-secret': () => runtime.githubWebhook.rotateSecret(),
    'GET tunnels': async () => {
      const webhook = runtime.githubWebhook.status()
      const host = runtime.vmHost
      const empty = { cloudflaredAvailable: false, maxPreviews: 0, items: [] }
      if (!host?.configured()) return { webhook, previews: { ...empty, configured: false } }
      try {
        const { previews, ...status } = await listPreviews(host)
        return { webhook, previews: { ...status, configured: true, items: previews.map(item => ({ ...item, protected: host.isProtected(item.box) })) } }
      } catch (error) {
        return { webhook, previews: { ...empty, configured: true, error: String(failure(error)[1].error) } }
      }
    },
    'POST tunnels/previews/:id/links': async ({ params: { id }, body }) => {
      const host = previewHost(id)
      const input = PreviewLinkBody.parse(await body(undefined, true))
      await assertPreviewWritable(host, id)
      const parsed = PreviewLink.safeParse(await previewRequest(host, 'POST', `/v1/previews/${encodeURIComponent(id)}/links`, 201, input))
      if (!parsed.success) throw new RouteError(502, 'VM preview service returned an invalid link')
      return parsed.data
    },
    'DELETE tunnels/previews/:id': async ({ params: { id } }) => {
      const host = previewHost(id)
      await assertPreviewWritable(host, id)
      await previewRequest(host, 'DELETE', `/v1/previews/${encodeURIComponent(id)}`, 200)
      return { stopped: true, id }
    },
    'POST tunnels/webhook/stop': stopWebhookTunnel,
    'POST tunnels/stop-all': async () => {
      let webhookStopped = false
      const previewsStopped: string[] = [], skippedProtected: string[] = [], errors: string[] = []
      try { webhookStopped = (await stopWebhookTunnel()).stopped }
      catch (error) { errors.push(`Webhook: ${failure(error)[1].error}`) }
      const host = runtime.vmHost
      if (host?.configured()) {
        try {
          const { previews } = await listPreviews(host)
          for (const { id, box } of previews) {
            try {
              if (host.isProtected(box)) { skippedProtected.push(id); continue }
              await previewRequest(host, 'DELETE', `/v1/previews/${encodeURIComponent(id)}`, 200)
              previewsStopped.push(id)
            } catch (error) { errors.push(`Preview ${id}: ${failure(error)[1].error}`) }
          }
        } catch (error) { errors.push(`Preview list: ${failure(error)[1].error}`) }
      }
      return { webhookStopped, previewsStopped, skippedProtected, errors }
    },
    'POST sources/:id/labels': ({ params }) => runtime.settings.refreshLabels(params.id),
    'GET threads': ({ query }) => {
      const { filter, offset, limit } = ThreadsQuery.parse(query)
      return threadList(views(runtime), filter, offset, limit)
    },
    'GET threads/:key': ({ params, query }) => {
      const { limit, before, around } = ThreadQuery.parse(query)
      const detail = threadDetail(views(runtime), params.key, before, limit, around)
      if (!detail) throw new RouteError(404, 'Thread not found')
      return detail
    },
    'POST threads/:key/unsubscribe': async ({ params }) => {
      const removed = runtime.engine.unsubscribe(params.key)
      return { removed, thread: params.key, context_delivery: await runtime.sessions.delivery(`subscription:${params.key}`) }
    },
    'POST triggers/:id/requeue': ({ params }) => {
      const queued = store.atomic(() => {
        if (!runtime.engine.reevaluate(params.id)) return false
        const trigger = store.triggers.get(params.id)
        if (trigger?.source === 'x' && !trigger.addressed) {
          const source = store.settings().sources.x
          const parsed = source?.enabled ? XConfigSchema.safeParse(source.config) : undefined
          if (parsed?.success && parsed.data.mentions) {
            const config = parsed.data
            const account = xAccount(store.get(xAccountKey), config)
            const matched = matchMentionInText(trigger.text, xMentionTargets(config, account?.handle))
            if (matched) store.triggers.save({ ...trigger, addressed: 'mention', meta: {
              ...trigger.meta, stream: 'mentions', mentionHandle: matched.handle,
              ...(matched.repository ? { defaultRepository: matched.repository } : {}),
            } })
          }
        }
        return true
      })
      if (queued) runtime.requestPass()
      return { queued }
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kind.split(',').filter(Boolean), offset, limit, since)
    },
    'POST decisions/:id/dismiss': ({ params }) => { runtime.engine.dismiss(params.id); return { dismissed: true } },
    'GET tickets': ({ query }) => {
      const { state, offset, limit } = TicketsQuery.parse(query)
      return ticketList(views(runtime), state, offset, limit)
    },
    'GET tickets/:id': ({ params }) => ticketPage(runtime, params.id),
    'GET tickets/:id/timeline': ({ params }) => {
      const found = store.tickets.get(params.id)
      if (!found) throw new RouteError(404, 'Ticket not found')
      return ticketTimeline(store, found, runtime.masterId, id => readTimelineSession(ctx, id))
    },
    'POST tickets/:id/retry': ({ params }) => { const id = ticket(params.id); runtime.engine.retryTicket(id); return { retried: true } },
    'POST tickets/:id/stop': ({ params }) => { const id = ticket(params.id); runtime.engine.stopTicket(id); return { stopped: true } },
    // A person accepts a ticket that waits for acceptance, ending it as completed.
    'POST tickets/:id/accept': async ({ params, body }) => {
      const id = ticket(params.id)
      const by = z.object({ by: z.string().trim().min(1).max(80).default('owner') }).strict().parse(await body().catch(() => ({})) ?? {}).by
      const accepted = runtime.engine.acceptTicket(id, by).accepted!
      return { accepted: true, by: accepted.by, at: accepted.at }
    },
    'POST tickets/:id/promote': async ({ params, body }) => {
      const id = ticket(params.id)
      const { by } = z.object({ by: z.string().trim().min(1).max(80).default('owner') }).strict().parse(await body() ?? {})
      if (!runtime.engine.promote) throw new UserError('speculativeUnavailable')
      return { promoted: true, speculative: runtime.engine.promote(id, by).speculative! }
    },
    'POST tickets/:id/discard': async ({ params, body }) => {
      const id = ticket(params.id)
      const { by, reason } = z.object({ by: z.string().trim().min(1).max(80).default('owner'), reason: z.string().trim().min(1).max(500).default('Discarded by owner') }).strict().parse(await body() ?? {})
      if (!runtime.engine.discard) throw new UserError('speculativeUnavailable')
      return { discarded: true, speculative: runtime.engine.discard(id, reason, by).speculative! }
    },
    // A person's message sent straight into a ticket (a task page's input): its worker takes it as a follow-up on the Thread
    // of the request that started it; an ended ticket resumes.
    'POST tickets/:id/messages': async ({ params, body }) => {
      const id = ticket(params.id)
      const message = z.object({ text: z.string().trim().min(1).max(20000), by: z.string().trim().regex(/^[A-Za-z0-9._-]{1,80}$/).default('owner') }).strict().parse(await body())
      return runtime.followUp(id, message.text, message.by)
    },
    // A person deletes a ticket that already ended: marked deleted, and its worktree and own unmerged branch cleaned up.
    // Read the cleanup from tickets/:id.
    'POST tickets/:id/delete': async ({ params, body }) => {
      const id = ticket(params.id)
      const by = z.object({ by: z.string().trim().regex(/^[A-Za-z0-9._-]{1,64}$/).default('person') }).strict().parse(await body().catch(() => ({})) ?? {}).by
      runtime.engine.deleteEnded(id, by)
      void runtime.executor.cleanupDeleted(id)
      return { deleted: true, ticketId: id }
    },
    // A person withdraws requests (a total manager's 「别做了」): nothing of them is evaluated or decided again, the tickets
    // they started stop at once and are deleted, and each deleted ticket's cleanup (worktree, its own branch) starts now and
    // is recorded on it (`deleted.cleanup`). Read the outcome from tickets/:id.
    'POST withdraw': async ({ body }) => {
      const request = WithdrawRequest.parse(await body())
      const threads = new Set(request.threads)
      for (const id of request.tickets) {
        const found = runtime.store.tickets.get(id)
        if (!found) throw new RouteError(404, 'Ticket not found')
        const origin = runtime.store.triggers.get(found.origin.triggerId)
        if (origin?.threads[0]) threads.add(threadKey(origin.threads[0]))
      }
      if (!threads.size) throw new RouteError(400, 'Name the threads or tickets to withdraw')
      const withdrawn = [...threads].map(key => runtime.engine.withdraw(key, request.by))
      for (const item of withdrawn) for (const id of item.tickets) void runtime.executor.cleanupDeleted(id)
      return { withdrawn }
    },
    'POST executor/pause': async ({ body }) => runtime.settings.pause(z.object({ paused: z.boolean() }).parse(await body()).paused, 'panel'),
    'PUT settings/:block': async ({ params, body }) => {
      const block = SettingsBlockSchema.parse(params.block)
      const known = !block.startsWith('source:') || runtime.sources.instances().some(instance => `source:${instance.id}` === block)
      if (!known) throw new RouteError(404, 'Source not found')
      const request = SaveRequest.parse(await body())
      if (block === 'source:github') {
        const candidate = z.object({ config: z.record(z.string(), z.unknown()).optional() }).safeParse(request.value)
        // Malformed block bodies are validated by Settings.save along with every other settings block.
        if (candidate.success) {
          const policies = GithubAccountsSchema.shape.repositories.parse(candidate.data.config?.repositories)
          await assertRepoPolicyTemplatesExist(policies)
        }
      }
      const saved = await runtime.settings.save(block, request.value, request.revision, 'panel')
      invalidateGuide()
      return saved
    },
    'PUT repos/policy': async ({ body }) => {
      const input = RepoVmPolicySchema.parse(await body(4096))
      const settings = store.settings()
      const github = settings.sources.github
      const revision = store.blockRevision('source:github')
      const nextRepositories = readRepoPolicies(settings)
      const repository = input.repository.toLowerCase()
      const index = nextRepositories.findIndex(policy => policy.repository.toLowerCase() === repository)
      const existing = nextRepositories[index]
      if (!github || !existing) throw new RouteError(404, `仓库 ${input.repository} 不在 GitHub 监听列表中`)
      const policy = compactRepoPolicy({ ...input, repository: existing.repository })
      await assertRepoPolicyTemplatesExist([policy])
      nextRepositories[index] = policy
      const saved = await runtime.settings.save('source:github', { ...github, config: { ...github.config, repositories: nextRepositories } }, revision, 'panel')
      invalidateGuide()
      return { policy, revision: saved.revision }
    },
    'GET policy/history': () => policyHistory(store, runtime.sources, policyVersion(store.settings())),
    'POST policy-sync/:id': async ({ params }) => ({ policy: await runtime.settings.sync(params.id) }),
    'POST setup/check': () => { runtime.checkSetup(); return { restarting: true } },
    'GET models': () => runtime.models(),
    'GET prompts': ({ query }) => { const { revision, offset } = PromptsQuery.parse(query); return promptsView(runtime, revision, offset) },
    'PUT prompts': async input => {
      const request = z.object({ config: z.unknown(), baseRevision: z.number().int().nonnegative() }).parse(await promptBody(input))
      return savePrompts(runtime, request.config, request.baseRevision, 'panel')
    },
    'POST prompts/preview': async input => runtime.prompts.preview(await promptBody(input)),
    'GET agents': () => {
      const { agents } = runtime
      const executor = store.settings().executor
      return {
        items: agents.listIdentities(),
        dispatchEnabled: true,
        memoryDistillEnabled: executor.memoryDistill !== false,
        repoDisabledRoles: agents.repositoryDisabledRoles(),
      }
    },
    'POST agents': async ({ body }) => {
      const { agents } = runtime
      const created = agents.createRole(CreateAgentBody.parse(await body(32_768)))
      return { agent: created }
    },
    'PUT agents/:id': async ({ params, body }) => {
      const { agents } = runtime
      const updated = agents.updateRole(params.id, UpdateAgentBody.parse(await body(32_768)))
      return { agent: updated }
    },
    'PUT agents/:id/team': async ({ params, body }) => {
      const repo = params.id.slice('worker:'.length)
      if (!params.id.startsWith('worker:') || !GITHUB_REPO_SLUG.test(repo)) throw new RouteError(400, 'Expected a repository worker ID')
      const { roleId, enabled } = z.object({ roleId: z.string().trim().min(1).max(40), enabled: z.boolean() }).strict().parse(await body(32_768))
      return runtime.agents.setRepositoryRoleEnabled(repo, roleId, enabled)
    },
    'DELETE agents/:id': ({ params }) => {
      const { agents } = runtime
      return agents.deleteRole(params.id)
    },
    'GET agents/:id/memory': ({ params, query }) => agentMemoryViewOf(runtime, params.id, { q: query.q, topic: query.topic }),
    'POST agents/:id/memory/reflect': ({ params }) => {
      const identity = runtime.agents.getIdentity(params.id)
      if (identity.kind === 'role') throw new RouteError(400, 'Role identities do not support reflection')
      return runtime.distiller.reflect(identity.id, 'manual')
    },
    'DELETE agents/:id/memory/observations/:observationId': ({ params }) => {
      const identity = runtime.agents.getIdentity(params.id)
      return runtime.memory.removeObservation(identity.id, params.observationId)
    },
    'DELETE agents/:id/memory/entries/:entryId': ({ params }) => {
      const { agents, memory } = runtime
      const identity = agents.getIdentity(params.id)
      return memory.removeEntry(identity.id, params.entryId)
    },
    'POST agents/:id/memory/undo': async ({ params, body }) => {
      const { agents, memory } = runtime
      const identity = agents.getIdentity(params.id)
      const { journalId } = UndoMemoryBody.parse(await body(4096))
      return memory.undo(journalId, identity.id)
    },
    // ACP VMs, their skills and the available images and repositories.
    'GET vms': async () => {
      const host = runtime.vmHost
      const githubRepos = configuredGithubRepos(runtime)
      const repoPolicies = readRepoPolicies(store.settings())
      if (!host) return { configured: false, versions: [], repos: [], githubRepos, skills: [], vms: [], repoPolicies, templates: [BASE_VM_TEMPLATE] }
      const [vms, templates] = await Promise.all([host.list(), host.listTemplates()])
      return { ...host.offer(), githubRepos, vms, repoPolicies, templates }
    },
    'POST vms/sync-config': async () => {
      const result = await vmHostOf(runtime).syncRuntimeConfig({ force: true, reason: 'manual' })
      invalidateGuide()
      return result
    },
    'POST vms': async ({ body }) => {
      const result = await vmHostOf(runtime).create(z.object({
        name: z.string(),
        repo: z.string(),
        github: z.string().trim().optional().transform(v => v || undefined),
        image: z.string().trim().optional().transform(v => v || undefined),
        autoInitRepo: z.boolean().optional(),
        maxWorkers: z.number().int().min(1).max(16).optional(),
        version: z.string().optional(),
        autostart: z.boolean().optional(),
        allow: VmAllowSchema.optional(),
      }).strict().parse(await body(4096)))
      invalidateGuide()
      return result
    },
    'POST vms/:id/bind': async ({ params, body }) => {
      const request = z.object({ github: z.string() }).strict().parse(await body(4096))
      const result = await vmHostOf(runtime).bind(params.id, request.github)
      invalidateGuide()
      return result
    },
    'POST vms/:id/delete': async ({ params }) => {
      const result = await vmHostOf(runtime).remove(params.id)
      invalidateGuide()
      return result
    },
    'POST vms/:id/skills/install': async ({ params, body }) => vmHostOf(runtime).installSkill(params.id, z.object({ name: z.string() }).strict().parse(await body(4096)).name),
    'POST vms/:id/skills/delete': async ({ params, body }) => vmHostOf(runtime).deleteSkill(params.id, z.object({ name: z.string() }).strict().parse(await body(4096)).name),
    'POST vms/:id/sync': ({ params }) => vmHostOf(runtime).sync(params.id),
    'POST vms/:id/update': async ({ params, body }) => vmHostOf(runtime).update(params.id, z.object({ version: z.string() }).strict().parse(await body(4096)).version),
    'GET template-sessions': () => ({ sessions: runtime.templateSessions ? runtime.templateSessions.list() : [] }),
    'POST template-sessions': async ({ body }) => {
      const request = z.object({
        baseImage: z.string().trim().max(120).optional(),
        github: z.string().trim().max(200).optional(),
        prompt: z.string().trim().max(16_000).optional(),
        memoryMB: z.number().int().min(256).max(65_536).optional(),
        cpus: z.number().min(0.5).max(64).optional(),
      }).strict().parse(await body(32_768))
      return { session: await templateSessionsOf(runtime).create(request) }
    },
    'GET template-sessions/:id': ({ params }) => ({ session: templateSessionsOf(runtime).get(params.id) }),
    'POST template-sessions/:id/messages': async ({ params, body }) => {
      const request = z.object({ text: z.string().trim().min(1).max(16_000) }).strict().parse(await body(32_768))
      return { session: await templateSessionsOf(runtime).sendMessage(params.id, request.text) }
    },
    'POST template-sessions/:id/commit': async ({ params, body }) => {
      const request = z.object({
        name: z.string().trim().min(1).max(64),
        tag: z.string().trim().max(64).optional(),
        description: z.string().trim().max(300).optional(),
        dockerfile: z.string().max(65_536).optional(),
        cleanup: z.boolean().optional(),
        destroyBox: z.boolean().optional(),
        allow: VmAllowSchema.optional(),
      }).strict().parse(await body(98_304))
      return templateSessionsOf(runtime).commit(params.id, request)
    },
    'DELETE template-sessions/:id': ({ params }) => templateSessionsOf(runtime).remove(params.id),
    'GET tasks/overview': () => {
      const settings = runtime.store.settings()
      const environments = settings.executor.environments ?? []
      const allTickets = runtime.store.tickets.list().filter(item => !item.deleted)
      const byLocalThread = indexTicketsByLocalThread(runtime, allTickets)
      const view = snapshot(views(runtime))
      const boardOptions: BoardClassifyOptions = { includeTeamActivity: false, environments }
      const coveredTicketIds = new Set<string>()
      const items: TaskOverviewSummary[] = []

      for (const thread of summaries(runtime.local.state)) {
        const info = classifyLocalThread(runtime, view, thread, allTickets, { ...boardOptions, byLocalThread })
        for (const t of info.tickets) coveredTicketIds.add(t.id)
        const tk = info.latestTicket
        const updatedAt = info.latestUpdatedAt && info.latestUpdatedAt > thread.updatedAt ? info.latestUpdatedAt : thread.updatedAt
        items.push({
          key: `local:${thread.id}`,
          id: `local:${thread.id}`,
          localThreadId: thread.id,
          source: LOCAL,
          title: thread.title,
          at: thread.at,
          updatedAt,
          column: info.column,
          stageKind: info.stageKind,
          ...(tk ? {
            ticketId: tk.id,
            ...(tk.vm ? { vm: tk.vm } : {}),
            ...(tk.repository ? { repository: tk.repository } : {}),
            ...(tk.pull ? { pull: tk.pull } : {}),
            ...(tk.watchdog?.active ? { watchdog: tk.watchdog.active } : {}),
            ...(tk.speculative ? { speculative: tk.speculative } : {}),
          } : {}),
        })
      }

      for (const tk of allTickets) {
        if (coveredTicketIds.has(tk.id)) continue
        const source = tk.mandate.actor.source || tk.channels[0]?.source || 'github'
        const { column, stageKind, detail } = classifyTicketForBoard(runtime, view, tk, undefined, boardOptions)
        items.push({
          key: `ticket:${tk.id}`,
          id: `ticket:${tk.id}`,
          ticketId: tk.id,
          source,
          title: tk.title,
          at: tk.createdAt,
          updatedAt: tk.updatedAt,
          column,
          stageKind,
          ...(detail.vm ? { vm: detail.vm } : {}),
          ...(detail.repository ? { repository: detail.repository } : {}),
          ...(detail.pull ? { pull: detail.pull } : {}),
          ...(detail.watchdog?.active ? { watchdog: detail.watchdog.active } : {}),
          ...(detail.speculative ? { speculative: detail.speculative } : {}),
        })
      }

      items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

      const sourceSet = new Set<string>()
      for (const [id, s] of Object.entries(settings.sources ?? {})) {
        if (s?.enabled) sourceSet.add(id)
      }
      if (typeof runtime.local?.config === 'function' && runtime.local.config(LOCAL)) {
        sourceSet.add(LOCAL)
      }
      for (const item of items) sourceSet.add(item.source)
      const preferred = ['local', 'telegram', 'github', 'feishu', 'chat']
      const sources = [
        ...preferred.filter(id => sourceSet.has(id)),
        ...[...sourceSet].filter(id => !preferred.includes(id)).sort(),
      ]
      return { items, sources }
    },
    'GET tasks/overview/:key': ({ params }) => {
      const rawKey = params.key
      if (rawKey.startsWith('local:')) {
        const id = LocalId.parse(rawKey.slice('local:'.length))
        const thread = threadOf(runtime.local.state, id)
        if (!thread) throw new RouteError(404, 'Task not found')
        const allTickets = runtime.store.tickets.list().filter(item => !item.deleted)
        const info = classifyLocalThread(runtime, snapshot(views(runtime)), thread, allTickets)
        const updatedAt = info.latestUpdatedAt && info.latestUpdatedAt > thread.updatedAt ? info.latestUpdatedAt : thread.updatedAt
        return {
          key: `local:${id}`,
          source: LOCAL,
          localThreadId: id,
          title: thread.title,
          at: thread.at,
          updatedAt,
          entries: entriesOf(runtime.local.state, id).map(e => ({ id: e.id, role: e.role, text: e.text, at: e.at })),
          column: info.column,
          stageKind: info.stageKind,
          ...(info.latestTicket ? { latestTicket: info.latestTicket } : {}),
          ...(info.latestTicket?.speculative ? { speculative: info.latestTicket.speculative } : {}),
        }
      }
      if (rawKey.startsWith('ticket:')) {
        const ticketId = rawKey.slice('ticket:'.length)
        if (!ticketId) throw new RouteError(400, 'Invalid ticket key')
        const tk = runtime.store.tickets.get(ticketId)
        if (!tk || tk.deleted) throw new RouteError(404, 'Ticket not found')
        const source = tk.mandate.actor.source || tk.channels[0]?.source || 'github'
        const { column, stageKind, detail } = classifyTicketForBoard(runtime, snapshot(views(runtime)), tk)
        const entries: TaskOverviewEntry[] = []
        const seenTriggerIds = new Set<string>()
        const actorOf = (trig: { actor: { id: string; username?: string }; meta?: Record<string, unknown> }) => {
          if (trig.meta?.panelFollowUp && trig.actor.id === 'owner') return undefined
          return trig.actor.username ? `@${trig.actor.username}` : trig.actor.id || undefined
        }
        const origin = runtime.store.triggers.get(tk.origin.triggerId)
        if (origin && !tk.inputs.some(inp => (inp.kind === 'trigger' || inp.kind === 'resumed') && inp.triggerId === origin.id)) {
          seenTriggerIds.add(origin.id)
          const actor = actorOf(origin)
          entries.push({ id: `trig:${origin.id}`, role: 'user', ...(actor ? { actor } : {}), text: origin.text, at: origin.at })
        }
        for (const inp of tk.inputs) {
          if (inp.kind === 'trigger' || inp.kind === 'resumed') {
            if (seenTriggerIds.has(inp.triggerId)) continue
            const trig = runtime.store.triggers.get(inp.triggerId)
            if (!trig) continue
            seenTriggerIds.add(trig.id)
            const actor = actorOf(trig)
            entries.push({ id: `inp:${inp.id}`, role: 'user', ...(actor ? { actor } : {}), text: trig.text, at: trig.at || inp.at })
          } else if (inp.kind === 'text' || inp.kind === 'note') {
            entries.push({ id: `inp:${inp.id}`, role: inp.kind === 'note' ? 'agent' : 'user', text: inp.text, at: inp.at })
          }
        }
        for (const a of tk.assignments) {
          if (a.report?.summary) {
            entries.push({ id: `rep:${a.id}`, role: 'agent', text: a.report.summary, at: a.report.at })
          }
        }
        entries.sort((a, b) => a.at.localeCompare(b.at))
        return {
          key: `ticket:${tk.id}`,
          source,
          title: tk.title,
          at: tk.createdAt,
          updatedAt: tk.updatedAt,
          entries,
          column,
          stageKind,
          latestTicket: detail,
          ...(detail.speculative ? { speculative: detail.speculative } : {}),
        }
      }
      throw new RouteError(400, 'Invalid task overview key')
    },
    'POST local/threads': async ({ body }) => {
      const request = NewTask.parse(await body(LOCAL_TEXT_MAX * 4 + 1024))
      return createTask(runtime, request.text, request.title, { repository: request.repository, environment: request.environment })
    },
    'POST local/threads/:id/messages': async ({ params, body }) => {
      const id = LocalId.parse(params.id)
      if (!hasThread(runtime.local.state, id)) throw new RouteError(404, 'Task not found')
      const request = NewMessage.parse(await body(LOCAL_TEXT_MAX * 4 + 1024))
      return { id, entry: await submitLocal(runtime, id, request.text, 'message') }
    },
  }
}
function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}
function match(table: Routes, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { run: run as (input: Input<keyof Api>) => unknown, params }
  }
  return undefined
}
/** The part of DSH's Host Connection service the management routes use: its Host/Origin fence and browser or API authentication. */
interface ConnectionAdmission { admit(request: Pick<IncomingMessage, 'headers'>): { peer: { principal: { kind: string } } } | { rejection: number } }
/**
 * Whether a management request comes from an authenticated owner: the DSH browser cookie of the panel, or the API cookie a
 * program got from DSH's `/connect` with the launch token. Answers the HTTP status to refuse with, or undefined to proceed.
 */
export function ownerRejection(connection: ConnectionAdmission | undefined, req: Pick<IncomingMessage, 'headers'>): number | undefined {
  if (!connection) return 401
  const admission = connection.admit(req)
  if ('rejection' in admission) return admission.rejection
  return admission.peer.principal.kind === 'owner' ? undefined : 403
}
export function registerHttp(ctx: Context, runtime: HttpHost): () => void {
  // Management routes pass the same-origin fence and DSH's owner authentication, even off loopback.
  const connection = () => (typeof ctx.get === 'function' ? ctx.get('connection') : undefined) as ConnectionAdmission | undefined
  if (ctx.webServer.host !== '127.0.0.1' && !connection()) throw new Error('Orchestrator management off loopback requires the DSH Connection service')
  const table = routes(ctx, runtime)
  const disposers = [
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (req.method === 'POST' && url.pathname === GITHUB_WEBHOOK_PATH) {
        try { await runtime.ready; await runtime.githubWebhook.handleHttp(req, res) }
        catch { if (!res.headersSent) json(res, 503, { error: 'Webhook unavailable' }) }
        return
      }
      if (/^\/orchestrator\/x\/drafts(?:\/|$)/.test(url.pathname)) url.pathname = url.pathname.replace('/orchestrator/', '/orchestrator/api/')
      if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
      // A host composed without DSH's Connection service (test fixtures) can only listen on loopback, checked above.
      const service = connection()
      if (!sameOrigin(req, ctx.webServer.port, service !== undefined)) { json(res, 403, { error: 'Same-origin management request required' }); return }
      const speculativeWrite = req.method === 'POST' && /^\/orchestrator\/api\/tickets\/[^/]+\/(promote|discard)$/.test(url.pathname)
      const vmAdminWrite = (req.method === 'POST' || req.method === 'DELETE')
        && /^\/orchestrator\/api\/(vms|template-sessions)(\/|$)/.test(url.pathname)
      const webhookAdmin = /^\/orchestrator\/api\/github\/webhook(?:\/|$)/.test(url.pathname)
      const tunnelAdmin = /^\/orchestrator\/api\/tunnels(?:\/|$)/.test(url.pathname)
      const xDraftAdmin = /^\/orchestrator\/api\/x\/drafts(?:\/|$)/.test(url.pathname)
      const xCredentialAdmin = /^\/orchestrator\/api\/credentials\/x(?:\/|$)/.test(url.pathname)
      const memoryAdmin = (req.method === 'POST' || req.method === 'DELETE')
        && /^\/orchestrator\/api\/agents\/[^/]+\/memory\/(reflect|observations(?:\/|$))/.test(url.pathname)
      const teamAdmin = req.method === 'PUT' && /^\/orchestrator\/api\/agents\/[^/]*\/team$/.test(url.pathname)
      const notificationAdmin = /^\/orchestrator\/api\/notifications(?:\/|$)/.test(url.pathname)
      const refused = service || speculativeWrite || vmAdminWrite || webhookAdmin || tunnelAdmin || xDraftAdmin || xCredentialAdmin || memoryAdmin || teamAdmin || notificationAdmin ? ownerRejection(service, req) : undefined
      if (refused !== undefined) { json(res, refused, { error: refused === 403 ? 'Owner access required' : 'Authentication required' }); return }
      try {
        await runtime.ready
        const route = match(table, req.method ?? 'GET', url.pathname.slice('/orchestrator/api/'.length).split('/'))
        if (!route) throw new RouteError(404, 'Unknown operation')
        const query = Object.fromEntries(url.searchParams)
        json(res, 200, await route.run({ params: route.params as never, query, body: (maxBytes, allowEmpty) => readBody(req, maxBytes, allowEmpty) }))
      } catch (error) { json(res, ...failure(error)) }
    } })]
  return () => { for (const dispose of disposers) dispose() }
}

/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, StateView, TicketPageView } from './http.ts'
import type { WatchdogBadge } from './watchdog.ts'
export type { WatchdogMode, WatchdogSignal, WatchdogAction, WatchdogVerdict, WatchdogEvent, WatchdogBadge, WatchdogTicketView } from './watchdog.ts'
import type { HistoryView } from './settings-history.ts'
import type { LocalKanbanColumn, LocalPullSummary, LocalStageKind, LocalTicketDetail,
  TicketDistilledSummary, TicketTeamActivitySummary, TicketTeamRoleSummary } from '../sources/local-store.ts'
import type { TicketSpeculative } from '../core/index.ts'
export type { SpeculativeState, TicketSpeculative } from '../core/index.ts'
import type { OverviewView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { TicketListView } from './views/tickets.ts'
import type { TicketTimelineView } from './views/timeline.ts'
import type { OwnerNotifyResult, OwnerNotifyTest, OwnerNotifyUpdate, OwnerNotifyView } from './owner-notify.ts'
import type { CredentialSource } from '../infra/credentials.ts'
import type { XAccountProfile, XDraft, XProviders } from '../sources/x.ts'
export type { XAccountProfile, XDraft } from '../sources/x.ts'
import type { RuntimeConfigSyncResult, VmTemplateSummary, VmView } from './vm-host.ts'
import type { GithubWebhookMode, RepoVmPolicy } from '../deployment.ts'
export type { RepoVmPolicy, RepoVmMode } from '../deployment.ts'
export type { VmTemplateSummary } from './vm-host.ts'
export type { TicketVmEphemeralView } from './views/records.ts'
export type { TicketTimelineEvent, TicketTimelineView } from './views/timeline.ts'
export type { OwnerNotifyConfig, OwnerNotifyResult, OwnerNotifyTest, OwnerNotifyUpdate, OwnerNotifyView } from './owner-notify.ts'
import type { TemplateBuildSession, TemplateCommandRun, TemplateRecord, TemplateSessionMessage } from './template-sessions.ts'
import type { AgentIdentityKind, AgentIdentityView, CreateRoleInput, UpdateRolePatch } from './agents.ts'
import type { MemoryObservation } from './memory.ts'
import type { ReflectResult } from './memory-distill.ts'

export type AgentMemoryObservationView = MemoryObservation

export type {
  AgentIdentityKind,
  AgentIdentityView,
  CreateRoleInput,
  UpdateRolePatch,
  TemplateBuildSession,
  TemplateCommandRun,
  TemplateRecord,
  TemplateSessionMessage,
  TicketDistilledSummary,
  TicketTeamActivitySummary,
  TicketTeamRoleSummary,
}

export interface AgentMemoryEntryView {
  id: string
  text: string
  updated: string
  sources: string[]
  topics: string[]
  score?: number
}

export interface AgentMemoryTopicHitView {
  slug: string
  snippet: string
  chars: number
}

export interface AgentMemoryJournalView {
  journalId: string
  at: string
  agentId: string
  action: 'add' | 'revise' | 'remove' | 'undo'
  entryId: string
  beforeText?: string
  afterText?: string
  topicSlug?: string
  ticketId?: string
  repository?: string
  reason: string
  undone: boolean
  undoneAt?: string
}

export interface AgentMemoryView {
  agent: AgentIdentityView
  inlineChars: number
  inlineLimit: number
  entries: AgentMemoryEntryView[]
  observations: AgentMemoryObservationView[]
  lastReflectedAt?: string | null
  topics: { slug: string; chars: number }[]
  topicHits: AgentMemoryTopicHitView[]
  selectedTopic?: { slug: string; content: string; chars: number } | null
  journal: AgentMemoryJournalView[]
  /** The experience block a new Session of this identity freezes into its prompt now (orchestrator and repository workers). */
  frozen?: string
}

export interface TelegramCredentialView {
  ref: string
  configured: boolean
  source?: CredentialSource
  writable: boolean
}

export type GithubCredentialView = TelegramCredentialView

export interface XNewsLiquidCredentialView extends TelegramCredentialView {
  baseUrl: string
  verifiedAt?: string
}

export interface XCredentialView {
  configured: boolean
  authToken: TelegramCredentialView
  ct0: TelegramCredentialView
  account?: XAccountProfile
  readProvider: 'cookie' | 'newsliquid'
  providers: XProviders
  newsliquid: XNewsLiquidCredentialView
}

export interface GithubRepositoryOption {
  fullName: string
  private: boolean
  push: boolean
}

export interface GithubRepositoriesView {
  configured: boolean
  repositories: GithubRepositoryOption[]
}

export interface TaskOverviewSummary {
  key: string
  id: string
  localThreadId?: string
  ticketId?: string
  source: string
  title: string
  at: string
  updatedAt: string
  column: LocalKanbanColumn
  stageKind: LocalStageKind
  vm?: string
  repository?: string
  pull?: LocalPullSummary
  watchdog?: WatchdogBadge
  speculative?: TicketSpeculative
}

export interface TaskOverviewEntry {
  id: string
  role: 'user' | 'agent'
  actor?: string
  text: string
  at: string
}

export interface TaskOverviewPage {
  key: string
  source: string
  localThreadId?: string
  title: string
  at: string
  updatedAt: string
  entries: TaskOverviewEntry[]
  column: LocalKanbanColumn
  stageKind: LocalStageKind
  latestTicket?: LocalTicketDetail
  speculative?: TicketSpeculative
}
export type TaskOverviewDetail = TaskOverviewPage

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
interface Paged { offset?: number; limit?: number }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'

export interface GithubWebhookStatusView {
  mode: GithubWebhookMode
  status: 'off' | 'starting' | 'ready' | 'error'
  callbackUrl: string | null
  cloudflaredAvailable: boolean
  secretConfigured: boolean
  lastDeliveryAt: string | null
  lastEvent: string | null
  events: string[]
  deliveryCount: number
  error?: string
  repoHooks: {
    repository: string
    status: 'synced' | 'verified' | 'manual_required' | 'error' | 'pending'
    hookId?: number
    syncedAt?: string
    error?: string
  }[]
}

export interface VmPreviewTunnelView {
  id: string
  box: string
  port: number
  status: 'starting' | 'ready'
  tunnelHost: string | null
  createdAt: number
  lastActivityAt: number
  idleTimeoutMs: number | null
  protected: boolean
}

export interface TunnelsView {
  webhook: GithubWebhookStatusView
  previews: {
    configured: boolean
    cloudflaredAvailable: boolean
    maxPreviews: number
    items: VmPreviewTunnelView[]
    error?: string
  }
}

export interface Api {
  'GET state': { response: StateView }
  'GET x/drafts': { query?: { threadKey?: string; ticketId?: string; status?: XDraft['status'] }; response: XDraft[] }
  'POST x/drafts/:id/send': { body?: { text?: string }; response: XDraft }
  'POST x/drafts/:id/discard': { response: XDraft }
  'GET overview': { query?: { refresh?: '1' }; response: OverviewView }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  'GET notifications': { response: OwnerNotifyView }
  'PUT notifications': { body: OwnerNotifyUpdate; response: OwnerNotifyView }
  'POST notifications/test': { body: OwnerNotifyTest; response: OwnerNotifyResult }
  'GET credentials/x': { response: XCredentialView }
  'PUT credentials/x': { body: { authToken: string; ct0: string } | { rawCookie: string }; response: XCredentialView }
  'POST credentials/x/verify': { response: XCredentialView }
  'DELETE credentials/x': { response: XCredentialView }
  'PUT credentials/x/newsliquid': { body: { token: string }; response: XCredentialView }
  'POST credentials/x/newsliquid/verify': { response: XCredentialView }
  'DELETE credentials/x/newsliquid': { response: XCredentialView }
  'GET credentials/telegram': { response: TelegramCredentialView }
  'PUT credentials/telegram': { body: { token: string }; response: TelegramCredentialView }
  'DELETE credentials/telegram': { response: TelegramCredentialView }
  'GET credentials/github': { response: GithubCredentialView }
  'PUT credentials/github': { body: { token: string }; response: { ok: true; ref: string; configured: true; restarting: boolean } }
  'DELETE credentials/github': { response: { ok: true; ref: string; configured: false; restarting: boolean } }
  'GET github/repositories': { query?: { refresh?: '1' }; response: GithubRepositoriesView }
  'POST github/repositories': { body: { token?: string; refresh?: boolean }; response: GithubRepositoriesView }
  'GET github/webhook': { response: GithubWebhookStatusView }
  'POST github/webhook/sync': { body?: { repositories?: string[] }; response: GithubWebhookStatusView }
  'POST github/webhook/rotate-secret': { response: { secret: string; status: GithubWebhookStatusView } }
  'GET tunnels': { response: TunnelsView }
  'POST tunnels/previews/:id/links': { body?: { ttlSeconds?: number | null; confirm?: boolean; reusable?: boolean }; response: { url: string; expiresAt?: number | null } }
  'DELETE tunnels/previews/:id': { response: { stopped: true; id: string } }
  'POST tunnels/webhook/stop': { response: { stopped: boolean; revision: number } }
  'POST tunnels/stop-all': { response: { webhookStopped: boolean; previewsStopped: string[]; skippedProtected: string[]; errors: string[] } }
  'POST sources/:id/labels': { response: { added: string[] } }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  'GET tickets': { query?: Paged & { state?: TicketFilter }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  'GET tickets/:id/timeline': { response: TicketTimelineView }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/stop': { response: { stopped: true } }
  'POST tickets/:id/accept': { body: { by?: string }; response: { accepted: true; by: string; at: string } }
  'POST tickets/:id/promote': { body: { by?: string }; response: { promoted: true; speculative: TicketSpeculative } }
  'POST tickets/:id/discard': { body: { by?: string; reason?: string }; response: { discarded: true; speculative: TicketSpeculative } }
  'POST tickets/:id/delete': { body: { by?: string }; response: { deleted: true; ticketId: string } }
  'POST tickets/:id/messages': { body: { text: string; by?: string }; response: { sent: true; ticketId: string; thread: string; messageId: string; resumed: boolean } }
  'POST withdraw': { body: { threads?: string[]; tickets?: string[]; by?: string }; response: { withdrawn: { thread: string; triggers: string[]; tickets: string[] }[] } }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  /** `executor` settings include the defaulted `autoPreview` mode. `source:github` repository rows can override it. */
  'PUT settings/:block': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  'PUT repos/policy': { body: RepoVmPolicy; response: { policy: RepoVmPolicy; revision: number } }
  'GET policy/history': { response: HistoryView }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: true } }
  'GET models': { response: ModelCatalog }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'PUT prompts': { body: { config: PromptConfig; baseRevision: number }; response: { revision: number; context_delivery: Delivery } }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
  'GET tasks/overview': { response: { items: TaskOverviewSummary[]; sources: string[] } }
  'GET tasks/overview/:key': { response: TaskOverviewPage }
  'POST local/threads': { body: { text: string; title?: string; repository?: string; environment?: string }; response: { id: string; entry: string } }
  'POST local/threads/:id/messages': { body: { text: string }; response: { id: string; entry: string } }
  /** Static Agent identities and per-identity distilled experience memories (agents.ts, memory.ts). */
  'GET agents': { response: { items: AgentIdentityView[]; dispatchEnabled: boolean; memoryDistillEnabled: boolean; repoDisabledRoles: Record<string, string[]> } }
  'POST agents': { body: CreateRoleInput; response: { agent: AgentIdentityView } }
  'PUT agents/:id': { body: UpdateRolePatch; response: { agent: AgentIdentityView } }
  'PUT agents/:id/team': { body: { roleId: string; enabled: boolean }; response: { repo: string; disabledRoles: string[] } }
  'DELETE agents/:id': { response: { deleted: string; archived?: string } }
  'GET agents/:id/memory': { query?: { q?: string; topic?: string }; response: AgentMemoryView }
  'POST agents/:id/memory/reflect': { response: ReflectResult }
  'DELETE agents/:id/memory/observations/:observationId': { response: { removed: string } }
  'DELETE agents/:id/memory/entries/:entryId': { response: { removed: string; journalId: string } }
  'POST agents/:id/memory/undo': { body: { journalId: string }; response: { undone: string; journalId: string; agentId: string } }
  /** The VMs page (stage 4, vm-host.ts). */
  'GET vms': { response: { configured: boolean; versions: string[]; repos: string[]; githubRepos: string[]; skills: string[]; vms: VmView[]; repoPolicies: RepoVmPolicy[]; templates: VmTemplateSummary[] } }
  'POST vms/sync-config': { response: RuntimeConfigSyncResult }
  'POST vms': { body: { name: string; repo: string; github?: string; image?: string; autoInitRepo?: boolean; maxWorkers?: number; version?: string; autostart?: boolean; allow?: string[] }; response: { id: string; port: number; version: string | null; steps: string[] } }
  'POST vms/:id/bind': { body: { github: string }; response: { id: string; github: string | null; repository: string } }
  'POST vms/:id/delete': { response: { id: string; deleted: true; box: number } }
  'POST vms/:id/skills/install': { body: { name: string }; response: { name: string; installed: true } }
  'POST vms/:id/skills/delete': { body: { name: string }; response: { name: string; deleted: true } }
  'POST vms/:id/sync': { response: { id: string; before: string; after: string; commits: number } }
  'POST vms/:id/update': { body: { version: string }; response: { id: string; before: string | null; after: string | null; runtime: string; ms: number } }
  /** Environment template builder sessions (template-sessions.ts). */
  'GET template-sessions': { response: { sessions: TemplateBuildSession[] } }
  'POST template-sessions': { body: { baseImage?: string; github?: string; prompt?: string; memoryMB?: number; cpus?: number }; response: { session: TemplateBuildSession } }
  'GET template-sessions/:id': { response: { session: TemplateBuildSession } }
  'POST template-sessions/:id/messages': { body: { text: string }; response: { session: TemplateBuildSession } }
  'POST template-sessions/:id/commit': { body: { name: string; tag?: string; description?: string; dockerfile?: string; cleanup?: boolean; destroyBox?: boolean; allow?: string[] }; response: { template: TemplateRecord } }
  'DELETE template-sessions/:id': { response: { deleted: string } }
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RouteParams<K extends keyof Api> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']

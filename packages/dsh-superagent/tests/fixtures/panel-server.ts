/**
 * Typed fake management API server for panel tests. Implements every route in `src/app/api.ts` and records any
 * undeclared query parameter or body mismatch in `server.misuse`, which `usePanelServer` asserts is empty after each test.
 */
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { z } from 'zod'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { AgentIdentityView, AgentMemoryView, Api, ApiResponse, GithubRepositoryOption, GithubWebhookStatusView, RouteParams, TaskOverviewPage, TaskOverviewSummary, TunnelsView, XDraft } from '../../src/app/api.ts'
import type { OwnerNotifyResult, OwnerNotifyUpdate, OwnerNotifyView, TicketTimelineView, XAccountProfile, XCredentialView } from '../../src/app/api.ts'
import { SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInPart, builtInParts, composePrompt, composeSkill, defaultPrompts,
  environmentSection, policySection, promptParts } from '../../src/app/prompts.ts'
import type { DroppedReply, HistoryView, Problem, PromptsView, SetupView, SourceStatusRow, SourceView, StateView, ThreadPageView,
  ThreadRow, TicketPageView,
  TicketRow, TicketStage,
  TriggerRow } from '../../src/client/api.ts'
import { BASE_VM_TEMPLATE_IMAGE, compactRepoPolicy, GITHUB_REPO_SLUG, GithubConfigSchema, readRepoPolicies,
  RepoVmPolicySchema, SETUP_FIELDS } from '../../src/deployment.ts'
import type { CredentialSource } from '../../src/infra/credentials.ts'
import { EvalConfigSchema, ExecutorConfigSchema, PolicyConfigSchema, SettingsSchema } from '../../src/policy.ts'
import { SetupError, type SetupCode } from '../../src/setup.ts'
import { feishuChannel } from '../../src/sources/feishu-trigger.ts'
import { githubChannel } from '../../src/sources/github-trigger.ts'
import { feishuKind } from '../../src/sources/feishu.ts'
import { githubKind } from '../../src/sources/github.ts'
import type { Health } from '../../src/sources/host.ts'
import type { SourceKind } from '../../src/sources/kind.ts'
import type { LocalThreadPage, LocalThreadSummary } from '../../src/sources/local-store.ts'
import { TELEGRAM_TOKEN_PATTERN } from '../../src/sources/telegram-http.ts'
import { extractXCookies, XConfigSchema, XCredentialsInput, xNewsLiquidStatus, xNewsLiquidTarget, XNewsLiquidTokenInput, xProviders, xTextLength } from '../../src/sources/x.ts'
import { testDeployment } from './deployment.ts'

export const MEMBER = 'ou_alice'
const ALLOWED: Record<string, { id: string; name?: string }[]> = { feishu: [{ id: MEMBER, name: 'Alice' }], github: [{ id: 'alice' }] }
type Actor = TriggerRow['actor']
/** Resolve an actor display label using the fixture policy's allowed list or the source kind's unnamed fallback. */
export function actor(source: string, id: string, human = true): Actor {
  if (!id) return { source, id }
  const entry = ALLOWED[source]?.find(item => item.id.toLowerCase() === id.toLowerCase())
  const unnamed = source === 'feishu' ? feishuKind.policy?.unnamed : undefined
  const name = entry ? entry.name || entry.id : unnamed ? undefined : id
  return { source, id, name: name ? { zh: name, en: name } : human ? unnamed!.person : unnamed!.bot }
}
type TicketFields = Omit<TicketRow, 'stage' | 'action'>
const TICKET = {
  id: 't1', title: '修复回归', state: 'open', actions: { retry: false, stop: true, accept: false, remove: false, promote: false, discard: false }, strength: 'explicit', ended: undefined,
  attention: undefined, assignments: 1, inputs: 2, undelivered: 0, deliveryError: undefined, sessionId: 'worker-t1', directory: '/w/t1',
  summary: 'working on it', createdAt: '2026-09-22T00:00:00Z', updatedAt: '2026-09-23T00:00:00Z', deleted: null,
  threads: [{ key: 'github:42', source: 'github', title: '#42 Fix login', url: 'https://github.com/acme/widgets/pull/42',
    facts: { number: { value: '#42' }, ci: { label: { zh: 'CI 失败', en: 'CI failed' }, value: '1', problem: true } } }],
} satisfies TicketFields
export const ticketSummary = (fields: Partial<Omit<TicketFields, 'actions'>> & { actions?: Partial<TicketFields['actions']> } = {}, stage: TicketStage = { stage: 'working' }): TicketRow =>
  ({ ...TICKET, ...fields, ...stage, actions: { ...TICKET.actions, ...fields.actions } })
export const threadSummary = (fields: Partial<ThreadRow> = {}): ThreadRow => ({
  key: 'feishu:oc_1:om_root', source: 'feishu', title: '这个文案好奇怪', stage: 'subscribed', latest: undefined, lastAt: '2026-09-23T00:00:00Z',
  createdAt: '2026-09-22T00:00:00Z', subscriptions: 1, tickets: [{ id: 't1', title: '修复回归', state: 'open' }], evaluating: undefined,
  pending: 0, pollError: undefined, url: undefined, facts: { chat: { value: '团队群' } }, ...fields,
})
type TriggerFields = Partial<Omit<TriggerRow, 'disposition' | 'actions'>> & { disposition?: Partial<TriggerRow['disposition']> }
/** Build a trigger row on the default thread and compute `actions.requeue` using the host's eligibility rules. */
export function trigger(id: string, at: string, { disposition, ...fields }: TriggerFields = {}): TriggerRow {
  const row = { id, source: 'feishu', actor: actor('feishu', MEMBER), human: true, at, text: `message ${id}`, preview: `message ${id}`,
    url: undefined, threads: ['feishu:oc_1:om_root'], ...fields,
    disposition: { queued: false, evaluating: false, delivered: false, filtered: undefined, fanout: [], handbacks: [], decision: undefined,
      ...disposition } }
  return { ...row, actions: { requeue: requeueable(row) } }
}
const requeueable = ({ human, disposition: d }: Pick<TriggerRow, 'human' | 'disposition'>) => human && !d.queued && !d.evaluating
  && (!!d.filtered || d.decision?.outcome === 'unavailable' || d.delivered || (d.fanout.length > 0 && !d.decision))
type SearchItem = ApiResponse<'GET search'>['items'][number]
export function found(id: string, at: string, { threadTitle, filtered,
  ...fields }: TriggerFields & { threadTitle?: string; filtered?: string } = {}): SearchItem {
  const { text: _text, ...result } = trigger(id, at, fields)
  return filtered === undefined ? { ...result, threadTitle } : { ...result, threadTitle: undefined, filtered }
}
export const promptVersion = (revision: number, config: PromptsView['current']['config']): PromptsView['current'] =>
  ({ revision, previousRevision: revision ? revision - 1 : null, savedAt: '', source: 'panel', config })
/** Build a dropped outbound reply fixture (`feishu` replies to `oc_1`/`om_root`; `github` comments on PR #42). */
export const droppedReply = (id: string, hoursAgo: number, source: 'feishu' | 'github', reason: DroppedReply['dropped']['reason'],
  { ticket, thread }: { ticket?: DroppedReply['ticket']; thread?: false } = {}): DroppedReply => ({
  id, preview: `Reply ${id}`, kind: 'reply',
  channel: source === 'feishu' ? feishuChannel('oc_1', 'om_root') : githubChannel(42),
  dropped: { at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), reason }, ...ticket ? { ticket } : {},
  ...thread === false ? {} : { thread: source === 'feishu' ? 'feishu:oc_1:om_root' : 'github:42' },
})
const dayAgo = () => new Date(Date.now() - 86_400_000).toISOString()
export const problemOf = (code: SetupCode, values: Record<string, string> = {}) => new SetupError(code, values).problem
// The kinds' configurations differ, and the fake reads them only as the records the views carry.
const KINDS = [feishuKind, githubKind] as unknown as SourceKind[]
export const MACHINE = { stateDir: '/srv/dsh-superagent', promptMaxChars: 100000, admissionContextMaxPages: 10,
  admissionContextTimeoutMs: 15000 }
const WEBHOOK_OFF: GithubWebhookStatusView = { mode: 'off', status: 'off', callbackUrl: null, cloudflaredAvailable: false,
  secretConfigured: false, lastDeliveryAt: null, lastEvent: null, events: [], deliveryCount: 0, repoHooks: [] }

type Settings = ReturnType<typeof SettingsSchema.parse>
export interface PanelServer {
  kinds: SourceKind[]
  telegramCredentials: Record<string, { value?: string; env?: string; writable?: boolean }>
  githubCredentials: Record<string, { value?: string; env?: string; writable?: boolean }>
  githubRepositories: GithubRepositoryOption[]
  githubWebhook?: GithubWebhookStatusView
  tunnelPreviews?: TunnelsView['previews']
  vmCounts: Record<string, number>
  joined?: Record<string, string>; joining?: Record<string, string>
  joinError?: string
  settings: Settings; revisions: Record<string, number>
  prompts: PromptsView
  tickets: { open: TicketRow[]; ended: TicketRow[] }; ticketDetails: Record<string, TicketPageView>
  threads: ThreadRow[]
  localThreads: LocalThreadSummary[]
  localEntries?: LocalThreadPage['entries']
  overviewTasks?: TaskOverviewSummary[]
  overviewPages?: Record<string, TaskOverviewPage>
  agents: AgentIdentityView[]
  repoDisabledRoles?: Record<string, string[]>
  agentMemories: Record<string, Omit<AgentMemoryView, 'agent'>>
  loadVms?: StateView['load']['vms']
  vmsPage?: ApiResponse<'GET vms'>
  models?: ApiResponse<'GET models'>
  threadPages: (key: string, query: { before?: string; around?: string }) => ThreadPageView | undefined
  person: TicketRow[]; search: Pick<ApiResponse<'GET search'>, 'items' | 'threads'>; history: HistoryView
  requests: { path: string; method: string; body?: unknown }[]
  /** Requests with undeclared query params or invalid body presence; asserted empty after each test. */
  misuse: string[]
  queued: Set<string>
  searching?: (query: string) => Promise<void>
  setup: SetupView
  health: Record<string, Health>
  /** When true, all API requests return an empty 404 to simulate the host plugin being stopped. */
  down: boolean
  /** Count of responses not yet consumed by the client. */
  pending: number
  form?: ConfigForm<Record<string, unknown>> | undefined
  opened: string[]
  openVmEnabled?: boolean
  openedVms: { vmId?: string; subtab?: string; intent?: { bindGithub?: string; filterRepo?: string; tab?: 'vms' | 'templates' } }[]
  dropped: DroppedReply[]
  /** Poll runs (`activity`) and accepted Triggers (`recent`) `GET sources` lists per Source id; none when unset. */
  sourceActivity?: Record<string, SourceStatusRow['activity']>
  sourceRecent?: Record<string, SourceStatusRow['recent']>
  /** Outbound request logs (`requests`) `GET sources` lists per Source id; none when unset. */
  sourceRequests?: Record<string, SourceStatusRow['requests']>
  failing: Extract<Problem, { kind: 'outgoing' }>['outgoing'][]
  xDrafts: XDraft[]
  xAccount?: XAccountProfile
  /** X cookies injected by environment variables: configured but not writable, so the panel cannot clear them. */
  xEnvCredentials?: boolean
  xNewsLiquid?: { ref: string; baseUrl: string; verifiedAt: string; source: CredentialSource }
  /** Refusal the next `POST x/drafts/:id/send` answers with, then cleared. */
  xSendRefusal?: { status: 409 | 429; error: string }
  /** Refusal the next `PUT credentials/x/newsliquid` answers with (e.g. the upstream verification failing), then cleared. */
  xNewsLiquidRefusal?: { status: 400 | 502; error: string }
  /** `GET notifications` state; credentials kept in clear here so `PUT` can mask them like the runtime does. */
  ownerNotify: { view: OwnerNotifyView; barkKey?: string; webhookToken?: string }
  /** `POST notifications/test` answer. */
  notifyResult: OwnerNotifyResult
  /** `GET tickets/:id/timeline` answers per ticket id; an empty timeline when unset. */
  timelines: Record<string, TicketTimelineView>
}
export let server: PanelServer

function resolved() {
  const accounts = server.setup.accounts
  return accounts ? testDeployment({ repository: accounts.repository, github: { cli: '/bin/false', login: accounts.agent, noreply: '' },
    ...accounts.feishu ? { feishu: { cli: '/bin/false', ...accounts.feishu } } : { feishu: undefined } }) : undefined
}
/** Default source health: paused during setup; Feishu defaults to `socket closed` unless overridden or paused by setup. */
function healthOf(name: string): Health {
  if (server.setup.problem) return { state: 'paused', detail: 'Waiting for setup', code: 'setupPending' }
  if (server.health[name]) return server.health[name]
  if (name !== 'feishu') return { state: 'ready', detail: '' }
  return server.setup.feishuProblem ? { state: 'paused', detail: server.setup.feishuProblem.detail } : { state: 'error',
    detail: 'socket closed' }
}
const problemOf_ = (id: string) => [server.setup.problem, server.setup.feishuProblem].find(item => item?.place === id) ?? undefined
function sourceSettings(): SourceView[] {
  return server.kinds.map(kind => {
    const config = kind.schema.parse(server.settings.sources[kind.kind]?.config ?? {})
    const problem = problemOf_(kind.kind)
    const { admission: _admission, ...part } = server.settings.policy.sources[kind.kind] ?? { allowed: [], admission: {} }
    const sync = kind.policy?.sync && { label: kind.policy.sync.label, ready: kind.policy.sync.ready(kind.policy.schema.parse(part)),
      health: server.health[`sync:${kind.kind}`] }
    const policy = kind.policy && { fields: kind.policy.fields, explicit: kind.policy.explicit, ...kind.policy.rows
      ? { rows: kind.policy.rows(config) } : {}, ...sync ? { sync } : {} }
    return { id: kind.kind, kind: kind.kind, title: kind.title, description: kind.description, installed: true,
      value: { enabled: server.settings.sources[kind.kind]?.enabled ?? (kind.enabledByDefault !== false), config },
        revision: server.revisions[`source:${kind.kind}`] ?? 0,
      restarts: SETUP_FIELDS[kind.kind] ?? [], fields: kind.fields, facts: kind.facts?.(resolved()) ?? {},
      labels: kind.kind === 'feishu' ? { oc_team: '团队群', oc_other: '另一个群', ...server.joined } : {},
      ...(kind.kind === 'github' ? {
        vmCounts: server.vmCounts,
        ...(server.setup.accounts?.repositories?.length ? { resolvedRepositories: server.setup.accounts.repositories } : {}),
      } : {}),
      ...problem ? { problem } : {},
      ...policy ? { policy } : {} } as SourceView
  })
}
function sourceStatuses(): SourceStatusRow[] {
  return server.kinds.map(kind => {
    const enabled = server.settings.sources[kind.kind]?.enabled ?? (kind.enabledByDefault !== false)
    const health = kind.health.map(name => ({ name, ...healthOf(name) }))
    const problem = problemOf_(kind.kind)
    const state = !enabled ? 'off' : problem || health.some(item => item.state === 'error') ? 'error' : server.setup.problem ? 'setup'
      : health.some(item => item.state === 'starting') ? 'starting' : health.some(item => item.state === 'paused') ? 'paused' : 'ready'
    const feishu = kind.kind === 'feishu'
    return { id: kind.kind, title: kind.title, installed: true, enabled, state, health, ...problem ? { problem } : {},
      stats: { received: feishu ? 12 : 0, filtered: feishu ? 2 : 0, lastAt: '2026-09-23T00:00:00Z' },
      activity: server.sourceActivity?.[kind.kind] ?? [], recent: server.sourceRecent?.[kind.kind] ?? [],
      requests: server.sourceRequests?.[kind.kind] ?? [],
      filtered: feishu ? [] : [{ id: 'e9', at: '2026-09-23T00:02:00Z', actor: actor('github', 'someone'), preview: 'looks wrong',
        reason: { code: 'source_disabled' } }],
      dropped: server.dropped.filter(item => item.channel.source === kind.kind && item.dropped.at >= dayAgo()) }
  })
}
const stateView = (): StateView => ({
  setup: server.setup, load: { running: server.setup.problem ? 0 : 2, queued: 0, maxWorkers: server.settings.executor.maxWorkers,
    vms: server.loadVms ?? [] },
  masterId: 'master', paused: server.settings.paused,
  // The panel does not read health; the service script does.
  health: {},
  pendingXDraftCount: server.xDrafts.filter(draft => draft.status === 'pending').length,
  ...(server.xAccount ? { xMaxReplyLength: server.xAccount.maxReplyLength } : {}),
})
const settingsView = (): ApiResponse<'GET settings'> => {
  const environments = server.settings.executor.environments ?? []
  const vmRoots = [...new Set(environments.map(env => env.root))]
  const vmMode = environments.length > 0
  return {
    policyVersion: 'abcdef1234567890',
    blocks: { policy: { value: server.settings.policy, revision: server.revisions.policy ?? 0 },
      eval: { value: server.settings.eval, revision: server.revisions.eval ?? 0 },
      executor: { value: server.settings.executor, revision: server.revisions.executor ?? 0 } },
    sources: sourceSettings(),
    environment: {
      mode: vmMode ? 'vm' : 'local',
      root: vmMode ? (vmRoots[0] ?? '/home/ubuntu/workspace') : '/srv/dsh-superagent/work',
      ...(vmRoots.length > 0 ? { vmRoots } : {}),
      variables: [
        { owner: 'executor', enabled: true, variables: [{ key: 'DSH_SUPERAGENT_DIR', description: { zh: '工单的执行目录',
          en: 'The ticket directory' } },
          { key: 'DSH_SUPERAGENT_NAME', description: { zh: '工单短名', en: 'Short name' } }] },
        { owner: 'github', enabled: false, variables: [{ key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', description: { zh: '仓库',
          en: 'Repository' } }] }],
    },
  }
}
const overviewView = (): ApiResponse<'GET overview'> => {
  const { problem, feishuProblem } = server.setup
  const setup = problem ?? feishuProblem
  return {
    problems: [...setup ? [{ kind: 'setup' as const, ...setup }] : [],
      ...server.kinds.some(kind => (server.settings.sources[kind.kind]?.enabled ?? (kind.enabledByDefault !== false))) ? [] : [{ kind: 'no-source' as const }],
      ...feishuProblem || server.settings.sources.feishu?.enabled === false ? [] : [{ kind: 'source-error' as const, source: { id: 'feishu',
        title: { zh: '飞书', en: 'Feishu' },
        health: { name: 'feishu', state: 'error' as const, detail: 'socket closed' } } }],
      ...server.threads.filter(thread => thread.evaluating && thread.evaluating.deadline < new Date().toISOString())
        .map(thread => ({ kind: 'eval-overdue' as const, thread })),
      { kind: 'eval-unavailable' as const, decisionId: 'u1', thread: threadSummary(), reason: [{ code: 'timeout' }], triggerId: 'e3' },
      ...server.settings.paused ? [{ kind: 'executor-paused' as const }] : [],
      // As on the host, every entry in error that is not a Source's own, a Policy sync, or the individually listed unavailable Evals is a runtime-error.
      ...Object.entries(server.health).filter(([name, item]) => item.state === 'error' && !server.kinds.some(kind => kind.health.includes(name))
        && !name.startsWith('sync:') && name !== 'evals')
        .map(([name, item]) => ({ kind: 'runtime-error' as const, name, detail: item.detail })),
      ...Object.values(server.settings.policy.sources).some(part => part.allowed.length) ? [] : [{ kind: 'no-allowed' as const }],
      ...server.failing.map(outgoing => ({ kind: 'outgoing' as const, outgoing }))],
    person: server.person, executor: { running: 2, queued: 0, maxWorkers: server.settings.executor.maxWorkers, idle: 1 },
    flow: { received: 12, filtered: 2, triggers: 10, judged: 5, accepted: 1, evaluating: 0,
      dropped: server.dropped.filter(item => item.dropped.at >= dayAgo()).length },
    policyVersion: 'abcdef1234567890',
    guide: {
      model: { ready: true, providerCount: 1, defaultModel: 'deepseek/deepseek-chat', gatewaySynced: true },
      source: { ready: true, enabledCount: 1, repoCount: 1 },
      vm: { ready: true, configured: false, runningCount: 0, totalCount: 0, perTicketEnabled: false },
      completedCount: 3,
      totalSteps: 3,
    },
  }
}
export const acceptDecision = (): NonNullable<TicketPageView['decision']> => ({ id: 'd1', kind: 'accept', outcome: 'accept',
  reason: [{ code: 'explicitRouted' }], at: '2026-09-22T00:00:00Z', strength: 'explicit', ticketId: undefined,
  triggerIds: ['e1'], thread: 'feishu:oc_1:om_root', rules: [], preview: '@bot 修一下', ticketTitle: undefined })
const ticketDetail = (): TicketPageView => ({
  ...ticketSummary(), paused: false, decision: acceptDecision(), threads: [threadSummary()],
  mandate: { strength: 'explicit', policyVersion: 'abcdef1234567890', basis: { via: 'addressed', sender: 'Alice', addressed: 'mention' },
    actor: actor('feishu', MEMBER), scope: '修复登录页回归' },
  basis: { facts: [{ name: 'sender', value: 'Alice' }, { name: 'addressed', value: 'mention' }] },
  environment: [{ key: 'DSH_SUPERAGENT_DIR', value: '/w/t1', description: { zh: '执行目录', en: 'Directory' }, owner: 'executor' },
    { key: 'DSH_SUPERAGENT_GITHUB_NUMBER', value: '', description: { zh: '编号', en: 'Number' }, owner: 'github' }],
  channels: [{ source: 'feishu', url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1', label: { zh: '飞书消息',
    en: 'Feishu message' } },
    { source: 'github', url: 'https://github.com/acme/widgets/issues/42', label: { zh: 'GitHub #42', en: 'GitHub #42' } }],
  assignments: [{ id: 'a1', state: 'running', createdAt: '2026-09-22T00:00:00Z',
    startedAt: '2026-09-22T00:01:00Z',
    report: { state: 'progress', summary: 'working', at: '2026-09-22T00:02:00Z' } }],
  inputs: [{ id: 'i1', kind: 'trigger', triggerId: 'e2', at: '2026-09-22T00:03:00Z', delivered: false,
    trigger: { id: 'e2', actor: actor('feishu', MEMBER), human: true, preview: '顺便改标题', thread: 'feishu:oc_1:om_root' } },
  { id: 'i2', kind: 'policy-changed', at: '2026-09-22T00:04:00Z', delivered: true, from: 'aaaaaaaaaaaaaaaa', to: 'bbbbbbbbbbbbbbbb', effect: { proactive: false } }],
})
const failedTicketDetail = (): TicketPageView => ({
  ...ticketDetail(), id: 't4', title: '截图工具', stage: 'person', action: 'failed',
  actions: { retry: true, stop: true, accept: false, remove: false, promote: false, discard: false }, sessionId: 'worker-t4',
  summary: 'LlmError: no adapter registered for provider "provider-a"',
  note: { text: 'LlmError: no adapter registered for provider "provider-a"', error: true },
})
function threadPage(key: string, { before, around }: { before?: string; around?: string }): ThreadPageView | undefined {
  if (key !== threadSummary().key) return undefined
  const base = { ...threadSummary(), tickets: [ticketSummary()], correlated: [{ key: 'github:42', title: 'PR 42' }], decisions: [],
    url: 'https://example.test/thread', context: [] }
  const decision = { id: 'd1', outcome: 'accept' as const, reason: [{ code: 'said', values: { text: 'x' } }], ticketId: 't1' }
  if (before === 'cursor-1' || around === 'e1') return { ...base, timeline: [trigger('e1', '2026-09-20T00:00:00Z',
    { disposition: { decision } })], earlier: null }
  return { ...base, earlier: 'cursor-1', timeline: [trigger('e3', '2026-09-23T00:00:00Z', { disposition: { fanout: ['t1'] } }),
    trigger('e4', '2026-09-23T00:01:00Z', { disposition: { filtered: { code: 'not_a_member' } } })] }
}
function initial(): PanelServer {
  const settings = SettingsSchema.parse({
    policy: { sources: { feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }], syncChat: 'oc_team' },
      github: { allowed: [{ id: 'alice' }] } },
      rules: [{ id: 'copy', name: '文案修改', enabled: true, instruction: '修正明确的文案错误' }] },
    sources: { feishu: { enabled: true, config: { cli: 'lark-bot', chats: [{ chatId: 'oc_team', listen: 'mentions' }],
      directMessages: true } },
      github: { enabled: true, config: { repositories: [{ repository: 'acme/widgets' }], cli: 'gh-agent' } } },
    executor: { blockedCommands: ['gh-personal'], memoryReflectThreshold: 1, memoryOneOffTtlDays: 7, memorySignalTtlDays: 14 },
  })
  const ended = ticketSummary({ id: 't0', title: '旧工单', state: 'ended', actions: { retry: false, stop: false, accept: false, remove: true },
    ended: { at: '2026-09-21T00:00:00Z', by: 'human', reason: 'Human asked to stop', outcome: 'stopped' } }, { stage: 'ended' })
  const reply = { source: 'feishu', url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1', label: { zh: '飞书消息',
    en: 'Feishu message' } }
  const defaults = { revision: 0, previousRevision: null, savedAt: '', source: 'defaults' }
  return {
    kinds: [...KINDS], xDrafts: [], telegramCredentials: {}, githubCredentials: {}, githubRepositories: [], vmCounts: {}, timelines: {},
    ownerNotify: { view: { enabled: false, panelUrl: '', quietHours: { enabled: false, start: '23:00', end: '08:00' },
      bark: { enabled: true, serverUrl: 'https://api.day.app', keyRef: 'BARK_DEVICE_KEY', keyConfigured: false, keyWritable: true },
      webhook: { enabled: false, url: '', tokenRef: 'OWNER_WEBHOOK_TOKEN', tokenConfigured: false, tokenWritable: true } } },
    notifyResult: { ok: true, status: 200, durationMs: 120 },
    health: {}, down: false, pending: 0, opened: [], openedVms: [], requests: [], misuse: [], queued: new Set(), dropped: [], failing: [],
    setup: { machine: MACHINE, problem: null, feishuProblem: null,
      accounts: { repository: 'acme/widgets', repositories: ['acme/widgets'], agent: 'agent-bot', feishu: { appId: 'cli_bot', brand: 'feishu', botId: 'ou_bot',
        name: 'Widgets Bot' } } },
    settings, revisions: { policy: 3, eval: 1, executor: 0 },
    prompts: { masterId: 'master', sections: TEAM_SECTIONS, skillName: SKILL_NAME.source, builtin: ['feishu', 'github'],
      skillPrefix: SKILL_PREFIX, revision: 0, current: { ...defaults, config: defaultPrompts() },
      defaults: defaultPrompts(), parts: Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) })),
      defaultChanged: [], revisions: [{ ...defaults, changed: [] }], sessions: [], notificationPending: false, next_offset: null },
    tickets: { open: [ticketSummary()], ended: [ended] }, ticketDetails: { t1: ticketDetail(), t4: failedTicketDetail() },
    threads: [threadSummary()], threadPages: threadPage, localThreads: [], localEntries: [],
    agents: [
      { id: 'orchestrator', kind: 'orchestrator', name: '调度器', duty: '全局跨项目协调与路由', write: false, persona: 'Orchestrator system prompt',
        builtin: true, memoryCount: 1, inlineChars: 80, inlineLimit: 6000, topicCount: 0, activeTicketCount: 0 },
      { id: 'worker:acme/widgets', kind: 'worker', repo: 'acme/widgets', name: 'acme/widgets', duty: '仓库工单执行主责', write: true,
        persona: 'Worker system prompt', builtin: true, memoryCount: 1, inlineChars: 96, inlineLimit: 6000, topicCount: 1, activeTicketCount: 1 },
      { id: 'role:frontend', kind: 'role', roleId: 'frontend', name: '前端角色', duty: 'Web 界面与组件交互实现', write: true,
        persona: 'Default frontend persona', builtin: true, overridden: false, memoryCount: 1, inlineChars: 72, inlineLimit: 6000, topicCount: 1, activeTicketCount: 0 },
      { id: 'role:backend', kind: 'role', roleId: 'backend', name: '后端角色', duty: '实现服务端逻辑', write: true,
        persona: 'Default backend persona', builtin: true, overridden: false, memoryCount: 0, inlineChars: 0, inlineLimit: 6000, topicCount: 0, activeTicketCount: 0 },
      { id: 'role:audit', kind: 'role', roleId: 'audit', name: '独立审查角色', duty: '只读核对验收标准与测试结果', write: false,
        persona: 'Default audit persona', builtin: true, overridden: false, memoryCount: 0, inlineChars: 0, inlineLimit: 6000, topicCount: 0, activeTicketCount: 0 },
    ],
    agentMemories: {
      orchestrator: {
        inlineChars: 80, inlineLimit: 6000,
        observations: [], lastReflectedAt: null,
        entries: [{ id: 'm-orch-1', text: '不同仓库组件体系独立演进，勿跨仓套用旧项目选型', updated: '2026-09-23', sources: ['acme/widgets', 't1'], topics: [] }],
        topics: [], topicHits: [], selectedTopic: null,
        journal: [{ journalId: 'j-orch-1', at: '2026-09-23T01:00:00Z', agentId: 'orchestrator', action: 'revise', entryId: 'm-orch-1',
          beforeText: '旧跨仓假设', afterText: '不同仓库组件体系独立演进，勿跨仓套用旧项目选型', ticketId: 't1', reason: '跨仓库观测冲突自动修正', undone: false }],
      },
      'worker:acme/widgets': {
        inlineChars: 96, inlineLimit: 6000, entries: [{ id: 'm-worker-1', text: '提交前运行组件测试', updated: '2026-09-23', sources: ['repo:acme/widgets'], topics: [] }],
        observations: [{ id: 'o-worker-1', kind: 'preference', text: '验收前先展示交互流程', reason: '工单反馈', repository: 'acme/widgets', ticketId: 't1',
          sources: ['repo:acme/widgets'], createdAt: '2026-09-23T01:00:00Z', expiresAt: '2026-10-23T01:00:00Z' }],
        topics: [{ slug: 'component-tests', chars: 96 }], topicHits: [], journal: [], lastReflectedAt: null,
      },
      'role:frontend': {
        inlineChars: 72, inlineLimit: 6000,
        observations: [], lastReflectedAt: null,
        entries: [{ id: 'm-fe-1', text: '弹窗与页面外框保持固定滚动槽避免布局跳动，详见 [[layout-stability]]', updated: '2026-09-23', sources: ['t1'], topics: ['layout-stability'] }],
        topics: [{ slug: 'layout-stability', chars: 128 }], topicHits: [], selectedTopic: null,
        journal: [{ journalId: 'j-fe-1', at: '2026-09-23T01:00:00Z', agentId: 'role:frontend', action: 'add', entryId: 'm-fe-1',
          afterText: '弹窗与页面外框保持固定滚动槽避免布局跳动，详见 [[layout-stability]]', ticketId: 't1', reason: '归纳前端防抖动经验', undone: false }],
      },
    },
    person: [ticketSummary({ attention: { id: 'q1', question: '需要确认按钮颜色' }, note: { text: '需要确认按钮颜色', error: false }, reply },
      { stage: 'person', action: 'answer' }),
      ticketSummary({ id: 't4', title: '截图工具', actions: { retry: true, stop: true, accept: false, remove: false }, sessionId: 'worker-t4',
        summary: 'LlmError: no adapter registered for provider "provider-a"',
        note: { text: 'LlmError: no adapter registered for provider "provider-a"', error: true } }, { stage: 'person', action: 'failed' })],
    search: { items: [], threads: [] },
    history: { current: 3, policyVersion: 'abcdef1234567890', items: [
      { revision: 4, savedAt: '2026-09-23T00:00:00Z', source: 'panel', policyVersion: '9876543210fedcba', policyChanged: true, notified: [],
        block: 'source:feishu',
        changes: [{ code: 'sourceRowsAdded', source: 'feishu', field: 'chats', items: ['oc_team'] }] },
      { revision: 3, savedAt: '2026-09-22T00:00:00Z', source: 'panel', policyVersion: 'abcdef1234567890', policyChanged: true,
        notified: [{ id: 't1', title: '修复回归' }], block: 'policy',
        changes: [{ code: 'mode', from: 'off', to: 'observe' }, { code: 'sourceField', source: 'feishu', field: 'directMessages',
          from: true, to: false },
          { code: 'sourceRowsAdded', source: 'feishu', field: 'chats', items: ['oc_other', 'oc_new'] }] }] },
  }
}

/** A refusal response carrying the host's HTTP status code and JSON error body. Returned by route handlers when a request is rejected. */
class Refusal { constructor(readonly status: 400 | 403 | 404 | 409 | 429 | 500 | 502, readonly body: Record<string, unknown>) {} }
const refuse = (status: Refusal['status'], error: string, more: Record<string, unknown> = {}) => new Refusal(status, { error, ...more })
interface GithubCredentialApi {
  'GET credentials/github': { response: { ref: string; configured: boolean; source?: 'file' | 'env' | 'project-env' | 'user-env'; writable: boolean } }
  'PUT credentials/github': { body: { token: string }; response: { ok: true; ref: string; configured: true; restarting: boolean } }
  'DELETE credentials/github': { response: { ok: true; ref: string; configured: false; restarting: boolean } }
}
type FullApi = Omit<Api, keyof GithubCredentialApi> & GithubCredentialApi
const maskSecret = (value: string | undefined) => value ? { configured: true, masked: `••••${value.length > 4 ? value.slice(-4) : ''}` }
  : { configured: false }
function saveOwnerNotify(body: OwnerNotifyUpdate): OwnerNotifyView {
  const state = server.ownerNotify
  if (body.clearBarkKey) state.barkKey = undefined
  if (body.barkDeviceKey) state.barkKey = body.barkDeviceKey
  if (body.clearWebhookToken) state.webhookToken = undefined
  if (body.webhookToken) state.webhookToken = body.webhookToken
  const bark = maskSecret(state.barkKey), webhook = maskSecret(state.webhookToken)
  const { view } = state
  state.view = { enabled: body.enabled ?? view.enabled, panelUrl: body.panelUrl ?? view.panelUrl,
    quietHours: { ...view.quietHours, ...body.quietHours },
    bark: { enabled: body.bark?.enabled ?? view.bark.enabled, serverUrl: body.bark?.serverUrl ?? view.bark.serverUrl, keyRef: view.bark.keyRef,
      keyConfigured: bark.configured, keyWritable: view.bark.keyWritable, ...bark.masked ? { keyMasked: bark.masked } : {} },
    webhook: { enabled: body.webhook?.enabled ?? view.webhook.enabled, url: body.webhook?.url ?? view.webhook.url, tokenRef: view.webhook.tokenRef,
      tokenConfigured: webhook.configured, tokenWritable: view.webhook.tokenWritable, ...webhook.masked ? { tokenMasked: webhook.masked } : {} } }
  return state.view
}
type FullRouteParams<K extends keyof FullApi> = K extends keyof Api ? RouteParams<K> : unknown
type Query<K extends keyof FullApi> = FullApi[K] extends { query?: infer Q } ? keyof NonNullable<Q> & string : never
type Body<K extends keyof FullApi> = 'body' extends keyof FullApi[K] ? FullApi[K] extends { body?: infer B } ? B : undefined : undefined
interface Request<K extends keyof FullApi> { params: FullRouteParams<K>; query: Partial<Record<Query<K>, string>>; body: Body<K> }
type Answer<K extends keyof FullApi> = FullApi[K]['response'] | Refusal
type Route<K extends keyof FullApi> = { query?: readonly Query<K>[]; answer: (request: Request<K>) => Answer<K> | Promise<Answer<K>> }
  & ('body' extends keyof FullApi[K] ? FullApi[K] extends { body: unknown } ? { body: true } : { body: 'optional' } : { body?: never })
const page = <T>(items: T[]) => ({ items, total: items.length, next_offset: null })
const ticketOf = (id: string) =>
  [...server.tickets.open, ...server.person, ...server.tickets.ended].find(ticket => ticket.id === id) ?? server.ticketDetails[id]
function saveSpeculativeFixture(id: string, speculative: NonNullable<TicketRow['speculative']>): void {
  const tickets = [...server.tickets.open, ...server.tickets.ended, ...server.person, ...Object.values(server.ticketDetails)]
  for (const ticket of tickets) {
    if (ticket.id !== id) continue
    ticket.speculative = speculative
    ticket.actions = { ...ticket.actions, promote: false, discard: false }
  }
  for (const summary of server.overviewTasks ?? []) {
    if (summary.ticketId === id) summary.speculative = speculative
  }
  for (const page of Object.values(server.overviewPages ?? {})) {
    if (page.latestTicket?.id !== id) continue
    page.speculative = speculative
    Object.assign(page.latestTicket, { speculative, canPromote: false, canDiscard: false })
  }
}
const SourceSave = z.object({ enabled: z.boolean(), config: z.unknown() })
const FAKE_GITHUB_TOKEN_PATTERN = /^(?:gh[pousr]_[A-Za-z0-9_]{16,380}|github_pat_[A-Za-z0-9_]{20,380}|[A-Za-z0-9_.-]{20,400})$/
const isValidFakeGithubToken = (value: string) => {
  const trimmed = value.trim()
  return trimmed.length >= 20 && trimmed.length <= 400 && !/[\s\x00-\x1f\x7f]/.test(trimmed) && FAKE_GITHUB_TOKEN_PATTERN.test(trimmed)
}

function describeFakeTelegramCredential() {
  const raw = (server.settings.sources.telegram?.config as Record<string, unknown> | undefined)?.tokenRef
  const ref = typeof raw === 'string' && raw.trim() ? raw.trim() : 'TELEGRAM_BOT_TOKEN'
  const entry = server.telegramCredentials[ref]
  const writable = entry?.writable ?? true
  if (entry?.value) return { ref, configured: true, source: 'file' as const, writable }
  if (entry?.env) return { ref, configured: true, source: 'env' as const, writable }
  return { ref, configured: false, writable }
}

function githubTokenRefOf() {
  const raw = (server.settings.sources.github?.config as Record<string, unknown> | undefined)?.tokenRef
  return typeof raw === 'string' && raw.trim() ? raw.trim() : 'GITHUB_TOKEN'
}

function describeFakeGithubCredential() {
  const ref = githubTokenRefOf()
  const entry = server.githubCredentials[ref]
  const writable = entry?.writable ?? true
  if (entry?.value) return { ref, configured: true, source: 'file' as const, writable }
  if (entry?.env) return { ref, configured: true, source: 'env' as const, writable }
  return { ref, configured: false, writable }
}

function stopWebhookFixture() {
  const block = 'source:github'
  const revision = server.revisions[block] ?? 0
  const github = server.settings.sources.github
  if ((github && !github.enabled) || server.githubWebhook?.mode !== 'cloudflare') return { stopped: false, revision }
  server.githubWebhook = { ...server.githubWebhook, mode: 'off', status: 'off', callbackUrl: null }
  if (github) server.settings.sources.github = { ...github, config: { ...github.config, webhookMode: 'off' } }
  server.revisions[block] = revision + 1
  return { stopped: true, revision: revision + 1 }
}

function describeFakeXCredential(): XCredentialView {
  const config = XConfigSchema.parse(server.settings.sources.x?.config ?? {})
  const { authTokenRef, ct0Ref, readProvider } = config
  const target = xNewsLiquidTarget(config)
  const token = server.xNewsLiquid?.ref === target.ref ? server.xNewsLiquid : undefined
  const verified = xNewsLiquidStatus(token, config)
  const { xAccount, xEnvCredentials } = server
  const status = xEnvCredentials ? { configured: true, writable: true, source: 'env' as const }
    : { configured: Boolean(xAccount), writable: true, ...(xAccount ? { source: 'file' as const } : {}) }
  return { configured: status.configured, authToken: { ref: authTokenRef, ...status }, ct0: { ref: ct0Ref, ...status },
    ...(xAccount ? { account: xAccount } : {}), readProvider,
    providers: xProviders(config),
    newsliquid: { ...target, configured: Boolean(token),
      writable: target.ref !== authTokenRef && target.ref !== ct0Ref && (!token || token.source === 'file'),
      ...(token ? { source: token.source } : {}), ...(verified ? { verifiedAt: verified.verifiedAt } : {}) } }
}

const ROUTES: { [K in keyof FullApi]: Route<K> } = {
  'GET state': { answer: stateView },
  'GET x/drafts': { query: ['threadKey', 'ticketId', 'status'], answer: ({ query }) => server.xDrafts.filter(draft =>
    (!query.threadKey || draft.threadKey === query.threadKey) && (!query.ticketId || draft.ticketId === query.ticketId)
    && (!query.status || draft.status === query.status)) },
  'POST x/drafts/:id/send': { body: 'optional', answer: ({ params, body }) => {
    const index = server.xDrafts.findIndex(draft => draft.id === params.id)
    if (index < 0) return refuse(404, 'X draft not found')
    const refusal = server.xSendRefusal
    if (refusal) { server.xSendRefusal = undefined; return refuse(refusal.status, refusal.error) }
    const draft = server.xDrafts[index]!
    if (xTextLength(body?.text ?? draft.text) > (server.xAccount?.maxReplyLength ?? 280)) return refuse(400, 'X reply exceeds account limit')
    const sent: XDraft = { ...draft, text: body?.text ?? draft.text, status: 'sent', sentAt: '2026-12-03T12:00:00.000Z',
      sentUrl: `https://x.com/agent/status/9${draft.replyToTweetId}` }
    server.xDrafts[index] = sent
    return sent
  } },
  'POST x/drafts/:id/discard': { answer: ({ params }) => {
    const index = server.xDrafts.findIndex(draft => draft.id === params.id)
    if (index < 0) return refuse(404, 'X draft not found')
    server.xDrafts[index] = { ...server.xDrafts[index]!, status: 'discarded' }
    return server.xDrafts[index]!
  } },
  'GET overview': { answer: overviewView },
  'GET search': { query: ['q'], answer: async ({ query }) => {
    const q = query.q ?? ''
    await server.searching?.(q)
    return { tickets: [], threads: server.search.threads, items: server.search.items.filter(item => item.preview.includes(q)) }
  } },
  'GET sources': { answer: sourceStatuses },
  'GET settings': { answer: settingsView },
  'GET credentials/x': { answer: describeFakeXCredential },
  'PUT credentials/x': { body: true, answer: ({ body }) => {
    const parsed = XCredentialsInput.safeParse(body)
    if (!parsed.success) return refuse(400, 'Provide authToken and ct0, or rawCookie')
    try { if ('rawCookie' in parsed.data) extractXCookies(parsed.data.rawCookie) }
    catch (error) { return refuse(400, (error as Error).message) }
    server.xAccount = { handle: 'agent', userId: '123', isBlueVerified: false, maxReplyLength: 280, checkedAt: new Date().toISOString() }
    return describeFakeXCredential()
  } },
  'POST credentials/x/verify': { answer: () => {
    if (!server.xAccount && !server.xEnvCredentials) return refuse(400, 'Configure both X cookies first')
    server.xAccount = { handle: 'agent', userId: '123', isBlueVerified: true, maxReplyLength: 4000, ...server.xAccount,
      checkedAt: new Date().toISOString() }
    return describeFakeXCredential()
  } },
  'DELETE credentials/x': { answer: () => {
    delete server.xAccount
    return describeFakeXCredential()
  } },
  'PUT credentials/x/newsliquid': { body: true, answer: ({ body }) => {
    if (!XNewsLiquidTokenInput.safeParse(body).success) return refuse(400, 'Invalid NewsLiquid API token format')
    const refusal = server.xNewsLiquidRefusal
    if (refusal) { server.xNewsLiquidRefusal = undefined; return refuse(refusal.status, refusal.error) }
    const { newsliquid: { ref, baseUrl, writable } } = describeFakeXCredential()
    if (!writable) return refuse(409, 'The NewsLiquid token is read-only')
    server.xNewsLiquid = { ref, baseUrl, verifiedAt: new Date().toISOString(), source: 'file' }
    return describeFakeXCredential()
  } },
  'POST credentials/x/newsliquid/verify': { answer: () => {
    const { newsliquid: { ref, baseUrl, source } } = describeFakeXCredential()
    if (!source) return refuse(400, 'Set the NewsLiquid API token before enabling NewsLiquid reading')
    server.xNewsLiquid = { ref, baseUrl, verifiedAt: new Date().toISOString(), source }
    return describeFakeXCredential()
  } },
  'DELETE credentials/x/newsliquid': { answer: () => {
    const { newsliquid } = describeFakeXCredential()
    if (!newsliquid.writable) return refuse(409, 'The NewsLiquid token is read-only')
    if (newsliquid.configured) delete server.xNewsLiquid
    return describeFakeXCredential()
  } },
  'GET credentials/telegram': { answer: describeFakeTelegramCredential },
  'PUT credentials/telegram': { body: true, answer: ({ body }) => {
    const token = typeof body?.token === 'string' ? body.token.trim() : ''
    if (!TELEGRAM_TOKEN_PATTERN.test(token)) {
      return refuse(400, 'Invalid Telegram Bot Token format', { code: 'invalidTelegramToken', values: {} })
    }
    const raw = (server.settings.sources.telegram?.config as Record<string, unknown> | undefined)?.tokenRef
    const ref = typeof raw === 'string' && raw.trim() ? raw.trim() : 'TELEGRAM_BOT_TOKEN'
    server.telegramCredentials[ref] = { ...server.telegramCredentials[ref], value: token }
    return describeFakeTelegramCredential()
  } },
  'DELETE credentials/telegram': { answer: () => {
    const raw = (server.settings.sources.telegram?.config as Record<string, unknown> | undefined)?.tokenRef
    const ref = typeof raw === 'string' && raw.trim() ? raw.trim() : 'TELEGRAM_BOT_TOKEN'
    if (server.telegramCredentials[ref]) {
      const next = { ...server.telegramCredentials[ref] }
      delete next.value
      server.telegramCredentials[ref] = next
    }
    return describeFakeTelegramCredential()
  } },
  'GET credentials/github': { answer: describeFakeGithubCredential },
  'PUT credentials/github': { body: true, answer: ({ body }) => {
    const token = typeof body?.token === 'string' ? body.token.trim() : ''
    if (!isValidFakeGithubToken(token)) {
      return refuse(400, 'Invalid GitHub Personal Access Token format', { code: 'invalidGithubToken', values: {} })
    }
    const ref = githubTokenRefOf()
    server.githubCredentials[ref] = { ...server.githubCredentials[ref], value: token }
    const restarting = server.setup.problem !== null
    if (!restarting) {
      server.setup = {
        ...server.setup,
        accounts: server.setup.accounts ?? { repository: '', repositories: [], agent: 'agent-bot', feishu: null },
      }
    }
    return { ok: true as const, ref, configured: true as const, restarting }
  } },
  'DELETE credentials/github': { answer: () => {
    const ref = githubTokenRefOf()
    if (server.githubCredentials[ref]) {
      const next = { ...server.githubCredentials[ref] }
      delete next.value
      server.githubCredentials[ref] = next
    }
    const restarting = server.setup.problem !== null
    if (!restarting && server.setup.accounts) {
      server.setup = { ...server.setup, accounts: { ...server.setup.accounts, repository: '', repositories: [], agent: '' } }
    }
    return { ok: true as const, ref, configured: false as const, restarting }
  } },
  'GET github/repositories': { query: ['refresh'], answer: () => {
    const cred = describeFakeGithubCredential()
    const customCli = String((server.settings.sources.github?.config as Record<string, unknown> | undefined)?.cli ?? '').trim()
    const configured = cred.configured || Boolean(customCli && server.setup.accounts)
    return { configured, repositories: configured ? server.githubRepositories : [] }
  } },
  'POST github/repositories': { body: true, answer: ({ body }) => {
    const rawDraft = typeof body?.token === 'string' ? body.token.trim() : ''
    if (rawDraft) {
      if (!isValidFakeGithubToken(rawDraft)) {
        return refuse(400, 'Invalid GitHub Personal Access Token format', { code: 'invalidGithubToken', values: {} })
      }
      return { configured: true, repositories: server.githubRepositories }
    }
    const cred = describeFakeGithubCredential()
    const customCli = String((server.settings.sources.github?.config as Record<string, unknown> | undefined)?.cli ?? '').trim()
    const configured = cred.configured || Boolean(customCli && server.setup.accounts)
    return { configured, repositories: configured ? server.githubRepositories : [] }
  } },
  'GET github/webhook': { answer: () => server.githubWebhook ?? WEBHOOK_OFF },
  'POST github/webhook/sync': { body: 'optional', answer: () => server.githubWebhook ?? WEBHOOK_OFF },
  'POST github/webhook/rotate-secret': { answer: () => {
    server.githubWebhook = { ...(server.githubWebhook ?? WEBHOOK_OFF), secretConfigured: true }
    const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('')
    return { secret, status: server.githubWebhook }
  } },
  'GET tunnels': { answer: () => ({ webhook: server.githubWebhook ?? WEBHOOK_OFF,
    previews: server.tunnelPreviews ?? { configured: false, cloudflaredAvailable: false, maxPreviews: 0, items: [] } }) },
  'POST tunnels/previews/:id/links': { body: 'optional', answer: ({ params }) => {
    const item = server.tunnelPreviews?.items.find(preview => preview.id === params.id)
    if (!item) return refuse(404, 'Preview not found')
    if (item.protected) return refuse(403, 'Preview belongs to a protected VM')
    if (!item.tunnelHost) return refuse(409, 'Preview is starting')
    return { url: `https://${item.tunnelHost}/guest`, expiresAt: null }
  } },
  'DELETE tunnels/previews/:id': { answer: ({ params }) => {
    const previews = server.tunnelPreviews
    const item = previews?.items.find(preview => preview.id === params.id)
    if (!previews || !item) return refuse(404, 'Preview not found')
    if (item.protected) return refuse(403, 'Preview belongs to a protected VM')
    previews.items = previews.items.filter(preview => preview.id !== item.id)
    return { stopped: true, id: item.id }
  } },
  'POST tunnels/webhook/stop': { answer: stopWebhookFixture },
  'POST tunnels/stop-all': { answer: () => {
    const webhookStopped = stopWebhookFixture().stopped
    const previews = server.tunnelPreviews
    const previewsStopped = previews?.items.filter(preview => !preview.protected).map(preview => preview.id) ?? []
    if (previews) previews.items = previews.items.filter(preview => preview.protected)
    return { webhookStopped, previewsStopped, skippedProtected: previews?.items.map(preview => preview.id) ?? [], errors: [] }
  } },
  'POST sources/:id/labels': { answer: () => {
    // Label refresh failures come from the bot CLI and are returned verbatim.
    if (server.joinError) return refuse(500, server.joinError)
    const added = Object.values(server.joining ?? {}); server.joined = { ...server.joined, ...server.joining }; server.joining = undefined
    return { added }
  } },
  'GET threads': { query: ['filter', 'offset', 'limit'], answer: () => page(server.threads) },
  'GET threads/:key': { query: ['limit', 'before', 'around'], answer: ({ params, query }) => {
    const found = server.threadPages(params.key, query)
    if (!found) return refuse(404, 'Thread not found')
    // A Trigger sent to Eval again is queued and cannot be requeued.
    const queued = (item: TriggerRow) => ({ ...item, disposition: { ...item.disposition, queued: true }, actions: { requeue: false } })
    return { ...found, timeline: found.timeline.map(item => server.queued.has(item.id) ? queued(item) : item) }
  } },
  'POST threads/:key/unsubscribe': { answer: ({ params }) => {
    const removed = server.threads.length > 0
    server.threads = []
    return { removed, thread: params.key, context_delivery: 'injected' }
  } },
  'POST triggers/:id/requeue': { answer: ({ params }) => { server.queued.add(params.id); return { queued: true } } },
  'GET decisions': { query: ['kind', 'window', 'offset', 'limit'], answer: ({ query }) =>
    ({ items: query.kind === 'ignore' ? [] : [acceptDecision()], next_offset: null }) },
  'POST decisions/:id/dismiss': { answer: ({ params }) => params.id === 'u1' ? { dismissed: true } : refuse(404,
    'Unavailable Eval not found') },
  'GET tickets': { query: ['state', 'offset', 'limit'], answer: ({ query }) => page(server.tickets[query.state === 'ended' ? 'ended'
    : 'open']) },
  'GET tickets/:id': { answer: ({ params }) => server.ticketDetails[params.id] ?? refuse(404, 'Ticket not found') },
  'GET tickets/:id/timeline': { answer: ({ params }) => ticketOf(params.id) ? server.timelines[params.id] ?? {
    ticketId: params.id, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0,
    totalCompactions: 0, totalTurns: 0, totalToolCalls: 0, teamRoleCount: 0, sessionCount: 0, phases: [], events: [], roles: [],
  } : refuse(404, 'Ticket not found') },
  'GET notifications': { answer: () => server.ownerNotify.view },
  'PUT notifications': { body: true, answer: ({ body }) => saveOwnerNotify(body) },
  'POST notifications/test': { body: true, answer: () => server.notifyResult },
  'POST tickets/:id/retry': { answer: ({ params }) => {
    const ticket = ticketOf(params.id)
    if (!ticket) return refuse(404, 'Ticket not found')
    return ticket.actions.retry ? { retried: true } : refuse(400, 'Only an open ticket can be retried, and only when its worker last reported failed or blocked and no person has sent a message since, or when delivering an Input to its worker failed',
      { code: 'notRetryable', values: {} })
  } },
  'POST withdraw': { body: true, answer: () => ({ withdrawn: [] }) },
  'POST tickets/:id/accept': { body: true, answer: ({ params }) => ticketOf(params.id) ? { accepted: true as const, by: 'owner', at: '2026-11-11T00:00:00.000Z' } : refuse(404, 'Ticket not found') },
  'POST tickets/:id/promote': { body: true, answer: ({ params, body }) => {
    const current = ticketOf(params.id)?.speculative ?? server.overviewTasks?.find(item => item.ticketId === params.id)?.speculative
    if (!current) return refuse(ticketOf(params.id) ? 400 : 404, 'Speculative draft not found')
    if (current.state !== 'running' && current.state !== 'draft_ready') return refuse(400, 'Speculative draft is inactive')
    const speculative = { ...current, state: 'promoted' as const, promotedBy: body?.by ?? 'owner', promotedAt: '2026-11-11T00:00:00.000Z' }
    saveSpeculativeFixture(params.id, speculative)
    return { promoted: true, speculative }
  } },
  'POST tickets/:id/discard': { body: true, answer: ({ params, body }) => {
    const current = ticketOf(params.id)?.speculative ?? server.overviewTasks?.find(item => item.ticketId === params.id)?.speculative
    if (!current) return refuse(ticketOf(params.id) ? 400 : 404, 'Speculative draft not found')
    if (current.state !== 'running' && current.state !== 'draft_ready') return refuse(400, 'Speculative draft is inactive')
    const speculative = { ...current, state: 'discarded' as const, discardedReason: body?.reason ?? 'Discarded by owner', discardedAt: '2026-11-11T00:00:00.000Z' }
    saveSpeculativeFixture(params.id, speculative)
    return { discarded: true, speculative }
  } },
  'POST tickets/:id/delete': { body: true, answer: ({ params }) => ticketOf(params.id) ? { deleted: true as const, ticketId: params.id } : refuse(404, 'Ticket not found') },
  'POST tickets/:id/messages': { body: true, answer: ({ params }) => ticketOf(params.id) ? { sent: true as const, ticketId: params.id, thread: 't', messageId: 'm', resumed: false } : refuse(404, 'Ticket not found') },
  'POST tickets/:id/stop': { answer: ({ params }) => {
    if (!ticketOf(params.id)) return refuse(404, 'Ticket not found')
    server.tickets.open = []; server.person = server.person.filter(ticket => ticket.id !== params.id)
    return { stopped: true }
  } },
  'POST executor/pause': { body: true, answer: ({ body }) => {
    server.settings = { ...server.settings, paused: body.paused }
    server.revisions.pause = (server.revisions.pause ?? 0) + 1
    return { paused: body.paused }
  } },
  'PUT settings/:block': { body: true, answer: ({ params: { block }, body }) => {
    const source = block.startsWith('source:') ? server.kinds.find(kind => `source:${kind.kind}` === block) : undefined
    if (!['policy', 'eval', 'executor'].includes(block) && !source) return block.startsWith('source:') ? refuse(404, 'Source not found')
      : refuse(400, 'Invalid settings: block')
    if (body.revision !== (server.revisions[block] ?? 0)) return refuse(409, 'Settings changed. Reload before saving.')
    let restarting = false
    if (block === 'policy') server.settings = { ...server.settings, policy: PolicyConfigSchema.parse(body.value) }
    else if (block === 'executor') server.settings = { ...server.settings, executor: ExecutorConfigSchema.parse(body.value) }
    else if (block === 'eval') server.settings = { ...server.settings, eval: EvalConfigSchema.parse(body.value) }
    else if (source) {
      const { enabled, config: value } = SourceSave.parse(body.value)
      const config = source.schema.parse(value)
      // As on the server, a changed CLI that fails its check refuses the save with the setup problem.
      if (config.cli === 'lark-broken') {
        const refused = new SetupError('feishuCliFailed', { output: 'lark-cli: app secret missing' })
        return refuse(400, refused.message, { setup: refused.problem })
      }
      const previous = source.schema.parse(server.settings.sources[source.kind]?.config ?? {})
      restarting = (SETUP_FIELDS[source.kind] ?? ['cli']).some(field =>
        JSON.stringify((config as Record<string, unknown>)[field])
          !== JSON.stringify((previous as Record<string, unknown>)[field]))
      server.settings = { ...server.settings, sources: { ...server.settings.sources, [source.kind]: { enabled, config } } }
    }
    server.revisions[block] = (server.revisions[block] ?? 0) + 1
    return { restarting, revision: server.revisions[block] }
  } },
  'PUT repos/policy': { body: true, answer: ({ body }) => {
    const parsed = RepoVmPolicySchema.safeParse(body)
    if (!parsed.success) {
      const issues = parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
      return refuse(400, `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, { issues })
    }
    const github = server.settings.sources.github
    const repositories = readRepoPolicies(server.settings)
    const repository = parsed.data.repository.toLowerCase()
    const index = repositories.findIndex(policy => policy.repository.toLowerCase() === repository)
    const existing = repositories[index]
    if (!github || !existing) return refuse(404, `仓库 ${parsed.data.repository} 不在 GitHub 监听列表中`)
    const policy = compactRepoPolicy({ ...parsed.data, repository: existing.repository })
    const page = server.vmsPage
    if (page?.configured && policy.template && policy.template !== BASE_VM_TEMPLATE_IMAGE
      && !page.templates.some(template => template.image === policy.template)) {
      return refuse(400, `仓库 ${policy.repository} 绑定的模版 ${policy.template} 不存在或暂时无法读取`)
    }
    repositories[index] = policy
    const block = 'source:github'
    const revision = server.revisions[block] ?? 0
    const config = GithubConfigSchema.parse({ ...github.config, repositories })
    if (JSON.stringify(config) === JSON.stringify(github.config)) return { policy, revision }
    server.settings.sources.github = { ...github, config }
    if (page) server.vmsPage = { ...page, repoPolicies: repositories }
    server.revisions[block] = revision + 1
    return { policy, revision: revision + 1 }
  } },
  'GET policy/history': { answer: () => server.history },
  'POST policy-sync/:id': { answer: ({ params }) => ({ policy: server.settings.policy.sources[params.id] }) },
  'POST setup/check': { answer: () => ({ restarting: true }) },
  'GET models': { answer: () => server.models ?? ({ default: { provider: 'host', model: 'default' }, routableProviders: ['worker-provider'],
    failures: [], groups: [{ id: 'worker-provider', name: 'Worker provider', models: [
      { id: 'worker-model', name: 'Worker model', reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' },
        { id: 'high', name: 'High' }] } },
      { id: 'fast-model', name: 'Fast model' }] }] }) },
  'GET prompts': { query: ['revision', 'offset'], answer: () => server.prompts },
  'PUT prompts': { body: true, answer: ({ body }) => {
    const { revision } = server.prompts
    if (body.baseRevision !== revision) return refuse(409,
      `Prompt version changed to ${revision}; compare the latest version before saving`)
    // As the host does: a template keeps its placeholders, and no overrides are stored as none.
    const { overrides = {}, workers = {}, ...plain } = body.config as PromptsView['current']['config']
    const written = Object.entries(workers).filter(([, text]) => text.trim())
    const config = { ...plain, ...written.length ? { workers: Object.fromEntries(written) } : {} }
    for (const [part, override] of Object.entries(overrides)) {
      if (!builtInPart(part)) return refuse(400, 'refused', { code: 'unknownPromptPart', values: { part } })
      const missing = (builtInPart(part)?.placeholders ?? []).filter(placeholder => !override.text.includes(placeholder))
      if (missing.length) return refuse(400, 'refused', { code: 'promptPlaceholders', values: { part, placeholders: missing.join(', ') } })
    }
    server.prompts.revision++
    server.prompts.current = promptVersion(server.prompts.revision, Object.keys(overrides).length ? { ...config, overrides } : config)
    return { revision: server.prompts.revision, context_delivery: 'injected' }
  } },
  'POST prompts/preview': { body: true, answer: ({ body }) => {
    const skills = [...server.setup.accounts?.feishu ? ['feishu'] : [], 'github', ...Object.keys(body.skills)].map(name => [name,
      composeSkill(body, name)])
    // The generated parts from their templates, without variables or rules.
    const environment = environmentSection(body, []), policy = policySection(SettingsSchema.parse({ policy: { rules: [] } }), body)
    return { parts: { orchestrator: promptParts(body, 'orchestrator', environment, policy), worker: promptParts(body, 'worker', environment) },
      repositories: Object.fromEntries(Object.keys(body.workers ?? {}).map(repository => [repository,
        promptParts(body, 'worker', environment, undefined, repository)])),
      skills: Object.fromEntries(skills),
      orchestrator: composePrompt(body, 'orchestrator'), worker: composePrompt(body, 'worker'), scope: '' }
  } },
  'GET tasks/overview': { answer: () => {
    const localItems: TaskOverviewSummary[] = server.localThreads.map(thread => ({
      key: `local:${thread.id}`,
      id: `local:${thread.id}`,
      localThreadId: thread.id,
      source: 'local',
      title: thread.title,
      at: thread.at,
      updatedAt: thread.updatedAt,
      column: thread.column,
      stageKind: thread.stageKind,
      ...(thread.ticketId ? { ticketId: thread.ticketId } : {}),
      ...(thread.vm ? { vm: thread.vm } : {}),
      ...(thread.repository ? { repository: thread.repository } : {}),
      ...(thread.pull ? { pull: thread.pull } : {}),
    }))
    const items = [...localItems, ...(server.overviewTasks ?? [])]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const sourceSet = new Set<string>(['local', ...items.map(i => i.source)])
    const preferred = ['local', 'telegram', 'github', 'feishu', 'chat']
    const sources = [
      ...preferred.filter(id => sourceSet.has(id)),
      ...[...sourceSet].filter(id => !preferred.includes(id)).sort(),
    ]
    return { items, sources }
  } },
  'GET tasks/overview/:key': { answer: ({ params }) => {
    const custom = server.overviewPages?.[params.key]
    if (custom) return custom
    if (params.key.startsWith('local:')) {
      const id = params.key.slice('local:'.length)
      const found = server.localThreads.find(thread => thread.id === id)
      if (!found) return refuse(404, 'Task not found')
      const ticket = found.ticketId ? ticketOf(found.ticketId) : undefined
      const speculative = ticket?.speculative
      const latestTicket = found.ticketId ? { id: found.ticketId, ended: found.column === 'done' ? 'completed' : null,
        column: found.column, stageKind: found.stageKind, summary: '', ...found.vm ? { vm: found.vm } : {},
        ...found.pull ? { pull: found.pull } : {}, canAccept: !ticket?.actions.promote && found.column === 'confirm' && found.stageKind === 'review',
        canPromote: ticket?.actions.promote ?? false, canDiscard: ticket?.actions.discard ?? false, ...(speculative ? { speculative } : {}) } : undefined
      return {
        key: `local:${id}`,
        source: 'local',
        localThreadId: id,
        title: found.title,
        at: found.at,
        updatedAt: found.updatedAt,
        entries: (server.localEntries ?? []).map(e => ({ id: e.id, role: e.role, text: e.text, at: e.at })),
        column: found.column,
        stageKind: found.stageKind,
        ...(latestTicket ? { latestTicket } : {}),
        ...(speculative ? { speculative } : {}),
      }
    }
    if (params.key.startsWith('ticket:')) {
      const id = params.key.slice('ticket:'.length)
      const found = (server.overviewTasks ?? []).find(item => item.ticketId === id)
      if (!found) return refuse(404, 'Ticket not found')
      return {
        key: found.key,
        source: found.source,
        title: found.title,
        at: found.at,
        updatedAt: found.updatedAt,
        entries: [],
        column: found.column,
        stageKind: found.stageKind,
        ...(found.speculative ? { speculative: found.speculative } : {}),
        latestTicket: {
          id,
          ended: found.column === 'done' ? 'completed' : null,
          column: found.column,
          stageKind: found.stageKind,
          summary: '',
          ...(found.vm ? { vm: found.vm } : {}),
          ...(found.repository ? { repository: found.repository } : {}),
          ...(found.pull ? { pull: found.pull } : {}),
          canAccept: found.column === 'confirm' && found.stageKind === 'review',
          canPromote: found.speculative?.state === 'running' || found.speculative?.state === 'draft_ready',
          canDiscard: found.speculative?.state === 'running' || found.speculative?.state === 'draft_ready',
          ...(found.speculative ? { speculative: found.speculative } : {}),
        },
      }
    }
    return refuse(400, 'Invalid task overview key')
  } },
  'POST local/threads': { body: true, answer: ({ body }) => {
    const id = `local${server.localThreads.length + 1}`
    server.localThreads = [{ id, title: body.title ?? body.text.slice(0, 60), at: '2026-09-23T00:00:00Z',
      updatedAt: '2026-09-23T00:00:00Z', count: 1, column: 'queued', stageKind: 'evaluating',
      ...(body.repository ? { repository: body.repository } : {}) }, ...server.localThreads]
    return { id, entry: 'e0' }
  } },
  'POST local/threads/:id/messages': { body: true, answer: ({ params }) => ({ id: params.id, entry: 'e1' }) },
  'GET agents': { answer: () => ({
    items: server.agents,
    dispatchEnabled: Boolean(server.settings.executor.dispatch),
    memoryDistillEnabled: server.settings.executor.memoryDistill !== false,
    repoDisabledRoles: server.repoDisabledRoles ?? {},
  }) },
  'POST agents': { body: true, answer: ({ body }) => {
    const repo = body.repo?.toLowerCase()
    const agentId = repo ? `role:${repo}:${body.id}` : `role:${body.id}`
    if (server.agents.some(item => item.id === agentId)) {
      return refuse(400, `Role ${body.id} already exists`, { code: 'duplicateRole', values: { id: body.id } })
    }
    const created: AgentIdentityView = {
      id: agentId, kind: 'role', roleId: body.id, ...(repo ? { repo } : {}), name: body.name, duty: body.duty, write: body.write, persona: body.persona,
      builtin: false, memoryCount: 0, inlineChars: 0, inlineLimit: 6000, topicCount: 0, activeTicketCount: 0,
    }
    server.agents = [...server.agents, created]
    return { agent: created }
  } },
  'PUT agents/:id': { body: true, answer: ({ params, body }) => {
    const idx = server.agents.findIndex(item => item.id === params.id || item.roleId === params.id)
    if (idx < 0) return refuse(404, 'Unknown agent', { code: 'unknownAgent', values: { id: params.id } })
    const current = server.agents[idx]!
    const next: AgentIdentityView = body.reset
      ? { ...current, overridden: false, name: `默认${current.roleId}`, persona: `Default ${current.roleId} persona` }
      : {
          ...current,
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.duty !== undefined ? { duty: body.duty } : {}),
          ...(!current.builtin && body.write !== undefined ? { write: body.write } : {}),
          ...(body.persona !== undefined ? { persona: body.persona } : {}),
          ...(current.builtin ? { overridden: true } : {}),
        }
    server.agents = server.agents.map((item, i) => i === idx ? next : item)
    return { agent: next }
  } },
  'PUT agents/:id/team': { body: true, answer: ({ params, body }) => {
    const candidate = params.id.slice('worker:'.length)
    if (!params.id.startsWith('worker:') || !GITHUB_REPO_SLUG.test(candidate)) return refuse(400, 'Expected a repository worker ID')
    const lower = candidate.toLowerCase()
    const repo = server.agents.find(item => item.repo?.toLowerCase() === lower)?.repo ?? lower
    const roleId = body.roleId.trim()
    const global = server.agents.filter(item => item.kind === 'role' && !item.repo)
    if (!global.some(item => item.roleId === roleId)) return refuse(404, 'Unknown agent', { code: 'unknownAgent', values: { agent: roleId } })
    const disabled = new Set(server.repoDisabledRoles?.[repo])
    if (body.enabled) disabled.delete(roleId)
    else disabled.add(roleId)
    const roles = new Map(global.filter(item => !disabled.has(item.roleId!)).map(item => [item.roleId, item]))
    for (const item of server.agents) {
      if (item.kind === 'role' && item.repo?.toLowerCase() === lower) roles.set(item.roleId, item)
    }
    const roster = [...roles.values()]
    if (!roster.some(item => item.write) || !roster.some(item => !item.write)) {
      return refuse(400, 'Repository needs a writable role and a read-only audit role', { code: 'invalidRoleRoster', values: { repo } })
    }
    const disabledRoles = [...disabled]
    server.repoDisabledRoles ??= {}
    if (disabledRoles.length) server.repoDisabledRoles[repo] = disabledRoles
    else delete server.repoDisabledRoles[repo]
    return { repo, disabledRoles }
  } },
  'DELETE agents/:id': { answer: ({ params }) => {
    const found = server.agents.find(item => item.id === params.id || item.roleId === params.id)
    if (!found) return refuse(404, 'Unknown agent', { code: 'unknownAgent', values: { id: params.id } })
    if (found.builtin) return refuse(400, 'Built-in role protected', { code: 'builtinRoleProtected', values: { id: params.id } })
    server.agents = server.agents.filter(item => item.id !== found.id)
    if (!found.repo && found.roleId && server.repoDisabledRoles) {
      for (const [repo, ids] of Object.entries(server.repoDisabledRoles)) {
        const disabled = ids.filter(id => id !== found.roleId)
        if (disabled.length) server.repoDisabledRoles[repo] = disabled
        else delete server.repoDisabledRoles[repo]
      }
    }
    return { deleted: found.id, archived: `/srv/dsh-superagent/memory/archive/${found.roleId}` }
  } },
  'GET agents/:id/memory': { query: ['q', 'topic'] as const, answer: ({ params, query }) => {
    const agent = server.agents.find(item => item.id === params.id || item.roleId === params.id)
    if (!agent) return refuse(404, 'Unknown agent', { code: 'unknownAgent', values: { id: params.id } })
    const mem = server.agentMemories[agent.id] ?? { inlineChars: 0, inlineLimit: 6000, entries: [], observations: [], lastReflectedAt: null, topics: [], topicHits: [], selectedTopic: null, journal: [] }
    const q = query.q?.trim().toLowerCase() ?? ''
    const entries = q ? mem.entries.filter(e => e.text.toLowerCase().includes(q)) : mem.entries
    const topicHits = q && mem.topics.some(tp => tp.slug.includes(q))
      ? mem.topics.filter(tp => tp.slug.includes(q)).map(tp => ({ slug: tp.slug, chars: tp.chars, snippet: `Snippet for ${tp.slug}` }))
      : mem.topicHits
    const selectedTopic = query.topic ? { slug: query.topic, chars: 128, content: `# ${query.topic}\nSpillover detail content for ${query.topic}` } : null
    return { agent, ...mem, entries, topicHits, selectedTopic }
  } },
  'POST agents/:id/memory/reflect': { answer: ({ params }) => {
    const agent = server.agents.find(item => item.id === params.id || item.roleId === params.id)
    if (!agent) return refuse(404, 'Unknown agent')
    if (agent.kind === 'role') return refuse(400, 'Role identities do not support reflection')
    const mem = server.agentMemories[agent.id]
    const signals = mem?.observations.filter(item => !item.reflectedAt && item.kind !== 'one_off_fix') ?? []
    if (!mem || !(signals.length || mem.entries.length)) return { applied: 0, consumed: 0, skipped: agent.kind === 'worker' ? 'no-signals' : 'insufficient-repos' }
    mem.lastReflectedAt = '2026-09-23T02:00:00Z'
    for (const signal of signals) signal.reflectedAt = mem.lastReflectedAt
    return { applied: signals.length, consumed: signals.length }
  } },
  'DELETE agents/:id/memory/observations/:observationId': { answer: ({ params }) => {
    const agent = server.agents.find(item => item.id === params.id || item.roleId === params.id)
    if (!agent) return refuse(404, 'Unknown agent')
    const mem = server.agentMemories[agent.id]
    if (!mem?.observations.some(item => item.id === params.observationId)) return refuse(404, 'Unknown observation')
    mem.observations = mem.observations.filter(item => item.id !== params.observationId)
    return { removed: params.observationId }
  } },
  'DELETE agents/:id/memory/entries/:entryId': { answer: ({ params }) => {
    const mem = server.agentMemories[params.id]
    if (!mem) return refuse(404, 'Unknown entry')
    const target = mem.entries.find(e => e.id === params.entryId)
    if (!target) return refuse(404, 'Unknown entry')
    const journalId = `j-rm-${params.entryId}`
    mem.entries = mem.entries.filter(e => e.id !== params.entryId)
    mem.journal = [{ journalId, at: '2026-09-23T02:00:00Z', agentId: params.id, action: 'remove', entryId: params.entryId,
      beforeText: target.text, reason: '人工移除误判经验', undone: false }, ...mem.journal]
    server.agents = server.agents.map(a => a.id === params.id ? { ...a, memoryCount: mem.entries.length } : a)
    return { removed: params.entryId, journalId }
  } },
  'POST agents/:id/memory/undo': { body: true, answer: ({ params, body }) => {
    const mem = server.agentMemories[params.id]
    const rec = mem?.journal.find(j => j.journalId === body.journalId)
    if (!mem || !rec) return refuse(404, 'Unknown journal')
    rec.undone = true
    if (rec.action === 'add') {
      mem.entries = mem.entries.filter(e => e.id !== rec.entryId)
    } else if (rec.action === 'remove' && rec.beforeText) {
      mem.entries = [{ id: rec.entryId, text: rec.beforeText, updated: '2026-09-23', sources: ['undo'], topics: [] }, ...mem.entries]
    } else if (rec.action === 'revise' && rec.beforeText) {
      mem.entries = mem.entries.map(e => e.id === rec.entryId ? { ...e, text: rec.beforeText! } : e)
    }
    server.agents = server.agents.map(a => a.id === params.id ? { ...a, memoryCount: mem.entries.length } : a)
    return { undone: body.journalId, journalId: `undo-${body.journalId}`, agentId: params.id }
  } },
  'GET vms': { answer: () => server.vmsPage ?? { configured: false, versions: [], repos: [], githubRepos: [], skills: [], vms: [],
    repoPolicies: readRepoPolicies(server.settings), templates: [{ image: BASE_VM_TEMPLATE_IMAGE, builtin: true }] } },
  'POST vms/sync-config': { answer: () => ({ routesUpdated: [], secretsUpdated: [], skippedProviders: [], vms: [] }) },
  'POST vms': { body: true, answer: () => ({ id: 'vm1', port: 3105, version: null, steps: [] }) },
  'POST vms/:id/bind': { body: true, answer: ({ params, body }) => ({ id: params.id, github: body.github || null, repository: 'demo' }) },
  'POST vms/:id/delete': { answer: () => ({ id: 'vm1', deleted: true as const, box: 200 }) },
  'POST vms/:id/skills/install': { body: true, answer: () => ({ name: 'x', installed: true as const }) },
  'POST vms/:id/skills/delete': { body: true, answer: () => ({ name: 'x', deleted: true as const }) },
  'POST vms/:id/sync': { answer: () => ({ id: 'vm2', before: 'a', after: 'b', commits: 1 }) },
  'POST vms/:id/update': { body: true, answer: () => ({ id: 'vm1', before: null, after: null, runtime: 'x', ms: 0 }) },
  'GET template-sessions': { answer: () => ({ sessions: [] }) },
  'POST template-sessions': { body: true, answer: ({ body }) => ({ session: { id: 'tbs-1', box: 'tpl-build-1', baseImage: body.baseImage || 'sa-repo:0', ...(body.github ? { github: body.github } : {}), status: 'idle' as const, messages: [], createdAt: new Date(0).toISOString() } }) },
  'GET template-sessions/:id': { answer: ({ params }) => ({ session: { id: params.id, box: 'tpl-build-1', baseImage: 'sa-repo:0', status: 'idle' as const, messages: [], createdAt: new Date(0).toISOString() } }) },
  'POST template-sessions/:id/messages': { body: true, answer: ({ params }) => ({ session: { id: params.id, box: 'tpl-build-1', baseImage: 'sa-repo:0', status: 'running' as const, messages: [], createdAt: new Date(0).toISOString() } }) },
  'POST template-sessions/:id/commit': { body: true, answer: ({ body }) => ({ template: { image: `sa-tpl-${body.name}:${body.tag ?? 'v1'}`, name: body.name, tag: body.tag ?? 'v1', baseImage: 'sa-repo:0', description: body.description ?? '', createdAt: new Date(0).toISOString() } }) },
  'DELETE template-sessions/:id': { answer: ({ params }) => ({ deleted: params.id }) },
}

function match(method: string, segments: string[]) {
  for (const key of Object.keys(ROUTES) as (keyof FullApi)[]) {
    const [verb, path] = key.split(' ') as [string, string]
    const pattern = path.split('/')
    if (verb !== method || pattern.length !== segments.length || !pattern.every((part, index) => part.startsWith(':')
      || part === segments[index])) continue
    return { key, params: Object.fromEntries(pattern.flatMap((part, index) => part.startsWith(':') ? [[part.slice(1),
      decodeURIComponent(segments[index]!)]] : [])) }
  }
  return undefined
}
async function run<K extends keyof FullApi>(key: K, params: Record<string, string>, query: URLSearchParams, body: unknown): Promise<Answer<K>> {
  const route: Route<K> = ROUTES[key]
  const read: readonly string[] = route.query ?? []
  for (const name of query.keys()) if (!read.includes(name)) server.misuse.push(`${key} with the query parameter ${name}`)
  if (route.body !== 'optional' && (body !== undefined) !== !!route.body) server.misuse.push(`${key} ${body === undefined ? 'without' : 'with'} a body`)
  const values: Partial<Record<Query<K>, string>> = {}
  for (const name of route.query ?? []) { const value = query.get(name); if (value !== null) values[name] = value }
  return route.answer({ params: params as FullRouteParams<K>, query: values, body: body as Body<K> })
}
/**
 * Response wrapper that increments `server.pending` when constructed and decrements it when `.text()` is consumed.
 * Requests held back by `server.searching` are not constructed until `searching` resolves, so they do not count as pending early.
 */
class Reply extends Response {
  constructor(value: unknown, status: number) { super(JSON.stringify(value), { status,
    headers: { 'content-type': 'application/json' } }); server.pending++ }
  override async text() { server.pending--; return super.text() }
}

export function usePanelServer(cleanup: () => void) {
  beforeEach(() => {
    sessionStorage.clear()
    localStorage.clear()
    server = initial()
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
      if (server.down) return new Response(null, { status: 404 })
      const address = new URL(url, 'http://127.0.0.1:3082')
      const path = address.pathname.replace('/orchestrator/api/', '')
      const method = init?.method ?? 'GET'
      const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined
      server.requests.push({ path: decodeURIComponent(`${path}${address.search}`), method, ...body === undefined ? {} : { body } })
      const route = match(method, path.split('/'))
      if (!route) return new Reply({ error: 'Unknown operation' }, 404)
      const answer = await run(route.key, route.params, address.searchParams, body)
      return answer instanceof Refusal ? new Reply(answer.body, answer.status) : new Reply(answer, 200)
    }))
  })
  afterEach(() => {
    try { expect(server.misuse).toEqual([]) }
    finally { cleanup(); vi.unstubAllGlobals() }
  })
}

type Ops = Parameters<ConfigForm<Record<string, unknown>>['mutate']>[0]
/** Fake DSH host configuration form that records mutations and optionally applies them to its snapshot. */
export function fakeForm(writable = true, accept = true) {
  const listeners = new Set<() => void>()
  let snapshot: ConfigFormSnapshot<Record<string, unknown>> = { status: 'ready', value: { ...MACHINE }, base: undefined, user: undefined,
    revision: 1, writable,
    mode: 'host' }
  const notify = () => { for (const listener of listeners) listener() }
  const mutations: { ops: Ops; revision: number | undefined }[] = []
  const form: ConfigForm<Record<string, unknown>> = {
    getSnapshot: () => snapshot,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    mutate: async (ops, revision) => {
      mutations.push({ ops, revision })
      if (!accept || revision !== snapshot.revision) return false
      const value = { ...snapshot.value }
      for (const op of ops) { if (op.op === 'set') value[op.path[0]!] = op.value; else delete value[op.path[0]!] }
      snapshot = { ...snapshot, value, revision: snapshot.revision! + 1 }
      notify()
      return true
    },
    set: async () => false, unset: async () => false,
  }
  const publish = (patch: Partial<ConfigFormSnapshot<Record<string, unknown>>>) => { snapshot = { ...snapshot, ...patch }; notify() }
  return { form, mutations, publish }
}

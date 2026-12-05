import type { Context } from '@deepseek-ai/cordis'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { pluginRecordOf, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import { key, reasonText, type Decision, type Ticket } from '../../core/index.ts'
import { workerSessionId } from '../../executor/dsh.ts'
import { mirrorId } from '../../executor/vm-mirror.ts'
import { KV } from '../../kv.ts'
import { messageId } from '../delivery.ts'
import type { Store } from '../store.ts'

const tokenFields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens'] as const

type TokenTotals = Required<TokenUsage>
type Peak = { peakContextTokens?: number; contextWindow?: number; peakContextPct?: number }
type TimelineUsage = TokenTotals & Peak & {
  cacheHitPct?: number
  compactions: number
  turns: number
  toolCalls: number
  topTools: { name: string; count: number }[]
}
export type TicketTimelineRole = TimelineUsage & {
  roleId: string
  label: string
  kind: 'orchestrator' | 'lead' | 'teammate'
  sessionId: string
  model?: string
  usageAvailable: boolean
}
export interface TicketTimelineEvent {
  id: string
  at: string
  durationMs?: number
  kind: 'input' | 'assessment' | 'dispatch' | 'assignment' | 'report' | 'plan' | 'teammate' | 'audit_verdict' | 'watchdog' | 'pull' | 'accepted' | 'ended'
  tone: 'neutral' | 'info' | 'warning' | 'success' | 'purple'
  title: string
  detail?: string
  roleId?: string
  model?: string
  sessionId?: string
  url?: string
  usage?: TimelineUsage
}
const phaseLabels = { prep: 'Preparation', work: 'Work', audit: 'Audit', wait: 'Waiting', warn: 'Blocked' }
type PhaseKind = keyof typeof phaseLabels
export interface TicketTimelineView extends TokenTotals {
  ticketId: string
  totalDurationMs?: number
  cacheHitPct?: number
  peakContextTokens?: number
  peakContextWindow?: number
  peakContextPct?: number
  peakContextRole?: string
  totalCompactions: number
  totalTurns: number
  totalToolCalls: number
  teamRoleCount: number
  sessionCount: number
  phases: { kind: PhaseKind; label: string; durationMs: number; pct: number }[]
  events: TicketTimelineEvent[]
  roles: TicketTimelineRole[]
}

type TimelineStore = Pick<Store, 'get' | 'decisions' | 'read' | 'threads' | 'triggers'>
type Log = { events: readonly SessionEvent[]; inheritedEventCount: number }
type RoleRef = Pick<TicketTimelineRole, 'roleId' | 'label' | 'kind' | 'sessionId'>
type Span = { kind: PhaseKind; start: number; end: number }

/** Reads live or cold history without resuming an agent or contacting its VM. */
export async function readTimelineSession(ctx: Context, id: string): Promise<Log> {
  const sessionId = id as SessionId
  const live = ctx.agents?.get(sessionId)?.session
  if (live) return { events: live.snapshotEvents(), inheritedEventCount: live.inheritedEventCount }
  await using handle = await ctx.sessionPersistence.open(sessionId, 'read')
  const { events } = await handle.read()
  return { events, inheritedEventCount: handle.inheritedEventCount }
}

const emptyTokens = (): TokenTotals => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0 })
const round1 = (value: number) => Math.round(value * 10) / 10
const percent = (value: number, base: number): number | undefined => base > 0 ? round1(value / base * 100) : undefined
const cacheHit = (usage: TokenTotals) => percent(usage.cacheReadTokens, usage.inputTokens + usage.cacheReadTokens)
const iso = (time: number) => new Date(time).toISOString()
const duration = (start: string, end: string) => Math.max(0, Date.parse(end) - Date.parse(start))
const clampDetail = (text: string | undefined, max = 480) => {
  if (!text) return undefined
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const chars = Array.from(trimmed)
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : trimmed
}
const inputTitle = (kind: string, isOrigin: boolean) =>
  isOrigin ? 'Request received' : kind === 'trigger' ? 'Message received' : kind === 'text' ? 'Person message' : kind === 'note' ? 'Operator note' : kind
const watchdogTitle = (action: string) => {
  const labels: Record<string, string> = {
    on_track: 'Watchdog on track',
    observed: 'Watchdog observed',
    nudged: 'Watchdog nudged',
    circuit_broken: 'Watchdog paused work',
    stop_unconfirmed: 'Watchdog stop unconfirmed',
  }
  return labels[action] ?? `Watchdog ${action.replace(/_/g, ' ')}`
}
const humanCode = (value: string | undefined) =>
  value ? value.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase() : undefined

/** Candidate delivery identifies the shared orchestrator's work. A shared orchestrator turn has no per-ticket token split. */
function assessmentRange(events: readonly SessionEvent[], decision: Decision | undefined): [number, number] | undefined {
  if (!decision) return undefined
  const candidate = messageId(key(`candidate:${decision.evalId}`))
  let turnOpen = false, start: number | undefined
  let messages = 0
  let end = Date.parse(decision.at)
  for (const event of events) {
    if (event.time > end) break
    if (event.type === 'turn/start') { turnOpen = true; messages = 0 }
    if (event.type === 'user/message' && turnOpen && event.data.source.kind === 'dsh-superagent') {
      messages++
      if (event.data.id === candidate) start = event.seq
    }
    if (start !== undefined && messages > 1) return undefined
    if (event.type === 'turn/end') {
      if (start !== undefined) { end = event.time; break }
      turnOpen = false
    }
  }
  return start === undefined ? undefined : [start, end]
}

function summarize(ref: RoleRef, log: Log | undefined, decision?: Decision): { role: TicketTimelineRole; spans: Span[] } {
  const totals = emptyTokens(), tools = new Map<string, number>(), windows = new Map<string, number>()
  const spans: Span[] = []
  const role: TicketTimelineRole = { ...ref, ...totals, usageAvailable: false, compactions: 0, turns: 0, toolCalls: 0, topTools: [] }
  if (!log) return { role, spans }
  const { events, inheritedEventCount } = log
  const range = ref.kind === 'orchestrator' ? assessmentRange(events, decision) : undefined
  if (ref.kind === 'orchestrator' && !range) return { role, spans }
  let first: number | undefined, lastModel: string | undefined
  for (const event of events) {
    if (range && event.time > range[1]) break
    const plugin = pluginRecordOf(event)
    const context = plugin?.type === 'plugin:superagent/request-context' ? plugin.data
      : event.type === 'request/context' && !ref.sessionId.startsWith('vm-') ? event.data : undefined
    if (context && typeof context === 'object' && 'provider' in context && 'model' in context
        && typeof context.provider === 'string' && typeof context.model === 'string') {
      const { provider, model } = context
      const route = `${provider}/${model}`
      const window = 'contextWindow' in context ? context.contextWindow : undefined
      if (typeof window === 'number' && window > 0) windows.set(route, window)
      else windows.delete(route)
      lastModel = route
    }
    if (event.seq < inheritedEventCount || (range && event.seq < range[0])) continue
    if (event.type === 'turn/start') first = event.time
    if (event.type === 'turn/end' && first !== undefined) {
      spans.push({ kind: 'work', start: first, end: event.time }); first = undefined
    }
    if (String(event.type) === 'compaction/start' || plugin?.type === 'plugin:superagent/compaction-start') role.compactions++
    if (event.type === 'tool/call') {
      role.toolCalls++
      const name = event.data.name.replace(/^mcp__hub__/, '')
      tools.set(name, (tools.get(name) ?? 0) + 1)
    }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue
    if (event.type === 'assistant/message' && event.surfaceOp !== 'append') continue
    if (event.type === 'assistant/message') role.turns++
    // A failed attempt can still carry accounting in its settlement stream.
    let usage = event.type === 'assistant/message' ? event.data.usage : undefined
    if (!usage) {
      const record = event.data.stream.findLast(item => item.type === 'chunk' && item.chunk.type === 'usage')
      if (record?.type === 'chunk' && record.chunk.type === 'usage') usage = record.chunk.usage
    }
    const source = event.type === 'assistant/message' ? event.data.message.source : undefined
    if (source?.kind === 'model') {
      lastModel = `${source.provider}/${source.model}`
      role.model = source.model
    }
    if (!usage) continue
    role.usageAvailable = true
    const promptTokens = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    for (const field of tokenFields) totals[field] += usage[field] ?? (field === 'totalTokens' ? promptTokens + usage.outputTokens : 0)
    if (role.peakContextTokens === undefined || promptTokens > role.peakContextTokens) {
      role.peakContextTokens = promptTokens
      role.contextWindow = lastModel ? windows.get(lastModel) : undefined
      role.peakContextPct = role.contextWindow ? percent(promptTokens, role.contextWindow) : undefined
    }
  }
  if (!role.model && lastModel && (role.usageAvailable || role.turns > 0)) role.model = lastModel.slice(lastModel.indexOf('/') + 1)
  if (role.peakContextTokens === undefined && lastModel) role.contextWindow = windows.get(lastModel)
  Object.assign(role, totals, { cacheHitPct: cacheHit(totals), topTools: [...tools].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, 4)
    .map(([name, count]) => ({ name, count })) })
  return { role, spans }
}

function phases(start: number, end: number, spans: Span[]): TicketTimelineView['phases'] {
  if (!(end > start)) return []
  const bounded = spans.map(span => ({ ...span, start: Math.max(start, span.start), end: Math.min(end, span.end) }))
    .filter(span => span.end > span.start)
  const edges = [...new Set([start, end, ...bounded.flatMap(span => [span.start, span.end])])].sort((a, b) => a - b)
  const totals = new Map<PhaseKind, number>()
  const priority = ['warn', 'audit', 'work', 'prep'] as const
  for (let i = 1; i < edges.length; i++) {
    const from = edges[i - 1]!, to = edges[i]!
    const kind = priority.find(kind => bounded.some(span => span.kind === kind && span.start <= from && span.end >= to)) ?? 'wait'
    totals.set(kind, (totals.get(kind) ?? 0) + to - from)
  }
  let remaining = 100
  return [...totals].map(([kind, durationMs], index) => {
    const pct = index === totals.size - 1 ? Math.max(0, round1(remaining)) : round1(durationMs / (end - start) * 100)
    remaining -= pct
    return { kind, label: phaseLabels[kind], durationMs, pct }
  })
}

/** Projects the ticket's durable records and each related Session exactly once. */
export async function ticketTimeline(store: TimelineStore, ticket: Ticket, masterId: string, read: (id: string) => Promise<Log>, now = Date.now()): Promise<TicketTimelineView> {
  const decision = store.decisions.get(ticket.decisionId)
  const dispatch = store.get(KV.dispatch.ticket(ticket.id))
  const watchdog = store.get(KV.watchdog.ticket(ticket.id)) ?? []
  const env = ticket.execution?.environment
  const sessionId = (id: string) => env ? mirrorId(env, id) : id
  const hasStartedLead = ticket.assignments.some(assignment => assignment.startedAt) && (!ticket.execution?.ephemeral || !!env)
  const lead: RoleRef = { roleId: 'lead', label: 'Lead', kind: 'lead', sessionId: hasStartedLead ? sessionId(workerSessionId(ticket.id)) : '' }
  const master: RoleRef = { roleId: 'orchestrator', label: 'Orchestrator', kind: 'orchestrator', sessionId: masterId }
  const refs = [master, lead, ...Object.entries(dispatch?.agents ?? {}).map(([roleId, member]): RoleRef => ({
    roleId, label: dispatch?.roster.find(role => role.id === roleId)?.name ?? roleId, kind: 'teammate', sessionId: sessionId(member.agent),
  }))].filter(ref => ref.sessionId)
  const sessions = new Map<string, RoleRef>()
  for (const ref of refs) if (!sessions.has(ref.sessionId)) sessions.set(ref.sessionId, ref)
  const usage = await Promise.all([...sessions.values()].map(async ref => summarize(ref, await Promise.resolve().then(() => read(ref.sessionId)).catch(() => undefined), decision)))
  const roles = usage.map(item => item.role)
  const rolesBySession = new Map(roles.map(role => [role.sessionId, role]))
  const events: TicketTimelineEvent[] = [], spans: Span[] = []
  const add = (item: TicketTimelineEvent, ref?: RoleRef, includeUsage = false) => {
    if (!ref?.sessionId) { events.push(item); return }
    const metrics = rolesBySession.get(ref.sessionId)
    const { roleId, sessionId } = ref
    let stepUsage: TimelineUsage | undefined
    if (includeUsage && metrics?.usageAvailable) {
      const { label: _label, kind: _kind, roleId: _role, sessionId: _session, model: _model, usageAvailable: _available, ...summary } = metrics
      stepUsage = summary
    }
    events.push({ ...item, roleId, sessionId, model: metrics?.model, usage: stepUsage })
  }
  const span = (kind: PhaseKind, start: string, end: string) => spans.push({ kind, start: Date.parse(start), end: Date.parse(end) })
  const origin = store.triggers.get(ticket.origin.triggerId)
  if (origin && !ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === origin.id)) {
    add({ id: `trigger:${origin.id}`, at: origin.at, kind: 'input', tone: 'neutral', title: 'Request received', url: origin.url })
  }
  for (const input of ticket.inputs) {
    const isOrigin = input.kind === 'trigger' && input.triggerId === ticket.origin.triggerId
    const trigger = input.kind === 'trigger' ? store.triggers.get(input.triggerId) : undefined
    add({ id: `input:${input.id}`, at: input.at, kind: 'input', tone: 'neutral', title: inputTitle(input.kind, isOrigin),
      detail: clampDetail('text' in input ? input.text : 'note' in input ? input.note : undefined),
      url: trigger?.url ?? (isOrigin ? origin?.url : undefined) })
  }
  if (decision) add({ id: `decision:${decision.id}`, at: decision.at, kind: 'assessment', tone: 'info', title: 'Intake decision', detail: clampDetail(reasonText(decision.reason)) }, master, true)
  const end = ticket.ended?.at ?? iso(now)
  for (const assignment of ticket.assignments) {
    const { createdAt, startedAt, endedAt, report, idleAt } = assignment
    add({ id: `assignment-queued:${assignment.id}`, at: createdAt, kind: 'dispatch', tone: 'info', title: 'Assigned',
      detail: env ?? ticket.execution?.repository ?? ticket.execution?.name }, lead)
    if (startedAt) {
      const workedUntil = endedAt ?? idleAt ?? end
      const waiting = report && report.state !== 'progress' && (report.at >= (assignment.deliveredAt ?? startedAt))
      const until = waiting && report.at < workedUntil ? report.at : workedUntil
      span('prep', createdAt, startedAt)
      span('work', startedAt, until)
      add({ id: `start:${assignment.id}`, at: startedAt, durationMs: duration(startedAt, until), kind: 'assignment', tone: 'info', title: 'Lead started' }, lead, ticket.assignments.length === 1)
    } else span('prep', createdAt, endedAt ?? end)
    if (report) {
      const blocked = report.state === 'failed' || report.state === 'blocked'
      if (blocked) span('warn', report.at, endedAt ?? end)
      add({ id: `report:${assignment.id}`, at: report.at, kind: 'report', tone: blocked ? 'warning' : report.state === 'ready' ? 'success' : 'neutral',
        title: `Lead reported ${report.state}`, detail: clampDetail(report.summary) }, lead)
    }
    if (endedAt) add({ id: `assignment-end:${assignment.id}`, at: endedAt, kind: 'assignment', tone: 'neutral', title: 'Assignment ended', detail: humanCode(assignment.endedReason) }, lead)
  }
  if (dispatch?.plan) add({ id: `plan:${dispatch.plan.revision}`, at: dispatch.plan.at, kind: 'plan', tone: 'purple', title: 'Team plan',
    detail: clampDetail(dispatch.plan.steps.map(step => `${step.role}: ${step.task}`).join('\n')) }, lead)
  for (const { role, spans: turns } of usage) {
    if (role.kind !== 'teammate') continue
    const audit = dispatch?.roster.some(def => def.id === role.roleId && !def.write)
    for (const turn of turns) spans.push({ ...turn, kind: audit ? 'audit' : 'work' })
    const member = dispatch?.agents[role.roleId]
    if (member) add({ id: `role:${role.roleId}`, at: member.at, kind: 'teammate', tone: 'purple', title: `${role.label} joined`,
      durationMs: turns.length ? turns.reduce((sum, turn) => sum + turn.end - turn.start, 0) : undefined }, role, true)
  }
  const refByAgent = new Map(Object.values(dispatch?.agents ?? {}).map(member => [member.agent, rolesBySession.get(sessionId(member.agent))]))
  for (const [index, audit] of (dispatch?.audits ?? []).entries()) add({ id: `audit:${index}`, at: audit.at, kind: 'audit_verdict',
    tone: audit.passed ? 'success' : 'warning', title: audit.passed ? 'Audit passed' : 'Audit requested changes', detail: clampDetail(audit.problems.join('\n') || undefined) }, refByAgent.get(audit.agent))
  for (const item of watchdog) add({ id: `watchdog-event:${item.id}`, at: item.at, kind: 'watchdog', tone: item.action === 'on_track' ? 'info' : 'warning',
    title: watchdogTitle(item.action), detail: clampDetail(item.reason) }, lead)
  const pull = ticket.execution?.pull
  if (pull) add({ id: `pull:${pull.number}`, at: pull.checkedAt, kind: 'pull', tone: pull.state === 'merged' ? 'success' : 'info',
    title: `Pull request #${pull.number} ${pull.state}`, url: pull.url })
  for (const follow of ticket.follows ?? []) {
    if (!follow.thread.startsWith('github:')) continue
    const thread = store.threads.get(follow.thread)
    const trigger = store.read.firstTrigger(follow.thread)
    const link = typeof thread?.meta.url === 'string' ? thread.meta.url : trigger?.url
    const url = link?.match(/^https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+(?=$|[/?#])/)?.[0]
    const at = follow.closed?.at ?? trigger?.at ?? thread?.createdAt
    if (!at || !url || url === pull?.url) continue
    add({ id: `pull:${follow.thread}`, at, kind: 'pull', tone: follow.closed?.outcome === 'merged' ? 'success' : 'info',
      title: `Pull request ${follow.closed?.outcome ?? 'linked'}`, url })
  }
  if (ticket.accepted) add({ id: 'accepted', at: ticket.accepted.at, kind: 'accepted', tone: 'success', title: 'Delivery accepted', detail: ticket.accepted.by })
  if (ticket.ended) add({ id: 'ended', at: ticket.ended.at, kind: 'ended', tone: ['completed', 'merged'].includes(ticket.ended.outcome) ? 'success' : 'neutral',
    title: `Ticket ${ticket.ended.outcome}`, detail: humanCode(ticket.ended.reason) })
  events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id))
  const start = Math.min(Date.parse(ticket.createdAt), Date.parse(events[0]?.at ?? ticket.createdAt))
  if (decision) spans.push({ kind: 'prep', start, end: Date.parse(decision.at) })
  const totals = emptyTokens()
  let peak: TicketTimelineRole | undefined, totalCompactions = 0, totalTurns = 0, totalToolCalls = 0
  for (const role of roles) {
    for (const field of tokenFields) totals[field] += role[field]
    totalCompactions += role.compactions; totalTurns += role.turns; totalToolCalls += role.toolCalls
    if (role.peakContextTokens !== undefined && role.peakContextTokens > (peak?.peakContextTokens ?? -1)) peak = role
  }
  const finish = Date.parse(end)
  return { ticketId: ticket.id, totalDurationMs: Math.max(0, finish - start), ...totals, cacheHitPct: cacheHit(totals),
    peakContextTokens: peak?.peakContextTokens, peakContextWindow: peak?.contextWindow, peakContextPct: peak?.peakContextPct, peakContextRole: peak?.roleId,
    totalCompactions, totalTurns, totalToolCalls, teamRoleCount: roles.filter(role => role.kind === 'teammate').length,
    sessionCount: sessions.size, phases: phases(start, finish, spans), events, roles }
}

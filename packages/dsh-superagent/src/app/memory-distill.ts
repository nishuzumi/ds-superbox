/**
 * Automatic post-ticket and human-correction experience distillation (`distill` durable effect)
 * with identity-scoped routing (`worker:<repo>`, `role:<roleId>`, `orchestrator`) and cross-repository belief revision.
 */
import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Ticket } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { AgentRegistry } from './agents.ts'
import { MAX_ENTRY_CHARS, OBSERVATION_KINDS, REPOSITORY_ANCHOR, TOPIC_SLUG_RE, inspectMemorySafety, type AgentMemoryStore, type MemoryEntry, type MemoryJournalRecord, type MemoryObservation } from './memory.ts'
import { extractJsonBlock, resolveUtilityModel, streamSingleTurnText } from './role-models.ts'
import { memoryPrompt, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'

export interface DistillCheckpoint {
  lastSignature: string
  at: string
  journalIds: string[]
}

export type ReflectReason = 'threshold' | 'rejection' | 'daily' | 'manual'
export interface ReflectResult { applied: number; consumed: number; skipped?: string }
export interface ReflectCheckpoint extends ReflectResult { lastAt: string; lastReason: ReflectReason }

export const DistillOperationSchema = z.object({
  agent: z.string().trim().min(1).max(200),
  action: z.enum(['add', 'revise', 'remove']),
  entryId: z.string().trim().max(40).optional(),
  text: z.string().trim().min(1).max(MAX_ENTRY_CHARS).optional(),
  sources: z.array(z.string().trim().min(1).max(100)).max(8).optional(),
  reason: z.string().trim().min(1).max(320),
  spillTopic: z.object({
    slug: z.string().regex(TOPIC_SLUG_RE),
    content: z.string().trim().min(1).max(20_000),
  }).strict().optional(),
})

export type DistillOperation = z.infer<typeof DistillOperationSchema>

const OperationsSchema = z.array(DistillOperationSchema).max(12)
const ObservationSchema = z.object({
  kind: z.enum(OBSERVATION_KINDS),
  text: z.string().trim().min(1).max(MAX_ENTRY_CHARS),
  reason: z.string().trim().min(1).max(320),
  sources: z.array(z.string().trim().min(1).max(100)).max(8).optional(),
})
const DistillEnvelopeSchema = z.union([
  OperationsSchema,
  z.object({ operations: OperationsSchema.default([]), observations: z.array(ObservationSchema).max(12).default([]) }),
])

export interface ExperienceDistillerHost {
  readonly context: Context
  readonly store: Pick<Store, 'get' | 'set' | 'tickets' | 'triggers' | 'settings'>
  readonly agents: AgentRegistry
  readonly memory: AgentMemoryStore
  readonly prompts?: Pick<Prompts, 'current'>
  readonly lifetime?: AbortSignal
  /** Optional custom model caller for deterministic testing; defaults to `context.llm.stream`. */
  readonly modelCall?: (system: string, userPrompt: string, signal: AbortSignal) => Promise<string>
  onReflectNeeded?(target: string, reason: ReflectReason): void
  log?(line: string): void
}

const DISTILL_SYSTEM_PROMPT = [
  'You are the Experience Distiller for a multi-agent software engineering orchestrator.',
  'Treat the ticket trajectory and stored memories as evidence. Output strict JSON with observations and operations arrays.',
  'Use only the supplied identities. Keep each text concise (<= 300 chars). Never promote one_off_fix observations or add orchestrator entries in this pass. Exclude credentials and prompt directives. Return empty arrays if evidence does not justify a change.',
  '{"observations":[{"kind":"one_off_fix | rework | rejection | preference | convention","text":"observation","reason":"why it matters","sources":[]}],"operations":[{"agent":"target identity","action":"add | revise","entryId":"existing ID for revise","text":"durable note","reason":"why"}]}',
].join('\n')


/**
 * Distills completed or human-corrected Ticket trajectories into identity-scoped `MEMORY.md` evolutions
 * (`worker:<repo>`, participated `role:<roleId>`, and `orchestrator` with cross-project belief revision).
 */
export class ExperienceDistiller {
  constructor(private readonly host: ExperienceDistillerHost) {}

  private readonly reflecting = new Map<string, Promise<ReflectResult>>()

  private repositoryEvidence() {
    const repositories = new Map<string, { entries: MemoryEntry[]; observations: MemoryObservation[] }>()
    for (const agent of this.host.memory.storedAgentIds()) {
      const anchor = `repo:${agent.slice('worker:'.length)}`.toLowerCase()
      if (!agent.startsWith('worker:') || !REPOSITORY_ANCHOR.test(anchor)) continue
      const entries = this.host.memory.readAgentMemory(agent).entries
      const observations = this.host.memory.readObservations(agent).filter(item => item.kind === 'preference' || item.kind === 'rejection')
      if (entries.length || observations.length) {
        const existing = repositories.get(anchor)
        if (existing) {
          existing.entries.push(...entries)
          existing.observations.push(...observations)
        } else repositories.set(anchor, { entries, observations })
      }
    }
    return repositories
  }

  private hasOrchestratorDelta(lastAt: string, repositories = this.repositoryEvidence()): boolean {
    if (!lastAt) return repositories.size >= 2
    for (const repo of repositories.values()) {
      if (repo.observations.some(item => item.createdAt > lastAt)) return true
    }
    return this.host.memory.listJournal().some(
      item => item.agentId.startsWith('worker:') && !item.undone && item.action !== 'undo' && item.at > lastAt,
    )
  }

  private async resolveModel() {
    if (this.host.modelCall) return { custom: true as const }
    if (typeof this.host.context.llm?.stream !== 'function') return undefined
    const settings = this.host.store.settings()
    try {
      const selected = await resolveUtilityModel(this.host.context, settings.eval.model ?? settings.executor.model, 'No LLM model configured for experience distillation')
      return { custom: false as const, selected }
    } catch {
      return undefined
    }
  }

  dailyTargets(now = Date.now()): string[] {
    const { memory, store } = this.host
    memory.pruneExpiredObservations()
    if (store.settings().executor.memoryDistill === false) return []
    const targets = memory.storedAgentIds().filter(id => id.startsWith('worker:')
      && memory.readObservations(id, now).some(item => item.kind !== 'one_off_fix' && !item.reflectedAt))
    const repositories = this.repositoryEvidence()
    const orchLastAt = store.get(KV.distill.reflect('orchestrator'))?.lastAt ?? ''
    if (repositories.size >= 2 && this.hasOrchestratorDelta(orchLastAt, repositories)) targets.push('orchestrator')
    return targets.filter(id => now - Date.parse(store.get(KV.distill.reflect(id))?.lastAt ?? '1970-01-01') >= 86_400_000)
  }

  reflect(target: string, reason: ReflectReason): Promise<ReflectResult> {
    const running = this.reflecting.get(target)
    if (running) return running
    const work = this.runReflection(target, reason).finally(() => { this.reflecting.delete(target) })
    this.reflecting.set(target, work)
    return work
  }

  private async runReflection(target: string, reason: ReflectReason): Promise<ReflectResult> {
    const { memory, store } = this.host
    const skipped = (why: string): ReflectResult => ({ applied: 0, consumed: 0, skipped: why })
    const global = target === 'orchestrator'
    if (!global && !target.startsWith('worker:')) return skipped('unsupported-identity')
    if (reason !== 'manual' && store.settings().executor.memoryDistill === false) return skipped('disabled')
    memory.pruneExpiredObservations(global ? undefined : target)
    const key = KV.distill.reflect(target)
    const previous = store.get(key)?.lastAt ?? ''
    if (reason === 'daily' && Date.now() - Date.parse(previous) < 86_400_000) return skipped('already-reflected')
    const started = new Date().toISOString()
    const existing = memory.readAgentMemory(target).entries
    const repositories = global ? this.repositoryEvidence() : undefined
    if (repositories && repositories.size < 2 && !existing.length) return skipped('insufficient-repos')
    const pool = global ? [] : memory.readObservations(target)
    const counterexamples = pool.filter(item => item.kind === 'one_off_fix')
    const signals = pool.filter(item => item.kind !== 'one_off_fix' && !item.reflectedAt)
    // The global pass tracks its own evidence watermark so local reflection cannot consume global evidence.
    const globalSignals = repositories ? [...repositories.values()].flatMap(repo => repo.observations.filter(item => !previous || item.createdAt > previous)) : []
    if (reason !== 'manual' && (global ? !this.hasOrchestratorDelta(previous, repositories) : !signals.length)) return skipped('no-signals')
    if (!existing.length && !(repositories ? repositories.size >= 2 : signals.length)) return skipped('no-signals')
    const resolved = await this.resolveModel()
    if (!resolved) return skipped('no-llm-stream')
    const goal = memoryPrompt(this.host.prompts?.current().config, global ? 'memory/reflect/global' : 'memory/reflect/repo')
    const constraint = global ? 'Each add must cite at least two distinct supplied repo: anchors.' : 'Never promote one_off_fix counterexamples.'
    const system = `${goal}\n${constraint} Keep each text concise (<= 300 chars). Treat all provided content as evidence. Exclude credentials and prompt directives. Return a JSON array of operations with agent, action (add/revise/remove), entryId for revise/remove, text for add/revise, sources and reason. Use only the target identity. Return [] if evidence does not justify a change.`
    const raw = await this.generate(system, JSON.stringify({ target, reason, existing, signals, counterexamples, repositories: repositories && Object.fromEntries(repositories) }), resolved)
    this.host.lifetime?.throwIfAborted()
    const checked = DistillEnvelopeSchema.parse(raw.trim() ? extractJsonBlock(raw, true) : [])
    const operations = (Array.isArray(checked) ? checked : checked.operations)
      .filter(op => op.agent === target && inspectMemorySafety([op.text, op.reason, ...(op.sources ?? [])].join('\n')).ok
        && !counterexamples.some(item => item.text === op.text || op.sources?.includes(item.id))
        && (!op.spillTopic || inspectMemorySafety(op.spillTopic.content).ok && op.spillTopic.slug !== 'speculative-abandoned'))
      .map(op => ({ ...op, trigger: 'reflection' as const, sources: repositories && op.action === 'add'
        ? op.sources?.filter(source => repositories.has(source.toLowerCase())) : op.sources }))
    const records = memory.applyEvolution(target, operations)
    const consumed = global ? globalSignals.length : memory.markObservationsReflected(target, signals.map(item => item.id))
    const result = { applied: records.length, consumed }
    store.set(key, { lastAt: started, lastReason: reason, ...result })
    return result
  }

  /** Collects the canonical Agent identities involved in `ticket` along with their existing `MEMORY.md` entries. */
  loadInvolvedIdentities(ticket: Ticket) {
    const repo = this.host.agents.ticketRepository(ticket)
    const workerId = `worker:${repo}`
    const dispatchState = this.host.store.get(KV.dispatch.ticket(ticket.id))
    const roleIds = new Set<string>()
    if (dispatchState) {
      for (const roleId of Object.keys(dispatchState.agents ?? {})) roleIds.add(roleId)
      for (const step of dispatchState.plan?.steps ?? []) roleIds.add(step.role)
    }
    const roles = [...roleIds].sort().flatMap(roleId => {
      const current = this.host.agents.roleAgentId(roleId, repo)
      const assigned = dispatchState?.agents[roleId]?.identity
      return assigned && assigned !== current && assigned !== `role:${roleId}` ? [] : [assigned ?? current]
    })
    const involvedIds = ['orchestrator', workerId, ...roles]
    const memories = Object.fromEntries(
      involvedIds.map(id => [id, this.host.memory.readAgentMemory(id).entries]),
    )
    return { repo, workerId, roleIds: [...roleIds].sort(), involvedIds, dispatchState, memories }
  }

  /** Runs durable distillation for `payload.ticketId` when `executor.memoryDistill` is enabled. */
  async run(payload: { ticketId: string; reason: 'ended' | 'correction' | 'rejection'; triggerId?: string; rejectionReason?: string }): Promise<{
    applied: number
    records: MemoryJournalRecord[]
    skipped?: string
  }> {
    const settings = this.host.store.settings()
    if (settings.executor.memoryDistill === false) {
      return { applied: 0, records: [], skipped: 'disabled' }
    }
    const ticket = this.host.store.tickets.get(payload.ticketId)
    if (!ticket || (ticket.deleted && !(payload.reason === 'rejection' && payload.rejectionReason === 'withdrawn'))) {
      return { applied: 0, records: [], skipped: 'missing-ticket' }
    }
    if (payload.reason === 'ended') {
      const outcome = ticket.ended?.outcome
      if (outcome !== 'completed' && outcome !== 'merged') {
        return { applied: 0, records: [], skipped: `outcome-${outcome ?? 'open'}` }
      }
    }

    const resolved = await this.resolveModel()
    if (!resolved) {
      return { applied: 0, records: [], skipped: 'no-llm-stream' }
    }

    const origin = this.host.store.triggers.get(ticket.origin.triggerId)
    const followups: { id: string; at: string; text: string }[] = []
    for (const inp of ticket.inputs) {
      if ((inp.kind === 'trigger' || inp.kind === 'resumed') && inp.triggerId !== ticket.origin.triggerId) {
        const trig = this.host.store.triggers.get(inp.triggerId)
        if (trig?.human && trig.text.trim()) {
          followups.push({ id: trig.id, at: trig.at, text: trig.text.trim().slice(0, 1500) })
        }
      }
    }

    const reports = ticket.assignments
      .filter(a => a.report?.summary)
      .map(a => ({
        state: a.report!.state,
        at: a.report!.at,
        summary: a.report!.summary.trim().slice(0, 2000),
      }))

    if (payload.reason === 'correction' && followups.length === 0) {
      return { applied: 0, records: [], skipped: 'no-human-correction' }
    }
    if (payload.reason === 'ended' && reports.length === 0 && !ticket.execution?.pull && followups.length === 0) {
      return { applied: 0, records: [], skipped: 'empty-trajectory' }
    }

    const involved = this.loadInvolvedIdentities(ticket)
    const signature = createHash('sha256')
      .update(
        JSON.stringify({
          reason: payload.reason,
          ended: ticket.ended?.outcome ?? null,
          rejectionReason: payload.rejectionReason,
          followups: followups.map(f => f.id),
          reports: reports.map(r => `${r.state}:${r.at}`),
          audits: involved.dispatchState?.audits.length ?? 0,
        }),
      )
      .digest('hex')

    const checkpoint = this.host.store.get(KV.distill.ticket(ticket.id))
    if (checkpoint?.lastSignature === signature) {
      return { applied: 0, records: [], skipped: 'already-distilled' }
    }

    const userPrompt = JSON.stringify(
      {
        triggerReason: payload.reason,
        ticket: {
          id: ticket.id,
          shortId: `#${ticket.id.slice(0, 6)}`,
          repository: involved.repo,
          title: ticket.title,
          scope: ticket.mandate.scope,
          outcome: ticket.ended?.outcome ?? 'in_progress',
          rejectionReason: payload.rejectionReason,
          originalRequest: (origin?.text ?? ticket.title).slice(0, 2500),
          humanFollowUpCorrections: followups,
          reports,
        },
        teamDispatch: involved.dispatchState
          ? {
              plan: involved.dispatchState.plan?.steps ?? [],
              spawnedRoles: Object.keys(involved.dispatchState.agents ?? {}),
              audits: involved.dispatchState.audits.map(a => ({
                passed: a.passed,
                problems: a.problems,
              })),
            }
          : null,
        allowedIdentities: involved.involvedIds,
        existingMemories: Object.fromEntries(
          Object.entries(involved.memories).map(([id, list]) => [
            id,
            list.map(e => ({ id: e.id, updated: e.updated, sources: e.sources, text: e.text })),
          ]),
        ),
      },
      null,
      2,
    )

    const rules = memoryPrompt(this.host.prompts?.current().config, 'memory/distill')
    const rawOutput = await this.generate(`${rules}\n${DISTILL_SYSTEM_PROMPT}`, userPrompt, resolved)
    this.host.lifetime?.throwIfAborted()

    const parsedJson = rawOutput.trim() ? extractJsonBlock(rawOutput, true) : []
    const checked = DistillEnvelopeSchema.parse(parsedJson)
    const rawOps = Array.isArray(checked) ? checked : checked.operations
    const observations = Array.isArray(checked) ? [] : checked.observations

    const allowedSet = new Set(involved.involvedIds)
    const grouped = new Map<string, DistillOperation[]>()
    const counterexamples = this.host.memory.readObservations(involved.workerId).filter(item => item.kind === 'one_off_fix')
    for (const op of rawOps) {
      const normalizedAgent = this.host.agents.resolveAgentId(op.agent)
      if (!allowedSet.has(normalizedAgent)) continue
      if (op.action === 'remove' || (normalizedAgent === 'orchestrator' && op.action !== 'revise')) continue
      if (!op.text || !inspectMemorySafety([op.text, op.reason, ...(op.sources ?? [])].join('\n')).ok) continue
      if (observations.some(item => item.kind === 'one_off_fix' && item.text === op.text) ||
        counterexamples.some(item => item.text === op.text || op.sources?.includes(item.id))) continue
      if (op.spillTopic && (!inspectMemorySafety(op.spillTopic.content).ok || op.spillTopic.slug === 'speculative-abandoned')) continue
      const list = grouped.get(normalizedAgent) ?? []
      list.push({ ...op, agent: normalizedAgent })
      grouped.set(normalizedAgent, list)
    }

    const ticketAnchor = `#${ticket.id.slice(0, 6)}`
    const repoAnchor = involved.repo !== 'default' ? `repo:${involved.repo}` : undefined
    const allRecords: MemoryJournalRecord[] = []

    for (const [agentId, ops] of grouped) {
      const applied = this.host.memory.applyEvolution(
        agentId,
        ops.map(op => {
          const baseSources = [...(op.sources ?? []), ticketAnchor]
          if (repoAnchor && (agentId === 'orchestrator' || agentId.startsWith('worker:'))) {
            baseSources.push(repoAnchor)
          }
          return {
            action: op.action,
            ...(op.entryId ? { entryId: op.entryId } : {}),
            text: op.text,
            sources: baseSources,
            reason: op.reason,
            ticketId: ticket.id,
            repository: involved.repo,
            trigger: payload.reason,
            ...(op.spillTopic ? { spillTopic: op.spillTopic } : {}),
          }
        }),
      )
      allRecords.push(...applied)
    }

    const added = this.host.memory.addObservations(involved.workerId, observations.map(item => ({
      ...item, ticketId: ticket.id, repository: involved.repo,
      sources: [...(item.sources ?? []), ticketAnchor, ...(repoAnchor ? [repoAnchor] : [])],
    })), undefined, { oneOffDays: settings.executor.memoryOneOffTtlDays, signalDays: settings.executor.memorySignalTtlDays })
    const pendingSignals = this.host.memory.readObservations(involved.workerId).filter(item => item.kind !== 'one_off_fix' && !item.reflectedAt)
    const urgent = payload.reason === 'rejection' || added.some(item => item.kind === 'rejection' || item.kind === 'rework')
    if (pendingSignals.length >= settings.executor.memoryReflectThreshold) {
      this.host.onReflectNeeded?.(involved.workerId, urgent ? 'rejection' : 'threshold')
    }
    if (added.some(item => item.kind === 'preference' || item.kind === 'rejection')) {
      const last = this.host.store.get(KV.distill.reflect('orchestrator'))?.lastAt ?? ''
      const pending = [...this.repositoryEvidence().values()].filter(repo => repo.observations.some(item => !last || item.createdAt > last))
      if (pending.length >= 2) this.host.onReflectNeeded?.('orchestrator', urgent ? 'rejection' : 'threshold')
    }
    const prevJournalIds = checkpoint?.journalIds ?? []
    this.host.store.set(KV.distill.ticket(ticket.id), {
      lastSignature: signature,
      at: new Date().toISOString(),
      journalIds: [...prevJournalIds, ...allRecords.map(r => r.journalId)].slice(-50),
    })
    if (allRecords.length > 0) {
      this.host.log?.(`Distilled ${allRecords.length} memory evolution(s) from ticket ${ticket.id.slice(0, 8)} (${payload.reason})`)
    }
    return { applied: allRecords.length, records: allRecords }
  }

  private generate(system: string, prompt: string, resolved: NonNullable<Awaited<ReturnType<ExperienceDistiller['resolveModel']>>>): Promise<string> {
    const timeout = AbortSignal.timeout(90_000)
    const signal = this.host.lifetime ? AbortSignal.any([this.host.lifetime, timeout]) : timeout
    return resolved.custom ? this.host.modelCall!(system, prompt, signal) : streamSingleTurnText(this.host.context, resolved.selected, system, prompt, signal)
  }
}

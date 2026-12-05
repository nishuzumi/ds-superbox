/**
 * Mirrors minimal VMs' worker and reviewer Sessions in this DSH as `vm-<vm>-<session>`.
 * The VM sends committed steps, messages, usage and tool events through `_dsh_superagent/event`.
 * This mirror writes events as they arrive and reads no Session files from the VM.
 * Its preset has no tools. A person's message is forwarded to the ticket after the local turn is cancelled.
 * A turn the VM starts itself opens with a note and closes once quiet with no pending calls, or when the next turn begins.
 */
import { mkdirSync, chmodSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { appendPluginRecord, type SessionId } from '@deepseek-ai/dsh-session'
import type {} from '../app/delivery.ts'
import type { Ticket } from '../core/index.ts'
import { parseGithubThreadId } from '../sources/github-trigger.ts'

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    'plugin:superagent/request-context': { provider: string; model: string; contextWindow?: number }
    'plugin:superagent/compaction-start': Record<string, never>
  }
}
export const VM_VIEW_PRESET = 'dsh-superagent-vm-view'
export const mirrorId = (envId: string, sessionId: string): string => `vm-${envId}-${sessionId}`
export const truncateMirrorTitle = (text: string, max = 80): string => Array.from(text).slice(0, max).join('')

/** Puts the ticket identity first so it stays visible when the sidebar truncates a title. */
export function mirrorSessionTitle(ticket: Pick<Ticket, 'id' | 'title' | 'channels' | 'mandate'>): string {
  let number: string | number | undefined
  for (const channel of ticket.channels ?? []) {
    if (channel.source !== 'github') continue
    const addressNumber = channel.address?.number
    number = addressNumber && /^[1-9]\d*$/.test(addressNumber) ? addressNumber : parseGithubThreadId(channel.thread).number
    if (number) break
  }
  const scopeNumber = ticket.mandate?.basis?.scope?.number
  if (!number && (typeof scopeNumber === 'string' || typeof scopeNumber === 'number') && /^[1-9]\d*$/.test(String(scopeNumber))) {
    number = scopeNumber
  }
  const shortId = ticket.id.slice(0, 6)
  if (!number) return truncateMirrorTitle(`[${shortId}] ${ticket.title}`)
  const title = ticket.title.replace(new RegExp(`^#${number}(?!\\d)\\s*(?:[·:：]\\s*)?`), '')
  const prefix = `#${number} · ${shortId}`
  return truncateMirrorTitle(title ? `${prefix} ${title}` : prefix)
}

export interface MirrorHost {
  readonly context: Context
  readonly stateDir: string
  readonly lifetime: AbortSignal
  log(entry: object): void
  /** A person's message typed into a ticket's worker mirror: it goes to the ticket. */
  forward(ticketId: string, text: string): void
  /** How long a turn the VM started itself stays open after its last update (default 15 s); tests make it short. */
  readonly quietMs?: number
}
/** DSH's TokenUsage (@deepseek-ai/dsh-llm): disjoint buckets, `inputTokens` the uncached input. */
export interface StepUsage { inputTokens: number; outputTokens: number; totalTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number }
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
/** A usage the VM sent, as DSH's TokenUsage: whole non-negative counts only, else none. */
export function stepUsage(value: unknown): StepUsage | undefined {
  const v = value as Record<string, unknown> | null
  if (!v || typeof v !== 'object' || !count(v.inputTokens) || !count(v.outputTokens)) return undefined
  const usage: StepUsage = { inputTokens: v.inputTokens, outputTokens: v.outputTokens }
  for (const key of ['totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const) if (count(v[key])) usage[key] = v[key]
  return usage
}
const str = (value: unknown, fallback = ''): string => typeof value === 'string' ? value.slice(0, 200_000) : fallback
/** One VM event as the mirror writes it (`_dsh_superagent/event`): its known types and string fields only, else none. */
export function vmEvent(type: unknown, data: any): { type: string; data: any } | undefined {
  const d = data && typeof data === 'object' ? data : {}
  switch (type) {
    case 'step/start': case 'step/end': return { type, data: {} }
    case 'compaction/start': return { type, data: {} }
    case 'request/context': return str(d.provider) && str(d.model) ? { type, data: {
      provider: str(d.provider), model: str(d.model), ...count(d.contextWindow) ? { contextWindow: d.contextWindow } : {},
    } } : undefined
    case 'assistant/attempt': {
      const usage = stepUsage(d.usage)
      return usage ? { type, data: { usage } } : undefined
    }
    case 'assistant/message': {
      const content = (Array.isArray(d.content) ? d.content : []).flatMap((block: any) =>
        (block?.type === 'reasoning' || block?.type === 'text') && typeof block.text === 'string' && block.text ? [{ type: block.type, text: str(block.text) }]
          : block?.type === 'tool-call' && str(block.id) ? [{ type: 'tool-call', id: str(block.id), name: str(block.name, 'tool'), arguments: str(block.arguments, '{}') }] : [])
      const usage = stepUsage(d.usage)
      const source = str(d.provider) && str(d.model) ? { kind: 'model', provider: str(d.provider), model: str(d.model) } : undefined
      return { type, data: { content, usage, source } }
    }
    case 'tool/call': return str(d.callId) ? { type, data: { callId: str(d.callId), name: str(d.name, 'tool'), arguments: str(d.arguments, '{}') } } : undefined
    case 'tool/result': return str(d.callId) ? { type, data: { callId: str(d.callId), text: str(d.text), isError: d.isError === true } } : undefined
    default: return undefined
  }
}
/** A turn written from the VM's own events: the calls whose result has not come (their tool/call seq), and whether the open step has output. */
interface Live { pending: Map<string, number>; output: boolean }
interface Open { turn: number; step: number; stepOpen: boolean; source: object; self?: boolean; live?: Live }
/** The note a turn the VM started itself opens with, where a turn this host started has its message. */
const SELF_TURN_NOTE = 'VM 里的 worker 自己开始了这一轮（例如它等的后台任务结束了），不是这里发出的消息。'

/** This host's mirrors of minimal VMs' Sessions: their writing, their preset, and the guard that keeps their Agents from running. */
export class VmMirror {
  private readonly open = new Map<string, Open>()
  private readonly ours = new Map<string, number>()
  private readonly queue = new Map<string, Promise<unknown>>()
  private readonly guarding = new Set<string>()
  /** The model each mirror's turns name, from the last turn this host started there. */
  private readonly models = new Map<string, object>()
  /** The quiet timers of turns the VM started itself. */
  private readonly quiet = new Map<string, ReturnType<typeof setTimeout>>()
  /** Mirrors initially created with their session ID as a fallback title before `started()` supplied the ticket title. */
  private readonly fallbackTitled = new Set<string>()
  /** Last timestamp (ms) an active mirror emitted `api-session/status(..., true)`, used to throttle mid-turn heartbeats. */
  private readonly lastRunningEmit = new Map<string, number>()
  constructor(private readonly host: MirrorHost) {}
  private emitStatus(id: string, running: boolean, throttleMs = 0): void {
    const now = Date.now()
    if (running) {
      if (throttleMs > 0 && now - (this.lastRunningEmit.get(id) ?? 0) < throttleMs) return
      this.lastRunningEmit.set(id, now)
    } else {
      this.lastRunningEmit.delete(id)
    }
    const ctx = this.host.context as unknown as { emit?: (event: string, ...args: unknown[]) => void }
    ctx.emit?.('api-session/status', id as SessionId, running)
  }
  /** Registers the mirrors' preset; call once at startup. */
  install(): () => void {
    const fork = this.host.context.inject(['agentPresets'], child => {
      const presets = child.get('agentPresets') as { register(definition: object): Promise<() => Promise<void>> }
      let dispose: (() => Promise<void>) | undefined
      void presets.register({ id: VM_VIEW_PRESET, name: 'dsh-superagent VM 会话镜像', order: 99,
        description: 'Shows a Session that runs in a minimal VM; it has no tools here. A message typed into it goes to its ticket. Not for manual use.',
        plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'This Session only mirrors one that runs in a VM.' } }] })
        .then(d => { dispose = d }).catch(error => this.host.log({ event: 'mirror-preset-failed', error: String(error) }))
      return async () => { await dispose?.() }
    })
    const guard = setInterval(() => { void this.guard() }, 1000)
    return () => {
      clearInterval(guard)
      for (const timer of this.quiet.values()) clearTimeout(timer)
      this.quiet.clear()
      for (const id of this.open.keys()) this.emitStatus(id, false)
      this.open.clear()
      this.lastRunningEmit.clear()
      void fork.dispose()
    }
  }
  /** The mirror's Agent in this DSH, made on first use. */
  private async agent(envId: string, sessionId: string, title: string): Promise<Agent> {
    const id = mirrorId(envId, sessionId) as SessionId
    const context = this.host.context
    let agent: Agent
    if (sessionId.startsWith('role-')) {
      const live = context.agents.get(id)
      if (live) agent = live
      else {
        await using handle = await context.sessionPersistence.open(id, 'read')
        const parentId = handle.header.parentSession
        const prefix = `vm-${envId}-`
        if (!parentId?.startsWith(`${prefix}worker-`)) throw new Error(`Invalid parent for mirror ${id}`)
        const parentAgent = await this.agent(envId, parentId.slice(prefix.length), parentId)
        agent = (await context.agents.resume({ resumeSessionId: id, parentAgent })).agent
      }
    } else {
      const ctx = this.host.context as unknown as { sessionController: any; workspaceRegistry: any }
      let resolved = await ctx.sessionController.resolveAgent(id)
      if ('error' in resolved) {
        const dir = join(this.host.stateDir, 'vm-view')
        mkdirSync(dir, { recursive: true }); chmodSync(dir, 0o555)
        const workspace = await ctx.workspaceRegistry.create(dir)
        await ctx.sessionController.create({ sessionId: id, workspaceId: workspace.id, agentPreset: VM_VIEW_PRESET })
        await ctx.sessionController.rename?.({ sessionId: id, title: truncateMirrorTitle(title) })?.catch(() => {})
        if (!title || title === sessionId || title === id) this.fallbackTitled.add(id)
        resolved = await ctx.sessionController.resolveAgent(id)
        this.host.log({ event: 'mirror-created', session: id })
      } else if (title && title !== sessionId && title !== id) {
        const currentTitle = (resolved.agent as { session?: { header?: { title?: string } } })?.session?.header?.title
        if (this.fallbackTitled.has(id) || currentTitle === sessionId || currentTitle === id) {
          await ctx.sessionController.rename?.({ sessionId: id, title: truncateMirrorTitle(title) })?.catch(() => {})
          this.fallbackTitled.delete(id)
        }
      }
      if ('error' in resolved) throw resolved.error
      agent = resolved.agent
    }
    if (agent.status !== 'idle') await agent.whenIdle()
    return agent
  }
  /** Runs `work` for one mirror after the work queued before it (appends never interleave). */
  private serial(id: string, work: () => Promise<void>): Promise<void> {
    const run = (this.queue.get(id) ?? Promise.resolve()).then(work)
    this.queue.set(id, run.catch(error => this.host.log({ event: 'mirror-failed', session: id, error: String(error).slice(0, 300) })))
    return run
  }

  childAgent(envId: string, parentSessionId: string, childSessionId: string, roleId: string, description: string): Promise<void> {
    const parentId = mirrorId(envId, parentSessionId) as SessionId
    const childId = mirrorId(envId, childSessionId) as SessionId
    return this.serial(parentId, async () => {
      const parent = await this.agent(envId, parentSessionId, parentSessionId)
      const events: readonly { type: string; data: unknown }[] = parent.session.snapshotEvents()
      const prior = events.filter(event => event.type === 'team/member')
        .map(event => { const data = event.data as { member: { id: string; phase: string } }; return data.member }).findLast(member => member.id === childId)
      if (prior?.phase === 'active') return
      if (prior?.phase === 'failed') throw new Error(`Teammate mirror ${childId} failed provisioning`)
      const member = { id: childId, name: roleId, description, provider: 'spawn', context: 'fresh' }
      const append = (phase: string, error?: string) => this.append(parent, parentId, 'team/member',
        { version: 2, teamId: parentId, member: { ...member, phase, ...(error ? { error } : {}) } })
      const ctx = this.host.context
      try {
        const child = ctx.agents.get(childId) ?? (await ctx.agents.resume({ resumeSessionId: childId, parentAgent: parent }).catch(() => undefined))?.agent
          ?? (await ctx.agents.create({ sessionId: childId, parentAgent: parent, meta: {
            cwd: parent.session.header.cwd, parentSession: parentId, origin: 'subagent', delegationDepth: 1, agentPreset: VM_VIEW_PRESET,
          } })).agent
        if (!child.session.snapshotEvents().some(event => String(event.type) === 'subagent/descriptor')) {
          this.append(child, childId, 'subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: roleId })
        }
        if (!events.some(event => {
          const data = event.data as { childId?: string }
          return event.type === 'subagent/catalog' && data.childId === childId
        })) {
          this.append(parent, parentId, 'subagent/catalog', { version: 0, childId, childCreatedAt: child.session.header.createdAt,
            mode: 'continuable', label: roleId })
        }
      } catch (error) {
        if (!prior) append('provisioning')
        append('failed', String(error))
        await ctx.sessionPersistence.flush()
        throw error
      }
      if (!prior) append('provisioning')
      append('active')
      await ctx.sessionPersistence.flush()
    })
  }

  teamTask(envId: string, parentSessionId: string, input: {
    id: string; subject: string; description: string; status: 'pending' | 'in_progress' | 'completed' | 'deleted'; ownerId?: string
  }): Promise<void> {
    const id = mirrorId(envId, parentSessionId)
    return this.serial(id, async () => {
      const parent = await this.agent(envId, parentSessionId, parentSessionId)
      const events: readonly { type: string; data: unknown }[] = parent.session.snapshotEvents()
      const prior = events.filter(event => event.type === 'team/task')
        .map(event => { const data = event.data as { task: { id: string; revision: number } }; return data.task }).findLast(task => task.id === input.id)
      this.append(parent, id, 'team/task', { version: 2, teamId: id,
        task: { ...input, revision: (prior?.revision ?? 0) + 1, blockedBy: [], writeScopes: [] } })
      await this.host.context.sessionPersistence.flush()
    })
  }
  /** Appends one event; a message the page shows (user, assistant, tool result) carries DSH's surface marker. */
  private append(agent: Agent, id: string, type: string, data: object, surface?: { sourceEventSeqs?: number[] }): number {
    const session = agent.session as unknown as { append(type: string, data: object, opts?: object): { seq: number } }
    const event = surface ? session.append(type, data, { surfaceOp: 'append', ...surface.sourceEventSeqs ? { sourceEventSeqs: surface.sourceEventSeqs } : {} }) : session.append(type, data)
    this.ours.set(id, event.seq)
    return event.seq
  }
  /** A step or turn left open (this host restarted mid-turn, or an append failed) is closed first, as cancelled. */
  private closeDangling(agent: Agent, id: string): void {
    let turn: number | undefined, step: { turn: number; step: number } | undefined
    for (const event of agent.session.snapshotEvents()) {
      const data = event.data as { turn?: number; step?: number }
      if (event.type === 'turn/start') turn = data.turn
      if (event.type === 'turn/end') { turn = undefined; step = undefined }
      if (event.type === 'step/start') step = { turn: Number(data.turn), step: Number(data.step) }
      if (event.type === 'step/end') step = undefined
    }
    if (step) this.append(agent, id, 'step/end', step)
    if (turn !== undefined) this.append(agent, id, 'turn/end', { turn, reason: { kind: 'cancelled' } })
  }
  /**
   * The mirror's Agent numbers its next turn from what it read when it was made; the turns written here pass it by. Its idle
   * phase is told the last turn, so a turn it may yet be given (and is cancelled at once) is numbered after them and the log
   * stays loadable. (DSH reads that number only when it makes the Agent; this sets the same field.)
   */
  private syncTurn(agent: Agent): void {
    const loop = agent as unknown as { phase?: { kind: string; lastTurn?: number } }
    if (loop.phase?.kind === 'idle') loop.phase = { ...loop.phase, lastTurn: this.lastTurn(agent) }
  }
  private lastTurn(agent: Agent): number {
    let turn = 0
    for (const event of agent.session.snapshotEvents()) if (event.type === 'turn/start') turn = Math.max(turn, Number((event.data as { turn?: number }).turn) || 0)
    return turn
  }
  /** A turn the hub starts in the VM's Session: its user message. */
  started(envId: string, sessionId: string, title: string, text: string, model: { provider: string; model: string }): void {
    const id = mirrorId(envId, sessionId)
    this.serial(id, async () => {
      const agent = await this.agent(envId, sessionId, title)
      // A turn the VM started itself and that is still open here ended before this one began.
      const before = this.open.get(id)
      if (before?.self) this.finish(agent, id, before, 'end_turn')
      this.closeDangling(agent, id)
      const turn = this.lastTurn(agent) + 1
      // As DSH writes a turn: turn/start, step/start, then the user message inside step 1, whose model output follows it.
      const source = { kind: 'model', provider: model.provider, model: model.model }
      this.models.set(id, source)
      this.open.set(id, { turn, step: 1, stepOpen: true, source })
      this.append(agent, id, 'turn/start', { turn })
      this.emitStatus(id, true)
      this.append(agent, id, 'step/start', { turn, step: 1 })
      // A DSH Session's first message is its system message (the protected surface head); a mirror's says what it is. Its
      // source is DSH's own kind for it: a stored message without one is refused when the Session is loaded again.
      if (!agent.session.snapshotEvents().some(event => event.type === 'system/message'))
        this.append(agent, id, 'system/message', { turn, step: 1, message: { role: 'system', id: randomUUID(), source: { kind: 'system-prompt' }, content: [{ type: 'text', text: `This Session mirrors ${sessionId} in VM ${envId}; it runs there, not here.` }] } }, {})
      this.append(agent, id, 'user/message', { role: 'user', id: randomUUID(), source: { kind: 'dsh-superagent', form: 'relay' }, content: [{ type: 'text', text }] }, {})
      // DSH's projections read a request header before the first model output; a mirror's names the model and no tools (it has none here).
      if (!agent.session.snapshotEvents().some(event => event.type === 'request/header')) {
        this.append(agent, id, 'request/header', { header: { config: { provider: model.provider, model: model.model } }, reason: 'initial' })
        this.append(agent, id, 'request/context', { provider: model.provider, model: model.model, contextWindow: 1_048_576 })
      }
    })
  }
  /** Writes a user message accepted into an existing VM turn. */
  user(envId: string, sessionId: string, text: string, messageId?: string): void {
    const id = mirrorId(envId, sessionId)
    this.serial(id, async () => {
      if (!this.open.has(id)) return
      const agent = await this.agent(envId, sessionId, id)
      if (messageId && agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.id === messageId)) return
      this.append(agent, id, 'user/message', { role: 'user', id: messageId ?? randomUUID(),
        source: { kind: 'dsh-superagent', form: 'relay' }, content: [{ type: 'text', text }] }, {})
    })
  }
  /** One step event of the VM's Session (`_dsh_superagent/event`), written now, as the VM wrote it. */
  event(envId: string, sessionId: string, type: unknown, data: unknown): void {
    const id = mirrorId(envId, sessionId), event = vmEvent(type, data)
    if (!event) return
    this.serial(id, async () => {
      const agent = await this.agent(envId, sessionId, id)
      // These metadata records must not open a synthetic turn or change the model-visible mirror history.
      if (event.type === 'request/context') {
        appendPluginRecord(agent.session, 'plugin:superagent/request-context', event.data)
        return
      }
      if (event.type === 'compaction/start') {
        appendPluginRecord(agent.session, 'plugin:superagent/compaction-start', {})
        return
      }
      const open = this.open.get(id) ?? this.selfTurn(agent, id, envId)
      this.emitStatus(id, true, 2000)
      if (open.self) this.rearm(envId, sessionId)
      const live = open.live ??= { pending: new Map(), output: false }
      const at = () => ({ turn: open.turn, step: open.step })
      const step = () => { if (!open.stepOpen) { open.step++; open.stepOpen = true; live.output = false; this.append(agent, id, 'step/start', at()) } }
      switch (event.type) {
        case 'step/start':
          // The turn's first step is open here already, with its message: the VM's first step/start is that one.
          if (open.stepOpen && !live.output) return
          if (open.stepOpen) this.endLiveStep(agent, id, open, live)
          step(); return
        case 'assistant/attempt':
          step(); live.output = true
          this.append(agent, id, 'assistant/attempt', { ...at(), stream: [{ type: 'chunk', time: Date.now(), chunk: { type: 'usage', usage: event.data.usage } }] })
          return
        case 'assistant/message':
          step(); live.output = true
          // `stream` is DSH's settlement field: no model call ran here, so no stream; the usage is the VM's step's.
          if (event.data.content.length || event.data.usage) this.append(agent, id, 'assistant/message', { ...at(), message: { role: 'assistant', id: randomUUID(), source: event.data.source ?? open.source,
            content: event.data.content }, ...event.data.usage ? { usage: event.data.usage } : {}, stream: [] }, {})
          return
        case 'tool/call':
          step(); live.output = true
          live.pending.set(event.data.callId, this.append(agent, id, 'tool/call', { ...at(), callId: event.data.callId, name: event.data.name, arguments: event.data.arguments }))
          return
        case 'tool/result': {
          const called = live.pending.get(event.data.callId)
          if (called === undefined || !open.stepOpen) return
          live.pending.delete(event.data.callId)
          this.writeResult(agent, id, at(), event.data.callId, event.data.text || (event.data.isError ? '(failed)' : '(done)'), event.data.isError, called)
          return
        }
        case 'step/end':
          if (open.stepOpen) this.endLiveStep(agent, id, open, live)
      }
    })
  }
  /** Ends the open step of a live turn; a call whose result never came gets one that says so, as a step's calls all have one. */
  private endLiveStep(agent: Agent, id: string, open: Open, live: Live): void {
    const at = { turn: open.turn, step: open.step }
    try { for (const [callId, called] of live.pending) this.writeResult(agent, id, at, callId, '(no result: the turn ended first)', false, called) }
    finally { live.pending.clear(); open.stepOpen = false; live.output = false; this.append(agent, id, 'step/end', at) }
  }
  private writeResult(agent: Agent, id: string, at: { turn: number; step: number }, callId: string, text: string, failed: boolean, called: number): void {
    this.append(agent, id, 'tool/result', { ...at, message: { role: 'tool', id: randomUUID(), source: { kind: 'tool', callId }, toolCallId: callId,
      content: [{ type: 'text', text: text.slice(0, 200_000) }], isError: failed } }, { sourceEventSeqs: [called] })
  }
  /** The turn ended in the VM. */
  ended(envId: string, sessionId: string, stop: string): void {
    const id = mirrorId(envId, sessionId)
    this.serial(id, async () => {
      const open = this.open.get(id)
      if (!open) return
      this.finish(await this.agent(envId, sessionId, id), id, open, stop)
      await this.host.context.sessionPersistence.flush()
    })
  }
  /** Writes the rest of an open turn and its end. */
  private finish(agent: Agent, id: string, open: Open, stop: string): void {
    const timer = this.quiet.get(id)
    if (timer) { clearTimeout(timer); this.quiet.delete(id) }
    if (open.live) { if (open.stepOpen) this.endLiveStep(agent, id, open, open.live) }
    if (open.stepOpen) { this.append(agent, id, 'step/end', { turn: open.turn, step: open.step }); open.stepOpen = false }
    this.append(agent, id, 'turn/end', { turn: open.turn, reason: { kind: stop === 'cancelled' ? 'cancelled' : 'completed' } })
    this.open.delete(id)
    this.emitStatus(id, false)
    this.syncTurn(agent)
  }
  /** Opens a turn the VM's Session started itself, as started() opens one: its note stands where a user message would. */
  private selfTurn(agent: Agent, id: string, envId: string): Open {
    this.closeDangling(agent, id)
    const turn = this.lastTurn(agent) + 1
    const open: Open = { turn, step: 1, stepOpen: true, source: this.models.get(id) ?? { kind: 'model', provider: 'vm', model: envId }, self: true }
    this.open.set(id, open)
    this.append(agent, id, 'turn/start', { turn })
    this.emitStatus(id, true)
    this.append(agent, id, 'step/start', { turn, step: 1 })
    if (!agent.session.snapshotEvents().some(event => event.type === 'system/message'))
      this.append(agent, id, 'system/message', { turn, step: 1, message: { role: 'system', id: randomUUID(), source: { kind: 'system-prompt' }, content: [{ type: 'text', text: `This Session mirrors ${id.slice(`vm-${envId}-`.length)} in VM ${envId}; it runs there, not here.` }] } }, {})
    this.append(agent, id, 'user/message', { role: 'user', id: randomUUID(), source: { kind: 'dsh-superagent', form: 'relay' }, content: [{ type: 'text', text: SELF_TURN_NOTE }] }, {})
    this.host.log({ event: 'mirror-self-turn', session: id, turn })
    return open
  }
  /** Closes a turn the VM started itself once its updates have gone quiet and none of its calls still runs. */
  private rearm(envId: string, sessionId: string): void {
    const id = mirrorId(envId, sessionId)
    const timer = this.quiet.get(id)
    if (timer) clearTimeout(timer)
    const next = setTimeout(() => {
      this.quiet.delete(id)
      this.serial(id, async () => {
        const open = this.open.get(id)
        if (!open?.self) return
        if (open.live?.pending.size) { this.rearm(envId, sessionId); return }
        this.finish(await this.agent(envId, sessionId, id), id, open, 'end_turn')
        await this.host.context.sessionPersistence.flush()
      })
    }, this.host.quietMs ?? 15_000)
    next.unref?.()
    this.quiet.set(id, next)
  }
  /**
   * A mirror's Agent never runs here: one that started a turn (a person typed into it) is cancelled at once, and the text it
   * was given goes to the ticket.
   */
  private async guard(): Promise<void> {
    const ctx = this.host.context as unknown as { agents: { list(): Agent[] } }
    let agents: Agent[] = []
    try { agents = ctx.agents.list() } catch { return }
    for (const agent of agents) {
      const id = String(agent.id)
      if (!id.startsWith('vm-') || agent.status === 'idle' || this.guarding.has(id)) continue
      this.guarding.add(id)
      try {
      agent.cancel({ kind: 'user' }, { keepInbox: false })
      await Promise.race([agent.whenIdle(), new Promise(resolve => setTimeout(resolve, 30_000))])
      this.syncTurn(agent)
      if (this.open.has(id)) this.emitStatus(id, true)
      // The person's own message (not the runtime-context snapshot the Agent adds beside it).
      const typed = agent.session.snapshotEvents().filter(event => event.type === 'user/message' && event.seq > (this.ours.get(id) ?? -1)
        && (event.data as { source?: { kind?: string } }).source?.kind === 'user').at(-1)
      const text = ((typed?.data as { content?: { type: string; text?: string }[] })?.content ?? []).filter(block => block.type === 'text').map(block => block.text ?? '').join('\n').trim()
      if (agent.session.header.origin === 'subagent') continue
      const ticketId = /^vm-[^-]+(?:-[^-]+)*?-worker-([0-9a-f]{32})$/.exec(id)?.[1]
      this.host.log({ event: 'mirror-typed', session: id, forwarded: !!(text && ticketId) })
      if (text && ticketId) { this.ours.set(id, typed!.seq); this.host.forward(ticketId, text) }
      } finally { this.guarding.delete(id) }
    }
  }
}

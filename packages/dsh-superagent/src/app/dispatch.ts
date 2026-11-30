/**
 * Local role dispatch through DSH's Agent Teams: when the host provides Agent Teams, a new worker runs under
 * TEAM_WORKER_PRESET and is the Team Lead of its ticket. When it judges the ticket not small it records a plan
 * (`orchestrator_plan`: which roles of the roster do what, in which order), starts each role as a teammate named by its role id
 * (DSH's `spawn_teammate`), talks with them (`send_message`) and decides the next step itself: the next role,
 * the same teammate again, the audit, a question to the person, or its report. Code decides nothing of that; it only refuses
 * what crosses a line, and keeps the last gate:
 *   - a teammate is named by a role id of the recorded plan and starts fresh; DSH refuses a name used twice in a Team, so a
 *     role is one teammate per ticket and later work for it goes to that teammate with `send_message`;
 *   - an audit role's teammate has no write tools; it gives its verdict with `audit_verdict`, which records the digest of the
 *     change it judged, and is refused when the files changed while it audited;
 *   - after MAX_RETURNS audits that did not pass sent the work back, another one that does not pass blocks the ticket: no more
 *     teammates or messages, the worker reports blocked;
 *   - once its plan holds a role that writes, the worker itself no longer writes files (its `write` and `edit` are refused; a
 *     change it makes through the shell voids the audit, see the gate);
 *   - MAX_REFUSALS refusals in a row block the ticket too, so a worker cannot loop against a guard.
 * Teammates are composed from the worker's preset (DSH starts them without a preset of their own), which has no subagent or
 * workflow tool; what makes one a role (its persona, tool limits and guards) is applied when DSH creates its agent, also when
 * DSH resumes it for a later message. A teammate's closing message reaches the Lead by itself when its turn ends.
 * The gate at a `ready` report requires a planned ticket's latest audit to pass for exactly the change it inspected.
 * An unplanned change passes if it is small (SMALL) or a bounded utility model call classifies its complete file list as
 * exempt from audit. The gate starts no agent.
 * State is kept per ticket in the Store (`KV.dispatch.ticket`), and every decision is appended to `<stateDir>/dispatch.jsonl`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { appendFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { liveTicket, type Ticket } from '../core/index.ts'
import { KV } from '../kv.ts'
import { until } from '../executor/background.ts'
import { ROLE_ID, defaultRoles, type Role } from './roles.ts'
import type { ChangeSize } from './size-gate.ts'
import type { Store } from './store.ts'
import type { Tool } from './tools/tool.ts'

// Declared here, not imported from tools/tool.ts: that module's imports lead back to the tools that import this one.
const tool = <S extends z.ZodType>(definition: Tool<S>): Tool => definition as unknown as Tool

/**
 * The local worker preset on hosts with DSH Agent Teams (cordis.patch.yml). The worker is the Team Lead and its roles are
 * teammates named by role id (`spawn_teammate`). A worker keeps its preset and associated review flow across turns.
 */
export const TEAM_WORKER_PRESET = 'dsh-superagent-worker-team'
/** Whether an agent is a team worker: it was created under the team preset. */
export const teamWorker = (agent: Pick<Agent, 'session'>): boolean => agent.session?.header?.agentPreset === TEAM_WORKER_PRESET
/** How often an audit that did not pass may send the work back before the next one that does not pass blocks the ticket. */
export const MAX_RETURNS = 2
/** Refusals in a row (guards and refused dispatch tools) after which the worker is told to report blocked. */
export const MAX_REFUSALS = 5
/** A change this small needs no audit when the worker did it alone. */
export const SMALL = { lines: 20, files: 1 }

export interface PlanStep { role: string; task: string }
export interface Plan { steps: PlanStep[]; at: string; revision: number }
export interface Audit { at: string; passed: boolean; problems: string[]; digest: string; agent: string }
/** What a ticket's worker planned and handed out, and how its audits went. */
export interface DispatchState {
  /** The roster as it stood when the first plan was recorded; later changes of the role files do not touch a running ticket. */
  roster: Role[]
  plan?: Plan
  /** Each role's one teammate on this ticket: its DSH Session, by role id. */
  agents: Record<string, { agent: string; at: string; identity?: string }>
  audits: Audit[]
  /** Audits that did not pass in the current round (see `settledAt`). */
  failed: number
  refusals: number
  /** Why the worker may only report blocked from here. */
  blocked?: string
  /**
   * When the round settled: its ready report passed the gate, or the ticket was blocked. A person's message that reaches the
   * ticket after that starts a new round: the counts start again and a block is lifted, as the person now says what to do.
   */
  settledAt?: string
}

export interface DispatchHost {
  readonly context: Context
  readonly store: Pick<Store, 'get' | 'set' | 'keys' | 'tickets' | 'settings'>
  /** Live merged role roster from `AgentRegistry.roster()` with packaged roles as the default. */
  roster?(repo?: string): Role[]
  ticketRepository?(ticket: Ticket): string | undefined
  /** Frozen inline memory block for `role` on `ticket` (`role:<id>` + `worker:<repo>` + `orchestrator`). */
  roleMemory?(ticket: Ticket, role: Role): string
  roleIdentity?(ticket: Ticket, roleId: string): string
  recallTool?(ticket: Ticket): Tool
  auditGate?(ticket: Ticket, tree: TreeSnapshot, signal: AbortSignal): Promise<{ decision: 'skip_audit' | 'require_audit'; reason: string } | undefined>
}
/** What `changeSize` and the digest need of a ticket's directory; injected so tests need no git. */
export interface TreeSnapshot { size: ChangeSize; digest: string }
export interface TreeReader { (directory: string, signal: AbortSignal): Promise<TreeSnapshot> }
export type GateDecision = { refused?: string; by: 'fast-pass' | 'audit' | 'no-audit' | 'audit-failed' | 'audit-stale' | 'blocked' | 'unreadable' }

interface Execution { name: string; arguments: unknown }

const clip = (text: string, max: number): string => { const line = text.replace(/\s+/g, ' ').trim(); return line.length > max ? `${line.slice(0, max)}…` : line }
const now = (): string => new Date().toISOString()
const BLOCKED = (why: string): string => `Dispatching has stopped on this ticket: ${why}. Do not start or message a teammate or report ready again. `
  + 'Call orchestrator_report with state blocked: what was asked, what was done, the open problems and what you tried.'
/** The steps of a plan as the worker gives them. */
const PlanSchema = z.object({
  steps: z.array(z.object({
    role: z.string().regex(ROLE_ID).describe('A role id of the roster.'),
    task: z.string().trim().min(1).max(600).describe('What this role is responsible for on this ticket, in one or two sentences.'),
  })).min(1).max(8).describe('The roles in the order they work; each role at most once.'),
}).strict()

/**
 * The plan tool, the guards of the Team Lead and of its teammates, and the gate at a `ready` report, over the per-ticket state
 * in the Store. Built once by the runtime; applies to team workers only, which exist once the `dispatch` setting was on.
 */
export class Dispatch {
  private readonly ctx: Context
  /** The digest of the change when an audit agent's turn began, by agent. */
  private readonly auditStart = new Map<string, Promise<string | undefined>>()
  private logChain: Promise<unknown> = Promise.resolve()
  /** Reads a ticket directory's change; replaced in tests. */
  tree: TreeReader
  constructor(private readonly host: DispatchHost, tree: TreeReader) {
    this.ctx = host.context
    this.tree = tree
  }
  /** New workers always lead a team. */
  enabled(): boolean { return true }
  state(ticketId: string): DispatchState | undefined { return this.host.store.get(KV.dispatch.ticket(ticketId)) }
  private save(ticketId: string, state: DispatchState): void {
    this.host.store.set(KV.dispatch.ticket(ticketId), state)
  }
  private lookupTicket(ticketId: string): Ticket | undefined {
    return this.host.store.tickets.get(ticketId)
  }
  private activeRoster(ticket: Ticket): Role[] {
    return (this.host.roster ?? defaultRoles)(this.host.ticketRepository?.(ticket) ?? ticket.execution?.repository)
  }
  /** The state, with a settled round's counts cleared once a person's message reached the ticket after it (see `settledAt`). */
  private current(ticket: Ticket): DispatchState {
    const latestRoster = this.activeRoster(ticket)
    let state = this.state(ticket.id)
    if (!state) {
      state = { roster: latestRoster, agents: {}, audits: [], failed: 0, refusals: 0 }
    } else {
      // Keep the definition of a started teammate while refreshing roles available to plan and spawn.
      const previous = new Map(state.roster.map(role => [role.id, role]))
      const available = new Set(latestRoster.map(role => role.id))
      state.roster = latestRoster.map(role => state!.agents[role.id] ? previous.get(role.id) ?? role : role)
      for (const role of previous.values()) {
        if (state.agents[role.id] && !available.has(role.id)) state.roster.push(role)
      }
    }
    const settled = state.settledAt
    if (settled && ticket.inputs.some(input => input.kind === 'trigger' && input.human && input.at > settled)) {
      state.failed = 0; state.refusals = 0; delete state.blocked; delete state.settledAt
    }
    return state
  }
  private block(state: DispatchState, why: string): void { state.blocked = why; state.settledAt = now() }
  private log(ticketId: string, kind: string, detail: object): void {
    const directory = this.lookupTicket(ticketId)?.execution?.directory
    if (!directory) return
    const path = join(dirname(dirname(directory)), 'dispatch.jsonl'), line = `${JSON.stringify({ at: now(), ticket: ticketId, kind, ...detail })}\n`
    this.logChain = this.logChain.then(() => appendFile(path, line)).catch(() => {})
  }
  /** Counts a refusal and answers its text; MAX_REFUSALS in a row block the ticket. */
  private refuse(ticket: Ticket, what: string, reason: string): string {
    const state = this.current(ticket)
    state.refusals++
    if (!state.blocked && state.refusals >= MAX_REFUSALS) this.block(state, `${state.refusals} calls in a row were refused`)
    this.save(ticket.id, state)
    this.log(ticket.id, 'refused', { what, reason: clip(reason, 240), refusals: state.refusals, ...state.blocked ? { blocked: state.blocked } : {} })
    return state.blocked && !reason.startsWith('Dispatching has stopped') ? `${reason}\n${BLOCKED(state.blocked)}` : reason
  }
  private allowed(ticket: Ticket): void {
    const state = this.state(ticket.id)
    if (state?.refusals) { state.refusals = 0; this.save(ticket.id, state) }
  }
  /**
   * A teammate of a team worker becomes its role: its name is a role id (the worker's spawn_teammate, guarded below), read from
   * the Team's member record in the worker's log, which DSH writes before it creates the teammate. Records the teammate as that
   * role's agent on the ticket. Undefined for any other agent.
   */
  teammate(agent: Agent): { ticket: Ticket; role: Role; state: DispatchState } | undefined {
    const parent = agent.session.header.parentSession
    const ticketId = parent?.startsWith('worker-') ? parent.slice('worker-'.length) : undefined
    const lead = parent ? this.ctx.agents.get(parent as SessionId) : undefined
    const ticket = ticketId ? this.lookupTicket(ticketId) : undefined
    if (!lead || !ticket || !teamWorker(lead)) return undefined
    const events = lead.session.snapshotEvents() as unknown as { type: string; data?: { member?: { id?: string; name?: string } } }[]
    const name = events.findLast(event => event.type === 'team/member' && event.data?.member?.id === agent.id)?.data?.member?.name
    const state = this.current(ticket)
    const role = name ? state.roster.find(item => item.id === name) : undefined
    if (!role) return undefined
    if (state.agents[role.id]?.agent !== agent.id) {
      state.agents[role.id] = { agent: agent.id, at: now(), identity: this.host.roleIdentity?.(ticket, role.id) }
      this.save(ticket.id, state)
      this.log(ticket.id, 'spawn', { role: role.id, agent: agent.id })
    }
    return { ticket, role, state }
  }
  /** The ticket and role of a role's teammate already recorded, by its Session id. */
  roleOf(agentId: string): { ticket: Ticket; role: Role; state: DispatchState } | undefined {
    for (const name of this.host.store.keys(KV.dispatch.ticket)) {
      const ticketId = name.slice(KV.dispatch.ticket.prefix.length), state = this.state(ticketId)
      const id = state && Object.keys(state.agents).find(role => state.agents[role]!.agent === agentId)
      const role = id === undefined ? undefined : state!.roster.find(item => item.id === id)
      const ticket = role && this.lookupTicket(ticketId)
      if (ticket) return { ticket, role: role!, state: state! }
    }
    return undefined
  }

  // ---- the worker ----------------------------------------------------------------------------------------------------

  /** The Team Lead's dispatch tool: `orchestrator_plan`. */
  workerTools(ticketId: string): Tool[] {
    const live = (): Ticket => {
      const ticket = this.lookupTicket(ticketId)
      if (!ticket || !liveTicket(ticket)) throw new Error('Ticket ended; new work needs a new authorized ticket')
      return ticket
    }
    const refused = (ticket: Ticket, what: string, reason: string): never => { throw new Error(this.refuse(ticket, what, reason)) }
    return [
      tool({
        name: 'orchestrator_plan',
        description: 'Record how this ticket is dispatched: which roles do what, in the order they work. '
          + 'Call it once you judged the ticket not small, before the first spawn_teammate; call it again when what a teammate handed back changes the plan. '
          + 'The plan needs the audit role as a step: a ticket with a plan is reported ready only after its audit passed.',
        schema: PlanSchema,
        execute: async args => {
          const ticket = live(), state = this.current(ticket)
          if (state.blocked) refused(ticket, 'orchestrator_plan', BLOCKED(state.blocked))
          const known = new Map(state.roster.map(role => [role.id, role]))
          const listed = state.roster.map(role => `${role.id} (${role.name}: ${role.duty}${role.write ? '' : '; audits, changes no file'})`).join('; ')
          const unknown = args.steps.filter(step => !known.has(step.role)).map(step => step.role)
          if (unknown.length) refused(ticket, 'orchestrator_plan', `Not recorded: ${unknown.join(', ')} is not a role of this workspace. The roles: ${listed}.`)
          if (new Set(args.steps.map(step => step.role)).size !== args.steps.length) refused(ticket, 'orchestrator_plan', 'Not recorded: a role appears once in a plan; it works as one teammate on the ticket, and later work for it goes to that teammate with send_message.')
          if (!args.steps.some(step => !known.get(step.role)!.write)) refused(ticket, 'orchestrator_plan', `Not recorded: the plan needs an audit step (${state.roster.filter(role => !role.write).map(role => role.id).join(' or ')}), which checks the whole change against the request before you report.`)
          const dropped = Object.keys(state.agents).filter(role => !args.steps.some(step => step.role === role))
          if (dropped.length) refused(ticket, 'orchestrator_plan', `Not recorded: ${dropped.join(', ')} already works on this ticket and stays in the plan.`)
          const steps = args.steps.map(step => ({ role: step.role, task: step.task }))
          state.plan = { steps, at: now(), revision: (state.plan?.revision ?? 0) + 1 }
          state.refusals = 0
          this.save(ticket.id, state)
          this.log(ticket.id, 'plan', { revision: state.plan.revision, steps })
          const locked = steps.some(step => known.get(step.role)!.write)
          return { recorded: true, revision: state.plan.revision, steps: steps.map(step => ({ ...step, name: known.get(step.role)!.name, agent: state.agents[step.role]?.agent ?? null })),
            next: `Start the first role as a teammate with spawn_teammate, named by its role id.${locked ? ' From here you lead: you no longer change files yourself.' : ''}` }
        },
      }),
    ]
  }
  /**
   * The Team Lead's guard: a teammate only for a role of the recorded plan, by its role id, started fresh; `write` and `edit`
   * refused once the plan holds a role that writes; no teammate or message once the ticket is blocked. Every refusal counts (see
   * `refuse`); messages are logged.
   */
  workerGuard(ticketId: string, execution: Execution): string | undefined {
    const ticket = this.lookupTicket(ticketId)
    if (!ticket) return undefined
    const { name } = execution, args = (execution.arguments ?? {}) as Record<string, unknown>
    const state = this.state(ticket.id)
    if (name === 'spawn_teammate') {
      const current = this.current(ticket)
      if (current.blocked) return this.refuse(ticket, name, BLOCKED(current.blocked))
      if (!current.plan) return this.refuse(ticket, name, 'Not started: record the plan with orchestrator_plan first.')
      const role = String(args.name ?? '')
      if (!current.plan.steps.some(step => step.role === role)) return this.refuse(ticket, name, `Not started: a teammate is named by a role id of your plan (${current.plan.steps.map(step => step.role).join(', ')}); ${role || 'that name'} is not one. Record a new plan with orchestrator_plan if the plan changed.`)
      if (!current.roster.some(item => item.id === role)) return this.refuse(ticket, name, `Not started: role ${role} is no longer available. Record a new plan with orchestrator_plan.`)
      if (args.context === 'fork') return this.refuse(ticket, name, 'Not started: start teammates fresh (context fresh), with a complete task in prompt.')
      this.allowed(ticket)
      this.log(ticket.id, 'spawn-asked', { role, task: clip(String(args.prompt ?? ''), 200) })
      return undefined
    }
    if ((name === 'write' || name === 'edit') && state?.plan?.steps.some(step => state.roster.find(role => role.id === step.role)?.write)) {
      return this.refuse(ticket, name, 'You recorded a plan and lead a team on this ticket: you do not change files yourself. Send the change to the teammate responsible with send_message.')
    }
    if (name === 'send_message') {
      const current = this.current(ticket)
      if (current.blocked) return this.refuse(ticket, name, BLOCKED(current.blocked))
      this.log(ticket.id, 'send', { role: String(args.target ?? ''), message: clip(String(args.message ?? ''), 200) })
    }
    return undefined
  }

  registerRemoteTeammate(ticketId: string, roleId: string, sessionId: string, context?: string): Role {
    const ticket = this.lookupTicket(ticketId)
    if (!ticket || !liveTicket(ticket)) throw new Error('Ticket ended')
    if (this.current(ticket).agents[roleId]) throw new Error(this.refuse(ticket, 'spawn_teammate', `Teammate ${roleId} already exists. Use send_message to continue.`))
    if (roleId === 'lead') throw new Error(this.refuse(ticket, 'spawn_teammate', 'The name lead belongs to the Team Lead.'))
    const refusal = this.workerGuard(ticketId, { name: 'spawn_teammate', arguments: { name: roleId, context } })
    if (refusal) throw new Error(refusal)
    const state = this.current(ticket)
    const role = state.roster.find(role => role.id === roleId)!
    state.agents[roleId] = { agent: sessionId, at: now(), identity: this.host.roleIdentity?.(ticket, roleId) }
    this.save(ticketId, state)
    return role
  }

  // ---- a role's teammate -------------------------------------------------------------------------------------------------

  /**
   * Makes a teammate the role it is named after: its prompt section, its tools (an audit role loses `write` and `edit` and gets
   * `audit_verdict`), and its guard. Called when DSH creates the agent, at its start and at every later resume.
   * @returns what it registered, to release with the agent.
   */
  async applyRole(agent: Agent, found: { ticket: Ticket; role: Role }, workTools: readonly string[]): Promise<(() => void)[]> {
    const { role } = found, ticketId = found.ticket.id
    const frozenMemory = this.host.roleMemory?.(found.ticket, role) ?? ''
    const directory = found.ticket.execution?.directory ?? ''
    const base = await this.tree(directory, AbortSignal.timeout(20_000)).then(read => read.size.base, () => '')
    const disposers: (() => void)[] = []
    disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-role', order: 9999, interpolate: false, text: () => {
      const ticket = this.lookupTicket(ticketId) ?? found.ticket
      const lines = [`[dsh-superagent role: ${role.name} (${role.id})]`, role.persona, `Your responsibility on this ticket: ${role.duty}.`,
        `You work in the ticket directory ${directory}, on its current branch, which the other roles of this ticket share. Never push, switch or delete branches.`,
        'You are a teammate of the Team Lead, the worker who leads this ticket. Your closing message reaches the Lead by itself when you end your turn: '
        + 'that is where your result goes, never send it with send_message as well. Use send_message to "lead" only mid-work, when something blocks you or you need a decision before you can go on.']
      if (role.write) {
        lines.push('The message you were given is your part of the ticket. Do it completely, check it yourself with real inputs, and commit it on the current branch.',
          'Do the work yourself. End with a closing message for the Lead: what you changed (files), what you ran to check it and what it showed, and anything left open or that needs a person\'s decision. '
          + 'The Lead may send you problems later in this same conversation: fix exactly those, check, commit, and close the same way.')
      } else {
        lines.push('The request of the person, as dsh-superagent holds it (judge the change against this, not against a retelling of it):',
          `<request>\n${this.request(ticket)}\n</request>`,
          `The change is the working tree against ${base ? `commit ${base} (git diff ${base}` : 'where the ticket branch left the default branch (git merge-base HEAD main'}; untracked files count too).`,
          'When you have decided, call audit_verdict once: passed true only when every requirement of the request is met and you found no defect; otherwise passed false with each problem in problems: '
          + 'the input or place, what happened, what was expected. Then end with a closing message that repeats the verdict and its evidence. '
          + 'When the Lead later tells you the problems were fixed, check again in this same conversation and call audit_verdict again.')
      }
      if (frozenMemory) lines.push('', frozenMemory)
      return lines.join('\n')
    } }))
    // Inherited tools are read through the parent scope (see Sessions.workOnly). A teammate keeps the Team's messages; it
    // starts no teammate (DSH lets only the Lead) and an audit writes nothing.
    const parent = scopeParentOf(agent)
    const allow = workTools.filter(name => name !== 'spawn_teammate' && (role.write || (name !== 'write' && name !== 'edit')) && agent.ctx.tools.get(name, parent))
    disposers.push(agent.ctx.tools.restrict({ allow }))
    disposers.push(agent.ctx.tools.guard(execution => {
      const ticket = this.lookupTicket(ticketId)
      if (!ticket || !liveTicket(ticket)) return 'Ticket ended; new work needs a new authorized ticket'
      // The team preset has neither; refused should a profile add them.
      if (execution.name === 'workflow' || execution.name === 'subagent') {
        this.log(ticketId, 'refused', { what: execution.name, by: role.id, reason: 'a teammate starts no agent' })
        return `${execution.name} is not used by a teammate: do your part yourself, and tell the Lead with send_message if it needs more hands.`
      }
      return undefined
    }))
    const recallTool = this.host.recallTool?.(found.ticket)
    if (recallTool) {
      disposers.push(agent.ctx.tools.register({
        name: recallTool.name,
        description: recallTool.description,
        parameters: JSON.parse(JSON.stringify(z.toJSONSchema(recallTool.schema))),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }] },
        execute: (args: unknown, execution: { signal: AbortSignal }) => recallTool.execute(recallTool.schema.parse(args), execution.signal),
      } as never))
    }
    if (!role.write) {
      const verdict = tool({
        name: 'audit_verdict',
        description: 'Give the verdict of your audit. passed true only when every requirement of the request is met and you found no defect.',
        schema: z.object({
          passed: z.boolean(),
          problems: z.array(z.string().trim().min(1).max(800)).max(20).default([]).describe('With passed false: each problem as the input or place, what happened, what was expected. Empty with passed true.'),
        }).strict(),
        execute: async (args, signal) => this.verdict(ticketId, agent.id, args, signal),
      })
      disposers.push(agent.ctx.tools.register({ name: verdict.name, description: verdict.description, parameters: JSON.parse(JSON.stringify(z.toJSONSchema(verdict.schema))),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }] },
        execute: (args: unknown, execution: { signal: AbortSignal }) => verdict.execute(verdict.schema.parse(args), execution.signal) } as never))
    }
    this.log(ticketId, 'role-applied', { role: role.id, agent: agent.id, tools: allow.length, write: role.write })
    return disposers
  }
  /** What the person asked: the messages dsh-superagent put into the worker's Session, else the ticket's title and scope. */
  private request(ticket: Ticket): string {
    const events = (this.ctx.agents.get(`worker-${ticket.id}` as SessionId)?.session.snapshotEvents() ?? []) as unknown as { type: string; data?: any }[]
    const given = events.filter(event => event.type === 'user/message' && (event.data?.message ?? event.data)?.source?.kind === 'dsh-superagent')
      .map(event => ((event.data?.message ?? event.data)?.content ?? []).map((part: { text?: string }) => part.text ?? '').join('')).filter(Boolean)
    const fallback = `${ticket.title}\n${ticket.mandate?.scope ?? ''}`
    return (given.length ? given.join('\n\n') : fallback).slice(0, 8000)
  }
  /** Remembers the change as it stands when an audit agent starts to work, to tell at its verdict whether it touched a file. */
  auditBegins(agentId: string): void {
    const found = this.roleOf(agentId)
    if (!found || found.role.write) return
    const directory = found.ticket.execution?.directory
    this.auditStart.set(agentId, directory ? this.tree(directory, AbortSignal.timeout(30_000)).then(read => read.digest, () => undefined) : Promise.resolve(undefined))
  }
  /** Records an audit's verdict with the digest of the change it judged; one that does not pass after MAX_RETURNS blocks the ticket. */
  private async verdict(ticketId: string, agentId: string, args: { passed: boolean; problems: string[] }, signal: AbortSignal,
    readTree?: () => Promise<{ digest: string }>) {
    const ticket = this.lookupTicket(ticketId)
    if (!ticket || !liveTicket(ticket)) throw new Error('Ticket ended; the verdict was not recorded')
    if (args.passed && args.problems.length) throw new Error('Not recorded: passed true has no problems; with problems, passed is false.')
    if (!args.passed && !args.problems.length) throw new Error('Not recorded: passed false needs each problem in problems.')
    signal.throwIfAborted()
    const startingDigest = this.auditStart.get(agentId)
    const { digest } = await (readTree ? readTree() : this.tree(ticket.execution?.directory ?? '', signal))
    signal.throwIfAborted()
    const began = await startingDigest
    if (readTree && (began === undefined || this.auditStart.get(agentId) !== startingDigest)) {
      throw new Error('Not recorded: this audit has no pending worktree snapshot. Start a new audit turn.')
    }
    if (began !== undefined && began !== digest) {
      if (!readTree) this.auditStart.set(agentId, Promise.resolve(digest))
      this.log(ticketId, 'refused', { what: 'audit_verdict', reason: 'files changed during the audit' })
      throw new Error('Not recorded: files of the ticket changed while you audited. An audit changes nothing: undo anything you created or edited (git status shows it), check the change as it stands now, and call audit_verdict again.')
    }
    if (readTree) this.auditStart.delete(agentId)
    const state = this.current(ticket)
    state.audits.push({ at: now(), passed: args.passed, problems: args.problems, digest, agent: agentId })
    if (!args.passed) {
      state.failed++
      if (state.failed > MAX_RETURNS) this.block(state, `the audit did not pass ${state.failed} times`)
    }
    this.save(ticketId, state)
    this.log(ticketId, 'verdict', { passed: args.passed, problems: args.problems, digest: digest.slice(0, 12), failed: state.failed, ...state.blocked ? { blocked: state.blocked } : {} })
    return { recorded: true, passed: args.passed, problems: args.problems.length }
  }

  async beginRemoteAudit(ticketId: string, agentId: string, readTree: () => Promise<{ digest: string }>): Promise<void> {
    this.requireRemoteAuditor(ticketId, agentId)
    const { digest } = await readTree()
    this.auditStart.set(agentId, Promise.resolve(digest))
  }

  private requireRemoteAuditor(ticketId: string, agentId: string): void {
    const state = this.state(ticketId)
    if (!state?.roster.some(role => !role.write && state.agents[role.id]?.agent === agentId)) throw new Error('Only the registered audit teammate can record a verdict')
  }

  recordRemoteAuditVerdict(ticketId: string, agentId: string, args: { passed: boolean; problems: string[] },
    readTree: () => Promise<{ digest: string }>, signal: AbortSignal) {
    this.requireRemoteAuditor(ticketId, agentId)
    return this.verdict(ticketId, agentId, args, signal, readTree)
  }

  // ---- the gate at a ready report ---------------------------------------------------------------------------------------

  /** Whether a `ready` report of the ticket goes through (see the module comment); `refused` is the text the worker is told. */
  async gate(ticket: Ticket, signal: AbortSignal): Promise<GateDecision> {
    const directory = ticket.execution?.directory
    if (!directory || !await stat(directory).then(info => info.isDirectory(), () => false)) return { by: 'unreadable' }
    let read: Awaited<ReturnType<TreeReader>>
    try { read = await this.tree(directory, signal) } catch (error) {
      this.ctx.logger.warn('dsh-superagent: the report gate could not read %s: %s', ticket.id, String(error)); return { by: 'unreadable' }
    }
    return this.gateWithTree(ticket, read, signal)
  }

  async gateWithTree(ticket: Ticket, read: TreeSnapshot, signal: AbortSignal): Promise<GateDecision> {
    signal.throwIfAborted()
    let currentTicket = this.lookupTicket(ticket.id) ?? ticket
    let state = this.state(ticket.id) && this.current(currentTicket)
    const done = (decision: GateDecision, detail: { semantic: true; reason: string } | undefined = undefined): GateDecision => {
      this.log(ticket.id, 'gate', { by: decision.by, refused: Boolean(decision.refused), lines: read.size.lines, files: read.size.files, digest: read.digest.slice(0, 12), ...detail })
      if (decision.refused) return { ...decision, refused: this.refuse(currentTicket, 'ready', decision.refused) }
      // The round settles with the accepted report; a person's later message starts the next one.
      if (state) { state.refusals = 0; state.settledAt = now(); this.save(ticket.id, state) }
      return decision
    }
    if (state?.blocked) return done({ by: 'blocked', refused: BLOCKED(state.blocked) })
    if (!state?.plan && read.size.lines <= SMALL.lines && read.size.files <= SMALL.files) return done({ by: 'fast-pass' })
    if (!state?.plan && this.host.auditGate && read.size.changed?.length === read.size.files) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)])
      const call = Promise.resolve().then(() => this.host.auditGate!(currentTicket, read, deadline)).catch(() => undefined)
      const result = await until(call, deadline)
      signal.throwIfAborted()
      currentTicket = this.lookupTicket(ticket.id) ?? currentTicket
      state = this.state(ticket.id) && this.current(currentTicket)
      if (state?.blocked) return done({ by: 'blocked', refused: BLOCKED(state.blocked) })
      if (!state?.plan && !deadline.aborted && result && result.decision === 'skip_audit') {
        return done({ by: 'fast-pass' }, { semantic: true, reason: result.reason })
      }
    }
    const audits = (state?.roster ?? this.activeRoster(currentTicket)).filter(role => !role.write).map(role => role.id).join(' or ')
    if (!state?.plan) {
      return done({ by: 'no-audit', refused: `Not reported: this ticket changes ${read.size.lines} lines in ${read.size.files} files against ${read.size.base}, more than a small change `
        + `(${SMALL.lines} lines in ${SMALL.files} file), and no audit checked it. Keep your changes. Record a plan with orchestrator_plan that holds the audit role (${audits}), `
        + 'start it as a teammate (spawn_teammate, named by its role id) with the check of the whole change against the request, and report again once its verdict is passed.' })
    }
    const last = state.audits.at(-1)
    const auditor = Object.entries(state.agents).find(([role]) => !state.roster.find(item => item.id === role)?.write)
    const again = auditor ? `send_message to your teammate ${auditor[0]}` : `start the audit as a teammate with spawn_teammate, name ${audits}`
    if (!last) return done({ by: 'no-audit', refused: 'Not reported: this ticket was dispatched, and no audit has given a verdict on the change. '
      + `Have it checked (${again}), and report again once its verdict is passed.` })
    if (!last.passed) return done({ by: 'audit-failed', refused: `Not reported: the latest audit did not pass:\n${last.problems.map(problem => `- ${problem}`).join('\n')}\n`
      + `Send these to the teammate responsible (send_message), then have the audit check again (${again}).` })
    if (last.digest !== read.digest) return done({ by: 'audit-stale', refused: `Not reported: files changed after the audit passed, so its verdict no longer covers the change. Have the audit check again (${again}).` })
    return done({ by: 'audit' })
  }
}

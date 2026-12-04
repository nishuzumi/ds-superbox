/** DSH executor: manages one persistent worker session and workspace directory per ticket. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mkdir, rmdir, stat } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import { canonicalRepoOf, EnvironmentBlocked, environmentRequest, repoName, type RemoteEnvironments } from './environments.ts'
import { ticketStage } from '../core/stage.ts'
import type { BoxWorkers } from './box-workers.ts'
import type { Environment } from '../policy.ts'
import { isActiveSpeculative, key, latestAssignment, latestReport, liveTicket, runningAssignment, threadKey, waitsForPerson } from '../core/index.ts'
import type { AssessmentOutcome, Assignment, Engine, EngineForExecutor, EngineForPeople, Execution, Executor, Mandate, PolicyEffect, Ticket, TicketDeletion, TicketInput, Trigger }
  from '../core/index.ts'
import { BASE_VM_TEMPLATE_IMAGE, EPHEMERAL_MAX_DEFAULT, readRepoPolicies, repoPolicyFor, type Machine } from '../deployment.ts'
import { runAsWorker, verifyDirectory } from '../infra/environment.ts'
import type { Settings } from '../policy.ts'
import type { Store } from '../app/store.ts'
import { Later, type Effects } from '../app/effects.ts'
import { executionRoot, type Variable } from '../app/execution-environment.ts'
import type { Sessions } from '../app/sessions.ts'
import { WorktreeNameSchema } from '../app/assessment.ts'
import { resultRelay } from '../app/notices.ts'
import type { HealthEntry } from '../infra/health.ts'
import { cancelled, collectJob, killJobs, rootWorkerSessionId, runningJobs, runningSubagentCount, stopBackground, stopSubagents, until, untilQuiet } from './background.ts'
import { randomUUID } from 'node:crypto'
import { KV } from '../kv.ts'
import { Watchdog, speculativeBudgetReason, watchdogMessage, type WatchdogAction, type WatchdogOptions, type WatchdogRequest } from '../app/watchdog.ts'
import type { WatchdogAssessment, WatchdogJudge } from '../app/watchdog-judge.ts'
import type { VmHost } from '../app/vm-host.ts'
import { mirroredEvent } from '../vm-env.ts'
import { mirrorSessionTitle } from './vm-mirror.ts'

/** How long a deleted ticket's cleanup may take (waiting for its worker to stop, then git). */
/** How often the open PRs of ready tickets in GitHub-bound VMs are checked (stage 4). */
const PULL_INTERVAL_MS = 120_000
const CLEANUP_TIMEOUT_MS = 120_000
const now = (): string => new Date().toISOString()
/** Returns the worker session ID (`worker-<ticketId>`) for a ticket. */
export const workerSessionId = (ticketId: string): string => `worker-${ticketId}`
/** Returns the ticket ID for a worker session ID (`worker-<ticketId>`), or undefined for non-worker sessions. */
export const ticketOfSession = (sessionId: string): string | undefined => sessionId.startsWith('worker-') ? sessionId.slice('worker-'.length) : undefined
/** Maximum runtime for a workspace prepare command. */
const PREPARE_TIMEOUT_MS = 10 * 60_000
/** Maximum transient retry attempts for a launch or worker turn, and the initial backoff before resuming a turn. */
const TRANSIENT_TRIES = 3, TRANSIENT_BACKOFF_MS = 15_000
/** How long a worker's background work may run on after its turn ended before it is stopped and the worker reported waiting. */
const BACKGROUND_LIMIT_MS = 30 * 60_000
/** How long a host stop waits for the workers' background work to stop. */
const SHUTDOWN_STOP_MS = 10_000
/** How long a worker that goes on after a passing failure waits for a worker slot, or for processing to resume, between looks. */
const SLOT_WAIT_MS = 5000
/** True when an input comes from a person (a non-context human trigger or a direct text input such as a status request). */
const fromPerson = (input?: TicketInput): boolean => input?.kind === 'trigger' ? !!input.human && !input.context : input?.kind === 'text'
/**
 * Internal error thrown when a ticket's workspace prepare command fails during launch.
 * DshExecutor catches it to mark the ticket failed immediately rather than retrying automatically, because an existing directory counts as prepared and an automatic retry would treat whatever a failed prepare command left behind in the directory as a prepared workspace.
 */
class PrepareFailed extends Error {}
const PASSING = new RegExp(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR', 'socket hang up', 'fetch failed',
  'network error', 'overloaded', 'rate limit', '\\b(?:408|429|50[0-4])\\b'].join('|'), 'i')
/**
 * True when an error represents a transient network or model-provider failure: an HTTP 408, 429, or 5xx status, or a
 * connection that was refused, reset, timed out, or could not resolve its host.
 */
export function transient(error: unknown): boolean {
  const status = (error as { status?: unknown } | undefined)?.status
  if (typeof status === 'number') return status === 408 || status === 429 || status >= 500
  const text = error instanceof Error ? `${error.name} ${error.message} ${String((error as { code?: unknown }).code ?? '')}` : String(error)
  return PASSING.test(text)
}
/** Appends a stable 12-character ticket ID suffix to a validated English worktree name. */
const ticketWorktreeName = (name: string, id: string): string => `${WorktreeNameSchema.parse(name)}-${id.slice(0, 12)}`
/** Host dependencies used by `DshExecutor`. */
export interface ExecutorHost {
  /** DSH Cordis context: agents and their events, and the subprocess service used to run prepare commands. */
  readonly context: Context
  /** Where the Executor reports what happened to Assignments and Inputs. */
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed' | 'report'
    | 'assignmentInterrupted'> & Partial<Pick<EngineForPeople, 'cleanupRecorded' | 'acceptTicket'>> & Partial<Pick<Engine, 'discard' | 'recordSpeculativeSteps' | 'preemptSpeculative'>>
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'set' | 'settings' | 'atomic' | 'afterCommit'> & Partial<Pick<Store, 'get'>>
  /** Durable effect queue through which launches and input deliveries run. */
  readonly effects: Pick<Effects, 'enqueue' | 'handle'>
  /** The `worker` health entry, which reports whether background worker event handling failed. */
  readonly health: HealthEntry
  readonly machine: Pick<Machine, 'stateDir'>
  readonly lifetime: AbortSignal
  /** Session manager for worker sessions and for relaying worker reports to the main Session. */
  readonly sessions: Pick<Sessions, 'ensure' | 'prompt' | 'promptedId' | 'relay' | 'holds'>
  closing(): boolean
  /** Whether processing is paused, which holds launches and input deliveries. */
  paused(): boolean
  /** Execution environment variables for `ticket`, passed to its workspace prepare command. */
  environment(ticket: Ticket): Variable[]
  sourceLink(trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }>
  /** Stored Trigger of the message `trigger` replies to, when it replies to one. */
  repliedTo(trigger: Trigger): Trigger | undefined
  /** Execution environments (S2): while any is configured, every ticket works on its environment's machine, never here. */
  readonly remote?: RemoteEnvironments
  /** Workers in a box's own DSH (S3, box-workers.ts), for environments with `dsh`. */
  readonly boxes?: BoxWorkers
  readonly vmHost?: Pick<VmHost, 'createEphemeralForTicket' | 'destroyEphemeral' | 'ephemeralState'>
  waitForReclaim?(ticketId: string): Promise<void> | undefined
  reclaimEphemeral?(ticketId: string): void
  readonly watchdogJudge?: Pick<WatchdogJudge, 'evaluate'>
}
/** Looks up a ticket's origin trigger in Store. */
export const sourceTrigger = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger | undefined =>
  host.store.triggers.get(ticket.origin.triggerId)

/**
 * Returns additional system-prompt mandate instructions for a worker beyond the request: for work accepted proactively under
 * rules (`strength === 'inferred'`), restricts authorization to small internal changes within the rule scope; returns `''` for explicit requests.
 */
export function mandateInstructions(mandate: Pick<Mandate, 'strength'>): string {
  return mandate.strength === 'inferred' ? 'This ticket has limited proactive authorization. Independently verify that it is a small change '
    + 'internal to one module within the accepted rule scope. If it requires public-interface or behavior changes, new interaction, product '
    + 'decisions or clarification, stop and report dropped; do not expand scope.' : ''
}
/** Builds a newly accepted ticket's Execution metadata: its worktree name, workspace directory, and assignment text. */
export function ticketExecution(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>, settings: Settings,
  stateDir: string): Execution {
  const name = ticketWorktreeName(outcome.name ?? '', ticket.id)
  const source = ticket.origin.triggerId
  const note = outcome.note ? `\nRouting note (not the source request): ${outcome.note}` : ''
  const ruleIds = ticket.mandate.basis.rules
  const rules = settings.policy.rules.filter(rule => ruleIds?.includes(rule.id))
    .map(rule => `\n- ${rule.name} (${rule.id}): ${rule.instruction}`).join('')
  const precedence = rules ? `\nMatched rules; their procedure and communication instructions take precedence over the default acknowledgement and messaging policy for this ticket:${rules}` : ''
  // The origin trigger is delivered alongside the assignment, so `assignment` omits the trigger text.
  const assignment = ticket.mandate.strength === 'inferred' && ruleIds
    ? `Proactively accepted under ${ruleIds.join(', ')}. Scope: ${outcome.scope}.${precedence}${note}`
    : note.trim()
  return { name, directory: join(executionRoot(settings, stateDir), name), assignment, ...(outcome.repository ? { repository: outcome.repository } : {}) }
}
/** Character limits for inline assignment and trigger text in worker messages; longer text is read via its resource. */
const ASSIGNMENT_CHARS = 1500, TRIGGER_CHARS = 600
/** Returns `text` up to `limit` characters, or a truncated preview with total character count and the resource path to read the full text. */
const capped = (text: string, limit: number, read: string) =>
  text.length <= limit ? { text } : { text: `${text.slice(0, limit)}…`, chars: text.length, read }
/**
 * Formats a Trigger for worker delivery: author, thread, timestamp, text up to `TRIGGER_CHARS`, source message link,
 * optional routing note, and a preview of the replied-to message when the worker has not yet seen it.
 */
export function triggerMessage(trigger: Trigger, link: { source_url?: string; source_url_read?: string }, note?: string, repliesTo?: Trigger) {
  return { trigger_id: trigger.id, from: trigger.actor.id, thread: threadKey(trigger.threads[0]!), at: trigger.at,
    ...capped(trigger.text, TRIGGER_CHARS, `trigger/${trigger.id}`), ...link, ...(note ? { routing_note: note } : {}),
    ...(repliesTo ? { replies_to: { trigger_id: repliesTo.id, preview: repliesTo.text.replace(/\s+/g, ' ').slice(0, 160) } } : {}) }
}
/** Formats a peer trigger from the ticket's acceptance batch with author, timestamp, 160-character preview, and read resource path. */
export const batchLine = (trigger: Trigger) => ({ trigger_id: trigger.id, from: trigger.actor.id, at: trigger.at,
  preview: trigger.text.replace(/\s+/g, ' ').slice(0, 160), read: `trigger/${trigger.id}` })
/** Returns the other triggers in a ticket's origin batch (excluding the primary `origin.triggerId`), oldest first. */
export const batchOf = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger[] => ticket.origin.triggerIds
  .filter(id => id !== ticket.origin.triggerId).flatMap(id => host.store.triggers.get(id) ?? [])
const RESUMED = 'This ticket ended earlier and the message that follows, on its thread, resumed it under the same mandate. If it asks for '
  + 'more within the original scope, inspect the worktree, git history and PR state and continue; if it asks for work beyond that scope or '
  + 'for another ticket, hand it back with orchestrator_trigger_handback and report dropped; if it needs nothing, such as thanks, '
  + 'report dropped without a message. Report ready when the follow-up is done. Do not repeat completed work.'
/** The resumed notice of a ticket the person had accepted (acceptance setting): the worker decides first, answer or reopen. */
const RESUMED_ACCEPTED = 'This ticket was finished and the person accepted it. The message that follows, on its thread, came after that. '
  + 'Decide first, from what it asks. If it only asks something (a question about the work, how or where something is, why it was done '
  + 'so) and needs no change, answer it: call orchestrator_report with state answered and the answer as summary; change no file. The '
  + 'ticket stays accepted. If it asks for a change or a fix, the ticket reopens: first call orchestrator_report with state progress, '
  + 'saying that you reopen it and what you will change; then do the work and report ready, after which it waits for the person\'s '
  + 'acceptance again. If it needs nothing, such as thanks, report dropped without a message; the ticket stays accepted.'
const RETRIED = 'A person retried this ticket. Continue the assignment from the current worktree, git history and PR state.'
/** Formats a policy-change input for the worker. */
function policyMessage(effect: PolicyEffect): string {
  return ['Policy change:',
    ...(effect.rules ?? []).map(rule => rule.change === 'disabled'
      ? `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, no longer applies: finish only a change within it, or report dropped.`
      : `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, changed. Keep the remaining work within it as it reads now: ${rule.instruction}`),
    ...effect.proactive === false ? ['Work inferred from a rule is no longer accepted, as the accept mode is no longer auto: finish only '
      + 'what is in progress within the assignment, or report dropped, and take on nothing new.'] : [],
    ...effect.requesterAllowed === false ? [`The sender this ticket is for, ${effect.requester ? `${effect.requester.id} on ${effect.requester.source}` : 'who '
      + 'asked for it'}, may no longer start work here: finish the assignment within its scope, and take no new requests from them on it.`] : []].join('\n')
}
/** Resource path under which a worker session reads the full text of a ticket input. */
export const inputResource = (ticketId: string, inputId: string): string => `ticket/${ticketId}/input/${key(inputId)}`
/**
 * Formats a ticket input for worker delivery: a `trigger` rendered via `trigger` (or by its ID and read path when absent),
 * a `policy-changed` notice, a `resumed` notice, an orchestrator `note`, or a `text` input as written.
 */
export function inputMessage(input: TicketInput, trigger?: object): string {
  // Mark triggers arriving on context-only subscriptions so the worker knows they are not addressed to the ticket.
  if (input.kind === 'trigger') return JSON.stringify({ ...trigger ?? { trigger_id: input.triggerId, read: `trigger/${input.triggerId}` },
    ...input.context ? { context: true } : {} })
  if (input.kind === 'policy-changed') return policyMessage(input.effect)
  if (input.kind === 'resumed') return input.accepted ? RESUMED_ACCEPTED : RESUMED
  if (input.kind === 'note') return `Note from the orchestrator, for context only: ${input.text}`
  return input.text
}
/**
 * Tracks active and starting worker sessions against the configured concurrency limit: a ticket holds a slot while its
 * worker's turn runs, while its shell jobs or subagents run after that turn ended, and while a launch or wake starts that worker.
 * DshExecutor reserves slots synchronously before awaiting launch or wake work so two starts cannot take the last slot,
 * and allows one extra slot beyond the limit for human follow-ups (`by === 'person'`) so they never wait behind new launches.
 */
export class WorkerSlots {
  /** Tickets currently holding a startup slot, mapped to whether the start is a launch, a wake, or a wake for a person's message. */
  private readonly starting = new Map<string, 'launch' | 'wake' | 'person'>()
  /**
   * @param running - Returns the ticket IDs whose worker holds a slot (see `DshExecutor.running`).
   * @param max - Returns the configured maximum number of concurrent worker slots.
   */
  constructor(private readonly running: () => string[], private readonly max: () => number) {}
  /** Number of slots currently in use across running workers and starting reservations. */
  used(): number { return new Set([...this.running(), ...this.starting.keys()]).size }
  /** How many launches may run concurrently: the slots not held by a running worker or a wake reservation. */
  launches(): number {
    const wakes = [...this.starting].flatMap(([ticketId, by]) => by !== 'launch' ? [ticketId] : [])
    return this.max() - new Set([...this.running(), ...wakes]).size
  }
  /**
   * Reserves a startup slot for `ticketId`; idempotent if `ticketId` already holds a starting slot.
   * A wake for a person's message (`by === 'person'`) may use one extra slot beyond `max()`.
   * Call `free(ticketId)` once the worker turn is running or the launch/wake attempt ends.
   * @throws Later when no slot is free.
   */
  reserve(ticketId: string, by: 'launch' | 'wake' | 'person'): void {
    if (this.starting.has(ticketId)) return
    if (this.used() >= this.max() + (by === 'person' ? 1 : 0)) throw new Later('No worker slot is free')
    this.starting.set(ticketId, by)
  }
  /** Releases `ticketId`'s starting slot once its worker session is running or the launch/wake attempt has ended. */
  free(ticketId: string): void { this.starting.delete(ticketId) }
}

/**
 * Executes ticket assignments in persistent per-ticket DSH worker sessions and isolated workspace directories.
 * Queues launches and input deliveries through Effects, manages concurrency with WorkerSlots, listens for `agent/status`,
 * `agent/inbox/claimed`, `session/event` and `agent/error` events on the Cordis context, and reports status transitions back to Engine.
 * Runtime, Engine, worker tools, and management routes use this class to prepare, launch, deliver to, stop, and resume ticket assignments.
 */
export class DshExecutor implements Executor {
  private readonly disposers: (() => void)[] = []
  private readonly slots: WorkerSlots
  /** Transient failure counts tried so far: keyed by `assignment.id` for worker turns and `launch:<assignment.id>` for launches. */
  private readonly transient = new Map<string, number>()
  /** Assignment IDs currently waiting on a transient-failure backoff timer before resuming their worker turn. */
  private readonly resuming = new Set<string>()
  /**
   * The looks at background work of workers that went idle, by ticket, which hold their slots; a look ends when its worker
   * runs again or its Assignment ends.
   */
  private readonly settling = new Map<string, AbortController>()
  /** The stops of tickets' background work that run, by ticket, which a launch or a delivery of the ticket waits for. */
  private readonly stopping = new Map<string, Promise<void>>()
  private readonly watchdog: Watchdog
  private readonly judging = new Set<string>()
  private readonly stoppingByWatchdog = new Set<string>()
  /** The jobs workers left to a person when they handed off, by ticket, and the collecting of their ends. */
  private readonly left = new Map<string, { jobs: Set<string>; collect: AbortController }>()
  /** When a person's message typed into a worker's Session last started a turn, by ticket. */
  private readonly personal = new Map<string, string>()
  /** The timers of workers that go on after a passing failure, which dispose clears. */
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  /** Registers the `launch` and `delivery` effect handlers; both are held (concurrency limit 0) while processing is paused. */
  constructor(private readonly host: ExecutorHost, private readonly watchdogOptions: WatchdogOptions = {}) {
    this.watchdog = new Watchdog(request => {
      void this.background(Promise.resolve().then(() => this.handleWatchdog(request)))
    }, watchdogOptions)
    this.slots = new WorkerSlots(() => host.store.tickets.open().filter(ticket => this.running(ticket)).map(ticket => ticket.id),
      () => host.store.settings().executor.maxWorkers)
    // Each launch reserves a worker slot so launches run concurrently while slots are free.
    host.effects.handle('launch', payload => this.launchQueued(payload), { limit: () => host.paused() ? 0 : Math.max(this.slots.launches(), this.speculativeOccupants().length ? this.launching.size + 1 : 0),
      retry: [5000, 300_000] })
    // Failed input deliveries are recorded on the ticket itself rather than reported through the `delivery` effect health entry (`quiet: true`).
    host.effects.handle('delivery', payload => this.deliverQueued(payload.ticketId), { limit: () => host.paused() ? 0 : 4, quiet: true })
    // The open PRs of tickets in GitHub-bound VMs that reported ready, every 2 minutes (stage 4: fewer injected calls).
    const pulls = setInterval(() => { if (!host.closing()) void this.checkPulls() }, PULL_INTERVAL_MS)
    host.lifetime.addEventListener('abort', () => clearInterval(pulls), { once: true })
  }
  /** Active + launching + pending-launch load on `envId` for VM pool load balancing. */
  private poolLoad(envId: string, excludeTicketId?: string): number {
    return this.host.store.tickets.open().filter(item => item.id !== excludeTicketId && item.execution?.environment === envId
      && (this.running(item) || this.launching.has(item.id) || (latestAssignment(item)?.state === 'pending' && !waitsForPerson(item)))).length
  }

  private speculativeOccupants(): Ticket[] {
    return this.host.store.tickets.open().filter(ticket => ticket.speculative?.state === 'running' && (this.running(ticket) || this.launching.has(ticket.id)))
  }

  private async yieldSlot(environment?: string): Promise<void> {
    const victim = this.speculativeOccupants().find(ticket => !environment || ticket.execution?.environment === environment)
    if (!victim || !this.host.engine.preemptSpeculative) return
    this.host.engine.preemptSpeculative(victim.id)
    await this.launching.get(victim.id)?.catch(() => {})
    await this.stopped(victim.id)
  }

  private readonly creatingEphemerals = new Map<string, string>()

  private async ensureEphemeral(ticket: Ticket, current: () => boolean): Promise<Ticket | undefined> {
    const execution = ticket.execution!
    const plan = execution.ephemeral!
    const host = this.host.vmHost
    if (!host || !this.host.remote) throw new EnvironmentBlocked('Per-ticket VM execution requires a configured VM host')
    await this.host.waitForReclaim?.(ticket.id)?.catch(() => {})
    if (!current()) return
    const settings = this.host.store.settings()
    const environments = settings.executor.environments ?? []
    const old = environments.find(env => env.ephemeral?.ticketId === ticket.id)
    if (old && !plan.reclaimedAt && await host.ephemeralState(old.id) === 'running') {
      if (!current()) return
      if (old.id === execution.environment) return this.host.store.tickets.get(ticket.id)
      return this.saveEphemeral(ticket, old.id, old.ephemeral!.template)
    }
    if (!current()) return
    if (old) await host.destroyEphemeral(old.id)
    if (!current()) return
    const policy = repoPolicyFor(this.host.store.settings(), plan.repository)
    const key = plan.repository.toLowerCase()
    const active = this.host.store.settings().executor.environments ?? []
    const occupied = active.filter(env => env.ephemeral?.repository.toLowerCase() === key)
    const creating = [...this.creatingEphemerals].filter(([id, repo]) => repo === key && !occupied.some(env => env.ephemeral?.ticketId === id))
    const cap = policy?.ephemeralMax ?? EPHEMERAL_MAX_DEFAULT
    if (occupied.length + creating.length >= cap) {
      const victim = !isActiveSpeculative(ticket) && this.host.store.tickets.open().find(item => isActiveSpeculative(item)
        && item.execution?.ephemeral?.repository.toLowerCase() === key && (occupied.some(env => env.ephemeral?.ticketId === item.id) || creating.some(([id]) => id === item.id)))
      if (victim) this.host.engine.discard?.(victim.id, 'ephemeral_preempted', 'system', 'A formal ticket needs the repository’s ephemeral VM slot')
      throw new Later(`${plan.repository} uses all ${cap} ephemeral VM slots`)
    }
    const template = policy?.template ?? plan.template
    this.creatingEphemerals.set(ticket.id, key)
    try {
      const created = await host.createEphemeralForTicket({ ticketId: ticket.id, repository: plan.repository, template }, this.host.lifetime)
      try {
        if (current()) return this.saveEphemeral(ticket, created.id, template)
      } finally {
        if (this.host.store.tickets.get(ticket.id)?.execution?.environment !== created.id) await host.destroyEphemeral(created.id)
      }
    } finally { this.creatingEphemerals.delete(ticket.id) }
  }

  private saveEphemeral(ticket: Ticket, environment: string, template: string): Ticket {
    return this.host.store.atomic(() => {
      const fresh = this.host.store.tickets.get(ticket.id)!
      const execution = fresh.execution!
      const updated = { ...fresh, execution: { ...execution, environment, ephemeral: { repository: execution.ephemeral!.repository, template } } }
      this.host.store.tickets.save(updated)
      return updated
    })
  }
  /** Populates a newly accepted ticket's `execution` attributes (worktree name, workspace directory, and assignment text). */
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    const settings = this.host.store.settings()
    const execution = ticketExecution(ticket, outcome, settings, this.host.machine.stateDir)
    const trigger = sourceTrigger(this.host, ticket)
    const remote = this.host.remote
    const { envTags, metaEnv, repoTags, targetRepo } = environmentRequest(trigger, remote?.requestTitle?.(trigger), outcome.repository)
    const explicit = envTags.length > 0 || Boolean(metaEnv)
    const policies = readRepoPolicies(settings)
    const environments = settings.executor.environments ?? []
    const hasPerTicket = policies.some(policy => policy.vmMode === 'per-ticket')
    const vmMode = Boolean(remote && (environments.length > 0 || hasPerTicket))
    if (!explicit && repoTags.length <= 1) {
      const target = targetRepo.toLowerCase()
      const short = target ? policies.filter(policy => policy.repository.split('/')[1]?.toLowerCase() === target) : []
      const implicit = !target && policies.length === 1 && !environments.some(env => !env.ephemeral) ? policies[0] : undefined
      const policy = policies.find(policy => policy.repository.toLowerCase() === target) ?? (short.length === 1 ? short[0] : implicit)
      if (policy?.vmMode === 'per-ticket') {
        const { repository, template = BASE_VM_TEMPLATE_IMAGE } = policy
        return { ...ticket, execution: { ...execution, directory: posix.join('/home/ubuntu/workspace', execution.name), repository, ephemeral: { repository, template } } }
      }
    }
    if (!vmMode || !remote) return { ...ticket, execution }
    // An environment by the rules (S2/pool), chosen here: its directory is under the environment's root on its machine.
    // Without one the ticket is blocked at launch; it never falls back to this host.
    const choice = remote.choose(trigger, {
      ...(outcome.repository ? { repository: outcome.repository } : {}),
      load: id => this.poolLoad(id, ticket.id),
      online: id => !this.host.boxes?.down(id),
    })
    if ('error' in choice) return { ...ticket, execution: { ...execution, directory: '', environmentError: choice.error } }
    const env = remote.environment(choice.id)!
    const repository = choice.repository ?? outcome.repository
    return { ...ticket, execution: { ...execution, environment: env.id, directory: posix.join(env.root, execution.name),
      ...(repository ? { repository } : {}), ...(choice.poolAssigned ? { poolAssigned: true } : {}) } }
  }
  /** The ticket's environment when its machine runs its own DSH (S3): its worker Session lives there. */
  private boxOf(ticket: Ticket): Environment | undefined {
    const env = ticket.execution?.environment ? this.host.remote?.environment(ticket.execution.environment) : undefined
    return env?.dsh ? env : undefined
  }
  /**
   * A box worker's turn ended (S3), as workerIdle decides for a local worker: one that handed off (its result, a question,
   * a blocked or failed report) ends its turn there; otherwise its ticket waits with what it said last, and the main Session
   * hears of it. A turn that ended while its shell jobs still run in the box is not an end: their end wakes it again.
   */
  boxIdle(ticketId: string, said: string, jobs: number, error?: string): Promise<void> {
    if (this.stoppingByWatchdog.has(ticketId)) return Promise.resolve()
    this.watchdogEvent(ticketId, 'turn/end', undefined, jobs)
    const stored = this.host.store.tickets.get(ticketId)
    const assignment = stored && liveTicket(stored) ? runningAssignment(stored) : undefined
    if (stored && this.watchdogFenced(stored)) return Promise.resolve()
    if (!stored || !assignment || jobs > 0 || this.host.closing()) return Promise.resolve()
    if (stored.speculative?.state === 'running') {
      this.host.engine.discard?.(ticketId, error ? 'failed' : 'speculativeNoReport', 'system', error || said || assignment.report?.summary)
      return Promise.resolve()
    }
    const report = assignment.report
    const since = !!assignment.deliveredAt && !!report && assignment.deliveredAt >= report.at
    // A turn that failed in the box (not one the worker ended): the ticket fails with the reason and waits for a person.
    if (error) { if (report?.state !== 'failed' || since) this.failed(ticketId, `The worker's turn failed in its box: ${error}`); return Promise.resolve() }
    // Nothing new since it last waited (such as the idles of Sessions a restarted box DSH reloads): no second notice.
    if (report?.state === 'waiting' && !since) return Promise.resolve()
    const handedOff = ((report?.state === 'ready' || !!stored.attention) && !since) || waitsForPerson(stored)
    this.host.engine.turnEnded(ticketId, assignment.id)
    if (handedOff) return Promise.resolve()
    const wait = () => this.host.store.atomic(() => {
      const current = this.host.store.tickets.get(ticketId)
      if (!current || !liveTicket(current) || this.watchdogFenced(current) || runningAssignment(current)?.id !== assignment.id) return
      const before = latestReport(current)?.summary ?? ''
      const updated = this.host.engine.report(ticketId, { state: 'waiting', summary: said || before })
      if (said) this.relay(resultRelay(updated, 'waiting', said))
      else if (!before.trim()) this.relay(resultRelay(updated, 'waiting', 'Worker ended without a status report. Use orchestrator_ticket_request_status to request one.'))
    })
    // A worker that only answered a person (stage 6): when the result it brought back still stands, the ticket waits for
    // acceptance again with that result, instead of falling back to waiting for its worker.
    const remote = this.host.remote
    if (!remote) { wait(); return Promise.resolve() }
    return remote.resultStands(stored).then(commit => {
      const current = this.host.store.tickets.get(ticketId)
      if (!current || !liveTicket(current) || this.watchdogFenced(current) || runningAssignment(current)?.id !== assignment.id) return
      if (!commit) { wait(); return }
      this.host.store.atomic(() => {
        const updated = this.host.engine.report(ticketId, { state: 'ready', summary: `${said ? `${said}\n\n` : ''}The result is unchanged: ${commit.slice(0, 7)} on superagent/${current.execution!.name}, as brought back and reviewed before.` })
        if (said) this.relay(resultRelay(updated, 'ready', said))
      })
    }, () => { wait() })
  }
  /**
   * A box's DSH restarted (S3): the turns of its workers that ran stopped with it. Each open ticket of the box whose assignment
   * runs gets one message (once per restart) that resumes it from the worktree and its git history.
   */
  boxRestarted(env: Environment, boot: string): void {
    for (const ticket of this.host.store.tickets.open()) {
      const assignment = runningAssignment(ticket)
      if (ticket.execution?.environment !== env.id || !assignment) continue
      // A ticket that waits for a person (such as for acceptance, its result brought back) had no turn running: nothing to
      // resume, unless its worker was given a message after its last report (a person's follow-up it has not answered: the
      // turn, or a shell job it waited for, may have stopped with the box).
      const report = assignment.report
      const owes = !!assignment.deliveredAt && !!report && assignment.deliveredAt >= report.at
      if (ticketStage(ticket).stage === 'person' && !owes) continue
      if (this.watchdogFenced(ticket)) continue
      this.watchdogResumed(ticket.id, assignment.id)
      const text = 'The box your Session runs in restarted, and your last turn may have stopped part-way. Continue the assignment from the current worktree, git history and your own earlier messages; do not repeat completed work. Report as usual when done.'
      void this.host.boxes?.prompt(env, workerSessionId(ticket.id), key(`restarted:${ticket.id}:${boot}`), text, 'queue')
        .catch((error: unknown) => { this.failed(ticket.id, `The box restarted and the worker could not be resumed: ${String(error)}`) })
    }
  }
  private pullsRunning?: Promise<void>
  /** In-flight launches continue to occupy their reservation until preparation and any cancellation finish. */
  private readonly launching = new Map<string, Promise<void>>()
  /**
   * Follows the PRs of tickets in VMs bound to a GitHub repository (stage 3): asks the ticket's VM for the PRs of its branch
   * (BoxWorkers.pulls: the VM's gh, the gateway's token), records the newest on the ticket, and accepts a ticket that waits
   * for acceptance once its PR is merged (the person's merge is their acceptance). A closed, unmerged PR is recorded only.
   * Which tickets (stage 4, each check is an injected GitHub call): `ticketId` alone, right after its worker reported ready,
   * which finds its PR the first time; otherwise, every PULL_INTERVAL_MS, only those whose worker last reported ready and
   * whose recorded PR is still open. One round at a time; a VM that does not answer is tried next round.
   */
  checkPulls(ticketId?: string): Promise<void> {
    if (ticketId) return this.checkPull(ticketId)
    this.pullsRunning ??= (async () => {
      for (const ticket of this.host.store.tickets.open()) {
        if (latestReport(ticket)?.state !== 'ready' || ticket.execution?.pull?.state !== 'open') continue
        await this.checkPull(ticket.id)
      }
    })().finally(() => { this.pullsRunning = undefined })
    return this.pullsRunning
  }
  /** One ticket's PR, as checkPulls says. */
  private async checkPull(ticketId: string): Promise<void> {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || isActiveSpeculative(ticket)) return
    const env = this.boxOf(ticket)
    const name = ticket.execution?.name
    if (!env?.github || !name || !ticket.assignments.some(item => item.startedAt) || !this.host.boxes) return
    let pulls
    try { pulls = await this.host.boxes.pulls(env, name) } catch (error) {
      this.host.context.logger.warn('dsh-superagent: PRs of %s on %s: %s', ticket.id, env.id, String(error)); return
    }
    const pull = pulls.find(item => item.headRefName === name)
    if (!pull) return
    const current = this.host.store.tickets.get(ticket.id)
    if (!current || !liveTicket(current) || !current.execution) return
    const before = current.execution.pull
    const becameMerged = pull.state === 'merged' && before?.state !== 'merged'
    if (!before || before.number !== pull.number || before.state !== pull.state) {
      this.host.store.atomic(() => {
        const fresh = this.host.store.tickets.get(ticket.id)!
        fresh.execution = { ...fresh.execution!, pull: { repository: env.github!.repository, number: pull.number, url: pull.url, state: pull.state, checkedAt: new Date().toISOString() } }
        this.host.store.tickets.save(fresh)
      })
      this.host.context.logger.info('dsh-superagent: ticket %s PR #%d is %s', ticket.id, pull.number, pull.state)
    }
    if (becameMerged && !this.host.closing() && this.host.remote) {
      const repository = env.github.repository
      void this.host.remote.syncRepository(repository, {
        preferredEnvId: env.id, online: id => !this.host.boxes?.down(id), force: true,
        reason: `pr:#${pull.number}:merged`, signal: this.host.lifetime,
      }).catch(error => this.host.context.logger.warn('dsh-superagent: default branch sync for %s: %s', repository, String(error)))
    }
    if (pull.state === 'merged' && !current.accepted && latestReport(current)?.state === 'ready') {
      try { if (!this.host.engine.acceptTicket) throw new Error("this host cannot accept tickets"); this.host.engine.acceptTicket(ticket.id, `github-merge #${pull.number}`) } catch (error) {
        this.host.context.logger.warn('dsh-superagent: ticket %s PR #%d merged, not accepted: %s', ticket.id, pull.number, String(error))
      }
    }
  }
  /** The tickets marked as cut off from their box, by ticket: the summary their report had before. */
  private readonly cutOff = new Map<string, string>()
  /**
   * A box stopped answering (stage 2): each of its running tickets records that it is cut off and where it stays. Nothing of
   * it moves to this host; when the box answers again its worker goes on (or, after a restart, boxRestarted resumes it).
   */
  boxUnreachable(env: Environment, since: string, error: string): void {
    for (const ticket of this.host.store.tickets.open()) {
      // A ticket that waits for a person (for acceptance too, 11-13 17:08: a VM restart had turned two of them into "working")
      // keeps its stage: nothing of it runs in the box.
      if (ticket.execution?.environment !== env.id || !runningAssignment(ticket) || ticketStage(ticket).stage === 'person' || ticket.accepted) continue
      if (this.watchdogFenced(ticket)) continue
      const before = latestReport(ticket)?.summary ?? ''
      this.cutOff.set(ticket.id, before)
      this.host.store.atomic(() => this.host.engine.report(ticket.id, { state: 'progress',
        summary: `Lost contact with VM ${env.id} since ${since} (${error}). The ticket stays on that VM and does not run on this host; its worker goes on when the VM is back.` }))
    }
  }
  /** The box answers again: each ticket marked as cut off from it says so, unless its worker reported meanwhile. */
  boxReachable(env: Environment, down: string): void {
    for (const ticket of this.host.store.tickets.open()) {
      if (ticket.execution?.environment !== env.id || !this.cutOff.has(ticket.id)) continue
      const before = this.cutOff.get(ticket.id) ?? ''
      this.cutOff.delete(ticket.id)
      const report = latestReport(ticket)
      if (!runningAssignment(ticket) || report?.state !== 'progress' || !report.summary.startsWith('Lost contact with VM')) continue
      this.watchdogResumed(ticket.id, runningAssignment(ticket)!.id)
      this.host.store.atomic(() => this.host.engine.report(ticket.id, { state: 'progress',
        summary: `VM ${env.id} is back (it was unreachable from ${down}); the worker goes on there.${before ? ` Before: ${before}` : ''}`.slice(0, 4000) }))
    }
  }
  /**
   * Launches an assignment in a box's own DSH (S3): the first creates the worker Session there with the assignment, as a local
   * launch would word it; a later one only says what is new, in the same Session.
   */
  private async launchInBox(env: Environment, ticket: Ticket, assignment: Assignment, source: Trigger | undefined, current: () => boolean): Promise<void> {
    if (!this.host.boxes) throw new PrepareFailed('this host cannot reach workers in a box')
    const sessionId = workerSessionId(ticket.id)
    // A later assignment goes to the Session an earlier one created, unless that Session is missing in the box (such as when
    // the VM was recreated); one whose earlier assignments never started (such as a retry after a failed prepare) also creates it.
    const hadEarlier = ticket.assignments.slice(0, -1).some(item => item.startedAt)
    const told = hadEarlier && (this.host.boxes.hasSession ? await this.host.boxes.hasSession(env, sessionId) : true)
    if (!current()) return
    const retried = ticket.assignments.at(-2)?.endedReason === 'retried' ? { note: RETRIED } : {}
    const initial = told ? undefined : await this.initialBoxContext(ticket, source)
    if (!current()) return
    const text = told ? JSON.stringify({ ticket_id: ticket.id, assignment: ticket.assignments.length, ...retried })
      : JSON.stringify({ ...initial, ...retried })
    const requestId = key(hadEarlier ? `assignment:${ticket.id}:${assignment.id}` : `assignment:${ticket.id}`)
    this.watchdog.markResumed(ticket.id, assignment.id)
    if (told) {
      await this.host.boxes.prompt(env, sessionId, requestId, text, 'queue')
    } else {
      await this.host.boxes.launch(env, ticket, sessionId, requestId, text)
    }
    if (ticket.speculative && !current()) { await this.host.boxes.cancel(env, sessionId); return }
    this.host.engine.assignmentStarted(ticket.id, assignment.id)
  }

  private async initialBoxContext(ticket: Ticket, source: Trigger | undefined) {
    const { text: brief, read, chars } = capped(ticket.execution?.assignment ?? '', ASSIGNMENT_CHARS, `ticket/${ticket.id}/assignment`)
    const trigger = source && await this.triggerCard(ticket, source.id)
    const batch = batchOf(this.host, ticket).map(batchLine)
    return { ticket_id: ticket.id, title: ticket.title, ...(brief ? { assignment: brief } : {}),
      ...(read ? { assignment_chars: chars, assignment_read: read } : {}), ...(trigger ? { trigger } : {}), ...(batch.length ? { batch } : {}) }
  }
  /** Records a `blocked` report (no environment for the ticket) and relays it to the main Session. */
  private blocked(ticketId: string, summary: string): void {
    this.host.store.atomic(() => {
      const updated = this.host.engine.report(ticketId, { state: 'blocked', summary, question: 'Which repository (execution environment) should this ticket work in? Name it in the request with [repo:NAME], NAME being one of the repositories the VMs are bound to.' })
      if (updated.speculative?.state !== 'discarded') this.relay(resultRelay(updated, 'blocked', summary))
    })
  }
  /**
   * Runs the configured `executor.prepare` command for a new ticket workspace in its parent directory with the ticket's
   * execution environment variables, then verifies the directory as the worker sees it.
   * A failed prepare command throws `PrepareFailed`, which is not retried automatically; an empty directory it left is removed, a non-empty one kept.
   * @throws PrepareFailed with the command's output when the prepare command fails.
   */
  private async prepareDirectory(ticket: Ticket): Promise<void> {
    const directory = ticket.execution?.directory ?? ''
    await mkdir(dirname(directory), { recursive: true })
    const command = this.host.store.settings().executor.prepare.trim()
    const env = Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value]))
    // Enforce a timeout so a hung prepare command (such as on a credential prompt) fails the ticket instead of holding a worker slot indefinitely.
    const signal = AbortSignal.any([this.host.lifetime, AbortSignal.timeout(PREPARE_TIMEOUT_MS)])
    if (command) await runAsWorker(this.host.context.subprocess, ['sh', '-c', command], dirname(directory), signal, env)
      .catch(async (error: unknown) => {
        // Remove an empty directory left by a failed prepare command so a later retry does not treat it as already prepared.
        await rmdir(directory).catch(() => { /* Absent, or holding what the command wrote, which the output explains. */ })
        throw new PrepareFailed(`The prepare command failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    await mkdir(directory, { recursive: true })
    await verifyDirectory(directory, this.host.context.subprocess, this.host.lifetime)
  }
  /** Enqueues a `launch` effect for an accepted or resumed assignment; launches start in queue order as worker slots free up. */
  start(ticket: Ticket, assignment: Assignment): void {
    this.host.effects.enqueue('launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
  }
  /** Enqueues a `delivery` effect to steer pending inputs into `ticket`'s running worker session. */
  deliver(ticket: Ticket, _assignment: Assignment): void { this.host.effects.enqueue('delivery', ticket.id, { ticketId: ticket.id }) }
  /** Launches a queued assignment unless its ticket ended or a newer assignment replaced it meanwhile. */
  private async launchQueued({ ticketId, assignmentId }: { ticketId: string; assignmentId: string }): Promise<void> {
    let ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || assignment.state !== 'pending') return
    if (this.launching.has(ticketId)) throw new Later('The previous launch is settling')
    const budget = speculativeBudgetReason(ticket.speculative, this.watchdogOptions.now?.() ?? Date.now())
    if (budget) {
      this.host.engine.discard?.(ticketId, 'speculative_budget', 'system', budget)
      return
    }
    const speculative = isActiveSpeculative(ticket)
    if (speculative && this.host.store.tickets.open().some(item => !isActiveSpeculative(item) && latestAssignment(item)?.state === 'pending' && !waitsForPerson(item))) {
      throw new Later('Formal ticket waiting')
    }
    const busyOn = (envId: string) => this.host.store.tickets.open().filter(item => item.id !== ticketId && item.execution?.environment === envId
      && (this.running(item) || this.launching.has(item.id))).length
    // Pre-first-start pool failover: if a pool-assigned ticket has never started on its VM and that VM is offline or full,
    // transparently move it to an online sibling VM in the same repository pool with free capacity. Once startedAt exists,
    // ticket.execution.environment is strictly sticky to preserve workspace, git branch, and session history.
    if (!this.host.closing() && ticket.execution?.poolAssigned && !ticket.assignments.some(item => item.startedAt) && this.host.remote) {
      const currentEnv = ticket.execution.environment ? this.host.remote.environment(ticket.execution.environment) : undefined
      if (currentEnv && (Boolean(this.host.boxes?.down(currentEnv.id)) || busyOn(currentEnv.id) >= currentEnv.maxWorkers)) {
        const source = sourceTrigger(this.host, ticket)?.source ?? ''
        const repoKey = canonicalRepoOf(currentEnv).toLowerCase()
        const siblings = this.host.remote.environments()
          .filter(s => !s.ephemeral && s.id !== currentEnv.id
            && canonicalRepoOf(s).toLowerCase() === repoKey
            && (!s.match.sources.length || s.match.sources.includes(source))
            && !this.host.boxes?.down(s.id)
            && busyOn(s.id) < s.maxWorkers)
          .sort((a, b) => (b.maxWorkers - busyOn(b.id)) - (a.maxWorkers - busyOn(a.id)))
        const best = siblings[0]
        if (best) {
          this.host.store.atomic(() => {
            const fresh = this.host.store.tickets.get(ticketId)
            if (!fresh?.execution || fresh.assignments.some(item => item.startedAt)) return
            this.host.store.tickets.save({
              ...fresh,
              execution: { ...fresh.execution, environment: best.id, directory: posix.join(best.root, fresh.execution.name) },
            })
          })
          ticket = this.host.store.tickets.get(ticketId) ?? ticket
        }
      }
    }
    // A VM's own limit (stage 3), besides the global one: the launch waits while that VM runs as many workers as it may.
    const env = this.boxOf(ticket)
    if (env && !this.host.closing()) {
      // Launches still preparing count too: until their worker starts they are not running, yet they take the VM's place.
      if (!speculative && busyOn(env.id) >= env.maxWorkers) await this.yieldSlot(env.id)
      const busy = busyOn(env.id)
      if (busy >= env.maxWorkers) throw new Later(`VM ${env.id} runs ${busy} of its ${env.maxWorkers} workers`)
    }
    if (!speculative && this.slots.launches() <= 0) await this.yieldSlot()
    this.slots.reserve(ticketId, 'launch')
    const attempt = this.launch(ticket, assignment)
    this.launching.set(ticketId, attempt)
    try { await attempt; this.transient.delete(`launch:${assignmentId}`) }
    catch (error) {
      // Shutdown or pause re-queues the launch for resume, and transient network/provider errors retry with backoff.
      // A failed prepare command is not retried automatically because an existing directory counts as prepared, so retrying
      // would treat whatever a failed prepare command left behind in the directory as a prepared workspace; instead the
      // ticket is marked failed and waits until new human input or an explicit retry arrives.
      if (this.host.closing() || error instanceof Later) throw error
      // No execution environment for the ticket (S2): blocked until a person tags it; never run on this host instead.
      if (error instanceof EnvironmentBlocked) {
        const stored = this.host.store.tickets.get(ticketId)
        if (stored && liveTicket(stored) && latestAssignment(stored)?.id === assignmentId) this.blocked(ticketId, error.message)
        return
      }
      if (!(error instanceof PrepareFailed) && this.retries(`launch:${assignmentId}`, error)) throw error
      this.launchFailed(ticketId, assignmentId, error)
    } finally { this.slots.free(ticketId); this.launching.delete(ticketId) }
  }
  /**
   * Delivers queued inputs to a running assignment one by one, re-reading ticket state before each delivery so delivery
   * stops immediately if the ticket ended or another assignment took over.
   */
  private async deliverQueued(ticketId: string): Promise<void> {
    if (this.stoppingByWatchdog.has(ticketId)) throw new Later('Watchdog is stopping the worker')
    // A stop of the worker's background work ends with a cancel, which would drop what is delivered meanwhile.
    await this.stopped(ticketId)
    const first = this.host.store.tickets.get(ticketId)
    const target = first && liveTicket(first) ? runningAssignment(first) : undefined
    if (!first || !target || !first.undelivered.length) return
    let woken = false
    try {
      for (;;) {
        if (this.stoppingByWatchdog.has(ticketId)) throw new Later('Watchdog is stopping the worker')
        const ticket = this.host.store.tickets.get(ticketId)
        const assignment = ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
        const inputId = ticket?.undelivered[0]
        if (!ticket || !assignment || inputId === undefined) return
        if (this.watchdogFenced(ticket)) return
        // Waking an idle worker reserves a slot (including the extra slot reserved for human follow-ups).
        const sessionId = workerSessionId(ticketId)
        if (!woken && !this.running(ticket)) {
          // A person's message wakes its worker ahead of new launches, in the slot kept for it.
          const person = !isActiveSpeculative(ticket) && ticket.undelivered.some(id => fromPerson(ticket.inputs.find(item => item.id === id)))
          if (!isActiveSpeculative(ticket) && this.slots.used() >= this.host.store.settings().executor.maxWorkers) await this.yieldSlot()
          this.slots.reserve(ticketId, person ? 'person' : 'wake')
          woken = true
        }
        const input = ticket.inputs.find(item => item.id === inputId)
        let destination = ticket
        try {
          let cold = false
          if (ticket.execution?.ephemeral && input) {
            const current = () => {
              const stored = this.host.store.tickets.get(ticketId)
              return Boolean(stored && liveTicket(stored) && runningAssignment(stored)?.id === assignment.id)
            }
            const prepared = await this.ensureEphemeral(ticket, current)
            if (!prepared || !current()) return
            const env = this.host.remote!.require(prepared)
            destination = await this.host.remote!.exists(prepared) ? prepared : await this.prepareRemote(prepared)
            cold = ticket.execution.environment !== env.id || (this.host.boxes?.hasSession ? !await this.host.boxes.hasSession(env, sessionId) : false)
          }
          // Recreate the worker session if it was externally deleted (a box's worker lives in the box: not here).
          if (!destination.execution?.ephemeral && !this.boxOf(destination) && !this.host.context.agents.get(sessionId as SessionId)) {
            await this.host.sessions.ensure(sessionId, ticket.execution?.directory ?? '', mirrorSessionTitle(ticket), 'worker')
          }
          if (input) await this.deliverInput(destination, assignment, input, cold)
        } catch (error) {
          if (this.host.closing() || error instanceof Later) throw error
          const current = this.host.store.tickets.get(ticketId)
          if (!current || !liveTicket(current) || this.watchdogFenced(current) || runningAssignment(current)?.id !== assignment.id) return
          this.host.engine.deliveryFailed(ticketId, assignment.id, String(error))
          throw error
        }
        const delivered = this.host.store.tickets.get(ticketId)
        if (!delivered || this.watchdogFenced(delivered)) return
        this.host.engine.inputsDelivered(ticketId, assignment.id, [inputId])
      }
    } finally { if (woken) this.slots.free(ticketId) }
  }
  private async deliverInput(ticket: Ticket, assignment: Assignment, input: TicketInput, cold = false): Promise<void> {
    // Re-check right before session delivery because the ticket may have ended while awaiting `sourceLink`.
    const live = () => {
      const current = this.host.store.tickets.get(ticket.id)
      if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) throw new Error('The ticket ended or another Assignment took it over')
      if (this.stoppingByWatchdog.has(ticket.id)) throw new Later('Watchdog is stopping the worker')
      // A stop of the worker's background work that started meanwhile ends with a cancel, which would drop the Input.
      if (this.stopping.has(ticket.id)) throw new Later('The worker\'s background work is stopping')
    }
    live()
    const trigger = input.kind === 'trigger' ? await this.triggerCard(ticket, input.triggerId, input.note) : undefined
    const message = inputMessage(input, trigger)
    if (message === undefined) return
    const text = message.length > ASSIGNMENT_CHARS ? JSON.stringify(capped(message, ASSIGNMENT_CHARS, inputResource(ticket.id, input.id))) : message
    const box = this.boxOf(ticket)
    if (box && ticket.speculative?.state === 'promoted' && input.id === key('spec-promote', ticket.id)) {
      await this.host.remote?.writeTicketEnvironment(box, ticket.execution!.directory, Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value])))
    }
    live()
    if (fromPerson(input)) this.watchdogResumed(ticket.id, assignment.id)
    if (box && this.host.boxes) {
      live()
      if (cold) {
        const initial = await this.initialBoxContext(ticket, sourceTrigger(this.host, ticket))
        live()
        await this.host.boxes.launch(box, ticket, workerSessionId(ticket.id), key(input.id), JSON.stringify({ ...initial, follow_up: text }))
      }
      else await this.host.boxes.prompt(box, workerSessionId(ticket.id), key(input.id), text, 'steer')
      return
    }
    if (ticket.execution?.ephemeral) throw new EnvironmentBlocked('The ticket’s ephemeral VM is unavailable')
    await this.host.sessions.prompt(workerSessionId(ticket.id), input.id, text, 'steer', live)
  }
  /** Formats a trigger on `ticket` for the worker, including a preview of the replied-to message when the worker has not yet seen it. */
  private async triggerCard(ticket: Ticket, triggerId: string, note?: string): Promise<object | undefined> {
    const trigger = this.host.store.triggers.get(triggerId)
    if (!trigger) return undefined
    const parent = this.host.repliedTo(trigger)
    const seen = parent && (parent.id === ticket.origin.triggerId || ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === parent.id))
    return triggerMessage(trigger, await this.host.sourceLink(trigger), note, seen ? undefined : parent)
  }
  /**
   * After the ending transaction commits (so a rollback leaves the worker working, and a launch the same transaction queued
   * starts after it): ends the look at its background work, cancels its turn unless its last word was a `ready` or `dropped`
   * report with no Input delivered since, and stops its shell jobs and subagents, including jobs it left to a person.
   */
  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    this.transient.delete(assignment.id); this.transient.delete(`launch:${assignment.id}`)
    const report = assignment.report
    const busy = !!assignment.deliveredAt && !!report && assignment.deliveredAt >= report.at
    const ownTurn = (report?.state === 'ready' || report?.state === 'dropped') && !busy
    const sessionId = workerSessionId(ticket.id)
    this.host.store.afterCommit(() => {
      this.settling.get(ticket.id)?.abort()
      if (!ownTurn) this.host.context.agents.get(sessionId as SessionId)?.cancel({ kind: 'user' }, { keepInbox: false })
      const box = this.boxOf(ticket)
      if (box && !ownTurn && this.host.boxes) this.track(ticket.id, this.host.boxes.cancel(box, sessionId).then(() => {}))
      // Its shell jobs and subagents stop with it, also those of a worker that ends its own turn.
      this.stopWork(ticket.id, reason)
      this.left.get(ticket.id)?.collect.abort(); this.left.delete(ticket.id); this.personal.delete(ticket.id)
    })
  }
  /** Stop what a ticket's worker runs in the background (see `stopBackground`). */
  private stopWork(ticketId: string, reason: string, keepInbox = false): Promise<void> {
    const stop = stopBackground(this.host.context, workerSessionId(ticketId), reason, keepInbox)
    this.track(ticketId, stop)
    return stop
  }
  /** A stop of a ticket's background work, which a launch or a delivery of the ticket waits for while it runs. */
  private track(ticketId: string, stop: Promise<void>): void {
    const entry: Promise<void> = Promise.all([this.stopping.get(ticketId), stop.catch(() => {})]).then(() => {})
      .finally(() => { if (this.stopping.get(ticketId) === entry) this.stopping.delete(ticketId) })
    this.stopping.set(ticketId, entry)
    void this.background(stop)
  }
  /** Wait for a stop of the ticket's background work that runs, unless the host stops first. */
  async stopped(ticketId: string, settleLaunch = false): Promise<void> {
    const launch = settleLaunch ? this.launching.get(ticketId) : undefined
    if (launch) await until(launch.catch(() => {}), this.host.lifetime)
    const stopping = this.stopping.get(ticketId)
    if (stopping) await until(stopping, this.host.lifetime)
  }
  /**
   * On a host stop, for a bounded time: stop each loaded worker's background work, keeping its inbox; then end the collecting
   * of the jobs left to a person, which were killed, and cancel a worker turn that started meanwhile, keeping its inbox.
   */
  async shutdown(): Promise<void> {
    const agents = this.host.store.tickets.list().map(ticket => this.host.context.agents.get(workerSessionId(ticket.id) as SessionId))
      .filter((agent): agent is Agent => agent !== undefined)
    const stop = async () => {
      await Promise.allSettled(agents.map(agent => stopBackground(this.host.context, agent.id, 'dsh-superagent stopped', true)))
      for (const { collect } of this.left.values()) collect.abort()
      const running = agents.filter(agent => agent.status !== 'idle')
      for (const agent of running) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled(running.map(agent => agent.whenIdle()))
    }
    await until(stop(), undefined, SHUTDOWN_STOP_MS)
  }
  /**
   * Cleans up after a deleted ticket (see `Engine.withdraw`) and records the result on it: once its worker's turn and
   * background work have stopped, its worktree is removed, and of the branches the ticket created (its worktree's, or one
   * named with its 12-character suffix) each is deleted unless it is the repository's default branch or was merged into it
   * after work on it (a merged branch keeps the work it carries). Nothing else in the repository is touched. A failure is
   * recorded with its reason, never dropped.
   */
  async cleanupDeleted(ticketId: string): Promise<TicketDeletion['cleanup']> {
    const ticket = this.host.store.tickets.get(ticketId)
    const directory = ticket?.execution?.directory ?? ''
    const signal = AbortSignal.any([this.host.lifetime, AbortSignal.timeout(CLEANUP_TIMEOUT_MS)])
    const git = (args: string[], cwd: string) => runAsWorker(this.host.context.subprocess, ['git', ...args], cwd, signal).then(out => out.trim())
    const done = (cleanup: TicketDeletion['cleanup']) => { try { this.host.engine.cleanupRecorded?.(ticketId, cleanup) } catch { /* the ticket is gone */ } return cleanup }
    try {
      if (!ticket?.deleted && ticket?.speculative?.state !== 'discarded') throw new Error('The ticket is not deleted or discarded')
      const launch = this.launching.get(ticketId)
      if (launch) await until(launch.catch(() => {}), signal)
      await this.stopped(ticketId)
      const agent = this.host.context.agents.get(workerSessionId(ticketId) as SessionId)
      if (agent && agent.status !== 'idle') await until(agent.whenIdle(), signal)
      if (ticket.execution?.ephemeral) {
        this.host.reclaimEphemeral?.(ticketId)
        return done({ state: 'done', at: now(), branches: [] })
      }
      // A ticket in an execution environment (S2): its worktree and branch go on its machine; no git runs on this host.
      if (ticket.execution?.environment && this.host.remote) {
        if (!directory) return done({ state: 'done', at: new Date().toISOString(), branches: [] })
        const removed = await this.host.remote.cleanup(ticket, signal)
        return done({ state: 'done', at: new Date().toISOString(), ...removed })
      }
      if (!directory || !await stat(directory).then(() => true, () => false)) return done({ state: 'done', at: new Date().toISOString(), branches: [] })
      const common = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], directory)
      const repo = common.endsWith('/.git') ? common.slice(0, -'/.git'.length) : common
      const head = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], directory).catch(() => '')
      const main = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], repo).catch(() => '') || 'main'
      await git(['worktree', 'remove', '--force', '--force', directory], repo)
      await git(['worktree', 'prune'], repo)
      const suffix = `-${ticketId.slice(0, 12)}`
      const all = (await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], repo)).split('\n').map(line => line.trim()).filter(Boolean)
      const own = all.filter(name => name === head || name === ticket.execution?.name || name.endsWith(suffix))
      const branches: NonNullable<TicketDeletion['cleanup']['branches']> = []
      for (const name of own) {
        if (name === main || name === 'main' || name === 'master') { branches.push({ name, deleted: false, why: 'default branch' }); continue }
        const tip = await git(['rev-parse', `refs/heads/${name}`], repo)
        const created = (await git(['reflog', 'show', '--format=%H', `refs/heads/${name}`], repo).catch(() => '')).split('\n').at(-1)?.trim() ?? ''
        const merged = await git(['merge-base', '--is-ancestor', `refs/heads/${name}`, `refs/heads/${main}`], repo).then(() => true, () => false)
        if (merged && tip !== created) { branches.push({ name, deleted: false, why: `merged into ${main}` }); continue }
        await git(['branch', '-D', name], repo)
        branches.push({ name, deleted: true })
      }
      return done({ state: 'done', at: new Date().toISOString(), worktree: directory, branches })
    } catch (error) {
      return done({ state: 'failed', at: new Date().toISOString(), ...directory ? { worktree: directory } : {}, error: error instanceof Error ? error.message : String(error) })
    }
  }
  /** Runs the cleanups a restart interrupted (deleted tickets still `pending`). */
  resumeCleanups(): void {
    for (const ticket of this.host.store.tickets.list()) if (ticket.deleted?.cleanup.state === 'pending') void this.cleanupDeleted(ticket.id)
  }
  /** Number of open tickets whose worker holds a worker slot: its turn runs, or its shell jobs or subagents still run after its turn ended. */
  activeCount(): number { return this.host.store.tickets.open().filter(ticket => this.running(ticket)).length }
  /** Each VM (environment with its own DSH) with how many of its tickets' workers run now and its own limit (stage 3). */
  environmentLoad(includeEphemeral = false): { id: string; running: number; maxWorkers: number; repository: string; online: boolean }[] {
    const open = this.host.store.tickets.open()
    return (this.host.remote?.environments() ?? []).filter(env => includeEphemeral || !env.ephemeral).map(env => ({ id: env.id, maxWorkers: env.maxWorkers, repository: env.github?.repository ?? repoName(env),
      online: !this.host.boxes?.down(env.id),
      running: open.filter(ticket => ticket.execution?.environment === env.id && this.running(ticket)).length }))
  }
  /** Whether a ticket's worker holds a worker slot: its turn runs, or its shell jobs or subagents do after its turn ended. */
  private running(ticket: Ticket): boolean {
    if (!runningAssignment(ticket)) return false
    // A worker in a VM (stage 3): its Session is not here; it works from its start until it hands off or waits, and again
    // after a message is delivered to it.
    if (this.boxOf(ticket)) {
      const assignment = runningAssignment(ticket)!, report = assignment.report
      return !!assignment.startedAt && (!report || report.state === 'progress' || (!!assignment.deliveredAt && assignment.deliveredAt >= report.at))
    }
    return this.host.context.agents.get(workerSessionId(ticket.id) as SessionId)?.status === 'running' || this.settling.has(ticket.id)
  }
  /** Marks a ticket failed after its launch fails; the ticket waits until new human input or an explicit retry arrives. */
  private launchFailed(ticketId: string, assignmentId: string, error: unknown): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || latestAssignment(ticket)?.id !== assignmentId) return
    this.failed(ticketId, String(error))
  }
  /** Records a `failed` report on the ticket and relays the failure to the main Session in one transaction. */
  private failed(ticketId: string, summary: string): void {
    this.host.store.atomic(() => {
      const updated = this.host.engine.report(ticketId, { state: 'failed', summary })
      if (updated.speculative?.state !== 'discarded') this.relay(resultRelay(updated, 'failed', summary))
    })
  }
  private relay({ id, text }: { id: string; text: string }): void { this.host.sessions.relay(id, text) }
  private async prepareRemote(ticket: Ticket): Promise<Ticket> {
    const variables = Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value]))
    const signal = AbortSignal.any([this.host.lifetime, AbortSignal.timeout(PREPARE_TIMEOUT_MS)])
    const base = await this.host.remote!.prepare(ticket, variables, signal).catch((error: unknown) => { throw new PrepareFailed(error instanceof Error ? error.message : String(error)) })
    return this.host.store.atomic(() => {
      const stored = this.host.store.tickets.get(ticket.id)
      if (!stored?.execution || stored.execution.environment !== ticket.execution?.environment) return ticket
      const updated = { ...stored, execution: { ...stored.execution, base } }
      this.host.store.tickets.save(updated)
      return updated
    })
  }

  private async launch(ticket: Ticket, assignment: Assignment): Promise<void> {
    const current = () => {
      if (this.host.closing()) throw new Error('dsh-superagent is stopping')
      if (this.host.paused()) throw new Later('Processing is paused')
      const stored = this.host.store.tickets.get(ticket.id)
      return !!stored && liveTicket(stored) && latestAssignment(stored)?.id === assignment.id
    }
    const source = sourceTrigger(this.host, ticket)
    if (!current()) return
    if (ticket.execution?.environmentError) throw new EnvironmentBlocked(ticket.execution.environmentError)
    if (ticket.execution?.ephemeral) {
      const prepared = await this.ensureEphemeral(ticket, current)
      if (!prepared) return
      ticket = prepared
    }
    const workspace = ticket.execution?.directory ?? ''
    const remote = this.host.remote
    const settings = this.host.store.settings()
    const hasPerTicket = readRepoPolicies(settings).some(policy => policy.vmMode === 'per-ticket')
    const vmMode = Boolean(remote && ((settings.executor.environments ?? []).length > 0 || hasPerTicket))
    // A ticket in an execution environment, or any ticket while environments exist (S2): its work happens on the machine.
    const env = remote && (vmMode || ticket.execution?.environment) ? remote.require(ticket) : undefined
    if (env && remote) {
      if (!await remote.exists(ticket)) ticket = await this.prepareRemote(ticket)
      if (!current()) return
      ticket = this.host.store.tickets.get(ticket.id) ?? ticket
      if (ticket.speculative) await remote.writeTicketEnvironment(env, workspace, Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value])))
      if (!current()) return
      await this.launchInBox(env, ticket, assignment, source, current)
      return
    } else if (!await stat(workspace).then(() => true, () => false)) {
      // Prepare the workspace directory once; an existing directory counts as already prepared, including worktrees created before `prepare` commands existed.
      await this.prepareDirectory(ticket)
      if (!current()) return
    }
    if (!current()) return
    const sessionId = workerSessionId(ticket.id)
    const agent = await this.host.sessions.ensure(sessionId, workspace, mirrorSessionTitle(ticket), 'worker')
    if (!current()) return
    // The background work of the Assignment this one replaces stops first, so its end does not clear this one's message.
    await this.stopped(ticket.id)
    if (!current()) return
    // A message put back for this Assignment may still wait in the Session, kept by a restart's cancel or persisted across a
    // crash, where this launch's message would take it into a step beside the copy delivered next: that copy is the only one.
    for (const id of this.host.store.tickets.get(ticket.id)?.undelivered ?? []) agent.inbox.remove(this.host.sessions.promptedId(id))
    // The first message holds the assignment and the source Trigger; a later Assignment's says only what is new, unless the
    // Session lost the first, such as when someone deleted it.
    const first = `assignment:${ticket.id}`
    const later = ticket.assignments.length > 1
    const told = later && await this.host.sessions.holds(sessionId, first)
    if (!current()) return
    const retried = ticket.assignments.at(-2)?.endedReason === 'retried' ? { note: RETRIED } : {}
    const assignmentText = ticket.execution?.assignment ?? ''
    const { text: brief, chars, read } = capped(assignmentText, ASSIGNMENT_CHARS, `ticket/${ticket.id}/assignment`)
    const card = told || !source ? undefined : await this.triggerCard(ticket, source.id)
    if (!current()) return
    const batch = told ? [] : batchOf(this.host, ticket).map(batchLine)
    const text = told ? JSON.stringify({ ticket_id: ticket.id, assignment: ticket.assignments.length, ...retried })
      : JSON.stringify({ ticket_id: ticket.id, title: ticket.title, ...(brief ? { assignment: brief } : {}),
        ...(read ? { assignment_chars: chars, assignment_read: read } : {}), ...(card ? { trigger: card } : {}),
        ...(batch.length ? { batch } : {}), ...retried })
    const requestId = later ? `assignment:${ticket.id}:${assignment.id}` : first
    this.watchdog.markResumed(ticket.id, assignment.id)
    await this.host.sessions.prompt(sessionId, requestId, text, 'queue',
      () => { if (!current()) throw new Error('Launch authorization changed before worker delivery') },
      () => { this.host.engine.assignmentStarted(ticket.id, assignment.id) })
    this.host.engine.assignmentStarted(ticket.id, assignment.id)
  }
  /** Returns the stored ticket for `agent` when it is a worker session, or undefined otherwise. */
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  private watchdogResumed(ticketId: string, assignmentId: string): void {
    this.watchdog.markResumed(ticketId, assignmentId)
    const last = this.host.store.get?.(KV.watchdog.ticket(ticketId))?.at(-1)
    if (last?.assignmentId === assignmentId) this.host.store.set(KV.watchdog.resolved(ticketId), last.id)
  }

  private isWatchdogBlocked(ticket: Ticket, assignment: Assignment): boolean {
    const report = assignment.report
    if (report?.state !== 'blocked' || !waitsForPerson(ticket)) return false
    if (report.summary.startsWith('Watchdog:')) return true
    const events = this.host.store.get?.(KV.watchdog.ticket(ticket.id))
    if (!events?.length) return false
    const resolved = this.host.store.get?.(KV.watchdog.resolved(ticket.id))
    const unresolved = resolved ? events.slice(events.findIndex(event => event.id === resolved) + 1) : events
    const latest = unresolved.findLast(event => event.assignmentId === assignment.id)
    return latest?.action === 'circuit_broken' || latest?.action === 'stop_unconfirmed'
  }

  /** Prevents late worker activity from undoing a manual handoff. */
  watchdogFenced(ticket: Ticket): boolean {
    if (this.stoppingByWatchdog.has(ticket.id)) return true
    const assignment = runningAssignment(ticket)
    if (!assignment?.report || !this.isWatchdogBlocked(ticket, assignment)) return false
    const person = this.personal.get(ticket.id)
    return !(person && person > assignment.report.at)
  }
  /** Feeds live worker events from local sessions or an ACP daemon. */
  watchdogEvent(ticketId: string, type: unknown, data: unknown, jobs?: number): void {
    if (this.host.closing() || this.stoppingByWatchdog.has(ticketId)) return
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && liveTicket(ticket) && runningAssignment(ticket)
    if (ticket?.speculative?.state === 'running') {
      if (type === 'step/start' && assignment) {
        const stepsUsed = (ticket.speculative.stepsUsed ?? 0) + 1
        const budget = speculativeBudgetReason({ ...ticket.speculative, stepsUsed }, this.watchdogOptions.now?.() ?? Date.now())
        this.host.store.atomic(() => {
          this.host.engine.recordSpeculativeSteps?.(ticketId, stepsUsed)
          if (budget) this.host.engine.discard?.(ticketId, 'speculative_budget', 'system', budget)
        })
      }
      return
    }
    if (assignment && !isActiveSpeculative(ticket!) && !this.host.paused() && this.host.store.settings().executor.watchdogMode !== 'off') {
      this.watchdog.update(ticketId, assignment.id, type, data, jobs)
    }
  }

  private scanWatchdog(): void {
    const monitored = new Set<string>()
    if (!this.host.closing() && !this.host.paused() && this.host.store.settings().executor.watchdogMode !== 'off') {
      for (const ticket of this.host.store.tickets.open()) {
        const assignment = runningAssignment(ticket)
        if (isActiveSpeculative(ticket)) continue
        if (!assignment || !liveTicket(ticket) || ticketStage(ticket).stage !== 'working' || !this.running(ticket)) continue
        monitored.add(ticket.id)
        const box = this.boxOf(ticket)
        if (this.stoppingByWatchdog.has(ticket.id) || (box && this.host.boxes?.down(box.id))) continue
        // Local workers settling post-turn background jobs already run under workerIdle's BACKGROUND_LIMIT_MS timer.
        if (!box && this.settling.has(ticket.id)) continue
        const sid = workerSessionId(ticket.id)
        const localWork = box ? undefined : runningJobs(this.host.context, sid).length + runningSubagentCount(this.host.context, sid)
        this.watchdog.check(ticket.id, assignment.id, localWork)
      }
    }
    if (!this.stoppingByWatchdog.size) this.watchdog.retain(monitored)
  }

  private async handleWatchdog(request: WatchdogRequest): Promise<void> {
    const { ticketId, assignmentId, signal } = request
    const current = () => {
      const ticket = this.host.store.tickets.get(ticketId)
      return this.watchdog.current(request) && ticket && liveTicket(ticket) && runningAssignment(ticket)?.id === assignmentId
        && ticketStage(ticket).stage === 'working' ? ticket : undefined
    }
    const ticket = current()
    if (!ticket || this.host.paused() || this.host.closing() || this.stoppingByWatchdog.has(ticketId)) return
    const box = this.boxOf(ticket), boxes = this.host.boxes, sessionId = workerSessionId(ticketId)
    const evidence = { ...request.evidence }
    if (box && boxes && signal === 'stalled') {
      if (boxes.down(box.id)) return
      const remote = await boxes.inspectSession(box, sessionId)
      if (!current() || boxes.down(box.id)) return
      if (!this.watchdog.stillSilent(request)) { this.watchdog.defer(request, remote?.jobs); return }
      const jobLimit = this.watchdogOptions.jobStallMs ?? 1_200_000
      const pastJobLimit = (evidence.silentSeconds ?? 0) * 1000 >= jobLimit
      if (!remote || (remote.jobs !== 0 && !pastJobLimit)) {
        this.watchdog.defer(request, remote?.jobs)
        return
      }
      if (remote.idle && remote.jobs === 0) { this.boxIdle(ticketId, '', 0); return }
      evidence.remoteChecked = true
    }
    const enabled = () => !!current() && !this.host.paused() && !this.host.closing() && !this.stoppingByWatchdog.has(ticketId)
      && !(box && boxes?.down(box.id)) && this.host.store.settings().executor.watchdogMode !== 'off'
    if (!enabled()) return
    const judge = this.host.watchdogJudge
    if (signal === 'progress_check' && (!judge || !this.watchdog.canJudge(request))) return
    if (judge && this.judging.has(ticketId)) {
      if (signal !== 'progress_check') this.watchdog.defer(request)
      return
    }
    const willJudge = !!judge && this.watchdog.canJudge(request)
    if (willJudge) this.judging.add(ticketId)
    try {
      await this.applyWatchdog(request, ticket, evidence, current, enabled)
    } finally {
      if (willJudge) this.judging.delete(ticketId)
    }
  }

  private async applyWatchdog(request: WatchdogRequest, ticket: Ticket, evidence: WatchdogRequest['evidence'],
    current: () => Ticket | undefined, enabled: () => boolean): Promise<void> {
    const { ticketId, assignmentId, signal } = request
    let { reason } = request
    const box = this.boxOf(ticket), boxes = this.host.boxes, sessionId = workerSessionId(ticketId)
    const judge = this.host.watchdogJudge
    const budget = this.watchdog.nudgeBudgetLeft(request)
    let assessment: WatchdogAssessment | undefined
    if (judge && this.watchdog.canJudge(request)) {
      this.watchdog.recordJudged(request)
      assessment = await judge.evaluate(ticket, { ...request, evidence }, budget).catch(() => undefined)
      if (!enabled()) return
      if (signal === 'stalled' && !this.watchdog.stillSilent(request)) { this.watchdog.defer(request); return }
      if (!assessment) evidence.fallback = true
    } else if (judge) {
      if (signal === 'progress_check') return
      evidence.fallback = true
    }
    if (!assessment && signal === 'progress_check') return
    const mode = this.host.store.settings().executor.watchdogMode
    if (assessment) {
      reason = assessment.reason
      evidence.verdict = assessment.verdict
      evidence.guidance = assessment.guidance
      evidence.semantic = true
    }
    const persist = (action: WatchdogAction, summary = reason) => {
      if (!current() || this.host.closing()) return
      this.host.store.atomic(() => {
        const record = KV.watchdog.ticket(ticketId)
        const events = this.host.store.get?.(record) ?? []
        this.host.store.set(record, [...events.slice(-9), { id: randomUUID(), at: now(), ticketId, assignmentId, signal, action, reason, evidence }])
        if (action === 'circuit_broken' || action === 'stop_unconfirmed') {
          const question = assessment?.question
          this.relay(resultRelay(this.host.engine.report(ticketId, { state: 'blocked', summary, ...(question ? { question } : {}) }), 'blocked', summary))
        }
      })
    }
    if (assessment?.verdict === 'on_track') {
      persist('on_track')
      this.watchdog.acknowledgeOnTrack(request)
      return
    }
    if (mode !== 'auto') { persist('observed'); return }
    if (assessment?.verdict === 'nudge') {
      if (budget > 0 && assessment.guidance && !(box && signal === 'stalled')) {
        const id = key('watchdog', assignmentId, String(request.watermark), String(budget))
        const text = `[Watchdog 纠偏] ${assessment.guidance}`
        try {
          if (box && boxes) await boxes.prompt(box, sessionId, id, text, boxes.canSteer(box) ? 'steer' : 'queue')
          else await this.host.sessions.prompt(sessionId, id, text, 'steer')
          this.watchdog.recordNudged(request)
          persist('nudged')
          return
        } catch {
          if (!enabled()) { this.watchdog.defer(request); return }
          if (signal === 'progress_check') return
        }
      }
      evidence.verdict = 'circuit_break'
    }
    this.stoppingByWatchdog.add(ticketId)
    this.settling.get(ticketId)?.abort()
    this.left.get(ticketId)?.collect.abort()
    this.left.delete(ticketId)
    this.personal.delete(ticketId)
    try {
      const timeout = this.watchdogOptions.stopTimeoutMs ?? 15_000
      const stop = async () => {
        if (box && boxes) {
          await boxes.cancel(box, sessionId, true)
          return boxes.waitTurnSettled(box, sessionId, timeout)
        }
        const agent = this.host.context.agents.get(sessionId as SessionId)
        if (!agent) {
          await this.stopWork(ticketId, reason)
          return runningJobs(this.host.context, sessionId).length === 0 && runningSubagentCount(this.host.context, sessionId) === 0
        }
        agent.cancel({ kind: 'user' }, { keepInbox: false })
        await Promise.all([agent.whenIdle(), this.stopWork(ticketId, reason)])
        return agent.status === 'idle' && runningJobs(this.host.context, sessionId).length === 0 && runningSubagentCount(this.host.context, sessionId) === 0
      }
      const confirmed = await until(stop().catch(() => false), this.host.lifetime, timeout)
      evidence.stopConfirmed = confirmed
      const detail = evidence.tool ? ` Tool: ${evidence.tool}.` : evidence.silentSeconds !== undefined ? ` Silent for ${evidence.silentSeconds}s.` : ''
      const unconfirmedNote = 'Cancellation was requested, but the worker did not confirm it stopped in time. Verify its state before taking further action.'
      persist(confirmed ? 'circuit_broken' : 'stop_unconfirmed', assessment
        ? (confirmed ? reason : `${reason} (${unconfirmedNote})`)
        : `Watchdog: ${reason}${detail} ${confirmed ? 'Worker stopped. Review the worktree and retry manually when ready.' : unconfirmedNote}`)
    } finally { this.stoppingByWatchdog.delete(ticketId) }
  }
  /** Subscribes to host `agent/status`, `agent/inbox/claimed`, `session/event` and `agent/error` events for worker sessions. Call once at startup. */
  install(): void {
    const ctx = this.host.context
    const watchdogTimer = setInterval(() => this.scanWatchdog(), 30_000)
    this.disposers.push(() => clearInterval(watchdogTimer))
    const budgetTimer = setInterval(() => {
      if (this.host.closing()) return
      const now = this.watchdogOptions.now?.() ?? Date.now()
      for (const ticket of this.host.store.tickets.open()) {
        const budget = speculativeBudgetReason(ticket.speculative, now)
        if (budget) this.host.engine.discard?.(ticket.id, 'speculative_budget', 'system', budget)
      }
    }, 1000)
    this.disposers.push(() => clearInterval(budgetTimer))
    this.disposers.push(ctx.on('agent/status', ({ agent, status }) => {
      // A turn that starts ends the look at its worker's background work; the turn's own idle looks afresh.
      if (status === 'running') { this.settling.get(ticketOfSession(agent.id) ?? '')?.abort(); return }
      // The turn a stop of the worker's subagents woke and cancelled is no turn of the worker's.
      if (status !== 'idle' || cancelled.delete(agent) || this.host.closing()) return
      const ticket = this.ticketOf(agent)
      if (ticket && this.stoppingByWatchdog.has(ticket.id)) return
      const assignment = ticket && runningAssignment(ticket)
      if (ticket && assignment && liveTicket(ticket)) void this.background(this.workerIdle(ticket, assignment, agent))
    }))
    // A person's message typed into a worker's Session, which the ticket does not record.
    this.disposers.push(ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      const ticketId = ticketOfSession(agent.id)
      if (ticketId !== undefined && message.source.kind === 'user') {
        this.personal.set(ticketId, now())
        const ticket = this.host.store.tickets.get(ticketId)
        const assignment = ticket && runningAssignment(ticket)
        if (assignment && !this.stoppingByWatchdog.has(ticketId)) this.watchdogResumed(ticketId, assignment.id)
      }
    }))
    // The Inputs a message of dsh-superagent's carries, which its worker reads once the Session took the message into its
    // history: a step that claimed it may be cancelled or fail before, which drops it.
    this.disposers.push(ctx.on('session/event', (session, event) => {
      const ticketId = ticketOfSession(session.id)
      if (ticketId !== undefined) {
        if (event.type === 'tool/call' || event.type === 'tool/result') {
          const telemetry = mirroredEvent(event)
          if (telemetry) this.watchdogEvent(ticketId, telemetry.type, telemetry.data)
        } else if (event.type === 'step/start' || event.type === 'assistant/message' || event.type === 'turn/end') {
          this.watchdogEvent(ticketId, event.type, event.type === 'assistant/message' ? watchdogMessage(event.data.message.content) : undefined)
        }
      } else {
        const owner = rootWorkerSessionId(ctx, session)
        const ownerTicketId = owner ? ticketOfSession(owner) : undefined
        if (ownerTicketId !== undefined && (event.type === 'step/start' || event.type === 'tool/call' || event.type === 'tool/result' || event.type === 'assistant/message')) {
          this.watchdogEvent(ownerTicketId, 'activity', undefined)
        }
      }
      if (event.type !== 'user/message' || ticketId === undefined || event.data.source.kind !== 'dsh-superagent' || this.host.closing()) return
      const message = event.data
      void this.background(Promise.resolve().then(() => {
        const read = this.host.store.tickets.get(ticketId)?.inputs.filter(input => input.kind === 'trigger' && !input.readAt
          && this.host.sessions.promptedId(input.id) === message.id).map(input => input.id) ?? []
        if (read.length) this.host.engine.inputsRead(ticketId, read)
      }))
    }))
    this.disposers.push(ctx.on('agent/error', ({ agent, error }) => {
      const ticket = this.ticketOf(agent)
      const assignment = ticket && runningAssignment(ticket)
      if (!ticket || !assignment || !liveTicket(ticket) || this.host.closing()) return
      if (this.watchdogFenced(ticket)) return
      if (this.retries(assignment.id, error)) { this.resumeAfter(ticket.id, assignment.id, error); return }
      void this.background(Promise.resolve().then(() => { this.failed(ticket.id, String(error)) }))
    }))
  }
  /** Unsubscribes from host agent events and clears any pending transient-retry timers. */
  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose()
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
  }
  /**
   * Reconciles running and pending assignments across open tickets after a host restart: notifies Engine of interrupted
   * running assignments and re-queues pending launches (which earlier versions may have kept outside the effect queue),
   * while failed launches (`waitsForPerson`) wait for a person's message or a retry.
   */
  resume(): void {
    this.resumeCleanups()
    // Launch pending tickets oldest first (in acceptance order).
    for (const ticket of this.host.store.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const running = runningAssignment(ticket), latest = latestAssignment(ticket)
      if (running) {
        if (this.isWatchdogBlocked(ticket, running)) {
          // Stop any in-process local worker leftover from an unconfirmed watchdog cancel without auto-restarting it.
          this.host.context.agents.get(workerSessionId(ticket.id) as SessionId)?.cancel({ kind: 'user' }, { keepInbox: false })
          this.stopWork(ticket.id, 'dsh-superagent restarted', false)
          continue
        }
        // A restart within this process left DSH's Sessions, jobs and subagents running: they stop first. The inbox keeps an
        // Input that was handed over but not yet taken.
        this.host.context.agents.get(workerSessionId(ticket.id) as SessionId)?.cancel({ kind: 'user' }, { keepInbox: true })
        this.stopWork(ticket.id, 'dsh-superagent restarted', true)
        this.host.engine.assignmentInterrupted(ticket.id, running.id)
      }
      else if (latest?.state === 'pending' && !waitsForPerson(ticket)) this.start(ticket, latest)
    }
  }
  /** Runs background worker event handling and updates the `worker` health entry on failure or recovery. */
  private background(work: Promise<void>): Promise<void> {
    const { health } = this.host
    return work.then(() => { if (health.get()?.state === 'error') health.set({ state: 'ready', detail: 'Worker events are handled', at: now() }) },
      (error: unknown) => { health.set({ state: 'error', detail: String(error), at: now() }) })
  }
  /**
   * Checks whether `error` is a transient failure with retry attempts remaining under `key`, mutating `this.transient`:
   * increments the attempt counter and returns `true` when retrying, or deletes `key` from `this.transient` and returns `false` when non-transient or out of tries.
   */
  private retries(key: string, error: unknown): boolean {
    const tries = this.transient.get(key) ?? 0
    if (!transient(error) || tries >= TRANSIENT_TRIES) { this.transient.delete(key); return false }
    this.transient.set(key, tries + 1)
    return true
  }
  /** Schedules a worker turn retry with exponential backoff after a transient provider or network error. */
  private resumeAfter(ticketId: string, assignmentId: string, error: unknown): void {
    const tries = this.transient.get(assignmentId)!
    const text = `Your last turn failed for a passing reason (${String(error).slice(0, 200)}). Continue the assignment where it stopped.`
    this.resuming.add(assignmentId)
    const go = () => {
      if (this.host.closing()) return
      const ticket = this.host.store.tickets.get(ticketId)
      if (!ticket || !liveTicket(ticket) || runningAssignment(ticket)?.id !== assignmentId) { this.resuming.delete(assignmentId); return }
      if (this.watchdogFenced(ticket)) { this.resuming.delete(assignmentId); return }
      // Wait while processing is paused or no wake slot is free.
      if (this.host.paused()) { this.after(SLOT_WAIT_MS, go); return }
      const sessionId = workerSessionId(ticketId)
      const waking = !this.running(ticket)
      try { if (waking) this.slots.reserve(ticketId, 'wake') } catch (failure) {
        if (!(failure instanceof Later)) throw failure
        this.after(SLOT_WAIT_MS, go); return
      }
      this.watchdogResumed(ticketId, assignmentId)
      const sent = this.host.sessions.prompt(sessionId, `retry:${assignmentId}:${tries}`, text, 'queue')
      void this.background(sent.finally(() => { if (waking) this.slots.free(ticketId); this.resuming.delete(assignmentId) })
        .catch(failure => { this.failed(ticketId, String(failure)) }))
    }
    this.after(TRANSIENT_BACKOFF_MS * 2 ** (tries - 1), go)
  }
  /** Schedules `then` to run after `ms` milliseconds unless `dispose()` is called first. */
  private after(ms: number, then: () => void): void {
    const timer = setTimeout(() => { this.timers.delete(timer); then() }, ms)
    timer.unref?.()
    this.timers.add(timer)
  }
  /**
   * A worker that handed off to a person frees its slot: its subagents stop, and its shell jobs, such as a server for the
   * person, are left to the person until the Assignment ends. They hold no slot and run past any limit; their ends are
   * collected, so none wakes the worker outside a slot, and the worker reads of each at its next turn.
   */
  private handOff(ticketId: string, agent: Agent): void {
    this.track(ticketId, stopSubagents(this.host.context, agent, true))
    const left = this.left.get(ticketId) ?? { jobs: new Set<string>(), collect: new AbortController() }
    this.left.set(ticketId, left)
    for (const job of runningJobs(this.host.context, agent.id, left.jobs)) {
      left.jobs.add(job.id)
      void this.background(collectJob(this.host.context, agent.id, job, left.collect.signal).then(async ended => {
        if (!ended) return
        const note = `Your background job ${ended.name} ended: ${ended.status}.`
        await this.host.sessions.prompt(agent.id, `ended:${job.id}`, note, { inject: 'Background job ended' })
      }))
    }
  }
  private async workerIdle(ticket: Ticket, idle: Assignment, agent: Agent): Promise<void> {
    await agent.whenIdle()
    // A turn that failed for a passing reason goes on after its backoff, which is no end of the turn.
    if (this.resuming.has(idle.id) || agent.status !== 'idle') return
    // A turn that ended as turns do starts the count of passing failures again.
    this.transient.delete(idle.id)
    // The ticket while the Assignment that went idle runs it.
    const live = () => {
      const stored = this.host.store.tickets.get(ticket.id)
      return stored && liveTicket(stored) && !this.watchdogFenced(stored) && runningAssignment(stored)?.id === idle.id ? stored : undefined
    }
    // A worker whose last word was its result, a question for a person, or a blocked or failed report handed off to a person;
    // an Input delivered after its result or question is new work.
    const handedOff = (stored: Ticket) => {
      const assignment = runningAssignment(stored), report = assignment?.report
      const since = !!assignment?.deliveredAt && !!report && assignment.deliveredAt >= report.at
      return ((report?.state === 'ready' || !!stored.attention) && !since) || waitsForPerson(stored)
    }
    const before = live()
    if (!before || this.host.closing()) return
    if (before.speculative?.state === 'running') {
      this.host.engine.discard?.(ticket.id, 'speculativeNoReport', 'system', idle.report?.summary)
      return
    }
    // A turn a person started in the Session is the person's work, which goes on in the background as any turn's does.
    const report = runningAssignment(before)?.report, person = this.personal.get(ticket.id)
    // The worker read what reached it before a turn that ended: one it handed off with, or one whose background work ended.
    if (handedOff(before) && !(report && person && person > report.at)) {
      this.host.engine.turnEnded(ticket.id, idle.id)
      this.handOff(ticket.id, agent)
      return
    }
    // Its turn ends once nothing runs for it in the background, which holds its slot meanwhile: at most for the limit from
    // this idle, and until the worker runs again or the Assignment ends.
    this.settling.get(ticket.id)?.abort()
    const look = new AbortController(), limit = new AbortController()
    this.settling.set(ticket.id, look)
    const timer = setTimeout(() => { limit.abort() }, BACKGROUND_LIMIT_MS)
    timer.unref?.()
    let quiet: boolean
    const left = this.left.get(ticket.id)?.jobs
    try { quiet = await untilQuiet(this.host.context, agent, AbortSignal.any([this.host.lifetime, look.signal, limit.signal]), left) }
    finally { clearTimeout(timer); if (this.settling.get(ticket.id) === look) this.settling.delete(ticket.id) }
    const current = live()
    if (this.host.closing() || look.signal.aborted || (!quiet && !limit.signal.aborted) || !current || this.resuming.has(idle.id)) return
    if (quiet) this.host.engine.turnEnded(ticket.id, idle.id)
    let stopped = ''
    if (!quiet) {
      // Its shell jobs that ran past the limit are killed, which it is told at its next turn; its subagents, whose stop would
      // wake it, go on.
      const sessionId = workerSessionId(ticket.id), minutes = BACKGROUND_LIMIT_MS / 60_000
      const jobs = runningJobs(this.host.context, sessionId, left).map(job => job.name)
      if (jobs.length) {
        void this.background(killJobs(this.host.context, sessionId, 'The job ran past its limit', left))
        const note = `Your background jobs ran ${minutes} minutes after your turn ended and were killed: ${jobs.join(', ')}.`
        void this.background(this.host.sessions.prompt(sessionId, `killed:${jobs.join(',')}`, note, { inject: 'Background jobs killed' }))
      }
      stopped = jobs.length ? `Background jobs ran ${minutes} minutes after the worker's turn ended and were killed: ${jobs.join(', ')}.`
        : `Subagents still ran ${minutes} minutes after the worker's turn ended.`
    }
    // The worker may have reported while its turn ended; a blocked or failed report a person's message has lifted is stale.
    if (handedOff(current)) return
    const last = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message').at(-1)
    const text = last?.type === 'assistant/message'
      ? last.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim() : ''
    const said = [text, stopped].filter(Boolean).join('\n\n')
    this.host.store.atomic(() => {
      const before = latestReport(current)?.summary ?? ''
      const updated = this.host.engine.report(ticket.id, { state: 'waiting', summary: said || before })
      // A quiet final after orchestrator_report is not a new status or an empty handoff.
      if (said) this.relay(resultRelay(updated, 'waiting', said))
      else if (!before.trim()) {
        this.relay(resultRelay(updated, 'waiting', 'Worker ended without a status report. Use orchestrator_ticket_request_status to request one.'))
      }
    })
  }
}

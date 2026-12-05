/** Application composition root and lifecycle manager for dsh-superagent. */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createVmHost, VmHostSchema, vmBlockers, type VmHost } from './vm-host.ts'
import { TemplateSessions } from './template-sessions.ts'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { appendPluginRecord, type SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { z } from 'zod'
import { Engine, isActiveSpeculative, key, liveTicket, reasonText, runningAssignment, UserError, type DomainEvent, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { chatFollowupTrigger, FOLLOWUP_EVENT, SOURCE as CHAT_SOURCE } from '../sources/chat-store.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { CliError, Commands } from '../infra/commands.ts'
import { CREDENTIAL_REF_PATTERN, createCredentialStore, type CredentialStore } from '../infra/credentials.ts'
import { githubConfigured, GithubWebhookModeSchema, githubTokenRefOf, readRepoPolicies, repositoriesBoundToTemplate, type Deployment, type Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, ticketOfSession, transient, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { cardState, ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects, Later } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost, submitLocal } from './http.ts'
import { GithubWebhookManager } from './github-webhook.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices, pullRefsOf } from '../sources/github-pull.ts'
import { parseGithubThreadId } from '../sources/github-trigger.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type RuntimeOverviewSnapshot, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'
import { createTicketPreview } from './ticket-preview.ts'
import { AgentRegistry } from './agents.ts'
import { Dispatch } from './dispatch.ts'
import { AgentMemoryStore, createMemoryRecallTool, inspectMemorySafety } from './memory.ts'
import { ExperienceDistiller } from './memory-distill.ts'
import { WatchdogJudge } from './watchdog-judge.ts'
import { resolveUtilityModel, streamSingleTurnText } from './role-models.ts'
import { redactWatchdogText } from './watchdog.ts'
import { OwnerNotify, ownerNotifyTicketAction } from './owner-notify.ts'
import { changeSize } from './size-gate.ts'
import { treeDigest } from './review-gate.ts'
import { RemoteEnvironments } from '../executor/environments.ts'
import { BoxWorkers } from '../executor/box-workers.ts'
import { VmMirror } from '../executor/vm-mirror.ts'
import { appendFile } from 'node:fs/promises'
import { readTicketEnv, type ShellCall } from '../vm-env.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' {
  interface Context { orchestrator: SourceHost }
  interface Events {
    'settings/document-updated'(ns: string, revision: number): void
    'credentials/record-updated'(key: string): void
    'credentials/reference-updated'(ref: string): void
  }
}
const now = (): string => new Date().toISOString()
const auditGateVerdict = z.strictObject({
  decision: z.enum(['skip_audit', 'require_audit']),
  reason: z.string().trim().min(1).max(200),
})

type PreviewCleanupEvent = Extract<DomainEvent, { type: 'ticket.ended' | 'ticket.speculative.discarded' | 'ticket.deleted' }>

function shouldCleanupPreviews(ticket: Ticket, event?: PreviewCleanupEvent): boolean {
  if (ticket.deleted || ticket.speculative?.state === 'discarded' || event?.type === 'ticket.speculative.discarded') return true
  const ended = event?.type === 'ticket.ended' ? event.data : ticket.ended
  if (!ended) return false
  return ended.outcome !== 'completed' || ended.reason === 'accepted' || ended.by === 'human'
}

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so two processes cannot write concurrently.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly credentials: CredentialStore
  private readonly ownerNotify: OwnerNotify
  readonly sessions: Sessions
  readonly settings: Settings
  readonly githubWebhook: GithubWebhookManager
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly memory: AgentMemoryStore
  readonly agents: AgentRegistry
  readonly distiller: ExperienceDistiller
  readonly dispatch: Dispatch
  /** Execution environments (S2): presets per environment, worktrees and results through each machine's transport. */
  readonly remote: RemoteEnvironments
  boxes!: BoxWorkers
  /** Mirrors of minimal VMs' Sessions in this DSH (vm-mirror.ts). */
  mirror?: VmMirror
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private vmConfigTimer?: ReturnType<typeof setTimeout>
  private reflectionTimer?: NodeJS.Timeout
  private vmConfigPending?: { reason: string; vmIds?: readonly string[] }
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database to prevent concurrent writes.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const credentials = this.credentials = createCredentialStore(ctx, machine.stateDir)
      this.disposers.push(() => credentials.dispose())
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, credentials, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const webhookWakes = new EventEmitter<{ github: [] }>()
      this.githubWebhook = new GithubWebhookManager({ store, commands, lifetime: this.lifetime,
        githubConfigured: () => setup.configured() && githubConfigured(setup.deployment),
        wakeSource: id => { webhookWakes.emit(id) } })
      const board = this.board
      const ownerNotify = this.ownerNotify = new OwnerNotify(store, credentials)
      store.onTicketSave = (ticket, previous) => ownerNotify.ticket(ticket, ownerNotifyTicketAction(previous))
      board.onChange = (name, item, previous) => ownerNotify.health(name, item, previous)
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        effects.kick()
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      const memory = this.memory = new AgentMemoryStore(machine.stateDir, store.db, raw => this.agents.resolveAgentId(raw))
      const agents = this.agents = new AgentRegistry({
        store,
        memory,
        repositories: () => setup.configured() ? setup.deployment.repositories : [],
      })
      const distiller = this.distiller = new ExperienceDistiller({
        context: ctx,
        store,
        agents,
        memory,
        prompts,
        lifetime: this.lifetime,
        onReflectNeeded: (target, reason) => { effects.enqueue('reflect', target, { target, reason }) },
        log: line => { ctx.logger.info('dsh-superagent: %s', line) },
      })
      effects.handle(
        'distill',
        async payload => { await distiller.run(payload) },
        { limit: () => this.paused() ? 0 : 1, retry: [5000, 120_000], quiet: true },
      )
      effects.handle('reflect', async ({ target, reason }) => { await distiller.reflect(target, reason) },
        { limit: () => this.paused() ? 0 : 1, retry: [5000, 120_000], reportHealth: false })
      // Role dispatch reads a ticket directory's change as the final review does: its size against the merge base, and its digest.
      const dispatch = this.dispatch = new Dispatch({
        context: ctx,
        store,
        roster: repo => agents.roster(repo),
        ticketRepository: ticket => agents.ticketRepository(ticket),
        roleIdentity: (ticket, roleId) => agents.roleAgentId(roleId, agents.ticketRepository(ticket)),
        roleMemory: (ticket, role) => {
          const repo = agents.ticketRepository(ticket)
          return memory.composeForRole(agents.roleAgentId(role.id, repo), repo)
        },
        recallTool: ticket => createMemoryRecallTool(args => memory.recall(args, agents.listIdentities().map(item => item.id), agents.ticketRepository(ticket))),
        auditGate: async (ticket, { size }, signal) => {
          if (typeof ctx.llm?.stream !== 'function') return undefined
          const settings = store.settings()
          const selected = await resolveUtilityModel(ctx, settings.eval.model ?? settings.executor.model, 'No audit gate model configured')
          const changed = size.changed?.map(file => ({ ...file, path: redactWatchdogText(file.path) })) ?? []
          const followUps = ticket.inputs.flatMap(input => {
            if (input.kind !== 'trigger' || input.context || input.triggerId === ticket.origin.triggerId) return []
            const trigger = store.triggers.get(input.triggerId)
            return trigger?.human && trigger.text ? [redactWatchdogText(trigger.text).slice(0, 500)] : []
          }).slice(-5)
          const prompt = JSON.stringify({
            title: redactWatchdogText(ticket.title),
            scope: redactWatchdogText(ticket.mandate.scope),
            originalRequest: redactWatchdogText(store.triggers.get(ticket.origin.triggerId)?.text ?? '').slice(0, 1000),
            ...(followUps.length ? { followUps } : {}),
            lines: size.lines, files: size.files, omittedFiles: size.files - changed.length, changed,
          })
          const output = await streamSingleTurnText(ctx, selected, prompts.auditGate(), prompt, signal)
          const result = auditGateVerdict.safeParse(JSON.parse(output))
          if (!result.success) return undefined
          return { ...result.data, reason: redactWatchdogText(result.data.reason).slice(0, 200) }
        },
      }, async (directory, signal) => {
        const size = await changeSize(ctx, directory, signal)
        return { size, digest: await treeDigest(ctx, directory, size.base, signal) }
      })
      const ticketRequestText = (ticket: Ticket) => {
        const first = store.triggers.get(ticket.origin.triggerId)?.text ?? ''
        const later = ticket.inputs.flatMap(input => {
          if (input.kind !== 'trigger' || input.triggerId === ticket.origin.triggerId) return []
          const trigger = store.triggers.get(input.triggerId)
          return trigger?.human && trigger.text ? [`- ${trigger.text}`] : []
        })
        return later.length ? `${first}\n\nLater requests on this ticket, in order (they take precedence over the first request where they differ):\n${later.join('\n')}` : first
      }
      const remote = this.remote = new RemoteEnvironments({ settings: () => store.settings(), stateDir: machine.stateDir,
        lifetime: this.lifetime, log: (level, message) => { ctx.logger[level]('dsh-superagent: %s', message) },
        get: name => store.get(name as never) as never,
        boxReviewer: (env, ticket, sessionId, text, signal) => this.boxes.review(env, ticket, sessionId, text, signal),
        // The request a ticket started from and, in order, what people asked of it later (stage 5): the VM's reviewer judges
        // the change against all of it, not against the first request alone.
        requestText: ticketRequestText })
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        lifetime: this.lifetime,
        orchestratorMemory: () => memory.composeForOrchestrator(),
        workerMemory: ticket => memory.composeForWorker(agents.ticketRepository(ticket)),
        workerRepository: ticket => agents.ticketRepository(ticket),
        channelReplyHints: () => sources.channelHints(),
        closing: () => this.closing(), environment, dispatch,
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket, agent) : mainTools(this.toolHost, agent) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() },
        onSettingsSaved: (block, old, next) => {
          if (block === 'source:github') this.refreshGithubWebhook()
          if ((block === 'executor' && (old.executor.model?.provider !== next.executor.model?.provider || old.executor.model?.model !== next.executor.model?.model))
            || (block === 'source:github' && githubTokenRefOf(old) !== githubTokenRefOf(next))) this.scheduleVmConfigSync(`settings:${block}`)
        },
        wakeSource: id => { if (id === 'telegram' || id === 'github' || id === 'x') credentials.wake(`source:${id}`) } })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link, remote,
        repliedTo: trigger => repliedTo({ store, sources }, trigger),
        get vmHost() { return machine.vmHost ? runtime.vmHostOf() : undefined },
        waitForReclaim: id => this.reclaiming.get(id),
        reclaimEphemeral: id => this.queueEphemeralReclaim(id),
        watchdogJudge: new WatchdogJudge({ context: ctx, store, lifetime: this.lifetime }),
        boxes: this.boxes = new BoxWorkers({ context: ctx, lifetime: this.lifetime, environments: () => remote.environments(),
          ticket: id => store.tickets.get(id), tools: ticket => executorTools(this.toolHost, ticket),
          system: ticket => sessions.workerSystem(ticket),
          dispatch,
          treeOf: (ticket, signal) => remote.treeOf(ticket, signal),
          roleMemories: ticket => {
            const repo = agents.ticketRepository(ticket)
            return Object.fromEntries(agents.roster(repo).map(role => [role.id, memory.composeForRole(agents.roleAgentId(role.id, repo), repo)]))
          },
          requestText: ticketRequestText,
          idle: (ticketId, text, jobs, error) => {
            const envId = store.tickets.get(ticketId)?.execution?.environment
            void this.executor.boxIdle(ticketId, text, jobs, error).finally(() => {
              if (envId && jobs === 0 && !this.closing()) void this.vmHostOf()?.flushDeferredReload(envId).catch(() => {
                ctx.logger.warn('VM %s: deferred ACP reload failed', envId)
              })
            })
          }, restarted: (env, boot) => this.executor.boxRestarted(env, boot),
          telemetry: (ticketId, type, data, jobs) => this.executor.watchdogEvent(ticketId, type, data, jobs),
          unreachable: (env, since, error) => this.executor.boxUnreachable(env, since, error),
          reachable: (env, down) => {
            this.executor.boxReachable(env, down)
            this.scheduleVmConfigSync(`vm-reachable:${env.id}`, { vmIds: [env.id] })
          },
          gone: (env, reason) => { void this.vmHostOf()?.gone(env.id, reason).catch(error => ctx.logger.warn(`VM ${env.id}: dropping it failed: ${error}`)) },
          stateDir: machine.stateDir,
          mirror: this.mirror = new VmMirror({ context: ctx, stateDir: machine.stateDir, lifetime: this.lifetime,
            log: entry => { void appendFile(join(machine.stateDir, 'box-workers.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`).catch(() => {}) },
            forward: (ticketId, text) => { void this.followUp(ticketId, text, 'owner').catch(error => { void appendFile(join(machine.stateDir, 'box-workers.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), event: 'mirror-forward-failed', ticket: ticketId, error: String(error).slice(0, 300) })}\n`).catch(() => {}) }) } }),
          model: () => store.settings().executor.model ?? undefined,
          log: entry => { void appendFile(join(machine.stateDir, 'box-workers.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`).catch(() => {}) } }) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(masterId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused(),
        repository: ({ ticketId, channel }) => {
          const ticket = ticketId ? store.tickets.get(ticketId) : undefined
          const repo = ticket && agents.ticketRepository(ticket)
          if (repo && repo !== 'default') return repo
          if (channel.source === 'github') return channel.address.repository || parseGithubThreadId(channel.thread).repository || undefined
        },
        redactOutbound: async (text, repo) => this.vmHostOf()?.redactOutbound(text, repo) ?? text,
      })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      effects.handle('speculativeDiscard', async ({ ticketId, reason, summary }) => {
        const ticket = store.tickets.get(ticketId)
        if (ticket?.speculative?.state !== 'discarded') return
        if (!ticket.speculative.archiveFile) {
          const repository = agents.ticketRepository(ticket)
          const archiveFile = memory.recordSpeculativeAbandonment(repository === 'default' ? 'orchestrator' : `worker:${repository}`, {
            ticketId, at: ticket.speculative.discardedAt ?? ticket.updatedAt, reason, summary: summary ?? ticket.assignments.at(-1)?.report?.summary,
          })
          engine.setSpeculativeArchive(ticketId, archiveFile)
        }
        const cleanup = await executor.cleanupDeleted(ticketId)
        if (cleanup.state === 'failed') throw new Error(cleanup.error ?? 'Speculative worktree cleanup failed')
      }, { quiet: true })
      effects.handle('reclaimEphemeral', async ({ ticketId, envId }) => {
        const eligible = () => {
          const ticket = store.tickets.get(ticketId)
          return !!ticket && !liveTicket(ticket) && ticket.execution?.environment === envId && Boolean(ticket.execution.ephemeral && !ticket.execution.ephemeral.reclaimedAt)
        }
        if (!eligible()) return
        const reclaim = (async () => {
          await executor.stopped(ticketId, true)
          if (!eligible()) return
          const host = this.vmHostOf()
          if (!host) throw new Error('VM host is unavailable for reclaim')
          if (!await host.destroyEphemeral(envId, eligible)) return
          store.atomic(() => {
            const ticket = store.tickets.get(ticketId)
            const execution = ticket?.execution
            if (ticket && !liveTicket(ticket) && execution?.ephemeral && execution.environment === envId) {
              store.tickets.save({ ...ticket, execution: { ...execution, ephemeral: { ...execution.ephemeral, reclaimedAt: now() } } })
            }
          })
        })()
        this.reclaiming.set(ticketId, reclaim)
        try { await reclaim } finally { this.reclaiming.delete(ticketId); effects.kick() }
      })
      effects.handle('cleanupPreviews', async ({ ticketId }) => {
        const key = KV.previews.ticket(ticketId)
        const ids = store.get(key)
        if (!ids?.length) return
        const host = this.vmHostOf()
        if (!host) throw new Error('VM host is unavailable for preview cleanup')
        const errors: unknown[] = []
        for (const id of ids) {
          if (!effects.pending('cleanupPreviews', ticketId)) break
          try {
            const shared = store.keys(KV.previews.ticket).some(otherKey => {
              const otherId = otherKey.slice(KV.previews.ticket.prefix.length)
              if (otherId === ticketId || !store.get(otherKey)?.includes(id)) return false
              const other = store.tickets.get(otherId)
              return Boolean(other && !shouldCleanupPreviews(other))
            })
            if (!shared) {
              const { status } = await host.adminTruebot('DELETE', `/v1/previews/${encodeURIComponent(id)}`)
              if ((status < 200 || status >= 300) && status !== 404) throw new Error(`Preview ${id} cleanup returned HTTP ${status}`)
            }
            const remaining = (store.get(key) ?? []).filter(value => value !== id)
            if (remaining.length) store.set(key, remaining)
            else store.delete(key)
          } catch (error) {
            errors.push(error)
          }
        }
        if (errors.length) throw new AggregateError(errors, 'Preview cleanup failed')
      })
      const reactedTriggers = new Set<string>()
      const rememberReaction = (triggerId: string) => {
        reactedTriggers.add(triggerId)
        if (reactedTriggers.size > 4096) reactedTriggers.delete(reactedTriggers.values().next().value!)
      }
      effects.handle('react', async ({ triggerId, ticketId, reaction }) => {
        if (reactedTriggers.has(triggerId)) return
        const ticket = store.tickets.get(ticketId)
        const trigger = store.triggers.get(triggerId)
        if (!ticket || !liveTicket(ticket) || ticket.deleted || isActiveSpeculative(ticket) || !trigger
            || !setup.configured() || store.settings().sources[trigger.source]?.enabled === false) return
        if (!sources.kind(trigger.source)) throw new Later('The Source is not installed')
        if (!sources.instance(trigger.source)?.enabled || (trigger.channel && !sources.channelAllowed(trigger.channel))) return
        try {
          const result = await sources.react(trigger, reaction, commands)
          if (result === 'waiting') throw new Later('The Source is not installed')
          if (result === 'sent' || result === 'gone') rememberReaction(triggerId)
        } catch (error) {
          if (this.closing() || error instanceof Later
              || transient(error instanceof CliError && error.code !== undefined ? { status: error.code } : error)
              || (error instanceof CliError && /timed out/i.test(error.message))) throw error
          ctx.logger.warn('GitHub reaction failed for %s: %s', triggerId, String(error))
        }
      }, { limit: () => this.paused() ? 0 : 2, retry: [5000, 60_000], reportHealth: false })
      const queueReaction = (ticket: Ticket, triggerId: string, humanOnly = false) => {
        if (reactedTriggers.has(triggerId)) return
        const trigger = store.triggers.get(triggerId)
        if (trigger?.source !== 'github' || (humanOnly && !trigger.human) || trigger.meta.panelFollowUp === true) return
        effects.enqueue('react', triggerId, { triggerId, ticketId: ticket.id, reaction: 'eyes' })
      }
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        awaitAcceptance: () => store.settings().executor.acceptance === true,
        speculativeConfig: () => store.settings().eval.speculative,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          if (event.type === 'assignment.started' || event.type === 'ticket.speculative.promoted' || event.type === 'inputs.delivered') {
            const ticket = store.tickets.get(event.data.ticketId)
            if (ticket && !isActiveSpeculative(ticket)) {
              if (event.type === 'inputs.delivered') {
                for (const input of ticket.inputs) {
                  if (input.kind === 'trigger' && !input.context && input.human && event.data.inputIds.includes(input.id)) {
                    queueReaction(ticket, input.triggerId)
                  }
                }
              } else if ((event.type === 'ticket.speculative.promoted' && ticket.assignments.some(a => a.startedAt))
                  || (event.type === 'assignment.started' && ticket.assignments.filter(a => a.startedAt).length === 1)) {
                queueReaction(ticket, ticket.origin.triggerId)
                for (const triggerId of ticket.origin.triggerIds) {
                  if (triggerId !== ticket.origin.triggerId) queueReaction(ticket, triggerId, true)
                }
              }
            }
          }
          if (event.type === 'ticket.ended' || event.type === 'ticket.speculative.discarded') this.queueEphemeralReclaim(event.data.ticketId)
          if (event.type === 'ticket.ended' || event.type === 'ticket.speculative.discarded' || event.type === 'ticket.deleted') {
            this.queuePreviewCleanup(event.data.ticketId, event)
          }
          if (event.type === 'ticket.resumed') {
            effects.cancel('reclaimEphemeral', event.data.ticketId)
            effects.cancel('cleanupPreviews', event.data.ticketId)
          }
          if (event.type === 'ticket.speculative.discarded') {
            const { ticketId, reason, summary } = event.data
            effects.enqueue('speculativeDiscard', ticketId, { ticketId, reason: inspectMemorySafety(reason).ok ? reason : '[redacted]',
              summary: summary && !inspectMemorySafety(summary).ok ? '[redacted]' : summary })
          }
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && ended.speculative?.state !== 'discarded' && setup.configured() && githubConfigured(setup.deployment)) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
          if (store.settings().executor.memoryDistill !== false) {
            if (ended && !ended.deleted && (ended.ended?.outcome === 'completed' || ended.ended?.outcome === 'merged')) {
              effects.enqueue('distill', ended.id, { ticketId: ended.id, reason: 'ended' })
            } else if ((event.type === 'ticket.speculative.discarded' && event.data.by !== 'system') ||
              (event.type === 'ticket.ended' && event.data.outcome === 'stopped' && event.data.by === 'human')) {
              const { ticketId, reason } = event.data
              effects.enqueue('distill', ticketId, { ticketId, reason: 'rejection',
                rejectionReason: reason && (inspectMemorySafety(reason).ok ? reason.slice(0, 1500) : '[redacted]') })
            } else if (event.type === 'trigger.received' || event.type === 'ticket.resumed') {
              const trig = store.triggers.get(event.data.triggerId)
              if (trig?.human && trig.text.trim()) {
                for (const openTk of store.tickets.open()) {
                  if (openTk.origin.triggerId === trig.id) continue
                  if (openTk.inputs.some(inp => (inp.kind === 'trigger' || inp.kind === 'resumed') && inp.triggerId === trig.id)) {
                    effects.enqueue('distill', openTk.id, { ticketId: openTk.id, reason: 'correction', triggerId: trig.id })
                  }
                }
              }
            }
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = {
        store, outbox, commands, credentials, sources,
        engine: {
          bindThread: (...args) => engine.bindThread(...args),
          threadClosed: (thread, outcome, at) => {
            engine.threadClosed(thread, outcome, at)
            if (outcome === 'merged' && thread.source === 'github') {
              store.afterCommit(() => { this.syncGithubThreadAfterMerge(thread.id) })
            }
          },
        },
        get ready() { return runtime.ready },
        get deployment() { return setup.deployment },
        configured: () => setup.configured(),
        get setupProblem() { return setup.problem },
        get feishuProblem() { return setup.feishuProblem },
        receive: trigger => passes.receive(trigger),
        githubWebhook: {
          covered: () => this.githubWebhook.covered(),
          subscribe: listener => {
            webhookWakes.on('github', listener)
            return () => { webhookWakes.off('github', listener) }
          },
        },
        isAllowedSender: actor => Boolean(allowedSender(store.settings(), actor)),
        isTriggerPending: (triggerId, threadKey) => this.isTriggerPending(triggerId, threadKey),
        runtimeOverview: () => this.runtimeOverview(),
      }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources, dispatch, remote,
        agents, memory,
        boxDispatchGate: async (ticket, signal) => {
          const envId = ticket.execution?.environment
          const env = envId ? remote.environment(envId) : undefined
          return env?.dsh ? this.boxes.dispatchGate(ticket, signal) : undefined
        },
        checkPulls: ticketId => this.executor.checkPulls(ticketId),
        watchdogFenced: ticket => this.executor.watchdogFenced(ticket),
        previewPort: createTicketPreview({
          store, commands, deployment: () => setup.configured() ? setup.deployment : undefined,
          vmHost: () => machine.vmHost ? this.vmHostOf() : undefined,
          onCreated: ticketId => this.queuePreviewCleanup(ticketId),
        }),
        vms: () => this.vmsResource(),
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
      const reviewMemories = () => {
        if (this.lifetime.aborted) return
        try {
          for (const target of distiller.dailyTargets()) {
            if (!effects.pending('reflect', target)) effects.enqueue('reflect', target, { target, reason: 'daily' })
          }
        } catch (error) { report(error) }
      }
      this.reflectionTimer = setInterval(reviewMemories, 3_600_000).unref()
      void this.ready.then(reviewMemories, () => {})
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }

  private syncGithubThreadAfterMerge(id: string): void {
    if (this.closing()) return
    const threadKey = `github:${id}`
    const thread = this.store.threads.get(threadKey)
    const tickets = [...(thread?.subscriptions ?? [])].reverse()
      .map(ticketId => this.store.tickets.get(ticketId))
      .filter((ticket): ticket is Ticket => Boolean(ticket?.follows?.some(follow => follow.thread === threadKey)))
    const owner = tickets.find(ticket => ticket.execution?.environment && ticket.follows?.some(follow => follow.thread === threadKey && follow.own))
      ?? tickets.find(ticket => ticket.execution?.environment)
      ?? tickets[0]
    const known = thread?.meta.repository
    const repository = parseGithubThreadId(id).repository
      ?? (typeof known === 'string' && known ? known : undefined)
      ?? owner?.execution?.pull?.repository
      ?? (owner?.execution?.repository?.includes('/') ? owner.execution.repository : undefined)
      ?? (this.setup.configured() ? this.setup.deployment.repository : undefined)
    if (!repository) return
    const preferredEnvId = owner?.execution?.environment
    void this.remote.syncRepository(repository, {
      ...(preferredEnvId ? { preferredEnvId } : {}), online: envId => !this.boxes.down(envId),
      force: true, reason: `github-merged:${id}`, signal: this.lifetime,
    }).catch(error => this.ctx.logger.warn('dsh-superagent: default branch sync for %s: %s', repository, String(error)))
  }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, repositories: resolved.repositories, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  /**
   * The ticket variables of one shell call (vm-env.ts): a worker of a ticket this host owns gets them from the ticket; a
   * Session working in a ticket directory a hub prepared (this DSH runs in a VM) gets what the hub wrote beside it.
   */
  ticketShellEnv(call: ShellCall): Record<string, string> {
    const ticketId = typeof call.agent?.id === 'string' ? ticketOfSession(call.agent.id) : undefined
    const ticket = ticketId && this.setup.configured() ? this.store.tickets.get(ticketId) : undefined
    if (ticket?.execution) return Object.fromEntries(this.ticketEnvironment(ticket).map(variable => [variable.key, variable.value]))
    return readTicketEnv(call.agent?.session?.header?.cwd)
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  /**
   * A person's message sent straight into a ticket (`POST tickets/:id/messages`), not through the main Session: it becomes a
   * chat Trigger on the Thread of the request that started the ticket, so the ticket decides it as any follow-up there (its
   * worker takes it; an ended ticket resumes, unless a person stopped it), and the replies go back to that Thread. The main
   * Session records it (`chat-followup`, never read by its model), so whoever follows that Session sees it in the request's
   * conversation.
   * @throws UserError when the ticket did not come from a chat request, or a person stopped or withdrew it.
   */
  async followUp(ticketId: string, text: string, actor: string): Promise<{ sent: true; ticketId: string; thread: string; messageId: string; resumed: boolean }> {
    const ticket = this.store.tickets.get(ticketId)
    if (!ticket) throw new UserError('unknownTicket')
    if (ticket.speculative?.state === 'running' || ticket.speculative?.state === 'draft_ready') throw new UserError('speculativeSilent')
    if (ticket.deleted || ticket.ended?.by === 'human' || ticket.speculative?.state === 'discarded') throw new UserError('ticketEnded')
    const origin = this.store.triggers.get(ticket.origin.triggerId)
    const chatThread = origin?.threads.find(ref => ref.source === CHAT_SOURCE)?.id
    if (chatThread) {
      const message = { id: randomUUID().replace(/-/g, ''), thread: chatThread, session: this.masterId, actor, text, at: new Date().toISOString(), ticketId }
      const resolved = await this.ctx.sessionController.resolveAgent(this.masterId as SessionId)
      if (!('error' in resolved)) appendPluginRecord(resolved.agent.session, FOLLOWUP_EVENT, { thread: chatThread, id: message.id, actor, text, at: message.at, ticketId })
      const live = liveTicket(ticket)
      this.receive(chatFollowupTrigger(message))
      const after = this.store.tickets.get(ticketId)
      return { sent: true, ticketId, thread: chatThread, messageId: message.id, resumed: !live && !!after && liveTicket(after) }
    }
    const localThread = origin?.threads.find(ref => ref.source === 'local')?.id
    if (localThread) {
      const live = liveTicket(ticket)
      const entry = await submitLocal(this.httpHost(), localThread, text, 'message')
      const after = this.store.tickets.get(ticketId)
      return { sent: true, ticketId, thread: localThread, messageId: entry, resumed: !live && !!after && liveTicket(after) }
    }
    const primary = origin?.threads[0] ?? (ticket.channels[0]
      ? { source: ticket.channels[0].source, id: ticket.channels[0].thread.replace(/^[^:]+:/, '') }
      : undefined)
    if (!primary) throw new UserError('noChatThread')
    const messageId = randomUUID().replace(/-/g, '')
    const at = new Date().toISOString()
    const channel = origin?.channel ?? ticket.channels[0]
    const trigger: Trigger = {
      id: key('panel-followup', messageId),
      source: primary.source,
      threads: [primary],
      actor: { source: primary.source, id: actor },
      human: true,
      addressed: 'direct',
      at,
      text,
      ...(channel ? { channel } : {}),
      meta: { ...(origin?.meta ?? {}), panelFollowUp: true, messageId },
    }
    const live = liveTicket(ticket)
    this.store.atomic(() => {
      this.store.triggers.save(trigger)
      this.engine.attach(ticketId, trigger.id)
    })
    this.passes.request()
    const after = this.store.tickets.get(ticketId)
    return { sent: true, ticketId, thread: primary.id, messageId, resumed: !live && !!after && liveTicket(after) }
  }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private refreshGithubWebhook(): void {
    const settings = this.store.settings()
    const github = settings.sources.github
    const mode = github?.enabled ? (GithubWebhookModeSchema.safeParse(github.config.webhookMode).data ?? 'off') : 'off'
    const url = github?.config.webhookUrl
    this.githubWebhook.update({ mode, url: typeof url === 'string' ? url : '', repositories: readRepoPolicies(settings).map(repo => repo.repository) })
  }

  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    this.templateSessionsOf()
    const configured = await this.setup.run(this.store.settings())
    this.refreshGithubWebhook()
    if (!configured) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.executor.install()
    if (this.machine.vmHost) {
      this.disposers.push(this.ctx.on('settings/document-updated', ns => {
        if (ns === 'llm-pi-ai' || ns === 'agent-default-model') this.scheduleVmConfigSync(`dsh-settings:${ns}`)
      }))
      this.disposers.push(this.ctx.on('credentials/record-updated', key => {
        if (String(key).startsWith('llm-pi-ai/')) this.scheduleVmConfigSync('dsh-credential')
      }))
      this.disposers.push(this.credentials.subscribe(ref => {
        if (!ref || ref === githubTokenRefOf(this.store.settings())
          || Object.values(this.modelSettings().find(item => item.ns === 'llm-pi-ai')?.value?.providers ?? {})
            .some(provider => typeof provider.apiKeyEnv === 'string' && provider.apiKeyEnv.trim() === ref)
          || Object.values(this.providerCatalog()).some(entry => entry.nativeAuthEnv?.includes(ref))) this.scheduleVmConfigSync('credential-reference')
      }))
      this.lifetime.addEventListener('abort', () => {
        clearTimeout(this.vmConfigTimer)
        this.vmConfigTimer = undefined
        this.vmConfigPending = undefined
      }, { once: true })
    }
    // Connect to the ACP daemon of each registered VM.
    this.disposers.push(this.boxes.start())
    if (this.mirror) this.disposers.push(this.mirror.install())
    await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    if (this.machine.vmHost) {
      const tickets = this.store.tickets.list()
      const retained = new Set<string>()
      for (const ticket of tickets) {
        if (liveTicket(ticket)) retained.add(ticket.id)
        else if (ticket.execution?.environment && ticket.execution.ephemeral && !ticket.execution.ephemeral.reclaimedAt) {
          this.queueEphemeralReclaim(ticket.id)
          retained.add(ticket.id)
        }
      }
      // Ended tickets with a recorded VM use the guarded durable effect.
      void this.vmHostOf()?.reconcileEphemerals(retained).catch(() => {
        this.ctx.logger.warn('Ephemeral VM reconciliation failed')
      })
    }
    for (const key of this.store.keys(KV.previews.ticket)) {
      this.queuePreviewCleanup(key.slice(KV.previews.ticket.prefix.length))
    }
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
    this.scheduleVmConfigSync('startup')
  }
  /**
   * Why the VM that runs in truebot box `box` may not be deleted yet (vmBlockers), or undefined: asked by dsh-truebot before
   * it deletes a box, so its page, agent tool and API refuse as this hub's VMs page does.
   */
  vmDeleteBlocker(box: string): string | undefined {
    const env = (this.store.settings().executor.environments ?? []).find(item => item.id === box || (item.transport as { box?: string }).box === box)
    return env ? vmBlockers(this.store.tickets.list(), env.id) : undefined
  }

  private readonly reclaiming = new Map<string, Promise<void>>()

  private queueEphemeralReclaim(ticketId: string): void {
    const ticket = this.store.tickets.get(ticketId)
    const execution = ticket?.execution
    if (ticket && !liveTicket(ticket) && execution?.environment && execution.ephemeral && !execution.ephemeral.reclaimedAt) {
      this.effects.enqueue('reclaimEphemeral', ticketId, { ticketId, envId: execution.environment })
    }
  }

  private queuePreviewCleanup(ticketId: string, event?: PreviewCleanupEvent): void {
    const ticket = this.store.tickets.get(ticketId)
    if (ticket && shouldCleanupPreviews(ticket, event) && this.store.get(KV.previews.ticket(ticketId))?.length) {
      this.effects.enqueue('cleanupPreviews', ticketId, { ticketId })
    }
  }

  templateDeleteBlocker(image: string): string | undefined {
    const repositories = repositoriesBoundToTemplate(this.store.settings(), image)
    return repositories.length ? `模版 ${image} 已绑定仓库：${repositories.join('、')}。请先解除绑定。` : undefined
  }
  private isTriggerPending(triggerId: string, rawOrFullThreadKey: string): boolean {
    const fullKey = rawOrFullThreadKey.includes(':') ? rawOrFullThreadKey : `telegram:${rawOrFullThreadKey}`
    const colonIdx = fullKey.indexOf(':')
    const sourceName = colonIdx >= 0 ? fullKey.slice(0, colonIdx) : 'telegram'
    const rawThread = colonIdx >= 0 ? fullKey.slice(colonIdx + 1) : fullKey
    const thread = this.store.threads.get(fullKey)
    if (thread && (thread.pending.length > 0 || Boolean(thread.evaluating))) return true
    if (this.store.receipts.waiting().some(r => r.channel.source === sourceName && r.channel.thread === rawThread)) {
      return true
    }
    const disposition = this.store.triggers.disposition(triggerId)
    if (!disposition || disposition.filtered) return false
    if (disposition.fanout.length > 0) {
      for (const ticketId of disposition.fanout) {
        const ticket = this.store.tickets.get(ticketId)
        if (ticket && !ticket.ended && (ticket.undelivered.length > 0 || Boolean(runningAssignment(ticket)))) {
          return true
        }
      }
    }
    const masterAgent = this.ctx.agents.get(this.masterId as SessionId) as { status?: string } | undefined
    if (!disposition.decisionId) return !this.paused()
    return masterAgent?.status === 'running'
  }
  private async collectVmItems() {
    const vmHost = this.vmHostOf()
    const truebotSvc = (typeof this.ctx.get === 'function' ? this.ctx.get('truebot') : undefined) as {
      request(method: string, path: string): Promise<{ status: number; body: any }>
      isProtected?(name: string): boolean
    } | undefined
    const [liveList, boxesRes] = await Promise.all([
      vmHost?.configured() ? vmHost.list().catch(() => []) : Promise.resolve([]),
      truebotSvc ? truebotSvc.request('GET', '/v1/boxes').catch(() => undefined) : Promise.resolve(undefined),
    ])
    const rawBoxes: Array<{ name?: string; state?: string; image?: string; autostart?: boolean }> = boxesRes?.status === 200
      ? (Array.isArray(boxesRes.body) ? boxesRes.body : Array.isArray(boxesRes.body?.boxes) ? boxesRes.body.boxes : [])
      : []
    const boxMap = new Map(rawBoxes.filter(b => typeof b?.name === 'string').map(b => [String(b.name), b]))
    const liveMap = new Map(liveList.map(item => [item.id, item]))
    const loadMap = new Map(this.executor.environmentLoad(true).map(item => [item.id, item]))
    const envs = this.store.settings().executor.environments ?? []
    const covered = new Set<string>()
    const items: Array<{
      id: string
      box: string
      registered: boolean
      protected?: boolean
      autostart?: boolean
      transport: string
      state: string
      reachable?: boolean
      downSince?: string
      repository?: string
      github?: string
      repoPath?: string
      branch?: string
      tag?: string
      sources?: readonly string[]
      running: number
      maxWorkers?: number
      version?: string
      memory?: { usedBytes: number; totalBytes: number }
      restartNeeded?: boolean
      image?: string
      error?: string
    }> = []

    for (const env of envs) {
      const boxName = typeof env.transport.box === 'string' ? env.transport.box : env.id
      covered.add(env.id)
      covered.add(boxName)
      const live = liveMap.get(env.id)
      const boxInfo = boxMap.get(boxName) ?? boxMap.get(env.id)
      const load = loadMap.get(env.id)
      const downSince = live?.downSince ?? this.boxes.down(env.id)
      const state = live?.state ?? (typeof boxInfo?.state === 'string' ? boxInfo.state : downSince ? 'unreachable' : 'configured')
      const reachable = live !== undefined
        ? live.reachable
        : state === 'running' || state === 'configured'
          ? !downSince
          : false
      const shortRepo = env.repo.name ?? env.repo.path.split('/').at(-1)?.replace(/\.git$/, '') ?? ''
      const repository = env.github?.repository ?? live?.github ?? live?.repository ?? (shortRepo || undefined)
      const isProt = Boolean(live?.protected || truebotSvc?.isProtected?.(env.id) || truebotSvc?.isProtected?.(boxName))
      const autostart = typeof boxInfo?.autostart === 'boolean' ? boxInfo.autostart : live?.autostart
      items.push({
        id: env.id,
        box: live?.box ?? boxName,
        registered: true,
        ...(isProt ? { protected: true } : {}),
        ...(typeof autostart === 'boolean' ? { autostart } : {}),
        transport: env.transport.kind,
        state,
        reachable,
        ...(downSince ? { downSince } : {}),
        ...(repository ? { repository } : {}),
        ...(env.github?.repository ? { github: env.github.repository } : {}),
        repoPath: env.repo.path,
        branch: env.repo.branch,
        tag: env.match.tag,
        sources: env.match.sources,
        running: live?.running ?? load?.running ?? 0,
        maxWorkers: env.maxWorkers,
        ...(live?.version ? { version: live.version } : {}),
        ...(live?.memory ? { memory: live.memory } : {}),
        ...(live?.restartNeeded ? { restartNeeded: true } : {}),
        ...(live?.error ? { error: live.error } : {}),
      })
    }

    for (const box of rawBoxes) {
      const name = typeof box?.name === 'string' ? box.name : ''
      if (!name || covered.has(name)) continue
      covered.add(name)
      const isProt = Boolean(truebotSvc?.isProtected?.(name))
      items.push({
        id: name,
        box: name,
        registered: false,
        ...(isProt ? { protected: true } : {}),
        ...(typeof box.autostart === 'boolean' ? { autostart: box.autostart } : {}),
        transport: 'truebot',
        state: typeof box.state === 'string' ? box.state : 'unknown',
        ...(typeof box.image === 'string' ? { image: box.image } : {}),
        running: 0,
      })
    }
    return items
  }
  private async vmsResource(): Promise<unknown> {
    const configured = this.setup.configured()
    const repositories = configured ? [...this.setup.deployment.repositories] : []
    const defaultRepository = configured && this.setup.deployment.repository ? this.setup.deployment.repository : undefined
    const items = await this.collectVmItems()
    return {
      repositories,
      ...(defaultRepository ? { default_repository: defaultRepository } : {}),
      max_workers: this.store.settings().executor.maxWorkers,
      items,
    }
  }
  private async runtimeOverview(): Promise<RuntimeOverviewSnapshot> {
    const configured = this.setup.configured()
    const repositories = configured ? [...this.setup.deployment.repositories] : []
    const defaultRepository = configured && this.setup.deployment.repository ? this.setup.deployment.repository : undefined
    const vmItems = await this.collectVmItems()
    const openTickets = this.store.tickets.open()
    let working = 0
    let review = 0
    let attention = 0
    for (const t of openTickets) {
      const st = cardState(t)
      if (st === 'working' || st === 'working/queued' || st === 'idle') working += 1
      else if (st === 'person/review') review += 1
      else if (st.startsWith('person/')) attention += 1
    }
    const recent = openTickets.slice(0, 8).map(t => {
      const st = cardState(t)
      const prRef = pullRefsOf(t, true).at(-1) ?? pullRefsOf(t).at(-1)
      const repoForPr = prRef?.repository ?? t.execution?.repository ?? defaultRepository
      const prUrl = prRef && repoForPr && repoForPr.includes('/')
        ? `https://github.com/${repoForPr}/pull/${prRef.number}`
        : undefined
      return {
        id: t.id,
        title: t.title,
        state: st,
        ...(prRef ? { prNumber: prRef.number } : {}),
        ...(prUrl ? { prUrl } : {}),
      }
    })
    return {
      repositories,
      ...(defaultRepository ? { defaultRepository } : {}),
      vms: vmItems.map(item => ({
        id: item.id,
        state: item.state,
        ...(item.reachable !== undefined ? { reachable: item.reachable } : {}),
        registered: item.registered,
        ...(item.protected ? { protected: true } : {}),
        ...(item.repository ? { repository: item.repository } : {}),
        ...(item.sources ? { sources: item.sources } : {}),
        running: item.running,
        ...(item.maxWorkers !== undefined ? { maxConcurrent: item.maxWorkers } : {}),
      })),
      tickets: {
        working,
        review,
        attention,
        totalOpen: openTickets.length,
        recent,
      },
    }
  }
  private async resolveManagedGithubToken(): Promise<string | undefined> {
    const settings = this.store.settings()
    const cli = settings.sources.github?.config.cli
    if (typeof cli === 'string' && cli.trim()) return undefined
    return (await this.credentials.resolve(githubTokenRefOf(settings)))?.trim() || undefined
  }

  private modelSettings(redactSecrets = true) {
    type ModelDocument = { provider?: string; model?: string; providers?: Record<string, Record<string, unknown>> }
    const settings = (typeof this.ctx.get === 'function' ? this.ctx.get('settings') : undefined) as {
      describe(options: { redactSecrets: boolean }): { ns: string; value?: ModelDocument }[]
    } | undefined
    return settings?.describe({ redactSecrets }) ?? []
  }

  private providerCatalog(): Record<string, { defaultBaseURL?: string; nativeAuthEnv?: readonly string[]; builtIn?: boolean }> {
    const llm = (typeof this.ctx.get === 'function' ? this.ctx.get('llm') : undefined) as {
      listConfigurableProviders?(): { provider: string; settingsNs: string; declared?: boolean; defaultBaseURL?: string; nativeAuth?: { env?: readonly string[] } }[]
    } | undefined
    const entries = llm?.listConfigurableProviders?.() ?? []
    const catalog: Record<string, { defaultBaseURL?: string; nativeAuthEnv?: readonly string[]; builtIn?: boolean }> = {}
    for (const item of entries) {
      if (item.settingsNs !== 'llm-pi-ai' || !item.provider) continue
      Object.defineProperty(catalog, item.provider, {
        enumerable: true,
        value: {
          ...(item.defaultBaseURL ? { defaultBaseURL: item.defaultBaseURL } : {}),
          ...(item.nativeAuth?.env?.length ? { nativeAuthEnv: item.nativeAuth.env } : {}),
          ...(item.declared === false ? { builtIn: true } : {}),
        },
      })
    }
    return catalog
  }

  private async resolveProviderSecret(providerId: string, provider: Record<string, unknown>): Promise<string | undefined> {
    const ref = typeof provider.apiKeyEnv === 'string' ? provider.apiKeyEnv.trim() : ''
    if (ref && CREDENTIAL_REF_PATTERN.test(ref)) {
      const key = (await this.credentials.resolve(ref))?.trim()
      if (key) return key
    }
    const credentials = (typeof this.ctx.get === 'function' ? this.ctx.get('credentials' as never) : undefined) as {
      readRecord?(key: string): Promise<{ kind: string; key?: unknown } | undefined>
    } | undefined
    const record = await credentials?.readRecord?.(`llm-pi-ai/${providerId}`).catch(() => undefined)
    if (record?.kind === 'api-key' && typeof record.key === 'string' && record.key.trim()) return record.key.trim()
    const nativeEnv = Object.hasOwn(this.providerCatalog(), providerId) ? this.providerCatalog()[providerId]?.nativeAuthEnv ?? [] : []
    for (const envRef of nativeEnv) {
      if (!CREDENTIAL_REF_PATTERN.test(envRef)) continue
      const key = (await this.credentials.resolve(envRef))?.trim()
      if (key) return key
    }
    const inline = this.modelSettings(false).find(item => item.ns === 'llm-pi-ai')?.value?.providers?.[providerId]?.apiKey
    return typeof inline === 'string' ? inline.trim() || undefined : undefined
  }

  private scheduleVmConfigSync(reason: string, options?: { vmIds: readonly string[] }): void {
    if (this.closing() || this.lifetime.aborted || !this.machine.vmHost) return
    const host = this.vmHostOf()
    try { if (!host?.configured()) return } catch {
      this.ctx.logger.warn('VM configuration sync skipped: invalid VM host configuration')
      return
    }
    const previous = this.vmConfigPending
    const vmIds = previous
      ? previous.vmIds && options?.vmIds && [...new Set([...previous.vmIds, ...options.vmIds])]
      : options?.vmIds
    this.vmConfigPending = { reason, vmIds }
    clearTimeout(this.vmConfigTimer)
    this.vmConfigTimer = setTimeout(() => {
      const pending = this.vmConfigPending
      this.vmConfigTimer = undefined
      this.vmConfigPending = undefined
      if (!this.closing() && !this.lifetime.aborted) void host.syncRuntimeConfig(pending).catch(() => {
        if (!this.lifetime.aborted) this.ctx.logger.warn('VM configuration sync failed')
      })
    }, 400)
    this.vmConfigTimer.unref?.()
  }

  private vmHostInstance?: VmHost
  /** The VMs page (stage 4): built once, for a hub; its settings file is read at each use. */
  private vmHostOf(): VmHost | undefined {
    const { store, settings, ctx, machine } = this
    this.vmHostInstance ??= createVmHost({
      lifetime: this.lifetime,
      executorModel: () => store.settings().executor.model,
      resolveProviderSecret: (id, provider) => this.resolveProviderSecret(id, provider),
      reloadMinimalWhenIdle: (id, restart) => this.boxes.reloadWhenIdle(id, restart),
      config: () => machine.vmHost ? VmHostSchema.parse(JSON.parse(readFileSync(machine.vmHost, 'utf8'))) : undefined,
      environments: () => store.settings().executor.environments ?? [],
      saveEnvironments: async update => {
        const executor = store.settings().executor
        const before = executor.environments ?? []
        const after = update([...before])
        if (JSON.stringify(before.filter(env => !env.ephemeral)) === JSON.stringify(after.filter(env => !env.ephemeral))) {
          store.saveEphemeralEnvironments(after)
          this.effects.kick()
          return
        }
        await settings.save('executor', { ...executor, environments: after }, store.blockRevision('executor'), 'panel')
      },
      // dsh-truebot's service when that plugin is installed (read on each use: it may come after this one).
      truebot: () => (typeof ctx.get === 'function' ? ctx.get('truebot') : undefined) as never,
      status: env => this.boxes.status(env),
      down: id => this.boxes.down(id), follow: env => this.boxes.follow(env), forget: id => this.boxes.forget(id), sync: env => this.remote.syncFromGithub(env), load: () => this.executor.environmentLoad(true),
      syncEphemeral: async env => {
        const ticket = env.ephemeral && store.tickets.get(env.ephemeral.ticketId)
        if (!ticket || ticket.deleted || ticket.ended?.by === 'human' || ticket.speculative?.state === 'discarded') return
        if (ticket?.execution?.environment === env.id && ticket.execution.base) await this.remote.fetchResult(ticket, AbortSignal.timeout(30_000), { committedOnly: true })
      },
      blockers: id => vmBlockers(store.tickets.list(), id),
      providers: () => {
        const described = this.modelSettings()
        const chosen = described.find(item => item.ns === 'agent-default-model')?.value
        const catalog = this.providerCatalog()
        const configured = { ...(described.find(item => item.ns === 'llm-pi-ai')?.value?.providers ?? {}) }
        const llm = (typeof ctx.get === 'function' ? ctx.get('llm') : undefined) as { listProviders?(): { id: string }[] } | undefined
        for (const active of llm?.listProviders?.() ?? []) {
          if (Object.hasOwn(catalog, active.id) && !Object.hasOwn(configured, active.id)) {
            Object.defineProperty(configured, active.id, { enumerable: true, value: {} })
          }
        }
        return {
          providers: configured,
          ...(Object.keys(catalog).length ? { catalog } : {}),
          ...chosen?.provider && chosen.model ? { default: { provider: chosen.provider, model: chosen.model } } : {},
        }
      },
      githubCli: () => {
        if (this.setup.configured() && this.setup.deployment.github.cli) return this.setup.deployment.github.cli
        const managed = join(machine.stateDir, 'secrets', 'gh-token-cli')
        return existsSync(managed) ? managed : undefined
      },
      resolveGithubToken: () => this.resolveManagedGithubToken(),
      log: line => { ctx.logger.info('dsh-superagent: %s', line) },
    })
    return this.vmHostInstance
  }
  private templateSessionsInstance?: TemplateSessions
  private templateSessionsOf(): TemplateSessions | undefined {
    const vmHost = this.vmHostOf()
    if (!vmHost) return undefined
    const { ctx, store, machine } = this
    if (!this.templateSessionsInstance) {
      this.templateSessionsInstance = new TemplateSessions({
        context: ctx,
        store,
        stateDir: join(machine.stateDir, 'template-workspaces'),
        lifetime: this.lifetime,
        adminTruebot: (method, path, body, timeoutMs) => vmHost.adminTruebot(method, path, body, timeoutMs),
        configured: () => vmHost.configured(),
        preferredModel: () => store.settings().executor.model ?? store.settings().eval.model ?? undefined,
        resolveGithubToken: () => this.resolveManagedGithubToken(),
        log: line => { ctx.logger.info('dsh-superagent: %s', line) },
      })
      this.templateSessionsInstance.install()
    }
    return this.templateSessionsInstance
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, setup, passes, credentials, commands, agents, memory } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, setup, credentials, commands,
      agents, memory, distiller: this.distiller,
      githubWebhook: this.githubWebhook,
      ownerNotify: this.ownerNotify,
      get vmHost() { return runtime.vmHostOf() },
      get templateSessions() { return runtime.templateSessionsOf() },
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      get local() { return runtime.context({ kind: 'local', health: ['local'] }) }, links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      configured: () => setup.configured(),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog(),
      followUp: (ticketId: string, text: string, actor: string) => this.followUp(ticketId, text, actor) }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    clearInterval(this.reflectionTimer)
    try {
      this.templateSessionsInstance?.stop()
      const webhook = this.githubWebhook.stop()
      this.assessor.stop()
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, webhook, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}

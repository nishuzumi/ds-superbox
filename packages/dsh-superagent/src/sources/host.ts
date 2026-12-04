/** Host and context interfaces connecting Source plugins to the application; also imported by the web panel, so it must not import Node-only modules. */
import type { ChannelRef, ReceiveResult, OutboundMessage, Thread, ThreadFact, ThreadRef, Ticket, Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import type { Deployment } from '../deployment.ts'
import type { SourceRegistry } from './registry.ts'
import type { SetupProblem } from '../setup.ts'
import { family, type Family, type Key } from '../kv.ts'
import { fill } from '../infra/text.ts'

/** Fixed English health templates (`{name}` placeholders); the panel localizes each `code` in the interface language. */
export const HEALTH_TEXT = {
  setupPending: 'Waiting for the deployment check',
  sourceOff: 'Off',
  githubCliUnset: 'The Source is on, and its GitHub token is not set',
  githubRepoUnset: 'Enabled; no watched repository configured yet',
  feishuCliUnset: 'The Source is on, and its bot lark-cli is not set',
  feishuBotMissing: 'Waiting for the Feishu bot',
  telegramTokenUnset: 'The Source is on, and its Telegram bot token is not set',
  xPollingActive: 'X polling active',
  pollFailures: '{count} consecutive failed polls; last: {error}',
} as const
export type HealthCode = keyof typeof HEALTH_TEXT
export type Health = { state: 'starting' | 'ready' | 'paused' | 'error'; detail: string; at?: string; code?: HealthCode; values?: Record<string, string> }
export function health(state: Health['state'], code: HealthCode, values: Record<string, string> = {}): Health {
  return { state, detail: fill(HEALTH_TEXT[code], values), code, ...Object.keys(values).length ? { values } : {} }
}

export interface SourcePollStream {
  stream: 'mentions' | 'queries'
  provider?: 'cookie' | 'newsliquid'
  label: string
  ok: boolean
  fetched: number
  error?: string
}
export interface SourcePollRun {
  id: string
  at: string
  durationMs: number
  provider?: 'cookie' | 'newsliquid'
  status: 'ok' | 'partial' | 'error'
  fetched: number
  accepted: number
  excluded: { seen: number; self: number; blocked: number; filtered: number }
  streams: SourcePollStream[]
  error?: string
}
export const sourcePollRunsKey = family<SourcePollRun[]>('source-poll-runs:')

export type SourceRequestCapability = 'mentions' | 'search' | 'thread' | 'reply' | 'identity'
export interface SourceRequestOutcome {
  fetched?: number
  accepted?: number
  excluded?: { seen: number; self: number; blocked: number; filtered: number }
  sentUrl?: string
}
export interface SourceRequestLog {
  id: string
  at: string
  capability: SourceRequestCapability
  provider: 'cookie' | 'newsliquid'
  ok: boolean
  transport: 'http' | 'cli'
  method: string
  target: string
  argSummary?: string
  statusCode?: number
  exitCode?: number
  durationMs: number
  outcome?: SourceRequestOutcome
  request: Record<string, unknown>
  response?: unknown
  error?: string
}
export const sourceRequestLogsKey = family<SourceRequestLog[]>('source-request-logs:')

export interface SourceHost {
  readonly sources: SourceRegistry
  /** The main Session's id once the runtime has opened its store; a plugin granting access to the main Session reads it here. */
  readonly masterId?: string
  /** Returns the context for one Source kind; its `report` writes only the health entries declared by the kind. */
  context(kind: { kind: string; health: readonly string[] }): SourceContext
}
/** Display label, URL, and facts (`null` removes a fact) that a Source publishes on a Thread. */
export interface ThreadDescription { label?: string; url?: string; facts?: Record<string, ThreadFact | null> }
export interface RuntimeOverviewVm {
  id: string
  label?: string
  state: string
  reachable?: boolean
  registered?: boolean
  protected?: boolean
  repository?: string
  sources?: readonly string[]
  running: number
  maxConcurrent?: number
}
export interface RuntimeOverviewTicket {
  id: string
  title: string
  state: string
  prNumber?: number
  prUrl?: string
}
export interface RuntimeOverviewSnapshot {
  repositories: string[]
  defaultRepository?: string
  vms: RuntimeOverviewVm[]
  tickets: {
    working: number
    review: number
    attention: number
    totalOpen: number
    recent: RuntimeOverviewTicket[]
  }
}
/** Application capabilities exposed to a Source kind for reading state, ingesting triggers, managing threads/tickets, and reporting health. */
export interface SourceContext {
  readonly deployment: Deployment
  readonly commands: Commands
  readonly ready: Promise<void>
  /** True once setup resolved the repository and accounts; Sources poll only then. */
  configured(): boolean
  /** Setup problem keeping this Source's account from running; only the Feishu bot check reports one. */
  readonly problem?: SetupProblem | undefined
  /** Returns a Source's configuration while enabled, or undefined while disabled or uninstalled. */
  config<C extends Record<string, unknown>>(kind: string): C | undefined
  /** Ingests a trigger into the Engine and schedules the next evaluation pass; callers should await completion before advancing read cursors. */
  receive(trigger: Trigger): ReceiveResult | Promise<ReceiveResult>
  atomic<T>(work: () => T): T
  /** Source-scoped KV records (such as read cursors); setting `undefined` removes an entry. */
  state: { get<V>(key: Key<V>): V | undefined; set<V>(key: Key<V>, value: V | undefined): void; keys<V>(family: Family<V, never>): Key<V>[] }
  threads: {
    get(key: string): Thread | undefined
    subscribed(source: string): Thread[]
    describe(key: string, description: ThreadDescription): void
    /** Sets or removes (`undefined`) keys in a Thread's `meta` after rereading it; a missing Thread is left alone. */
    patch(key: string, meta: Record<string, unknown>): void
  }
  tickets: {
    get(id: string): Ticket | undefined
    /** All recorded tickets, including ended ones, when the host provides listing. */
    list?(): Ticket[]
    /** Open tickets, newest first. */
    open(): Ticket[]
    /** Binds an open ticket to follow a Source Thread (`own` when opened by the ticket) so the Thread's close, not a ready report, ends the ticket. */
    bindThread(id: string, thread: ThreadRef, own: boolean): void
    /** Reports that a followed Thread closed at `at`; each open ticket following it ends once no `own` Thread remains open and no resumed work is still running. */
    threadClosed(thread: ThreadRef, outcome: 'merged' | 'closed', at: string): void
  }
  triggers: { get(id: string): Trigger | undefined; /** The newest Trigger on a Thread. */ latest(thread: string): Trigger | undefined }
  notify(message: OutboundMessage): void
  /** Reports the state of one of this kind's declared health entries; throws for undeclared entry names. */
  report(entry: string, health: Health): void
  /** Resolves a named secret reference from the host's credential store (`@deepseek-ai/dsh-credentials`), or undefined when unset. */
  resolveCredential?(ref: string): Promise<string | undefined>
  /** Subscribes to immediate wakeup notifications when credentials or source settings change. */
  onWake?(listener: () => void): () => void
  /** GitHub-only wakeups queue a fresh poll without interrupting the current one; `covered()` slows fallback polling only once every watched repo has delivery coverage. */
  githubWebhook?: { covered(): boolean; subscribe(listener: () => void): () => void }
  /** Checks whether `actor` is an explicitly allowed sender in Policy for its Source. */
  isAllowedSender?(actor: Trigger['actor']): boolean
  /** Checks whether `triggerId` / `threadKey` still has active evaluation, main-Session turn, worker delivery, or pending outbox replies. */
  isTriggerPending?(triggerId: string, threadKey: string): boolean
  /** Builds a live read-only overview of repositories, VM containers/environments, and open tickets for fast gateway commands. */
  runtimeOverview?(): Promise<RuntimeOverviewSnapshot>
}
export const sourceContext = (host: SourceHost, kind: { kind: string; health: readonly string[] }): SourceContext => host.context(kind)

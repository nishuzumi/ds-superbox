/** Storage and Trigger construction of the Local Source, shared by the Source plugin and the management HTTP routes. */
import { key, type TicketSpeculative, type Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { SourceContext } from './host.ts'
import type { WatchdogTicketView } from '../app/watchdog.ts'
import type { TicketVmEphemeralView } from '../app/views/records.ts'

export const SOURCE = 'local'
/** Largest task or follow-up text, in characters. */
export const LOCAL_TEXT_MAX = 20000
export type LocalState = SourceContext['state']

/** One task conversation; the Thread of the same ID (`local:<id>`) carries the Engine's view of it. */
export interface LocalThread {
  id: string
  title: string
  at: string
  updatedAt: string
  repository?: string
  environment?: string
}
/** One message of a task conversation: the operator's (`user`) or what the agent sent back (`agent`). */
export interface LocalEntry {
  id: string; role: 'user' | 'agent'; kind: 'task' | 'message' | 'acknowledgement' | 'reply' | 'notice'; text: string; at: string
}
export type LocalKanbanColumn = 'queued' | 'working' | 'confirm' | 'done'
export type LocalStageKind = 'evaluating' | 'queued' | 'working' | 'idle' | 'review' | 'answer' | 'blocked' | 'done' | 'replied' | 'ended'
export interface LocalPullSummary { number: number; url: string; state: string }

export interface LocalThreadSummary extends LocalThread {
  count: number
  last?: { role: LocalEntry['role']; kind: LocalEntry['kind']; text: string; at: string }
  column: LocalKanbanColumn
  stageKind: LocalStageKind
  vm?: string
  repository?: string
  pull?: LocalPullSummary
  ticketId?: string
}

export interface TicketTeamRoleSummary {
  agentId: string
  roleId?: string
  name: string
  kind: 'worker' | 'role'
  write: boolean
  task?: string
  spawned: boolean
  auditPassed?: boolean | null
  auditProblems?: string[]
}

export interface TicketDistilledSummary {
  journalId: string
  agentId: string
  agentName: string
  action: 'add' | 'revise'
  text: string
  reason: string
  at: string
  undone: boolean
}

export interface TicketTeamActivitySummary {
  workerAgentId: string
  workerName: string
  roles: TicketTeamRoleSummary[]
  auditsCount: number
  latestAuditPassed: boolean | null
  distilled: TicketDistilledSummary[]
}

export interface LocalTicketDetail {
  id: string
  ended: string | null
  column: LocalKanbanColumn
  stageKind: LocalStageKind
  summary: string
  question?: string
  vm?: string
  vmEphemeral?: TicketVmEphemeralView
  repository?: string
  pull?: LocalPullSummary
  sessionId?: string
  canAccept: boolean
  canPromote: boolean
  canDiscard: boolean
  speculative?: TicketSpeculative
  teamActivity?: TicketTeamActivitySummary
  watchdog?: WatchdogTicketView
}

export interface LocalThreadPage {
  thread: LocalThread
  entries: LocalEntry[]
  tickets: { id: string; ended: string | null }[]
  column: LocalKanbanColumn
  stageKind: LocalStageKind
  latestTicket?: LocalTicketDetail
}

const titleOf = (text: string): string => {
  const line = text.trim().split('\n', 1)[0] ?? ''
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}
export const hasThread = (state: LocalState, id: string): boolean => state.get(KV.local.thread(id)) !== undefined
export const entriesOf = (state: LocalState, id: string): LocalEntry[] => state.get(KV.local.entries(id)) ?? []
export const threadOf = (state: LocalState, id: string): LocalThread | undefined => state.get(KV.local.thread(id))

/** Creates the conversation `id` titled after the first line of `title` or `text`. */
export function openThread(
  state: LocalState,
  id: string,
  text: string,
  title: string | undefined,
  at: string,
  target?: { repository?: string; environment?: string },
): LocalThread {
  const repo = target?.repository?.trim()
  const env = target?.environment?.trim()
  const thread: LocalThread = {
    id,
    title: titleOf(title?.trim() || text),
    at,
    updatedAt: at,
    ...(repo ? { repository: repo } : {}),
    ...(env ? { environment: env } : {}),
  }
  state.set(KV.local.thread(id), thread)
  return thread
}
/** Appends `entry` to the conversation, ignoring an entry whose ID is already there so a retried delivery stores nothing twice. */
export function appendEntry(state: LocalState, id: string, entry: LocalEntry): void {
  const entries = entriesOf(state, id)
  if (entries.some(item => item.id === entry.id)) return
  state.set(KV.local.entries(id), [...entries, entry])
  const thread = threadOf(state, id)
  if (thread) state.set(KV.local.thread(id), { ...thread, updatedAt: entry.at })
}
/** Every conversation, most recently active first. */
export function summaries(state: LocalState): LocalThreadSummary[] {
  const threads = state.keys(KV.local.thread).flatMap(name => { const thread = state.get(name); return thread ? [thread] : [] })
  return threads.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(thread => {
    const entries = entriesOf(state, thread.id), last = entries.at(-1)
    return { ...thread, count: entries.length, ...last ? { last: { role: last.role, kind: last.kind, text: last.text.slice(0, 200), at: last.at } } : {},
      column: 'queued', stageKind: 'evaluating'
    }
  })
}

/** The Trigger of an operator's message; the operator is the human who addresses the agent directly, so a Policy that lists them makes it an explicit request. */
export function localTrigger(
  thread: string,
  entry: LocalEntry,
  operator: string,
  target?: { repository?: string; environment?: string },
): Trigger {
  const repo = target?.repository?.trim()
  const env = target?.environment?.trim()
  return { id: key('local-message', thread, entry.id), source: SOURCE, threads: [{ source: SOURCE, id: thread }],
    actor: { source: SOURCE, id: operator }, human: true, addressed: 'direct', at: entry.at, text: entry.text,
    channel: { source: SOURCE, thread: `${SOURCE}:${thread}`, address: { thread } },
    meta: {
      kind: entry.kind,
      thread,
      messageId: entry.id,
      ...(repo ? { repository: repo } : {}),
      ...(env ? { environment: env } : {}),
    } }
}

/**
 * A ticket's execution environment variables in its worker's shell (11-17), through DSH's own managed shell environment
 * (`ctx.shellEnv` of @deepseek-ai/dsh-shell-env): every bash or pwsh call a worker makes gets them as `DSH_SUPERAGENT_*`.
 * Before, they reached only the prepare command and the prompt's text, so a worker in a VM read `$DSH_SUPERAGENT_…` as empty.
 *
 * - On this host (a local worker) the main plugin resolves them from the ticket itself (src/index.ts).
 * - In a VM the hub writes them, when it prepares a ticket's directory `<root>/<name>`, to `<root>/.superagent/env/<name>.json`
 *   (src/executor/environments.ts), outside the directory the worker may write. A Session whose working directory is a
 *   ticket's reads that file: a full DSH VM's own dsh-superagent does so, and a minimal VM's acp profile loads this module alone
 *   as the plugin `dsh-superagent/vm-env` (src/app/vm-host.ts), as it runs no dsh-superagent.
 *
 * The same plugin also sends its Sessions' step events on the ACP stream (EVENT_NOTIFICATION below), for the hub's mirror
 * of each Session, as they are committed.
 *
 * This module imports only Node's own modules: a minimal VM loads it from the release without its dependencies.
 */
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { AssistantStreamRecord } from '@deepseek-ai/dsh-llm'

/** Every variable a ticket may carry (EXECUTOR_VARIABLES and the Sources' environment variables); tests keep the two in step. */
export const TICKET_VARIABLE_KEYS = [
  'DSH_SUPERAGENT_DIR', 'DSH_SUPERAGENT_NAME', 'DSH_SUPERAGENT_TICKET', 'DSH_SUPERAGENT_REPOSITORY', 'DSH_SUPERAGENT_BLOCKED_COMMANDS',
  'DSH_SUPERAGENT_SPECULATIVE',
  'DSH_SUPERAGENT_GITHUB_REPOSITORY', 'DSH_SUPERAGENT_GITHUB_ACCOUNT', 'DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL', 'DSH_SUPERAGENT_GITHUB_NUMBER',
  'DSH_SUPERAGENT_GITHUB_PR_HEAD', 'DSH_SUPERAGENT_FEISHU_BOT', 'DSH_SUPERAGENT_FEISHU_CHAT', 'DSH_SUPERAGENT_LOCAL_THREAD',
] as const
const KEYS = new Set<string>(TICKET_VARIABLE_KEYS)
const NAME = /^[\w.-]{1,120}$/

/** Guard for the managed Git, GitHub and Feishu command entry points. */
export function speculativeShellGuard(command: 'git' | 'gh' | 'lark-cli'): string {
  const refuse = "echo 'External writes are disabled during speculative execution.' >&2\nexit 1"
  const guard = command === 'git' ? `skip=0\nfor arg do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$arg" in
    -C|-c|--git-dir|--work-tree|--namespace|--config-env) skip=1;;
    -*) ;;
    status|diff|commit|log|show|add|rm|mv|branch|switch|checkout|restore|reset|stash|worktree|config|rev-parse|rev-list|cat-file|show-ref|for-each-ref|blame|grep|init|fetch|clone|ls-remote|merge-base|symbolic-ref) break;;
    *) ${refuse};;
  esac
done`
    : command === 'gh' ? `case "$1:$2" in pr:view|pr:list|pr:diff|pr:checks|issue:view|issue:list|repo:view|run:view|run:list) ;; *) ${refuse};; esac`
      : refuse
  return `if [ "$DSH_SUPERAGENT_SPECULATIVE" = 1 ]; then\n${guard}\nfi`
}

/** Where the hub keeps the variables of the ticket directory `directory` (`<root>/<name>`): `<root>/.superagent/env/<name>.json`. */
export const ticketEnvFile = (directory: string): string => join(dirname(directory), '.superagent', 'env', `${basename(directory)}.json`)

/** Only declared keys with string values, so DSH's registry never refuses a call over them. */
export function declaredOnly(values: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).filter(([key, value]) => KEYS.has(key) && typeof value === 'string')) as Record<string, string>
}

/** The variables the hub wrote for the ticket directory `cwd`: a regular file only (never a link), at most 64 KiB; none otherwise. */
export function readTicketEnv(cwd: string | undefined): Record<string, string> {
  if (!cwd || !NAME.test(basename(cwd))) return {}
  const file = ticketEnvFile(cwd)
  try {
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size > 65_536) return {}
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? declaredOnly(parsed as Record<string, unknown>) : {}
  } catch { return {} }
}

/** The calling Session's id and working directory, from a shell tool execution. */
export interface ShellCall { agent?: { id?: unknown; session?: { header?: { cwd?: string } } } }
interface ShellEnv { register(contributor: { name: string; variables: Record<string, { description: string }>; resolve(execution: ShellCall): Record<string, string> }): () => void }

/** Registers the ticket variables with DSH's shell environment; `resolve` gives one call's values (declared keys only). */
export function registerTicketShellEnv(shellEnv: ShellEnv, resolve: (call: ShellCall) => Record<string, string>): () => void {
  return shellEnv.register({
    name: 'dsh-superagent-ticket',
    variables: Object.fromEntries(TICKET_VARIABLE_KEYS.map(key => [key, { description: 'A dsh-superagent ticket variable; the worker instructions\' Execution environment section describes it.' }])),
    resolve: call => { try { return declaredOnly(resolve(call)) } catch { return {} } },
  })
}

/**
 * The ACP extension notification (a method that starts with `_`, which ACP keeps for extensions) a minimal VM's dsh writes
 * for each step event its Sessions commit: `{ sessionId, type, data }`, where `type` is one of MIRRORED_EVENTS and `data`
 * the part of DSH's event the hub's mirror writes again (src/executor/vm-mirror.ts). It is written when DSH commits the
 * event, in their order, so the mirror writes each as it happens: DSH's Session statistics (model and tool time) and usage
 * read the events' own times and the step's usage, which dsh-acp's updates do not carry (11-17, 11-18).
 */
export const EVENT_NOTIFICATION = '_dsh_superagent/event'
export const MIRRORED_EVENTS = ['step/start', 'assistant/message', 'assistant/attempt', 'tool/call', 'tool/result', 'step/end', 'request/context', 'compaction/start'] as const
export type MirroredEvent = { type: typeof MIRRORED_EVENTS[number]; data: Record<string, unknown> }
/** The most characters of one text a notification carries (a tool's output, a message's text). */
export const TEXT_CAP = 200_000
const cap = (value: unknown): string => String(value ?? '').slice(0, TEXT_CAP)
const args = (value: unknown): string => cap(typeof value === 'string' ? value : JSON.stringify(value ?? {}))
/** What the mirror needs of one DSH event: text, reasoning and tool calls of a message with its usage; a call; a result's text. */
export function mirroredEvent(event: { type?: unknown; data?: any }): MirroredEvent | undefined {
  const data = event?.data
  switch (event?.type) {
    case 'step/start': case 'step/end': return { type: event.type, data: {} }
    case 'compaction/start': return { type: event.type, data: {} }
    case 'request/context': return { type: event.type, data: { provider: data?.provider, model: data?.model, contextWindow: data?.contextWindow } }
    case 'assistant/attempt': {
      const record = (data?.stream as readonly AssistantStreamRecord[] | undefined)
        ?.findLast(item => item.type === 'chunk' && item.chunk.type === 'usage')
      return record?.type === 'chunk' && record.chunk.type === 'usage' ? { type: event.type, data: { usage: record.chunk.usage } } : undefined
    }
    case 'assistant/message': {
      const content = ((data?.message?.content ?? []) as any[]).flatMap((block): object[] =>
        block?.type === 'reasoning' || block?.type === 'text' ? [{ type: block.type, text: cap(block.text) }]
          : block?.type === 'tool-call' ? [{ type: 'tool-call', id: String(block.id ?? ''), name: String(block.name ?? 'tool'), arguments: args(block.arguments) }] : [])
      const source = data?.message?.source
      return { type: 'assistant/message', data: { content, ...data?.usage ? { usage: data.usage } : {},
        ...source?.kind === 'model' ? { provider: source.provider, model: source.model } : {} } }
    }
    case 'tool/call': return { type: 'tool/call', data: { callId: String(data?.callId ?? ''), name: String(data?.name ?? 'tool'), arguments: args(data?.arguments) } }
    case 'tool/result': {
      const message = data?.message
      const text = ((message?.content ?? []) as any[]).filter(block => block?.type === 'text').map(block => String(block.text ?? '')).join('\n')
      return { type: 'tool/result', data: { callId: String(message?.toolCallId ?? message?.source?.callId ?? ''), text: cap(text), isError: message?.isError === true } }
    }
    default: return undefined
  }
}
type SessionEventListener = (session: { id?: unknown; header?: { id?: unknown } }, event: { type?: unknown; data?: any }) => void
/** Writes EVENT_NOTIFICATION for every mirrored event a Session commits, as one JSON line, synchronously and in order. */
export function reportEvents(on: (name: 'session/event', listener: SessionEventListener) => unknown, write: (line: string) => unknown): void {
  on('session/event', (session, event) => {
    try {
      const mirrored = mirroredEvent(event)
      const sessionId = String(session?.id ?? session?.header?.id ?? '')
      if (!mirrored || !sessionId) return
      write(`${JSON.stringify({ jsonrpc: '2.0', method: EVENT_NOTIFICATION, params: { sessionId, ...mirrored } })}\n`)
    } catch { /* never in a Session's way */ }
  })
}

// ── the plugin `dsh-superagent/vm-env`, for a minimal VM's acp profile ────────────────────────────────────────────────────
export const name = 'dsh-superagent-vm-env'
export const inject = ['shellEnv', 'agents']
type SteerContext = {
  shellEnv: ShellEnv
  on: {
    (name: 'session/event', listener: SessionEventListener): unknown
    (name: 'agent/created' | 'agent/disposed', listener: (event: { agent: PolicyAgent }) => void): unknown
    (name: 'dispose', listener: () => void): unknown
  }
  get?(name: 'agents'): SteerAgents | undefined
  agents?: SteerAgents
}
type SteerMessage = { id: string; role: 'user'; content: readonly Readonly<{ type: 'text'; text: string }>[]; source: Readonly<{ kind: 'dsh-superagent'; form: 'relay' }> }
type LoggedMessage = { id?: string; data?: { id?: string; message?: { id?: string } } }
type PolicyAgent = { id: string; session?: { header?: { parentSession?: string } }; ctx: { tools: { guard(guard: (execution: { name: string }) => string | undefined): () => void } } }
type SteerAgents = { get?(id: string): {
  ctx?: PolicyAgent['ctx']
  status: string
  steer?(message: Readonly<SteerMessage>): void
  inbox?: { nextStep?: Iterable<LoggedMessage>; nextTurn?: Iterable<LoggedMessage> }
  session?: { events?(): Iterable<LoggedMessage>; snapshotEvents?(): Iterable<LoggedMessage> }
} | undefined }

function listenForSteer(ctx: SteerContext): void {
  if (!process.send || (!ctx.get && !ctx.agents)) return
  const delivered = new Set<string>()
  const onMessage = (message: unknown) => {
    if (!message || typeof message !== 'object') return
    const { type, id, sessionId, requestId, text } = message as Record<string, unknown>
    if (type !== 'dsh-superagent:steer' || typeof id !== 'string' || typeof sessionId !== 'string' || typeof requestId !== 'string' || typeof text !== 'string') return
    const answer = (result: object) => {
      if (process.connected) process.send?.({ type: 'dsh-superagent:steer-result', id, ...result }, () => {})
    }
    try {
      const agent = (typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents)?.get?.(sessionId)
      if (!agent) { answer({ delivered: false, reason: 'not-loaded' }); return }
      const messageId = `dsh-superagent:${requestId}`
      const key = JSON.stringify([sessionId, messageId])
      const hasMessage = (items: Iterable<LoggedMessage> = []) => {
        for (const item of items) if (item?.id === messageId || item?.data?.id === messageId || item?.data?.message?.id === messageId) return true
        return false
      }
      if (delivered.has(key) || hasMessage(agent.inbox?.nextStep) || hasMessage(agent.inbox?.nextTurn)
        || hasMessage(agent.session?.snapshotEvents?.() ?? agent.session?.events?.())) {
        answer({ delivered: true, duplicate: true }); return
      }
      const { phase } = agent as { phase?: { abort?: { signal?: { aborted?: boolean } } } }
      if (agent.status !== 'running' || phase?.abort?.signal?.aborted || typeof agent.steer !== 'function') {
        answer({ delivered: false, reason: 'idle' }); return
      }
      agent.steer(Object.freeze({ id: messageId, role: 'user', content: Object.freeze([Object.freeze({ type: 'text', text })]),
        source: Object.freeze({ kind: 'dsh-superagent', form: 'relay' }) }))
      delivered.add(key)
      if (delivered.size > 512) delivered.delete(delivered.values().next().value!)
      answer({ delivered: true })
    } catch (error) { answer({ delivered: false, reason: String(error) }) }
  }
  process.on('message', onMessage)
  ctx.on('dispose', () => { process.off('message', onMessage) })
}

export function listenForPolicy(ctx: SteerContext): void {
  if (!process.send || (!ctx.get && !ctx.agents)) return
  const rules = new Map<string, { deny: Set<string>; reason?: string; dispose?: () => void }>()
  const attach = (sessionId: string, tools: PolicyAgent['ctx']['tools']) => {
    const rule = rules.get(sessionId)
    if (!rule || rule.dispose) return
    rule.dispose = tools.guard(({ name }) => rule.deny.has(name) ? rule.reason ?? `Tool ${name} is disabled for this session.` : undefined)
  }
  const onMessage = (message: unknown) => {
    if (!message || typeof message !== 'object') return
    const { type, id, sessionId, deny, reason } = message as Record<string, unknown>
    if (type !== 'dsh-superagent:policy' || typeof id !== 'string' || typeof sessionId !== 'string'
      || !Array.isArray(deny) || !deny.every(name => typeof name === 'string') || (reason !== undefined && typeof reason !== 'string')) return
    const answer = (applied: boolean, reason?: string) => {
      if (process.connected) process.send?.({ type: 'dsh-superagent:policy-result', id, applied, reason }, () => {})
    }
    const rule = rules.get(sessionId) ?? { deny: new Set<string>() }
    rule.deny = new Set<string>(deny)
    rule.reason = reason
    rules.set(sessionId, rule)
    try {
      const agent = (ctx.get?.('agents') ?? ctx.agents)?.get?.(sessionId)
      if (agent) {
        const tools = agent.ctx?.tools
        if (!tools) throw new Error('The loaded agent does not expose tool guards')
        attach(sessionId, tools)
      }
      answer(true)
    } catch (error) { answer(false, String(error)) }
  }
  ctx.on('agent/created', ({ agent }) => {
    const parentId = agent.session?.header?.parentSession
    const parent = parentId && rules.get(parentId)
    if (parent) {
      const own = rules.get(agent.id) ?? { deny: new Set<string>() }
      own.deny = new Set([...parent.deny, ...own.deny])
      own.reason ??= parent.reason
      rules.set(agent.id, own)
    }
    attach(agent.id, agent.ctx.tools)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    rules.get(agent.id)?.dispose?.()
    rules.delete(agent.id)
  })
  process.on('message', onMessage)
  ctx.on('dispose', () => {
    process.off('message', onMessage)
    for (const rule of rules.values()) rule.dispose?.()
    rules.clear()
  })
}

/**
 * DSH disposes the registration and the listener with this plugin. Its ACP stream is this process's stdout (dsh-acp writes
 * one JSON line per message there, as this does), and the plugin is loaded only by a minimal VM's acp profile.
 */
export function apply(ctx: SteerContext): void {
  listenForSteer(ctx)
  listenForPolicy(ctx)
  registerTicketShellEnv(ctx.shellEnv, call => readTicketEnv(call.agent?.session?.header?.cwd))
  const path = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'
  const shims = mkdtempSync(join(tmpdir(), 'dsh-worker-bin-'))
  const quotedPath = `'${path.replaceAll("'", "'\\''")}'`
  for (const command of ['git', 'gh', 'lark-cli'] as const) {
    writeFileSync(join(shims, command), `#!/bin/sh\n${speculativeShellGuard(command)}\nPATH=${quotedPath}\nexport PATH\nexec ${command} "$@"\n`, { mode: 0o700 })
  }
  process.env.PATH = `${shims}:${path}`
  process.once('exit', () => rmSync(shims, { recursive: true, force: true }))
  reportEvents((event, listener) => ctx.on(event, listener), line => process.stdout.write(line))
}

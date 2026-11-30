import { createHash } from 'node:crypto'
import { normalize } from 'node:path'
import type { TicketSpeculative } from '../core/model.ts'

export type WatchdogMode = 'off' | 'observe' | 'auto'
export type WatchdogSignal = 'stalled' | 'tool_error_streak' | 'repeat_loop' | 'step_limit' | 'progress_check'
export type WatchdogAction = 'observed' | 'on_track' | 'nudged' | 'circuit_broken' | 'stop_unconfirmed'
export type WatchdogVerdict = 'on_track' | 'nudge' | 'circuit_break'
export interface WatchdogEvent extends WatchdogBadge {
  id: string
  ticketId: string
  assignmentId: string
  evidence: { steps?: number; silentSeconds?: number; tool?: string; repeatCount?: number; lastError?: string; remoteChecked?: boolean; stopConfirmed?: boolean; verdict?: WatchdogVerdict; guidance?: string; semantic?: boolean; fallback?: boolean }
}
export interface WatchdogBadge { action: WatchdogAction; signal: WatchdogSignal; at: string; reason: string }
export interface WatchdogTicketView { active?: WatchdogBadge; events: WatchdogEvent[] }
export interface WatchdogRequest extends Omit<WatchdogEvent, 'id' | 'action' | 'at'> { watermark: number; trace: string[] }
export interface WatchdogOptions {
  now?: () => number; stallMs?: number; jobStallMs?: number; reportStallMs?: number; stopTimeoutMs?: number
  progressSteps?: number; progressMs?: number; judgeCooldownMs?: number; maxJudges?: number; maxNudges?: number
}

/** Speculative limits do not enter the semantic watchdog path. */
export function speculativeBudgetReason(speculative: TicketSpeculative | undefined, now: number): string | undefined {
  if (speculative?.state !== 'running') return undefined
  if ((speculative.stepsUsed ?? 0) >= speculative.maxSteps) return `Reached ${speculative.maxSteps} steps.`
  if (now - Date.parse(speculative.startedAt) >= speculative.maxMinutes * 60_000) return `Reached ${speculative.maxMinutes} minutes.`
  return undefined
}

const pollingTools = {
  job_output: true, job_list: true, wait_agent: true, orchestrator_read: true, memory_recall: true,
  list_agents: true, team_task_list: true, team_task_get: true,
}
const longWaitTools = { subagent: true, workflow: true, wait_agent: true }
const shellTools = { bash: true, pwsh: true }
const shellFailure = /(?:^|\n)\[(?:exit code: (?!0\b)-?\d+|killed by signal: [^\]]+|timed out after \d+ms|sandbox: file access denied[^\]]*)\](?:\n\[[^\]]+\])*$/
const verifyCommand = /(?:^|[\s/(&|;])(?:test(?::[\w-]+)?|check(?::[\w-]+)?|lint(?::[\w-]+)?|typecheck|build|vitest|pytest|jest|tsc|eslint|biome|clippy|mypy|ruff)(?:$|[\s)&|;])/
const normalizeTool = (name: string): string => name.replace(/^mcp__hub__/, '')
const eventTypes = { 'step/start': true, 'tool/call': true, 'tool/result': true, 'assistant/message': true, 'turn/end': true, activity: true }
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const fields = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {}
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const object = fields(value)
    return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? ''
}

const secretPatterns: readonly RegExp[] = [
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{6,}\b/gi,
  /\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/gi,
  /\b\d{6,15}:[A-Za-z0-9_-]{24,}\b/g,
  /\b(?:xox[baprs]-[A-Za-z0-9-]+|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g,
  /\bBearer\s+[\w./+=~-]+/gi,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
]
export function redactWatchdogText(text: string): string {
  let out = text
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|bot[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|password|passwd)\s*[:=]\s*['"]?)[^\s'",;}{]+/gi, '$1[redacted]')
  for (const pattern of secretPatterns) out = out.replace(pattern, '[redacted]')
  return out
}
export function watchdogMessage(content: readonly { type: string; text?: string }[]): { text: string } {
  let raw = ''
  for (const block of content) {
    if (block.type !== 'text' || !block.text) continue
    raw = (raw + block.text).slice(0, 1024)
    if (raw.length === 1024) break
  }
  return { text: redactWatchdogText(raw).slice(0, 200) }
}

interface Call { tool: string; signature: string; path?: string; verifies: boolean; success?: boolean }
interface Probe {
  assignmentId: string
  watermark: number
  activity: number
  steps: number
  stepLimit: number
  jobs: number
  fired: Set<WatchdogSignal>
  pending: Map<string, Call>
  calls: Call[]
  error?: { signature: string; count: number }
  trace: string[]
  progressAt: number
  progressStep: number
  judgedAt?: number
  judgeCount: number
  nudgeCount: number
}

/** Bounded, in-memory worker activity detector. Its callback owns all side effects. */
export class Watchdog {
  private readonly probes = new Map<string, Probe>()
  private sequence = 0
  private readonly now: () => number

  constructor(private readonly onTrigger: (request: WatchdogRequest) => void, private readonly options: WatchdogOptions = {}) {
    this.now = options.now ?? Date.now
  }

  markResumed(ticketId: string, assignmentId: string): void {
    const now = this.now()
    this.probes.set(ticketId, { assignmentId, watermark: ++this.sequence, activity: now, steps: 0, stepLimit: 80,
      jobs: 0, fired: new Set(), pending: new Map(), calls: [], trace: [],
      progressAt: now + (this.options.progressMs ?? 900_000), progressStep: this.options.progressSteps ?? 25,
      judgeCount: 0, nudgeCount: 0 })
  }

  retain(ticketIds: ReadonlySet<string>): void {
    for (const id of this.probes.keys()) if (!ticketIds.has(id)) this.probes.delete(id)
  }

  private stallLimit(probe: Probe, jobs?: number): number {
    const base = this.options.stallMs ?? 600_000
    const jobLimit = this.options.jobStallMs ?? 1_200_000
    for (const call of probe.pending.values()) {
      if (call.tool === 'orchestrator_report') return Math.max(this.options.reportStallMs ?? 1_500_000, jobLimit, base)
    }
    if ((jobs ?? probe.jobs) > 0) return jobLimit
    for (const call of probe.pending.values()) {
      if (Object.hasOwn(longWaitTools, call.tool)) return jobLimit
    }
    return base
  }

  current(request: WatchdogRequest): boolean { return this.probes.get(request.ticketId)?.watermark === request.watermark }
  private matching(request: WatchdogRequest): Probe | undefined {
    const probe = this.probes.get(request.ticketId)
    return probe?.watermark === request.watermark ? probe : undefined
  }

  canJudge(request: WatchdogRequest): boolean {
    const probe = this.matching(request)
    if (!probe || probe.judgeCount >= (this.options.maxJudges ?? 4)) return false
    if (request.signal !== 'progress_check' || probe.judgedAt === undefined) return true
    return this.now() - probe.judgedAt >= (this.options.judgeCooldownMs ?? 300_000)
  }

  recordJudged(request: WatchdogRequest): void {
    const probe = this.matching(request)
    if (!probe) return
    probe.judgeCount++
    probe.judgedAt = this.now()
  }

  nudgeBudgetLeft(request: WatchdogRequest): number {
    const probe = this.matching(request)
    return probe ? Math.max(0, (this.options.maxNudges ?? 2) - probe.nudgeCount) : 0
  }

  acknowledgeOnTrack(request: WatchdogRequest): void {
    const probe = this.matching(request)
    if (!probe) return
    probe.activity = this.now()
    probe.error = undefined
    probe.calls.length = 0
    const stepDelta = Number.isFinite(this.options.progressSteps) ? this.options.progressSteps! : 25
    if (request.signal === 'step_limit' && probe.steps >= probe.stepLimit) probe.stepLimit = probe.steps + stepDelta
    probe.fired.delete(request.signal)
    this.advanceProgress(probe)
  }

  recordNudged(request: WatchdogRequest): void {
    const probe = this.matching(request)
    if (!probe) return
    probe.nudgeCount++
    this.acknowledgeOnTrack(request)
  }

  private advanceProgress(probe: Probe): void {
    probe.progressAt = this.now() + (this.options.progressMs ?? 900_000)
    probe.progressStep = probe.steps + (this.options.progressSteps ?? 25)
    probe.fired.delete('progress_check')
  }

  private checkProgress(ticketId: string, probe: Probe): void {
    if (probe.steps < probe.progressStep && this.now() < probe.progressAt) return
    this.advanceProgress(probe)
    this.emit(ticketId, probe, 'progress_check', 'Worker reached a progress checkpoint.', { steps: probe.steps })
  }

  private appendTrace(probe: Probe, text: string): void {
    probe.trace.push(redactWatchdogText(text).replace(/\s+/g, ' ').slice(0, 200))
    if (probe.trace.length > 15) probe.trace.shift()
  }
  stillSilent(request: WatchdogRequest): boolean {
    const probe = this.probes.get(request.ticketId)
    if (!probe || probe.watermark !== request.watermark) return false
    return this.now() - probe.activity >= this.stallLimit(probe)
  }

  defer(request: WatchdogRequest, jobs?: number): void {
    const probe = this.matching(request)
    if (!probe) return
    if (jobs !== undefined) probe.jobs = jobs
    probe.fired.delete(request.signal)
  }
  private probe(ticketId: string, assignmentId: string): Probe {
    if (this.probes.get(ticketId)?.assignmentId !== assignmentId) this.markResumed(ticketId, assignmentId)
    return this.probes.get(ticketId)!
  }

  private emit(ticketId: string, probe: Probe, signal: WatchdogSignal, reason: string, evidence: WatchdogEvent['evidence']): void {
    if (probe.fired.has(signal)) return
    probe.fired.add(signal)
    this.onTrigger({ ticketId, assignmentId: probe.assignmentId, watermark: probe.watermark, signal, reason, evidence, trace: [...probe.trace] })
  }

  check(ticketId: string, assignmentId: string, jobs?: number): void {
    const probe = this.probe(ticketId, assignmentId)
    const silence = this.now() - probe.activity
    const limit = this.stallLimit(probe, jobs)
    if (silence >= limit) this.emit(ticketId, probe, 'stalled', 'Worker activity timed out.', { silentSeconds: Math.floor(silence / 1000) })
    else this.checkProgress(ticketId, probe)
  }

  update(ticketId: string, assignmentId: string, type: unknown, data: unknown, jobs?: number): void {
    if (typeof type !== 'string' || !Object.hasOwn(eventTypes, type)) return
    const probe = this.probe(ticketId, assignmentId)
    probe.activity = this.now()
    if (jobs !== undefined) probe.jobs = jobs
    if (type === 'step/start' || type === 'tool/call' || type === 'tool/result') probe.fired.delete('stalled')
    if (type === 'step/start' && ++probe.steps >= probe.stepLimit) {
      this.emit(ticketId, probe, 'step_limit', `Worker reached ${probe.stepLimit} steps.`, { steps: probe.steps })
    }
    const d = fields(data)
    if (type === 'assistant/message' && typeof d.text === 'string') this.appendTrace(probe, `Assistant: ${redactWatchdogText(d.text).slice(0, 160)}`)
    if (type === 'step/start') this.checkProgress(ticketId, probe)
    if (typeof d.callId !== 'string') return
    if (type === 'tool/call' && typeof d.name === 'string') {
      const tool = normalizeTool(d.name)
      let args = d.arguments
      if (typeof args === 'string') {
        try { args = JSON.parse(args) } catch { /* Keep malformed arguments comparable. */ }
      }
      const { path, command } = fields(args)
      const comparable = Object.hasOwn(shellTools, tool) && args && typeof args === 'object' && !Array.isArray(args)
        ? Object.fromEntries(Object.entries(fields(args)).filter(([k]) => k !== 'description'))
        : args
      this.appendTrace(probe, `${tool}: ${typeof command === 'string' ? command : typeof path === 'string' ? path : JSON.stringify(args) ?? ''}`)
      if (probe.pending.size >= 20) probe.pending.delete(probe.pending.keys().next().value!)
      probe.pending.set(d.callId, {
        tool, signature: digest(`${tool}\0${canonical(comparable)}`),
        path: (tool === 'write' || tool === 'edit') && typeof path === 'string' ? normalize(path) : undefined,
        verifies: Object.hasOwn(shellTools, tool) && typeof command === 'string' && verifyCommand.test(command),
      })
    }
    if (type !== 'tool/result') return
    const call = probe.pending.get(d.callId)
    if (!call) return
    probe.pending.delete(d.callId)
    const resultText = typeof d.text === 'string' ? d.text : ''
    const failedShell = Object.hasOwn(shellTools, call.tool) && shellFailure.test(resultText)
    call.success = d.isError !== true && !failedShell
    if (call.success) probe.error = undefined
    else {
      const summary = resultText.trim().replace(/\s+/g, ' ')
      this.appendTrace(probe, `${call.tool} error: ${summary}`)
      const signature = digest(`${call.tool}\0${summary}`)
      const count = probe.error?.signature === signature ? probe.error.count + 1 : 1
      probe.error = { signature, count }
      if (count >= 4) this.emit(ticketId, probe, 'tool_error_streak', 'The same tool error occurred four times in a row.',
        { tool: call.tool, repeatCount: count, lastError: `sha256:${signature.slice(0, 16)}` })
    }
    if (!Object.hasOwn(pollingTools, call.tool)) {
      probe.calls.push(call)
      if (probe.calls.length > 20) probe.calls.shift()
      this.repeat(ticketId, probe, call)
    }
  }

  private repeat(ticketId: string, probe: Probe, call: Call): void {
    const calls = probe.calls
    let count = 0
    for (let index = calls.length - 1; index >= 0; index--) {
      const item = calls[index]!
      if (item.signature === call.signature) count++
      else if (item.path && item.success) break
    }
    if (count >= 5) return this.emit(ticketId, probe, 'repeat_loop', 'The same tool and arguments keep repeating.', { tool: call.tool, repeatCount: count })
    const tail = calls.slice(-6)
    const [first, second] = tail
    if (tail.length === 6 && first && second && first.signature !== second.signature
      && tail.every((item, index) => item.signature === (index % 2 === 0 ? first.signature : second.signature))) {
      return this.emit(ticketId, probe, 'repeat_loop', 'Two tool calls alternated three times.', { repeatCount: 6 })
    }
    if (!call.path || !call.success) return
    const paths = new Set<string>()
    let edits = 0
    for (let index = calls.length - 1; index >= 0; index--) {
      const item = calls[index]!
      if (item.verifies && item.success) break
      if (!item.path || !item.success) continue
      paths.add(item.path)
      if (paths.size > 2) break
      if (++edits >= 5) return this.emit(ticketId, probe, 'repeat_loop', 'The same files keep changing without successful verification.', { repeatCount: edits })
    }
  }
}

/**
 * The final review at a worker's `ready` report. Code decides that a review happens and enforces
 * its verdict; an agent decides what the change needs. When a worker reports `ready`, dsh-superagent starts one fresh reviewer
 * agent through the worker's own `workflow` tool (DSH's workflow engine), under the worker, in the ticket directory. The reviewer sees the task and the change,
 * never the worker's own summary, and chooses how hard to check: risky logic is exercised with real inputs, a mechanical edit
 * is only read. Its verdict is enforced here:
 *   - pass: the report goes through;
 *   - fix: the report is refused with the concrete problems, and the next `ready` report is reviewed again;
 *   - workflow: the report is refused and the worker runs the plan → implement → verify workflow; a run whose verifier passed
 *     then stands in for this review.
 * A tiny change (FAST_PASS) passes without a review; an unchanged tree keeps its last verdict. After MAX_REVIEWS refused
 * reviews the worker is told to report the open problems honestly instead. Without a workflow engine, or when the reviewer
 * fails, the line-count check of size-gate.ts applies instead.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import { createHash } from 'node:crypto'
import { appendFile, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { runAsWorker } from '../infra/environment.ts'
import type { Ticket } from '../core/index.ts'
import { changeSize, sizeGate, type ChangeSize } from './size-gate.ts'

export const FAST_PASS = { lines: 20, files: 1 }
export const MAX_REVIEWS = 3
export interface Verdict { verdict: 'pass' | 'fix' | 'workflow'; reasons: string[]; evidence: string[] }
export interface GateResult { refused?: string; review?: Verdict & { by: 'reviewer' | 'workflow' | 'fast-pass' | 'unchanged' | 'size-check' | 'audit' } }

/** DSH's `workflow` tool as its definition runs it: a foreground call resolves to the script's return value, a failed run throws. */
interface WorkflowTool { execute(args: { meta: object; script: string; args?: object }, exec: { agent: unknown; signal: AbortSignal }): Promise<{ agentsStarted?: number; result?: unknown }> }

const VERDICT_SCHEMA = { type: 'object', additionalProperties: false, required: ['verdict', 'reasons', 'evidence'], properties: {
  verdict: { type: 'string', enum: ['pass', 'fix', 'workflow'] }, reasons: { type: 'array', items: { type: 'string' } }, evidence: { type: 'array', items: { type: 'string' } } } }
export const REVIEW_META = { name: 'final-review', description: 'One fresh agent reviews a ticket\'s change against its task before the ready report is accepted.',
  phases: [{ title: '收尾检查', detail: 'judge the change against the task with evidence; pass, fix or workflow' }] }
export const REVIEW_SCRIPT = `phase('收尾检查')
const verdict = await agent(args.prompt, { label: '收尾检查', phase: '收尾检查', schema: args.schema })
return verdict`

/** The reviewer's instructions: the task and the change, never what the worker says about it. */
export function reviewPrompt(task: string, size: ChangeSize, round: number): string {
  return `You are the final reviewer of a change. You did not write it, and you are not shown what its author says about it.\n\n`
    + `The task the author was given:\n<task>\n${task}\n</task>\n\n`
    + `The change is the working tree in the current directory against commit ${size.base} (git diff ${size.base}; untracked files count too): `
    + `${size.lines} changed lines in ${size.files} files. This is review ${round} of at most ${MAX_REVIEWS}.\n\n`
    + 'Do not edit, commit, stash or delete anything. Decide yourself how much checking this change needs: the riskier its logic '
    + '(validation, parsing, money, security, data handling, state machines, concurrency), the more you must exercise it with real '
    + 'inputs, including the edge cases the task names or implies; a mechanical edit needs only reading the diff. Run commands '
    + '(git diff, git status, cat, node, the tests that exist) and quote their real output as evidence.\n\n'
    + 'Answer with one verdict:\n'
    + '- pass: every requirement of the task is met and you found no defect.\n'
    + '- fix: you found specific defects or unmet requirements the author can fix directly. Give each in reasons: the input or '
    + 'place, what happened, what was expected.\n'
    + '- workflow: the change is large or spread out enough, or its defects broad enough, that it should be re-planned and then '
    + 'implemented and verified step by step by separate agents. Say why in reasons.\n'
    + 'If the task asks for a commit, everything must be committed.'
}

const reviews = new Map<string, { since: string; tree: string; verdict: Verdict; count: number }>()

/** A digest of the change: the diff against the base and the content of untracked files. */
export async function treeDigest(ctx: Context, directory: string, base: string, signal: AbortSignal): Promise<string> {
  const git = (args: string[]) => runAsWorker(ctx.subprocess, ['git', ...args], directory, signal)
  const hash = createHash('sha256').update(await git(['diff', '--binary', base]))
  for (const path of (await git(['ls-files', '--others', '--exclude-standard'])).split('\n').filter(Boolean).sort()) {
    hash.update(`\0${path}\0`).update(await readFile(join(directory, path)).catch(() => Buffer.alloc(0)))
  }
  return hash.digest('hex')
}

/** Whether a workflow run of the worker in this Assignment returned passed: true (its verifier stands in for the review). */
export function workflowPassed(events: readonly { type: string; time?: number; data?: any }[], since: number): boolean {
  const calls = new Set(events.filter(event => event.type === 'tool/call' && event.data?.name === 'workflow' && (event.time ?? 0) >= since)
    .map(event => String(event.data?.callId ?? '')))
  return events.some(event => {
    if (event.type !== 'tool/result') return false
    const message = event.data?.message ?? {}
    if (message.isError || !calls.has(String(message.toolCallId ?? message.source?.callId ?? ''))) return false
    const text = (message.content ?? []).map((part: { text?: string }) => part.text ?? '').join('')
    const at = text.indexOf('Return value:')
    if (at < 0) return false
    try { return JSON.parse(text.slice(text.indexOf('{', at))).passed === true } catch { return false }
  })
}

/**
 * What the worker was given: the messages dsh-superagent put into its Session (the assignment with the person's own words in
 * its trigger, and later Inputs such as answers), not the worker's own text. Falls back to the ticket's title and scope.
 */
export function taskOf(events: readonly { type: string; data?: any }[], ticket: Pick<Ticket, 'title' | 'mandate'>): string {
  const given = events.filter(event => event.type === 'user/message' && (event.data?.message ?? event.data)?.source?.kind === 'dsh-superagent')
    .map(event => ((event.data?.message ?? event.data)?.content ?? []).map((part: { text?: string }) => part.text ?? '').join(''))
    .filter(Boolean)
  return given.length ? given.join('\n\n') : `${ticket.title}\n${ticket.mandate?.scope ?? ''}`
}

async function record(directory: string, entry: object): Promise<void> {
  // Experiment log beside the work directories: <stateDir>/review-gate.jsonl.
  await appendFile(join(dirname(dirname(directory)), 'review-gate.jsonl'), `${JSON.stringify(entry)}\n`).catch(() => {})
}

/** Reads the verdict at the end of a VM reviewer's response. */
export function parseReviewVerdict(text: string): Verdict {
  const exact = text.lastIndexOf('{"verdict"')
  const start = exact >= 0 ? exact : text.lastIndexOf('{')
  let value: Partial<Verdict> | undefined
  try { value = JSON.parse(text.slice(start, text.lastIndexOf('}') + 1)) } catch { /* missing verdict */ }
  if (value?.verdict !== 'pass' && value?.verdict !== 'fix' && value?.verdict !== 'workflow') throw new Error(`the reviewer gave no verdict (${text.slice(-200)})`)
  return { verdict: value.verdict, reasons: (value.reasons ?? []).map(String), evidence: (value.evidence ?? []).map(String) }
}

/** Formats the next action after a reviewer refuses the report. */
export function reviewRefusal(verdict: Verdict, count: number, remote = false): string {
  const reasons = verdict.reasons.map(reason => `- ${reason}`).join('\n')
  if (count >= MAX_REVIEWS) return `Not reported: the final review refused this change ${count} times; the last time:\n${reasons}\n`
    + 'Do not report ready again. Report blocked (or failed) with these open problems and what you tried.'
  if (remote && verdict.verdict === 'workflow') return `Not reported: an independent final review judged that this change needs re-planning:\n${reasons}\nPlan the remaining work, implement it step by step, verify each step with real commands, commit, and report again.`
  if (verdict.verdict === 'workflow') return `Not reported: an independent final review judged that this change needs the plan → implement → verify workflow:\n${reasons}\n`
    + 'Keep your changes. Run the workflow from the dsh-superagent-workflow skill now, with args.done saying what is already in the working tree; '
    + 'a workflow run whose verifier passes stands in for this review. Then report again with its evidence.'
  return `Not reported: an independent final review (${count} of ${MAX_REVIEWS}) found problems:\n${reasons}\n`
    + 'Fix each of them, check the fix yourself, commit, and report again; the review runs again on the new change.'
}

/** The final review of a `ready` report: a refusal to throw, and what decided. */
export async function reviewGate(ctx: Context, ticket: Ticket, signal: AbortSignal): Promise<GateResult> {
  const directory = ticket.execution?.directory
  if (!directory || !await stat(directory).then(info => info.isDirectory(), () => false)) return {}
  const started = Date.now(), since = ticket.assignments.at(-1)?.startedAt ?? ''
  let size: ChangeSize, tree: string
  try { size = await changeSize(ctx, directory, signal); tree = await treeDigest(ctx, directory, size.base, signal) } catch (error) {
    ctx.logger.warn('dsh-superagent: final review skipped for %s: %s', ticket.id, String(error)); return {}
  }
  const log = (by: string, extra: object = {}) => record(directory, { at: new Date().toISOString(), ticket: ticket.id, by, lines: size.lines, files: size.files, ms: Date.now() - started, ...extra })
  if (size.lines <= FAST_PASS.lines && size.files <= FAST_PASS.files) {
    await log('fast-pass'); return { review: { verdict: 'pass', reasons: [], evidence: [], by: 'fast-pass' } }
  }
  const agent = ctx.agents?.get(`worker-${ticket.id}` as SessionId)
  const events = (agent?.session.snapshotEvents() ?? []) as unknown as { type: string; time?: number; data?: any }[]
  if (workflowPassed(events, Date.parse(since) || 0)) { await log('workflow'); return { review: { verdict: 'pass', reasons: [], evidence: [], by: 'workflow' } } }
  const held = reviews.get(ticket.id)
  const prior = held && held.since === since ? held : undefined
  if (prior && prior.tree === tree) {
    await log('unchanged', { verdict: prior.verdict.verdict })
    return prior.verdict.verdict === 'pass' ? { review: { ...prior.verdict, by: 'unchanged' } } : { refused: reviewRefusal(prior.verdict, prior.count), review: { ...prior.verdict, by: 'unchanged' } }
  }
  // The workflow engine lives inside the worker preset's isolated delegation group, out of this plugin's reach, so the review
  // runs through the worker's own `workflow` tool with a script this code supplies; the tool records the run in the worker's log.
  const tool = agent && ((agent.ctx.tools.get('workflow', scopeParentOf(agent)) ?? agent.ctx.tools.get('workflow', agent)) as WorkflowTool | undefined)
  const fallback = async (why: string) => {
    ctx.logger.warn('dsh-superagent: final review fell back to the size check for %s: %s', ticket.id, why)
    const refused = await sizeGate(ctx, ticket, signal)
    await log('size-check', { why, refused: Boolean(refused) })
    return { ...refused ? { refused } : {}, review: { verdict: refused ? 'workflow' as const : 'pass' as const, reasons: refused ? [why] : [], evidence: [], by: 'size-check' as const } }
  }
  if (!agent || !tool?.execute) return fallback(!agent ? 'worker Session not loaded' : 'worker has no workflow tool')
  const count = (prior?.count ?? 0) + 1
  const task = taskOf(events, ticket).slice(0, 8000)
  let verdict: Verdict, agents = 0
  try {
    const out = await tool.execute({ meta: REVIEW_META, script: REVIEW_SCRIPT, args: { prompt: reviewPrompt(task, size, count), schema: VERDICT_SCHEMA } }, { agent, signal })
    agents = out?.agentsStarted ?? 0
    const value = out?.result as Verdict | null | undefined
    if (!value || !['pass', 'fix', 'workflow'].includes(value.verdict)) return fallback(`reviewer gave no verdict (${JSON.stringify(value)?.slice(0, 200)})`)
    verdict = { verdict: value.verdict, reasons: value.reasons ?? [], evidence: value.evidence ?? [] }
  } catch (error) { return fallback(`reviewer failed: ${error instanceof Error ? error.message : String(error)}`) }
  reviews.set(ticket.id, { since, tree, verdict, count })
  await log('reviewer', { round: count, agents, verdict: verdict.verdict, reasons: verdict.reasons, evidence: verdict.evidence })
  return verdict.verdict === 'pass' ? { review: { ...verdict, by: 'reviewer' } } : { refused: reviewRefusal(verdict, count), review: { ...verdict, by: 'reviewer' } }
}

/** Forget held verdicts (tests). */
export const clearReviews = () => reviews.clear()

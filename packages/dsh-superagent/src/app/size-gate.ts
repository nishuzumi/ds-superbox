/**
 * The size check at a worker's final report, which the final review (review-gate.ts) falls back to when its reviewer cannot run. A worker that started a ticket alone rarely stops midway to
 * switch to the plan → implement → verify workflow, but it always stops to report. So when it reports `ready`, dsh-superagent
 * measures the ticket's change itself: the working tree against where the ticket branch left the default branch, plus new
 * untracked files. A change over the limit that no completed workflow run of this ticket's worker checked is refused, and the
 * refusal tells the worker to run the workflow now, keeping what it did. Anything the check cannot read lets the report pass.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { runAsWorker } from '../infra/environment.ts'
import type { Ticket } from '../core/index.ts'

export const SIZE_LIMIT = { lines: 150, files: 5 }
export const CHANGE_LIST_LIMIT = 50
export interface ChangeSize {
  lines: number
  files: number
  base: string
  changed?: readonly { path: string; added: number; removed: number }[]
}

/** Count all tracked changes, retaining Git's path display (including both sides of a rename) for a bounded sample. */
export function numstatSize(output: string) {
  const changed: NonNullable<ChangeSize['changed']>[number][] = []
  let lines = 0, files = 0
  for (const row of output.split('\n')) {
    if (!row) continue
    const [add, remove, path] = row.split('\t')
    const added = Number(add) || 0, removed = Number(remove) || 0
    files++; lines += added + removed
    if (path && changed.length < CHANGE_LIST_LIMIT) changed.push({ path, added, removed })
  }
  return { lines, files, changed }
}

/** The ticket's change: tracked edits against the merge base with the default branch, and untracked files counted whole. */
export async function changeSize(ctx: Context, directory: string, signal: AbortSignal): Promise<ChangeSize> {
  const runGit = (args: string[], cwd = directory) => runAsWorker(ctx.subprocess, ['git', ...args], cwd, signal)
  const git = (args: string[], cwd = directory) => runGit(args, cwd).then(out => out.trim())
  const common = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const repo = common.endsWith('/.git') ? common.slice(0, -'/.git'.length) : common
  const main = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], repo).catch(() => '') || 'main'
  const base = await git(['merge-base', 'HEAD', `refs/heads/${main}`])
  const size = numstatSize(await runGit(['-c', 'core.quotePath=false', 'diff', '--numstat', base]))
  for (const path of (await runGit(['ls-files', '--others', '--exclude-standard', '-z'])).split('\0')) {
    if (!path) continue
    const added = (await readFile(join(directory, path), 'utf8').catch(() => '')).split('\n').length
    size.files++; size.lines += added
    if (size.changed.length < CHANGE_LIST_LIMIT) size.changed.push({ path, added, removed: 0 })
  }
  return { ...size, base: base.slice(0, 7) }
}

/** Whether the worker Session holds a completed workflow run since its current Assignment started. */
export function workflowChecked(ctx: Context, ticket: Ticket): boolean {
  const agent = ctx.agents?.get(`worker-${ticket.id}` as SessionId)
  if (!agent) return false
  const since = Date.parse(ticket.assignments.at(-1)?.startedAt ?? '') || 0
  // The workflow tool's log-only record type is not in the Session's typed event map here, so read it untyped.
  const events = agent.session.snapshotEvents() as unknown as { type: string; time?: number; data?: { stopReason?: string } }[]
  return events.some(event => event.type === 'tool-workflow/run-end' && event.data?.stopReason === 'completed' && (event.time ?? 0) >= since)
}

/** The refusal of a `ready` report, or undefined when the report may pass. */
export async function sizeGate(ctx: Context, ticket: Ticket, signal: AbortSignal): Promise<string | undefined> {
  const directory = ticket.execution?.directory
  if (!directory || !await stat(directory).then(info => info.isDirectory(), () => false)) return undefined
  let size: ChangeSize
  try { size = await changeSize(ctx, directory, signal) } catch (error) {
    ctx.logger.warn('dsh-superagent: size check skipped for %s: %s', ticket.id, String(error))
    return undefined
  }
  if (size.lines <= SIZE_LIMIT.lines && size.files <= SIZE_LIMIT.files) return undefined
  if (workflowChecked(ctx, ticket)) return undefined
  return `Not reported: this ticket changes ${size.lines} lines in ${size.files} files against ${size.base}, over the limit of `
    + `${SIZE_LIMIT.lines} lines or ${SIZE_LIMIT.files} files, and no plan → implement → verify workflow has checked it. `
    + 'Keep your changes. Run the workflow from the dsh-superagent-workflow skill now, with args.done saying what is already in the '
    + 'working tree (its planner may find little left; its verifier checks the whole result), then report again with its evidence.'
}

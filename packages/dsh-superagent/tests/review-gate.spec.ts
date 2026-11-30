/** The final review at a worker's `ready` report, against a real git worktree and a fake engine. */
import { execFile, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { beforeEach, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { Ticket } from '../src/core/index.ts'
import { clearReviews, reviewGate, taskOf, workflowPassed, type Verdict } from '../src/app/review-gate.ts'

const exec = promisify(execFile)
const env = (home: string) => ({ ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' })
const subprocess = (home: string): SubprocessRuntime => ({
  spawn: ({ argv, cwd }: { argv: readonly string[]; cwd: string }) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: env(home) })
    const output = { stdout: '', stderr: '' }
    child.stdout.on('data', chunk => { output.stdout += String(chunk) })
    child.stderr.on('data', chunk => { output.stderr += String(chunk) })
    const reader = (name: 'stdout' | 'stderr') => ({ readFrom: () => ({ text: output[name], nextOffset: 0, lossy: false }) })
    return { done: new Promise(resolve => child.on('close', code => resolve({ exitCode: code, signal: null }))), collected: { stdout: reader('stdout'), stderr: reader('stderr') } }
  },
}) as unknown as SubprocessRuntime
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join('\n') + '\n'
const ASSIGNMENT = { type: 'user/message', data: { message: { source: { kind: 'dsh-superagent', form: 'relay' }, content: [{ type: 'text', text: '{"trigger":{"text":"做一个计算器，1/0 要报错"}}' }] } } }
const SUMMARY = { type: 'user/message', data: { message: { source: { kind: 'user' }, content: [{ type: 'text', text: 'worker says: all verified' }] } } }

beforeEach(() => clearReviews())

async function setup(answers: (Verdict | null | Error)[], events: unknown[] = [ASSIGNMENT, SUMMARY], engine = true) {
  const dir = mkdtempSync(join(tmpdir(), 'review-gate-')), repo = join(dir, 'repo'), work = join(dir, 'state', 'work', 'ticket-1')
  const git = (cwd: string, ...args: string[]) => exec('git', args, { cwd, env: env(dir) }).then(out => out.stdout.trim())
  await exec('git', ['init', '-q', '-b', 'main', repo], { env: env(dir) })
  writeFileSync(join(repo, 'index.html'), '<h1>Demo</h1>\n'); await git(repo, 'add', '.'); await git(repo, 'commit', '-qm', 'base')
  await git(repo, 'worktree', 'add', '-q', '-b', 'ticket-1', work)
  const started: { args: { prompt: string } }[] = []
  // The worker's own `workflow` tool: resolves to the script's value, throws for a failed run (as DSH's does).
  const workflow = { execute: async (request: { args: { prompt: string } }) => {
    started.push(request)
    const answer = answers.shift()
    if (answer instanceof Error) throw new Error(`workflow run failed: ${answer.message}`)
    return { kind: 'foreground', agentsStarted: 1, result: answer ?? null }
  } }
  const agent = { session: { snapshotEvents: () => events }, ctx: { tools: { get: (name: string) => engine && name === 'workflow' ? workflow : undefined } } }
  const ctx = { subprocess: subprocess(dir), logger: { warn: () => {} }, agents: { get: () => agent }, get: () => undefined } as unknown as Context
  const ticket = { id: 't1', title: 'calc', execution: { name: 'ticket-1', directory: work, assignment: '' }, assignments: [{ startedAt: new Date(0).toISOString() }] } as unknown as Ticket
  return { ctx, ticket, work, git, started, dir }
}
const signal = () => AbortSignal.timeout(10_000)

it('lets a tiny change pass without a review', async () => {
  const s = await setup([])
  writeFileSync(join(s.work, 'index.html'), '<h1>Demo Home</h1>\n')
  expect((await reviewGate(s.ctx, s.ticket, signal())).review?.by).toBe('fast-pass')
  expect(s.started).toHaveLength(0)
})

it('reviews a change with the task the worker was given, never its own words, and enforces the verdict', async () => {
  const fix: Verdict = { verdict: 'fix', reasons: ['1/0 shows Infinity, expected an error'], evidence: ['node: 1/0 -> Infinity'] }
  const pass: Verdict = { verdict: 'pass', reasons: [], evidence: ['node: 1/0 -> Error'] }
  const s = await setup([fix, pass])
  writeFileSync(join(s.work, 'index.html'), lines(40))
  const first = await reviewGate(s.ctx, s.ticket, signal())
  expect(first.refused).toMatch(/found problems:\n- 1\/0 shows Infinity/)
  expect(s.started[0]!.args.prompt).toContain('1/0 要报错')
  expect(s.started[0]!.args.prompt).not.toContain('all verified')
  // An unchanged tree keeps its verdict without another review.
  expect((await reviewGate(s.ctx, s.ticket, signal())).refused).toMatch(/found problems/)
  expect(s.started).toHaveLength(1)
  // A new change is reviewed again, as round 2.
  writeFileSync(join(s.work, 'index.html'), lines(41))
  const second = await reviewGate(s.ctx, s.ticket, signal())
  expect(second.refused).toBeUndefined()
  expect(second.review).toMatchObject({ by: 'reviewer', verdict: 'pass' })
  expect(s.started[1]!.args.prompt).toContain('review 2 of at most 3')
  const log = readFileSync(join(s.dir, 'state', 'review-gate.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(log.map(entry => entry.by)).toEqual(['reviewer', 'unchanged', 'reviewer'])
})

it('sends the worker to the workflow on a workflow verdict, and accepts a workflow run whose verifier passed', async () => {
  const s = await setup([{ verdict: 'workflow', reasons: ['spread over many concerns'], evidence: [] }])
  writeFileSync(join(s.work, 'index.html'), lines(300))
  expect((await reviewGate(s.ctx, s.ticket, signal())).refused).toMatch(/needs the plan → implement → verify workflow/)
  const passed = [{ type: 'tool/call', time: 1, data: { name: 'workflow', callId: 'c1' } },
    { type: 'tool/result', time: 2, data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'workflow "x" completed (3 agents).\nReturn value:\n{ "passed": true }' }] } } }]
  const failed = [passed[0], { ...passed[1], data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'Return value:\n{ "passed": false }' }] } } }]
  expect(workflowPassed(passed as never, 0)).toBe(true)
  expect(workflowPassed(failed as never, 0)).toBe(false)
  const w = await setup([], [ASSIGNMENT, ...passed])
  writeFileSync(join(w.work, 'index.html'), lines(300))
  expect((await reviewGate(w.ctx, w.ticket, signal())).review?.by).toBe('workflow')
  expect(w.started).toHaveLength(0)
})

it('stops asking for more rounds after the last review and tells the worker to report the problems', async () => {
  const fix = (n: number): Verdict => ({ verdict: 'fix', reasons: [`problem ${n}`], evidence: [] })
  const s = await setup([fix(1), fix(2), fix(3)])
  for (let n = 1; n <= 3; n++) { writeFileSync(join(s.work, 'index.html'), lines(40 + n)); await reviewGate(s.ctx, s.ticket, signal()).then(r => n === 3 && expect(r.refused).toMatch(/refused this change 3 times.*Report blocked/s)) }
})

it('falls back to the line-count check when the reviewer fails or the worker has no workflow tool', async () => {
  const s = await setup([new Error('model down')])
  writeFileSync(join(s.work, 'index.html'), lines(40))
  expect(await reviewGate(s.ctx, s.ticket, signal())).toMatchObject({ review: { by: 'size-check', verdict: 'pass' } })
  const n = await setup([], [ASSIGNMENT], false)
  writeFileSync(join(n.work, 'index.html'), lines(200))
  expect((await reviewGate(n.ctx, n.ticket, signal())).refused).toMatch(/over the limit of 150 lines/)
})

it('reads the task from what dsh-superagent gave the worker, else from the ticket', () => {
  expect(taskOf([ASSIGNMENT, SUMMARY] as never, { title: 't', mandate: { scope: 's' } } as never)).toContain('1/0 要报错')
  expect(taskOf([SUMMARY] as never, { title: 'calc', mandate: { scope: 'build it' } } as never)).toBe('calc\nbuild it')
})

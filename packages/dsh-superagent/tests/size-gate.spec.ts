/** The size check at a worker's `ready` report, against a real git worktree. */
import { execFile, spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { Ticket } from '../src/core/index.ts'
import { changeSize, sizeGate } from '../src/app/size-gate.ts'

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

async function setup(events: unknown[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'size-gate-')), repo = join(dir, 'repo'), work = join(dir, 'work')
  const git = (cwd: string, ...args: string[]) => exec('git', args, { cwd, env: env(dir) }).then(out => out.stdout.trim())
  await exec('git', ['init', '-q', '-b', 'main', repo], { env: env(dir) })
  writeFileSync(join(repo, 'index.html'), '<h1>Demo</h1>\n'); await git(repo, 'add', '.'); await git(repo, 'commit', '-qm', 'base')
  await git(repo, 'worktree', 'add', '-q', '-b', 'ticket-1', work)
  const ctx = { subprocess: subprocess(dir), logger: { warn: () => {} },
    agents: { get: () => ({ session: { snapshotEvents: () => events } }) } } as unknown as Context
  const ticket = { id: 't1', execution: { name: 'ticket-1', directory: work, assignment: '' }, assignments: [{ startedAt: new Date(0).toISOString() }] } as unknown as Ticket
  return { ctx, ticket, work, git }
}
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join('\n') + '\n'

it('counts committed, uncommitted and untracked changes against the default branch', async () => {
  const { ctx, work, git } = await setup()
  writeFileSync(join(work, 'index.html'), lines(100)); await git(work, 'commit', '-qam', 'grow')
  writeFileSync(join(work, '预览 demo.js'), lines(30))
  const size = await changeSize(ctx, work, AbortSignal.timeout(10_000))
  expect(size.files).toBe(2)
  expect(size.lines).toBe(101 + 31)
  expect(size.changed).toEqual([{ path: 'index.html', added: 100, removed: 1 }, { path: '预览 demo.js', added: 31, removed: 0 }])
})

it('lets a small change pass and refuses a large one until a completed workflow run checked it', async () => {
  const small = await setup()
  writeFileSync(join(small.work, 'index.html'), '<h1>Demo Home</h1>\n')
  expect(await sizeGate(small.ctx, small.ticket, AbortSignal.timeout(10_000))).toBeUndefined()

  const large = await setup()
  writeFileSync(join(large.work, 'index.html'), lines(200))
  expect(await sizeGate(large.ctx, large.ticket, AbortSignal.timeout(10_000))).toMatch(/over the limit of 150 lines or 5 files.*Run the workflow/)

  const checked = await setup([{ type: 'tool-workflow/run-end', time: Date.now(), data: { stopReason: 'completed' } }])
  writeFileSync(join(checked.work, 'index.html'), lines(200))
  expect(await sizeGate(checked.ctx, checked.ticket, AbortSignal.timeout(10_000))).toBeUndefined()

  const cancelled = await setup([{ type: 'tool-workflow/run-end', time: Date.now(), data: { stopReason: 'cancelled' } }])
  writeFileSync(join(cancelled.work, 'index.html'), lines(200))
  expect(await sizeGate(cancelled.ctx, cancelled.ticket, AbortSignal.timeout(10_000))).toMatch(/Not reported/)
})

it('counts more than five files as large however few lines they have', async () => {
  const { ctx, ticket, work } = await setup()
  for (let i = 0; i < 6; i++) writeFileSync(join(work, `f${i}.txt`), 'x\n')
  expect(await sizeGate(ctx, ticket, AbortSignal.timeout(10_000))).toMatch(/in 6 files/)
})

it('captures only the first 50 paths while counting the entire change', async () => {
  const { ctx, work } = await setup()
  for (let i = 10; i < 61; i++) writeFileSync(join(work, `sample-${i}.txt`), 'x\n')
  const size = await changeSize(ctx, work, AbortSignal.timeout(10_000))
  expect(size).toMatchObject({ files: 51, lines: 102 })
  expect(size.changed?.map(file => file.path)).toEqual(Array.from({ length: 50 }, (_, i) => `sample-${i + 10}.txt`))
})

it('lets the report pass when the directory cannot be read', async () => {
  const { ctx, ticket } = await setup()
  const gone = { ...ticket, execution: { name: 'x', directory: '/nonexistent/size-gate', assignment: '' } } as Ticket
  expect(await sizeGate(ctx, gone, AbortSignal.timeout(10_000))).toBeUndefined()
})

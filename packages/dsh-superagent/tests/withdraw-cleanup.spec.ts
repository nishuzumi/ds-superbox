/** The cleanup after a deleted ticket, against a real git repository: its worktree and its own unmerged branch go, nothing else. */
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { Ticket, TicketDeletion } from '../src/core/index.ts'
import { DshExecutor, type ExecutorHost } from '../src/executor/dsh.ts'

const exec = promisify(execFile)
const env = (home: string) => ({ ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' })
const subprocess = (home: string): SubprocessRuntime => ({
  spawn: ({ argv, cwd }: { argv: readonly string[]; cwd: string }) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: env(home) })
    const output = { stdout: '', stderr: '' }
    child.stdout.on('data', chunk => { output.stdout += String(chunk) })
    child.stderr.on('data', chunk => { output.stderr += String(chunk) })
    const reader = (name: 'stdout' | 'stderr') => ({ readFrom: () => ({ text: output[name], nextOffset: 0, lossy: false }) })
    const done = new Promise(resolve => child.on('close', code => resolve({ exitCode: code, signal: null })))
    return { done, collected: { stdout: reader('stdout'), stderr: reader('stderr') } }
  },
}) as unknown as SubprocessRuntime

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'withdraw-')), repo = join(dir, 'repo')
  const git = (cwd: string, ...args: string[]) => exec('git', args, { cwd, env: env(dir) }).then(out => out.stdout.trim())
  await exec('git', ['init', '-q', '-b', 'main', repo], { env: env(dir) })
  writeFileSync(join(repo, 'README'), 'demo\n'); await git(repo, 'add', '.'); await git(repo, 'commit', '-qm', 'base')
  await git(repo, 'branch', 'feature-of-someone')
  return { dir, repo, git }
}
function executor(dir: string, ticket: Ticket, recorded: TicketDeletion['cleanup'][]) {
  const host = {
    context: { subprocess: subprocess(dir), agents: { get: () => undefined } },
    engine: { cleanupRecorded: (_id: string, cleanup: TicketDeletion['cleanup']) => { recorded.push(cleanup) } },
    store: { tickets: { get: () => ticket, open: () => [], list: () => [ticket] }, settings: () => ({ executor: { maxWorkers: 1 } }) },
    effects: { handle: () => {} }, lifetime: new AbortController().signal,
  } as unknown as ExecutorHost
  return new DshExecutor(host)
}
const deleted = (id: string, directory: string, name: string): Ticket => ({ id, execution: { name, directory, assignment: '' },
  deleted: { at: 'x', by: 'chief', thread: 'chat:r1', reached: { stage: 'working' }, cleanup: { state: 'pending' } } }) as unknown as Ticket

it('removes the worktree and deletes the ticket\'s own unmerged branch; main and other branches stay', async () => {
  const { dir, repo, git } = await setup()
  const id = 'abcdef012345'.padEnd(32, '0'), name = `append-line-${id.slice(0, 12)}`, directory = join(dir, 'work', name)
  await git(repo, 'worktree', 'add', '-q', '-b', name, directory, 'main')
  writeFileSync(join(directory, 'README'), 'demo\nline\n'); await git(directory, 'commit', '-qam', 'work')
  const main = await git(repo, 'rev-parse', 'main')
  const recorded: TicketDeletion['cleanup'][] = []
  const cleanup = await executor(dir, deleted(id, directory, name), recorded).cleanupDeleted(id)
  expect(cleanup).toMatchObject({ state: 'done', worktree: directory, branches: [{ name, deleted: true }] })
  expect(recorded).toEqual([cleanup])
  expect(existsSync(directory)).toBe(false)
  expect((await git(repo, 'branch', '--format=%(refname:short)')).split('\n').sort()).toEqual(['feature-of-someone', 'main'])
  expect(await git(repo, 'rev-parse', 'main')).toBe(main)
  expect(await git(repo, 'worktree', 'list', '--porcelain')).not.toContain(name)
})
it('keeps a branch of the ticket that was merged into main, and still removes the worktree', async () => {
  const { dir, repo, git } = await setup()
  const id = '0123456789ab'.padEnd(32, '1'), name = `fix-${id.slice(0, 12)}`, directory = join(dir, 'work', name)
  await git(repo, 'worktree', 'add', '-q', '-b', name, directory, 'main')
  writeFileSync(join(directory, 'README'), 'demo\nfix\n'); await git(directory, 'commit', '-qam', 'fix')
  await git(repo, 'merge', '-q', '--ff-only', name)
  const cleanup = await executor(dir, deleted(id, directory, name), []).cleanupDeleted(id)
  expect(cleanup).toMatchObject({ state: 'done', branches: [{ name, deleted: false, why: 'merged into main' }] })
  expect(existsSync(directory)).toBe(false)
  expect(await git(repo, 'branch', '--list', name)).toContain(name)
})
it('records a failure with its reason instead of failing quietly, and is done at once for a ticket that never got a directory', async () => {
  const { dir } = await setup()
  const id = 'feedfacecafe'.padEnd(32, '2')
  const recorded: TicketDeletion['cleanup'][] = []
  const notRepo = mkdtempSync(join(dir, 'plain-'))
  const failed = await executor(dir, deleted(id, notRepo, `x-${id.slice(0, 12)}`), recorded).cleanupDeleted(id)
  expect(failed.state).toBe('failed')
  expect(failed.error).toMatch(/git|repository/i)
  const none = await executor(dir, deleted(id, join(dir, 'never-made'), 'x'), []).cleanupDeleted(id)
  expect(none).toMatchObject({ state: 'done', branches: [] })
})

it('sends the main Session no notice for a withdrawn ticket\'s end (no turn, no model call), but does for a person\'s stop', async () => {
  const { eventNotice } = await import('../src/app/notices.ts')
  const ended = (reason?: string) => ({ type: 'ticket.ended', at: 'x', data: { ticketId: 'a'.repeat(32), by: 'human', outcome: 'stopped', ...reason ? { reason } : {} } }) as never
  expect(eventNotice(ended('withdrawn'))).toBeUndefined()
  expect(eventNotice(ended())).toBeDefined()
})

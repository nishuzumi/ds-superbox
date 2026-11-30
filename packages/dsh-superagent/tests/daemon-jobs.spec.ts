/**
 * The shell jobs a minimal VM's Session leaves running, read from its ACP stream (daemon-workers.ts JobTracker, 11-17):
 * a turn that ends with one is not an end, so a follow-up the worker answered only with "started a job" stays owed.
 * The updates below are as DSH rc.5's ACP sent them on a test VM.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { DaemonWorkers, JobTracker } from '../src/executor/daemon-workers.ts'

it('sends a request again while the daemon answers no-process (its dsh restarting), and settles it with the new process\'s answer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-noproc-'))
  try {
    const workers = new DaemonWorkers({ stateDir: dir, lifetime: new AbortController().signal, environments: () => [], log: () => {} } as never) as any
    const written: any[] = []
    const link = { env: { id: 'mini' }, pending: new Map(), stream: { stream: { write: (line: string) => { written.push(JSON.parse(line)) } } } }
    const answer = workers.rpc(link, 'session/resume', { sessionId: 's1' })
    expect(written).toHaveLength(1)
    workers.receive(link, { daemon: 'no-process', id: written[0].id })
    await new Promise(resolve => setTimeout(resolve, 1200))
    expect(written).toHaveLength(2)
    expect(written[1]).toEqual(written[0])
    workers.receive(link, { jsonrpc: '2.0', id: written[0].id, result: { resumed: true } })
    await expect(answer).resolves.toEqual({ resumed: true })
    expect(link.pending.size).toBe(0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

const call = (id: string, title: string, rawInput: object = {}) => ({ sessionUpdate: 'tool_call', toolCallId: id, title, kind: 'other', status: 'in_progress', rawInput })
const done = (id: string, text: string, status = 'completed') => ({ sessionUpdate: 'tool_call_update', toolCallId: id, status, content: [{ type: 'content', content: { type: 'text', text } }] })

it('counts a background start until a read says it is no longer running', () => {
  const jobs = new JobTracker()
  jobs.update('s', call('c1', 'bash', { command: 'sleep 30; date -u', run_in_background: true }))
  expect(jobs.count('s')).toBe(0)
  jobs.update('s', done('c1', 'started background job bash-e89acad64c6d4329'))
  expect(jobs.count('s')).toBe(1)
  jobs.update('s', call('c2', 'job_output', { job_id: 'bash-e89acad64c6d4329' }))
  jobs.update('s', done('c2', 'still going\n[status: running]'))
  expect(jobs.count('s')).toBe(1)
  jobs.update('s', call('c3', 'job_output', { job_id: 'bash-e89acad64c6d4329' }))
  jobs.update('s', done('c3', 'Tue Nov 17 13:11:45 UTC 2026\n[status: completed, exit code 0]'))
  expect(jobs.count('s')).toBe(0)
})

it('drops a job the read does not know (lost with a restarted dsh), a killed one, and all of them on clear; Sessions apart', () => {
  const jobs = new JobTracker()
  for (const [s, id, job] of [['a', 'c1', 'bash-1'], ['a', 'c2', 'bash-2'], ['a', 'c3', 'bash-3'], ['b', 'c4', 'bash-4']] as const) {
    jobs.update(s, call(id, 'bash', { run_in_background: true })); jobs.update(s, done(id, `started background job ${job}`))
  }
  expect([jobs.count('a'), jobs.count('b')]).toEqual([3, 1])
  jobs.update('a', call('k1', 'job_output', { job_id: 'bash-1' })); jobs.update('a', done('k1', 'Error: unknown job bash-1', 'failed'))
  jobs.update('a', call('k2', 'job_kill', { job_id: 'bash-2' })); jobs.update('a', done('k2', 'requested cancellation of job bash-2'))
  expect([jobs.count('a'), jobs.count('b')]).toEqual([1, 1])
  // A failed bash call that only quotes the words starts nothing.
  jobs.update('b', call('x', 'bash')); jobs.update('b', done('x', 'grep: started background job bash-9: no such file', 'failed'))
  expect(jobs.count('b')).toBe(1)
  jobs.clear()
  expect([jobs.count('a'), jobs.count('b')]).toEqual([0, 0])
})

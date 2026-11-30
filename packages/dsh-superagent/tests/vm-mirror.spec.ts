/** A minimal VM's Session mirrored in this DSH (src/executor/vm-mirror.ts): the events it writes can be loaded again. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { Ticket } from '../src/core/index.js'
import { mirrorSessionTitle, VmMirror } from '../src/executor/vm-mirror.js'

const ticket = {
  id: '93c6a6abcd', title: 'Build agent chat', channels: [],
  mandate: { strength: 'explicit', policyVersion: '1', basis: { via: 'followup' }, actor: { source: 'github', id: 'author' }, scope: '' },
} satisfies Pick<Ticket, 'id' | 'title' | 'channels' | 'mandate'>
const issueChannel = { source: 'github', thread: 'github:org/repo#8', address: { number: '7' } }
const pullChannel = { source: 'github', thread: 'github:org/repo#42', address: {} }

it('prefixes the number from the GitHub issue address', () => {
  expect(mirrorSessionTitle({ ...ticket, channels: [issueChannel] })).toBe('#7 · 93c6a6 Build agent chat')
})

it('falls back to the GitHub pull request thread number', () => {
  expect(mirrorSessionTitle({ ...ticket, channels: [pullChannel] })).toBe('#42 · 93c6a6 Build agent chat')
})

it('falls back to the issue number in the mandate scope', () => {
  const mandate: Ticket['mandate'] = { ...ticket.mandate, basis: { via: 'followup', source: 'github', scope: { number: 12 } } }
  expect(mirrorSessionTitle({ ...ticket, mandate })).toBe('#12 · 93c6a6 Build agent chat')
})

it('uses only the short ticket ID for a non-GitHub channel', () => {
  const channels = [{ source: 'local', thread: 'local:42', address: { number: '42' } }]
  expect(mirrorSessionTitle({ ...ticket, channels })).toBe('[93c6a6] Build agent chat')
})

it.each([
  ['#7 Build agent chat', '#7 · 93c6a6 Build agent chat'],
  ['#7: Build agent chat', '#7 · 93c6a6 Build agent chat'],
  ['#77 follow-up', '#7 · 93c6a6 #77 follow-up'],
])('formats the issue prefix for %s', (title, expected) => {
  expect(mirrorSessionTitle({ ...ticket, title, channels: [issueChannel] })).toBe(expected)
})

it('caps titles at 80 code points without splitting surrogate pairs', () => {
  const long = mirrorSessionTitle({ ...ticket, title: '🚀'.repeat(90), channels: [issueChannel] })
  expect(Array.from(long)).toHaveLength(80)
  expect(long.startsWith('#7 · 93c6a6 🚀')).toBe(true)
  expect(() => encodeURIComponent(long)).not.toThrow()
})

it('renames a mirror initially created with a fallback id title once started() supplies the ticket title', async () => {
  const events: Written[] = []
  let created = false
  const titles: string[] = []
  const agent = {
    id: 'vm-m1-worker-r', status: 'idle', phase: { kind: 'idle' }, whenIdle: async () => {},
    session: {
      header: { title: 'worker-r' },
      append: (type: string, data: object) => { const e = { type, seq: events.length + 1, time: Date.now(), data }; events.push(e); return e },
      snapshotEvents: () => events,
    },
  }
  const context = {
    sessionController: {
      resolveAgent: async () => (created ? { agent } : { error: new Error('missing') }),
      create: async () => { created = true },
      rename: async ({ title }: { title: string }) => { titles.push(title); agent.session.header.title = title },
    },
    workspaceRegistry: { create: async () => ({ id: 'w' }) },
    sessionPersistence: { flush: async () => {} },
  }
  const stateDir = mkdtempSync(join(tmpdir(), 'vm-mirror-')); dirs.push(stateDir)
  const view = new VmMirror({ context: context as never, stateDir, lifetime: new AbortController().signal, log: () => {}, forward: () => {} })
  await view.teamTask('m1', 'worker-r', { id: 't1', subject: 'sub', description: 'desc', status: 'pending' })
  view.started('m1', 'worker-r', '#7 · 93c6a6 Build agent chat', 'hello', { provider: 'test', model: 'test' })
  await until(() => titles.length >= 2)
  expect(titles).toEqual(['worker-r', '#7 · 93c6a6 Build agent chat'])
})

interface Written { type: string; seq: number; time: number; data: any }
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** A mirror over a stand-in Session that records what is appended. */
function mirror(quietMs?: number) {
  const events: Written[] = []
  const agent = { id: 'vm-m1-worker-x', status: 'idle', phase: { kind: 'idle' }, whenIdle: async () => {},
    session: { append: (type: string, data: object) => { const event = { type, seq: events.length + 1, time: Date.now(), data }; events.push(event); return event }, snapshotEvents: () => events } }
  const context = { sessionController: { resolveAgent: async () => ({ agent }) }, workspaceRegistry: { create: async () => ({ id: 'w' }) },
    sessionPersistence: { flush: async () => {} } }
  const stateDir = mkdtempSync(join(tmpdir(), 'vm-mirror-')); dirs.push(stateDir)
  const view = new VmMirror({ context: context as never, stateDir, lifetime: new AbortController().signal, log: () => {}, forward: () => {}, ...quietMs ? { quietMs } : {} })
  return { view, events }
}
/** Where DSH's format v4 keeps a message in each event type the mirror writes. */
const messageOf = (event: Written) => event.type === 'user/message' ? event.data : ['system/message', 'assistant/message', 'tool/result'].includes(event.type) ? event.data.message : undefined

it('writes a turn as DSH does, and every stored message names its producer (a reload refuses one that does not)', async () => {
  const { view, events } = mirror()
  view.started('m1', 'worker-x', 'demo', 'add truncate', { provider: 'demo-provider', model: 'deepseek-flash' })
  view.event('m1', 'worker-x', 'assistant/message', { content: [{ type: 'text', text: 'Reading.' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"README.md"}' }] })
  view.event('m1', 'worker-x', 'tool/call', { callId: 'c1', name: 'read', arguments: '{"path":"README.md"}' })
  view.event('m1', 'worker-x', 'tool/result', { callId: 'c1', text: '# demo', isError: false })
  view.ended('m1', 'worker-x', 'end_turn')
  for (let i = 0; i < 50 && events.at(-1)?.type !== 'turn/end'; i++) await sleep(10)
  expect(events.map(event => event.type)).toEqual(['turn/start', 'step/start', 'system/message', 'user/message', 'request/header', 'request/context',
    'assistant/message', 'tool/call', 'tool/result', 'step/end', 'turn/end'])
  const messages = events.map(messageOf).filter(Boolean)
  expect(messages).toHaveLength(4)
  for (const message of messages) {
    expect(typeof message.source?.kind).toBe('string')
    expect(message.source.kind.length).toBeGreaterThan(0)
    expect(message.source.kind).not.toBe('plugin')
  }
  expect(messages.map(message => message.source.kind)).toEqual(['system-prompt', 'dsh-superagent', 'model', 'tool'])
  expect(messages[1].source).toEqual({ kind: 'dsh-superagent', form: 'relay' })
})
const until = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i++) await sleep(10) }
const turnOf = (events: Written[]) => events.map(event => event.type).filter(type => type.startsWith('turn/'))

it('writes a steered message once and ignores acknowledgement after turn end', async () => {
  const { view, events } = mirror()
  const model = { provider: 'test', model: 'test' }
  view.started('m1', 'worker-x', 'demo', 'start', model)
  view.user('m1', 'worker-x', 'follow-up', 'dsh-superagent:same')
  view.user('m1', 'worker-x', 'follow-up', 'dsh-superagent:same')
  view.ended('m1', 'worker-x', 'end_turn')
  view.user('m1', 'worker-x', 'late follow-up', 'dsh-superagent:late')
  view.started('m1', 'worker-x', 'demo', 'next turn', model)
  view.ended('m1', 'worker-x', 'end_turn')
  await until(() => turnOf(events).length === 4)
  expect(events.filter(e => e.type === 'user/message').map(e => e.data.content[0].text)).toEqual(['start', 'follow-up', 'next turn'])
  expect(events.filter(e => e.type === 'user/message' && e.data.id === 'dsh-superagent:same')).toHaveLength(1)
})

it('writes a turn the VM started itself (a shell job it waited for ended), and closes it once quiet with no call running (11-17)', async () => {
  const { view, events } = mirror(80)
  view.started('m1', 'worker-x', 'demo', 'start a job and end the turn', { provider: 'demo-provider', model: 'deepseek-flash' })
  view.event('m1', 'worker-x', 'assistant/message', { content: [{ type: 'text', text: 'Started.' }] })
  view.ended('m1', 'worker-x', 'end_turn')
  await until(() => turnOf(events).length === 2)
  // No prompt of this host: the VM's DSH woke the worker.
  view.event('m1', 'worker-x', 'assistant/message', { content: [{ type: 'tool-call', id: 'j1', name: 'job_output', arguments: '{"job_id":"b1"}' }] })
  view.event('m1', 'worker-x', 'tool/call', { callId: 'j1', name: 'job_output', arguments: '{"job_id":"b1"}' })
  await sleep(200) // longer than quiet, but the call still runs: the turn stays open
  expect(turnOf(events)).toEqual(['turn/start', 'turn/end', 'turn/start'])
  view.event('m1', 'worker-x', 'tool/result', { callId: 'j1', text: 'Tue Nov 17', isError: false })
  view.event('m1', 'worker-x', 'step/end', {})
  view.event('m1', 'worker-x', 'step/start', {})
  view.event('m1', 'worker-x', 'assistant/message', { content: [{ type: 'text', text: 'The job printed Tue Nov 17.' }] })
  await until(() => turnOf(events).length === 4)
  const second = events.slice(events.findLastIndex(event => event.type === 'turn/start'))
  expect(second.map(event => event.type)).toEqual(['turn/start', 'step/start', 'user/message', 'assistant/message', 'tool/call', 'tool/result', 'step/end',
    'step/start', 'assistant/message', 'step/end', 'turn/end'])
  expect(second[0]!.data.turn).toBe(2)
  expect(second[2]!.data.content[0].text).toMatch(/自己开始了这一轮/)
  expect(second[3]!.data.message.source).toEqual({ kind: 'model', provider: 'demo-provider', model: 'deepseek-flash' })
  expect(second[5]!.data.message.content[0].text).toBe('Tue Nov 17')
  expect(second.at(-1)!.data.reason).toEqual({ kind: 'completed' })
})

it('closes a turn the VM started itself as completed when this host starts the next one, with nothing written twice', async () => {
  const { view, events } = mirror(60_000)
  view.event('m1', 'worker-x', 'assistant/message', { content: [{ type: 'text', text: 'Woken.' }] })
  view.started('m1', 'worker-x', 'demo', 'next question', { provider: 'demo-provider', model: 'deepseek-flash' })
  view.event('m1', 'worker-x', 'assistant/message', { content: [{ type: 'text', text: 'Answer.' }] })
  view.ended('m1', 'worker-x', 'end_turn')
  await until(() => turnOf(events).length === 4)
  expect(turnOf(events)).toEqual(['turn/start', 'turn/end', 'turn/start', 'turn/end'])
  expect(events.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind)).toEqual(['completed', 'completed'])
  const texts = events.filter(event => event.type === 'assistant/message').map(event => event.data.message.content.map((block: any) => block.text).join(''))
  expect(texts).toEqual(['Woken.', 'Answer.'])
  expect(events.filter(event => event.type === 'turn/start').map(event => event.data.turn)).toEqual([1, 2])
})

/** DSH's sessionStats formula (dsh-session-stats): model time from step/start to its assistant/message, tool time from tool/call to tool/result. */
function stats(events: Written[]) {
  let open: Written | undefined, llmMs = 0, toolMs = 0, steps = 0; const calls = new Map<string, number>()
  for (const e of events) {
    if (e.type === 'step/start') open = e
    if (e.type === 'assistant/message' && open && open.data.step === e.data.step) { llmMs += e.time - open.time; open = undefined }
    if (e.type === 'tool/call') calls.set(e.data.callId, e.time)
    if (e.type === 'tool/result' && calls.has(e.data.message.source.callId)) toolMs += e.time - calls.get(e.data.message.source.callId)!
    if (e.type === 'step/end') steps++
  }
  return { llmMs, toolMs, steps }
}
const usage1 = { inputTokens: 1418, outputTokens: 432, totalTokens: 15546, cacheReadTokens: 13696 }

it('writes the VM\'s own step events as they come, so model and tool time are the VM\'s, with each step\'s usage (11-18)', async () => {
  const { view, events } = mirror()
  view.started('m1', 'worker-x', 'demo', 'add a line', { provider: 'demo-provider', model: 'deepseek-flash' })
  // As vm-env sends them: the VM's step 1 is the one opened with the message; a model call of 120 ms, a tool call of 80 ms.
  view.event('m1', 'worker-x', 'step/start', {})
  await sleep(120)
  view.event('m1', 'worker-x', 'assistant/message', { content: [{ type: 'reasoning', text: 'Reading.' }, { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"cat README.md"}' }], usage: { ...usage1, extra: 1 } })
  view.event('m1', 'worker-x', 'tool/call', { callId: 'c1', name: 'bash', arguments: '{"command":"cat README.md"}' })
  await sleep(80)
  view.event('m1', 'worker-x', 'tool/result', { callId: 'c1', text: '# demo', isError: false })
  view.event('m1', 'worker-x', 'step/end', {})
  view.event('m1', 'worker-x', 'step/start', {})
  await sleep(60)
  view.event('m1', 'worker-x', 'assistant/message', { content: [{ type: 'text', text: 'Done.' }], usage: { inputTokens: -1, outputTokens: 3 } })
  view.event('m1', 'worker-x', 'step/end', {})
  view.event('m1', 'worker-x', 'nothing/else', {})
  view.ended('m1', 'worker-x', 'end_turn')
  await until(() => events.at(-1)?.type === 'turn/end')
  expect(events.map(event => event.type)).toEqual(['turn/start', 'step/start', 'system/message', 'user/message', 'request/header', 'request/context',
    'assistant/message', 'tool/call', 'tool/result', 'step/end', 'step/start', 'assistant/message', 'step/end', 'turn/end'])
  const steps = events.filter(event => event.type === 'assistant/message')
  expect(steps.map(event => [event.data.step, event.data.usage])).toEqual([[1, usage1], [2, undefined]])
  expect(steps[0]!.data.message.content).toEqual([{ type: 'reasoning', text: 'Reading.' }, { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"cat README.md"}' }])
  expect(steps.every(event => event.data.message.source.kind === 'model' && Array.isArray(event.data.stream))).toBe(true)
  const result = events.find(event => event.type === 'tool/result')!
  expect(result.data.message.content[0].text).toBe('# demo')
  const timed = stats(events)
  expect(timed.steps).toBe(2)
  expect(timed.llmMs).toBeGreaterThanOrEqual(170)
  expect(timed.toolMs).toBeGreaterThanOrEqual(70)
})

it('opens a turn the VM started itself from its events, and gives a call whose result never came one that says so', async () => {
  const { view, events } = mirror(60_000)
  view.event('m1', 'worker-x', 'step/start', {})
  view.event('m1', 'worker-x', 'tool/call', { callId: 'j1', name: 'job_output', arguments: '{}' })
  view.ended('m1', 'worker-x', 'cancelled')
  await until(() => events.at(-1)?.type === 'turn/end')
  expect(events.map(event => event.type)).toEqual(['turn/start', 'step/start', 'system/message', 'user/message', 'tool/call', 'tool/result', 'step/end', 'turn/end'])
  expect(events[3]!.data.content[0].text).toMatch(/自己开始了这一轮/)
  expect(events[5]!.data.message.content[0].text).toBe('(no result: the turn ended first)')
  expect(events[5]!.data.message.source.callId).toBe('j1')
  expect(events.at(-1)!.data.reason).toEqual({ kind: 'cancelled' })
})

it('resumes a role mirror with its stored parent, waits for idle, and flushes both kinds of turn ending', async () => {
  const parentId = 'vm-m1-worker-short-ticket', childId = 'vm-m1-role-short-ticket-audit-review'
  const childSession = 'role-short-ticket-audit-review'
  const events: { type: string; data: object }[] = []
  const idle = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  const child = { status: 'running', whenIdle: () => { waiting.resolve(); return idle.promise }, session: {
    snapshotEvents: () => events, append: (type: string, data: object) => ({ seq: events.push({ type, data }) }),
  } }
  const parent = { id: parentId, status: 'idle' }
  let live = false
  const resume = vi.fn(async () => { live = true; return { agent: child } })
  const flush = vi.fn(async () => {})
  const emit = vi.fn()
  const context = {
    emit,
    agents: { get: () => live ? child : undefined, resume },
    sessionPersistence: { flush, open: async () => ({ header: { parentSession: parentId }, [Symbol.asyncDispose]: async () => {} }) },
    sessionController: { resolveAgent: async () => ({ agent: parent }) },
  }
  const view = new VmMirror({ context: context as never, stateDir: tmpdir(), lifetime: AbortSignal.timeout(3000), log: vi.fn(), forward: vi.fn(), quietMs: 10 })
  view.started('m1', childSession, 'Review', 'Inspect', { provider: 'test', model: 'test' })
  await waiting.promise
  expect(resume).toHaveBeenCalledWith({ resumeSessionId: childId, parentAgent: parent })
  expect(events).toHaveLength(0)
  child.status = 'idle'
  idle.resolve()
  view.ended('m1', childSession, 'end_turn')
  await vi.waitFor(() => expect(flush).toHaveBeenCalledTimes(1))
  expect(emit.mock.calls).toEqual([
    ['api-session/status', childId, true],
    ['api-session/status', childId, false],
  ])
  view.event('m1', childSession, 'assistant/message', { content: [{ type: 'text', text: 'Continued in VM' }] })
  await vi.waitFor(() => expect(flush).toHaveBeenCalledTimes(2))
  expect(events.filter(event => event.type === 'turn/end')).toHaveLength(2)
  expect(emit.mock.calls).toEqual([
    ['api-session/status', childId, true],
    ['api-session/status', childId, false],
    ['api-session/status', childId, true],
    ['api-session/status', childId, false],
  ])
})

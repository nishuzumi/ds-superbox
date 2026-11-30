import { describe, expect, it } from 'vitest'
import type { OutboundMessage } from '../src/core/index.ts'
import { localKind } from '../src/sources/local.ts'
import { appendEntry, entriesOf, hasThread, localTrigger, openThread, summaries, threadOf, type LocalState } from '../src/sources/local-store.ts'
import type { SourceContext } from '../src/sources/host.ts'

// The Local Source: its storage, the Trigger of a submission, and the kind's Channel and thread context.
function memoryState(): LocalState {
  const data = new Map<string, unknown>()
  return {
    get: key => data.get(key) as never,
    set: (key, value) => { if (value === undefined) data.delete(key); else data.set(key, value) },
    keys: family => [...data.keys()].filter(name => name.startsWith(family.prefix)) as never,
  }
}
const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString()
const kindOn = (state: LocalState) => localKind(() => ({ state }) as unknown as SourceContext)

describe('local store', () => {
  it('titles a conversation after the first line of its title or text, and shortens a long one', () => {
    const state = memoryState()
    expect(openThread(state, 'a', 'Fix the header\nmore detail', undefined, at(0)).title).toBe('Fix the header')
    expect(openThread(state, 'b', 'ignored', 'Given title', at(0)).title).toBe('Given title')
    expect(openThread(state, 'c', 'x'.repeat(200), undefined, at(0)).title).toHaveLength(80)
    expect(hasThread(state, 'a')).toBe(true)
    expect(hasThread(state, 'zz')).toBe(false)
  })
  it('stores an entry once by ID, and lists the most recently active conversation first', () => {
    const state = memoryState()
    openThread(state, 'old', 'old task', undefined, at(1))
    openThread(state, 'new', 'new task', undefined, at(2))
    const entry = { id: 'e1', role: 'user' as const, kind: 'task' as const, text: 'old task', at: at(3) }
    appendEntry(state, 'old', entry)
    appendEntry(state, 'old', entry)
    expect(entriesOf(state, 'old')).toHaveLength(1)
    expect(threadOf(state, 'old')?.updatedAt).toBe(at(3))
    expect(summaries(state).map(item => [item.id, item.count])).toEqual([['old', 1], ['new', 0]])
    expect(summaries(state)[0]!.last).toMatchObject({ role: 'user', kind: 'task', text: 'old task' })
  })
  it('makes a submission a direct request from a human under the operator name', () => {
    const trigger = localTrigger('t1', { id: 'e1', role: 'user', kind: 'task', text: 'do it', at: at(0) }, 'me')
    expect(trigger).toMatchObject({ source: 'local', human: true, addressed: 'direct', actor: { source: 'local', id: 'me' },
      channel: { source: 'local', address: { thread: 't1' } }, meta: { thread: 't1', messageId: 'e1' } })
  })
  it('stores structured target repository or environment on a local thread and trigger without polluting the title', () => {
    const state = memoryState()
    const thread = openThread(state, 't2', 'Refactor auth middleware', undefined, at(0), { repository: 'acme/backend' })
    expect(thread).toEqual({ id: 't2', title: 'Refactor auth middleware', at: at(0), updatedAt: at(0), repository: 'acme/backend' })
    const trigger = localTrigger('t2', { id: 'e2', role: 'user', kind: 'task', text: 'Refactor auth middleware', at: at(0) }, 'me',
      { repository: thread.repository, environment: 'vm-2' })
    expect(trigger.meta).toEqual({ kind: 'task', thread: 't2', messageId: 'e2', repository: 'acme/backend', environment: 'vm-2' })
  })
})

describe('local kind', () => {
  const outbound = (thread: string, id = 'm1'): OutboundMessage => ({ id, kind: 'reply', text: 'done',
    channel: { source: 'local', thread: `local:${thread}`, address: { thread } } }) as unknown as OutboundMessage
  const send = (state: LocalState, message: OutboundMessage) => kindOn(state).channel!.send({ commands: undefined as never }, message)

  it('stores a reply in its conversation once, and reports a conversation that was never stored as gone', async () => {
    const state = memoryState()
    openThread(state, 't1', 'task', undefined, at(0))
    expect(await send(state, outbound('t1'))).toBe('sent')
    expect(await send(state, outbound('t1'))).toBe('sent')
    expect(entriesOf(state, 't1').map(entry => [entry.role, entry.text])).toEqual([['agent', 'done']])
    expect(await send(state, outbound('missing'))).toBe('gone')
  })
  it('gives assessments the conversation, naming the agent\'s messages as a bot\'s', async () => {
    const state = memoryState()
    openThread(state, 't1', 'task', 'Header', at(0))
    appendEntry(state, 't1', { id: 'e1', role: 'user', kind: 'task', text: 'task', at: at(1) })
    appendEntry(state, 't1', { id: 'e2', role: 'agent', kind: 'reply', text: 'ok', at: at(2) })
    const kind = kindOn(state)
    const trigger = localTrigger('t1', entriesOf(state, 't1')[0]!, 'me')
    const read = (part: 'root' | 'parent' | 'all') => kind.threadContext!.read(undefined as never, trigger, part as never, undefined as never, { operator: 'me' })
    expect((await read('all')).messages.map(message => [message.from, message.text])).toEqual([['me', 'task'], ['agent', 'ok']])
    expect((await read('root')).messages).toHaveLength(1)
    expect((await read('parent')).messages).toEqual([])
  })
  it('finds a conversation by its local:<id> reference, and nothing else', () => {
    const kind = kindOn(memoryState())
    expect(kind.find!('see local:abc123')).toEqual({ threads: [], terms: [] })
    expect(kind.find!('local:abc123')).toEqual({ threads: ['local:abc123'], terms: [] })
  })
  it('hands a ticket the conversation it started from, and only that', () => {
    const { values } = kindOn(memoryState()).environment!
    const trigger = localTrigger('t1', { id: 'e1', role: 'user', kind: 'task', text: 'x', at: at(0) }, 'me')
    expect(values({ trigger } as never)).toEqual({ DSH_SUPERAGENT_LOCAL_THREAD: 't1' })
    expect(values({ trigger: { ...trigger, source: 'github' } } as never)).toEqual({ DSH_SUPERAGENT_LOCAL_THREAD: '' })
  })
})

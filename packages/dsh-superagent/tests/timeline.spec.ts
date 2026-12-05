/** Thread timeline pagination, neighbour lookup, and timestamp normalization. */
import type { Context } from '@deepseek-ai/cordis'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, appendPluginRecord, type SessionEvent } from '@deepseek-ai/dsh-session'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { readTimelineSession, ticketTimeline } from '../src/app/views/timeline.ts'
import { messageId } from '../src/app/delivery.ts'
import { Store } from '../src/app/store.ts'
import { Engine, key, type ChannelRef, type Ticket, type Trigger } from '../src/core/index.ts'
import { VmMirror } from '../src/executor/vm-mirror.ts'
import { KV } from '../src/kv.ts'
import { mirroredEvent } from '../src/vm-env.ts'
import { threadDetail } from '../src/app/views/threads.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { githubKind } from '../src/sources/github.ts'
import { githubLink } from '../src/sources/github-channel.ts'
import { SourceRegistry } from '../src/sources/registry.ts'

let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-timeline-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
const sources = new SourceRegistry(() => SettingsSchema.parse({}))
sources.register(githubKind)
const host = () => ({ store, sources, links: (channel: ChannelRef) => githubLink(channel.address, {}) })
const engine = () => new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(SettingsSchema.parse({}), sources),
  assessor: { request: () => {} }, executor: { start: async () => {}, deliver: async () => {}, stop: async () => {} },
  outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
const comment = (id: string, at: string): Trigger => ({ id, source: 'github', threads: [{ source: 'github', id: '7' }], actor: { source: 'github', id: 'alice' },
  human: true, at, text: `comment ${id}`, meta: {} })
const saveThread = () => store.threads.save({ key: 'github:7', ref: { source: 'github', id: '7' }, createdAt: '', subscriptions: [], correlated: [], pending: [],
  meta: {} })
const ids = (detail: ReturnType<typeof threadDetail>) => detail!.timeline.map(item => item.id)

it('pages a thread by time and then id, so a Trigger of the same second as a page\'s oldest one shows on the next page', () => {
  saveThread()
  for (const item of [comment('a', '2026-10-01T00:00:00.000Z'), comment('b', '2026-10-01T00:00:01.000Z'), comment('c', '2026-10-01T00:00:01.000Z')]) store.triggers.save(item)
  const first = threadDetail(host(), 'github:7', undefined, 1)!
  const second = threadDetail(host(), 'github:7', first.earlier!, 1)!
  const third = threadDetail(host(), 'github:7', second.earlier!, 1)!
  expect([ids(first), ids(second), ids(third), third.earlier]).toEqual([['c'], ['b'], ['a'], null])
})

it('shows the page around a GitHub comment with that comment, though GitHub writes its time in whole seconds', () => {
  // Lexicographically, `...:00Z` sorts after `...:00.001Z` unless normalized to milliseconds.
  const taking = engine()
  for (const item of [comment('old', '2026-10-01T00:00:00Z'), comment('new', '2026-10-01T00:00:00.500Z'), comment('newest', '2026-10-01T00:00:01Z')]) {
    taking.receive(item)
  }
  expect(ids(threadDetail(host(), 'github:7', undefined, 50, 'old'))).toEqual(['old'])
  expect(ids(threadDetail(host(), 'github:7', undefined, 50, 'new'))).toEqual(['old', 'new'])
})

it('finds the Triggers before and after one among Triggers of the same time', () => {
  for (const item of [comment('a', '2026-10-01T00:00:01.000Z'), comment('b', '2026-10-01T00:00:01.000Z'), comment('c', '2026-10-01T00:00:01.000Z')]) store.triggers.save(item)
  const around = store.read.neighbours('github:7', '2026-10-01T00:00:01.000Z', 'b')
  expect([around.before?.id, around.after?.id]).toEqual(['a', 'c'])
})

it('stores every received Trigger\'s time in the one form stored times take', () => {
  engine().receive(comment('raw', '2026-10-01T08:00:00+08:00'))
  expect(store.triggers.get('raw')?.at).toBe('2026-10-01T00:00:00.000Z')
  expect(store.read.threadTriggers('github:7').map(item => item.at)).toEqual(['2026-10-01T00:00:00.000Z'])
})

const epoch = Date.parse('2026-12-01T00:00:00Z')
const at = (offset: number) => new Date(epoch + offset).toISOString()
const model = { kind: 'model', provider: 'anthropic', model: 'claude-sonnet-5-5' } as const
const makeEvents = (...events: { type: string; data: object; time: number; surfaceOp?: 'append'; ignorable?: true }[]): SessionEvent[] =>
  // The compact fixture includes extension events which are intentionally outside the core event map.
  events.map((event, seq) => ({ ...event, time: epoch + event.time, seq })) as unknown as SessionEvent[]
const settlement = (time: number, usage: TokenUsage) => ({ type: 'assistant/message', time, surfaceOp: 'append' as const,
  data: { turn: 1, step: 1, message: { source: model }, stream: [], usage } })
const tool = (name: string) => ({ type: 'tool/call', time: 430, data: { name } })
const context = { type: 'request/context', time: 300, data: { ...model, contextWindow: 1000 } }
const turnStart = { type: 'turn/start', time: 300, data: { turn: 1 } }
const turnEnd = { type: 'turn/end', time: 700, data: { turn: 1, reason: { kind: 'completed' } } }
const ticket: Ticket = {
  id: 'test', title: 'Implement requested change', decisionId: 'decision', createdAt: at(100), updatedAt: at(1150),
  channels: [], mandate: { strength: 'explicit', policyVersion: '1', basis: { via: 'followup' }, actor: { source: 'local', id: 'owner' }, scope: '' },
  origin: { triggerId: 'r1', triggerIds: ['r1'] }, inputs: [{ id: 'input', kind: 'trigger', triggerId: 'r1', at: at(0) }], undelivered: [],
  assignments: [{ id: 'a1', state: 'ended', createdAt: at(100), startedAt: at(200), endedAt: at(1000),
    report: { state: 'ready', at: at(850), summary: 'Delivered' } }],
  execution: { name: 'work', assignment: '', directory: '/work', pull: { number: 12, repository: 'org/repo',
    url: 'https://github.com/org/repo/pull/12', state: 'merged', checkedAt: at(1100) } },
  ended: { at: at(1200), by: 'human', outcome: 'merged' },
}
const resources: (() => void)[] = []
afterEach(() => { for (const cleanup of resources.splice(0).reverse()) cleanup() })

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'timeline-'))
  const store = new Store(join(dir, 'state.sqlite'))
  resources.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  store.tickets.save(ticket)
  store.decisions.save({ id: 'decision', evalId: 'target', threadKey: 'local:one', triggerIds: ['r1'], policyVersion: '1', at: at(100),
    kind: 'accept', reason: [{ code: 'said', values: { text: 'In scope' } }], strength: 'explicit' })
  store.set(KV.dispatch.ticket(ticket.id), { roster: [], agents: {
    developer: { agent: 'dev-session', at: at(300) }, reviewer: { agent: 'review-session', at: at(500) },
  }, audits: [{ at: at(650), passed: true, problems: [], digest: 'd', agent: 'review-session' }], failed: 0, refusals: 0 })
  store.set(KV.watchdog.ticket(ticket.id), [{ id: 'w1', ticketId: ticket.id, assignmentId: 'a1', action: 'circuit_broken', signal: 'stalled',
    reason: 'Waited for a tool', at: at(600), evidence: {} }])
  return { store, dir }
}

it('sums unique Lead and Team settlements, and cuts orchestrator usage off at the decision', async () => {
  const { store } = fixture()
  const master = makeEvents({ ...context, time: 0 }, { ...turnStart, time: 1 }, settlement(5, { inputTokens: 9000, outputTokens: 9000 }),
    { ...turnEnd, time: 10 }, { ...turnStart, time: 20 }, {
      type: 'user/message', time: 21, surfaceOp: 'append', data: { id: messageId(key('candidate:target')), source: { kind: 'dsh-superagent' },
        content: [{ type: 'text', text: '{"kind":"candidate","trigger_id":"r1"}' }] },
    }, settlement(30, { inputTokens: 20, outputTokens: 10 }), settlement(101, { inputTokens: 9000, outputTokens: 9000 }))
  const logs = new Map([
    ['main', master],
    ['worker-test', makeEvents(turnStart, context, settlement(400, { inputTokens: 100, outputTokens: 30, cacheReadTokens: 300,
      cacheWriteTokens: 100, reasoningTokens: 15, totalTokens: 531 }), tool('read'), tool('read'), tool('bash'), tool('edit'), tool('grep'), tool('ls'), turnEnd)],
    ['dev-session', makeEvents(turnStart, context, settlement(450, { inputTokens: 60, outputTokens: 20, cacheReadTokens: 40 }),
      { type: 'compaction/start', time: 500, data: {} }, tool('write'), turnEnd)],
    ['review-session', makeEvents({ ...turnStart, time: 500 }, context, settlement(600, { inputTokens: 80, outputTokens: 10, cacheReadTokens: 60 }),
      tool('mcp__hub__audit_verdict'), turnEnd)],
  ])
  const timeline = await ticketTimeline(store, ticket, 'main', async id => ({ events: logs.get(id)!, inheritedEventCount: 0 }))
  expect(timeline).toMatchObject({ totalDurationMs: 1200, totalTokens: 831, inputTokens: 260, outputTokens: 70,
    cacheReadTokens: 400, cacheWriteTokens: 100, reasoningTokens: 15, totalCompactions: 1, totalTurns: 4, totalToolCalls: 8,
    teamRoleCount: 2, sessionCount: 4, peakContextRole: 'lead', peakContextTokens: 500, peakContextWindow: 1000, peakContextPct: 50 })
  expect(timeline.cacheHitPct).toBe(60.6)
  expect(timeline.roles).toContainEqual(expect.objectContaining({ roleId: 'lead', usageAvailable: true, model: model.model,
    cacheHitPct: 75, topTools: [{ name: 'read', count: 2 }, { name: 'bash', count: 1 }, { name: 'edit', count: 1 }, { name: 'grep', count: 1 }] }))
  expect(timeline.events).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'input', title: 'Request received' }),
    expect.objectContaining({ kind: 'watchdog', title: 'Watchdog paused work', tone: 'warning', detail: 'Waited for a tool' }),
    expect.objectContaining({ kind: 'audit_verdict', roleId: 'reviewer', sessionId: 'review-session', tone: 'success' }),
    expect.objectContaining({ kind: 'pull', url: ticket.execution?.pull?.url }),
  ]))
  expect(timeline.events.map(event => event.at)).toEqual(timeline.events.map(event => event.at).toSorted())
  expect(timeline.phases.reduce((sum, phase) => sum + phase.pct, 0)).toBe(100)
  expect(timeline.phases.reduce((sum, phase) => sum + phase.durationMs, 0)).toBe(1200)
})

it('projects an offline VM mirror and retains unavailable role links without fabricating usage', async () => {
  const { store } = fixture()
  const vmTicket = { ...ticket, execution: { ...ticket.execution!, environment: 'sandbox' } }
  const session = Session.create(SessionId('vm-sandbox-worker-test'))
  appendPluginRecord(session, 'plugin:superagent/request-context', { provider: model.provider, model: model.model, contextWindow: 2000 })
  appendPluginRecord(session, 'plugin:superagent/compaction-start', {})
  const open = vi.fn(async () => { throw new Error('Session unavailable') })
  const ctx = { agents: { get: (id: string) => id === session.id ? { session } : undefined }, sessionPersistence: { open } } as unknown as Context
  const timeline = await ticketTimeline(store, vmTicket, 'main', id => readTimelineSession(ctx, id))
  expect(timeline.roles).toEqual(expect.arrayContaining([
    expect.objectContaining({ roleId: 'lead', sessionId: session.id, compactions: 1, usageAvailable: false }),
    expect.objectContaining({ roleId: 'reviewer', sessionId: 'vm-sandbox-review-session', usageAvailable: false, totalTokens: 0 }),
  ]))
  expect(open).toHaveBeenCalledWith('vm-sandbox-review-session', 'read')
  expect(timeline.cacheHitPct).toBeUndefined()
  expect(timeline.peakContextPct).toBeUndefined()

  // Unstarted tickets must not probe a nonexistent local worker session or expose a dead session button.
  const unstarted = { ...ticket, assignments: [{ id: 'a1', state: 'pending' as const, createdAt: at(100) }], execution: undefined }
  const read = vi.fn(async () => { throw new Error('missing') })
  const pending = await ticketTimeline(store, unstarted, 'main', read)
  expect(read).not.toHaveBeenCalledWith('worker-test')
  expect(pending.roles.find(role => role.roleId === 'lead')).toBeUndefined()
})

it('projects real usage and model metadata from the existing VM event relay', async () => {
  const { store, dir } = fixture()
  const vmTicket = { ...ticket, execution: { ...ticket.execution!, environment: 'sandbox' } }
  const session = Session.create(SessionId('vm-sandbox-worker-test'))
  const agent = { session, status: 'idle', phase: { kind: 'idle' } }
  const ctx = { sessionController: { resolveAgent: async () => ({ agent }) }, sessionPersistence: { flush: async () => {} } } as unknown as Context
  const log = vi.fn()
  const mirror = new VmMirror({ context: ctx, stateDir: dir, lifetime: new AbortController().signal, log, forward: vi.fn() })
  mirror.started('sandbox', 'worker-test', 'test', 'run', { provider: 'fallback', model: 'fallback' })
  for (const raw of [context, { type: 'compaction/start', data: {} }, settlement(0, { inputTokens: 100, outputTokens: 10, cacheReadTokens: 400 })]) {
    const incoming = raw.type === 'assistant/message' ? { ...raw, data: { ...raw.data, message: { source: model, content: [{ type: 'text', text: 'done' }] } } } : raw
    const relayed = mirroredEvent(incoming)!
    mirror.event('sandbox', 'worker-test', relayed.type, relayed.data)
  }
  mirror.ended('sandbox', 'worker-test', 'end_turn')
  await vi.waitFor(() => expect(session.snapshotEvents().at(-1)?.type).toBe('turn/end'))
  expect(log).not.toHaveBeenCalledWith(expect.objectContaining({ event: 'mirror-failed' }))
  const timeline = await ticketTimeline(store, vmTicket, 'main', async id => {
    if (id !== session.id) throw new Error('VM is offline')
    return { events: session.snapshotEvents(), inheritedEventCount: 0 }
  })
  expect(timeline.roles).toContainEqual(expect.objectContaining({ roleId: 'lead', usageAvailable: true, model: model.model,
    contextWindow: 1000, peakContextTokens: 500, peakContextPct: 50, compactions: 1, totalTokens: 510 }))
})

it('serves the actual read-only route with 200 or 404', async () => {
  const { store } = fixture()
  type Handler = (req: object, res: object) => Promise<void>
  let handler: Handler | undefined
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } },
    sessionPersistence: { open: async () => { throw new Error('Session absent') } } } as unknown as Context
  const unregister = registerHttp(ctx, { store, ready: Promise.resolve(), masterId: 'main' } as HttpHost)
  resources.push(unregister)
  async function get(id: string) {
    let status = 0, text = ''
    await handler!({ method: 'GET', url: `/orchestrator/api/tickets/${id}/timeline`, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' } },
      { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) }
  }
  expect(await get('test')).toMatchObject({ status: 200, body: { ticketId: 'test', totalTokens: 0, sessionCount: 4 } })
  expect(await get('unknown')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
})

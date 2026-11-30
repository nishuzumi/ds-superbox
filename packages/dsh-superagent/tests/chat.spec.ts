import { describe, expect, it } from 'vitest'
import type { OutboundMessage } from '../src/core/index.ts'
import { ROUTER_PRESET, WORKER_PRESET } from '../src/app/sessions.ts'
import { chatKind } from '../src/sources/chat.ts'
import { actorOf, CHAT_KV, chatTrigger, firstStepWithInput, REPLY_EVENT, route, WAKE_TEXT, type ChatState, type InboxAgent, type InboxMessage } from '../src/sources/chat-store.ts'
import type { SourceContext } from '../src/sources/host.ts'

// The main-Session chat Source: which messages become requests, who sent them, their Trigger, and the replies' way back.
function memoryState(): ChatState {
  const data = new Map<string, unknown>()
  return {
    get: key => data.get(key) as never,
    set: (key, value) => { if (value === undefined) data.delete(key); else data.set(key, value) },
    keys: family => [...data.keys()].filter(name => name.startsWith(family.prefix)) as never,
  }
}
/** An Agent whose inbox holds `message` in the list a queue (`next-turn`) or a steer (`next-step`) puts it in. */
function agentWith(message: InboxMessage, list: 'next-turn' | 'next-step', preset = ROUTER_PRESET): InboxAgent {
  return { id: 'orchestrator-1', session: { header: { agentPreset: preset } },
    inbox: { nextTurn: list === 'next-turn' ? [message] : [], nextStep: list === 'next-step' ? [message] : [], remove: () => true } }
}
const message = (over: Partial<InboxMessage> = {}): InboxMessage =>
  ({ id: 'm1', role: 'user', content: [{ type: 'text', text: 'append via-chat-source to README' }], source: { kind: 'user', principal: { kind: 'manager', id: 'chief' } }, ...over })

describe('routing by delivery mode', () => {
  it('takes a person\'s queued message to the main Session as a request', () => {
    expect(route(agentWith(message(), 'next-turn'), message(), ROUTER_PRESET)).toBe('request')
  })
  it('leaves a steered message to the model as a correction of the running turn', () => {
    expect(route(agentWith(message(), 'next-step'), message(), ROUTER_PRESET)).toBe('pass')
  })
  it('takes a queued wake marker as a wake, not a request, and a steered one as a plain message', () => {
    const wake = message({ content: [{ type: 'text', text: WAKE_TEXT }] })
    expect(route(agentWith(wake, 'next-turn'), wake, ROUTER_PRESET)).toBe('wake')
    expect(route(agentWith(wake, 'next-step'), wake, ROUTER_PRESET)).toBe('pass')
  })
  it('never touches dsh-superagent\'s own messages, other Sessions, or a message without text', () => {
    const own = message({ source: { kind: 'dsh-superagent' } })
    expect(route(agentWith(own, 'next-turn'), own, ROUTER_PRESET)).toBe('pass')
    expect(route(agentWith(message(), 'next-turn', WORKER_PRESET), message(), ROUTER_PRESET)).toBe('pass')
    const empty = message({ content: [{ type: 'text', text: '  ' }] })
    expect(route(agentWith(empty, 'next-turn'), empty, ROUTER_PRESET)).toBe('pass')
  })
})

describe('sender identity', () => {
  it('names a restricted Peer by its principal id and the owner by the configured name', () => {
    expect(actorOf(message(), 'owner')).toBe('chief')
    expect(actorOf(message({ source: { kind: 'user' } }), 'owner')).toBe('owner')
    expect(actorOf(message({ source: { kind: 'user', principal: { kind: 'owner' } } }), 'boss')).toBe('boss')
  })
  it('does not let a Peer pass as the owner, or carry an id the Policy cannot list', () => {
    expect(actorOf(message({ source: { kind: 'user', principal: { kind: 'manager', id: 'owner' } } }), 'owner')).toBe('unnamed-manager')
    expect(actorOf(message({ source: { kind: 'user', principal: { kind: 'manager', id: 'a b' } } }), 'owner')).toBe('unnamed-manager')
    expect(actorOf(message({ source: { kind: 'user', principal: { kind: 'manager' } } }), 'owner')).toBe('unnamed-manager')
  })
  it('makes a request a direct request from a human sender, on its own conversation in the main Session', () => {
    const trigger = chatTrigger({ id: 'r1', session: 'orchestrator-1', actor: 'chief', text: 'do it', at: '2026-01-01T00:00:00.000Z' })
    expect(trigger).toMatchObject({ source: 'chat', human: true, addressed: 'direct', actor: { source: 'chat', id: 'chief' }, threads: [{ source: 'chat', id: 'r1' }],
      channel: { source: 'chat', thread: 'chat:r1', address: { thread: 'r1', session: 'orchestrator-1' } }, meta: { thread: 'r1', messageId: 'r1' } })
  })
})

describe('chat kind', () => {
  const outbound = (thread: string, id = 'o1'): OutboundMessage => ({ id, kind: 'reply', text: 'done', ticketId: 't1',
    channel: { source: 'chat', thread: `chat:${thread}`, address: { thread, session: 'orchestrator-1' } } }) as unknown as OutboundMessage
  function kindOn(state: ChatState) {
    const appended: { session: string; type: string; data: Record<string, unknown> }[] = []
    const kind = chatKind(() => ({ state }) as unknown as SourceContext, async (session, type, data) => { appended.push({ session, type, data }); return true })
    return { kind, appended, send: (m: OutboundMessage) => kind.channel!.send({ commands: undefined as never }, m) }
  }
  it('is opt-in: a deployment that only loads the plugin keeps its main Session as it was', () => {
    expect(kindOn(memoryState()).kind.enabledByDefault).toBe(false)
  })
  it('writes a reply into the main Session once, and reports a request it never stored as gone', async () => {
    const state = memoryState()
    state.set(CHAT_KV.request('r1'), { id: 'r1', session: 'orchestrator-1', actor: 'chief', text: 'do it', at: '2026-01-01T00:00:00.000Z' })
    const { send, appended } = kindOn(state)
    expect(await send(outbound('r1'))).toBe('sent')
    expect(await send(outbound('r1'))).toBe('sent')
    expect(appended).toEqual([{ session: 'orchestrator-1', type: REPLY_EVENT, data: expect.objectContaining({ thread: 'r1', id: 'o1', kind: 'reply', text: 'done', ticketId: 't1' }) }])
    expect(state.get(CHAT_KV.replies('r1'))).toHaveLength(1)
    expect(await send(outbound('missing'))).toBe('gone')
  })
  it('gives assessments the request and the replies, naming the agent\'s as a bot\'s', async () => {
    const state = memoryState()
    state.set(CHAT_KV.request('r1'), { id: 'r1', session: 'orchestrator-1', actor: 'chief', text: 'do it', at: '2026-01-01T00:00:00.000Z' })
    const { kind, send } = kindOn(state)
    await send(outbound('r1'))
    const trigger = chatTrigger(state.get(CHAT_KV.request('r1'))!)
    const page = await kind.threadContext!.read(undefined as never, trigger, 'thread', undefined, { owner: 'owner' })
    expect(page.messages.map(item => [item.from, item.text, item.bot ?? false])).toEqual([['chief', 'do it', false], ['agent', 'done', true]])
    expect((await kind.threadContext!.read(undefined as never, trigger, 'root', undefined, { owner: 'owner' })).messages).toHaveLength(1)
  })
})

/**
 * The order rc.3 `dsh-agent-loop` runs a prompt in (lib/index.js): `send` inserts the message (the `agent/inbox/inserted`
 * listener runs inside the insertion) and then wakes the driver, which opens a turn at once when the agent was idle; the first
 * step claims what is pending and runs the `agent/pre-step` waterfall. `dsh-time-context` wraps the chat Source's listener: it
 * takes the decision from `next()` and, once its refresh interval has passed (`stale`), appends a time snapshot to an `enter`
 * decision, leaving a `reject` alone. A step with any message is a model call; a rejected first step ends the turn.
 * `busy` is turn 53's case: a driver was already about to open a turn when the message came in (right after a resume).
 */
class LoopModel {
  status: 'idle' | 'running' = 'idle'
  nextTurn: InboxMessage[] = []
  modelCalls = 0
  turns: string[] = []
  constructor(private readonly preset: string, private readonly stale: boolean,
    private readonly inserted: (agent: LoopModel, message: InboxMessage) => void,
    private readonly preStep: (main: boolean, step: number, claimed: InboxMessage[], next: () => Promise<{ kind: string; messages?: unknown[] }>) => Promise<{ kind: string; messages?: unknown[] }>) {}
  get agent(): InboxAgent {
    return { id: 'orchestrator-1', session: { header: { agentPreset: this.preset } }, inbox: { nextTurn: this.nextTurn, nextStep: [],
      remove: id => { const at = this.nextTurn.findIndex(item => item.id === id); if (at < 0) return false; this.nextTurn.splice(at, 1); return true } } }
  }
  /** A queued prompt (`followup`): insert, then wake; with `busy`, a driver is already running and opens the turn itself. */
  async queue(message: InboxMessage, busy = false): Promise<void> {
    if (busy) this.status = 'running'
    this.nextTurn.push(message)
    this.inserted(this, message)
    if (this.status !== 'idle' && !busy) return
    this.status = 'running'
    try {
      const claimed = this.nextTurn.splice(0)
      // dsh-time-context (outer) around the chat Source (inner) around DSH's own default.
      const inner = () => this.preStep(this.preset === ROUTER_PRESET, 1, claimed, async () => ({ kind: 'enter', messages: claimed }))
      const outer = async () => { const decision = await inner(); return decision.kind === 'reject' || !this.stale ? decision : { ...decision, messages: [...decision.messages ?? [], { timeContext: true }] } }
      const decision = await outer()
      if (decision.kind === 'reject') this.turns.push('blocked')
      else if ((decision.messages ?? []).length === 0) this.turns.push('completed')
      else { this.modelCalls++; this.turns.push('model') }
    } finally { this.status = 'idle' }
  }
}
/** The chat Source's insertion listener (chat.ts) on the loop model: route, then take the message out. */
const takeOut = (loop: LoopModel, item: InboxMessage) => {
  const agent = loop.agent
  if (route(agent, item, ROUTER_PRESET) !== 'pass') agent.inbox.remove(item.id)
}
const queued = {
  'a request while idle (turn 40)': message(),
  'a wake marker': message({ content: [{ type: 'text', text: WAKE_TEXT }] }),
  'a request from a sender the Policy does not list': message({ source: { kind: 'user', principal: { kind: 'manager', id: 'intruder' } } }),
}

describe('a turn with no input on the main Session', () => {
  it('reproduces turns 40 and 94: without the rule the empty turn calls the model exactly when the time snapshot is due', async () => {
    // An empty `enter` (the rule's earlier form) is not enough: the outer time snapshot still turns it into a model call.
    const entered = new LoopModel(ROUTER_PRESET, true, takeOut, async (main, step, claimed, next) => main && step === 1 && claimed.length === 0 ? { kind: 'enter', messages: [] } : next())
    await entered.queue(message())
    expect(entered.modelCalls).toBe(1)
    for (const [changed, calls] of [[true, 1], [false, 0]] as const) {
      const loop = new LoopModel(ROUTER_PRESET, changed, takeOut, (_m, _s, _c, next) => next())
      await loop.queue(message())
      expect(loop.nextTurn).toEqual([])
      expect(loop.modelCalls).toBe(calls)
    }
  })
  for (const [name, item] of Object.entries(queued)) {
    it(`never calls the model for ${name}, idle or with a driver already running, whether or not the time snapshot is due, five times running`, async () => {
      for (const changed of [true, false]) for (const busy of [false, true]) {
        const loop = new LoopModel(ROUTER_PRESET, changed, takeOut, firstStepWithInput)
        for (let run = 0; run < 5; run++) await loop.queue({ ...item, id: `m${run}` }, busy)
        expect(loop.modelCalls).toBe(0)
        expect(loop.turns).toEqual(Array(5).fill('blocked'))
      }
    })
  }
  it('lets a first step that claims anything enter as usual, and leaves later steps and other Sessions alone', async () => {
    const next = async () => ({ kind: 'enter' as const, messages: ['context'] })
    expect(await firstStepWithInput(true, 1, ['steered'], next)).toEqual({ kind: 'enter', messages: ['context'] })
    expect(await firstStepWithInput(true, 2, [], next)).toEqual({ kind: 'enter', messages: ['context'] })
    expect(await firstStepWithInput(false, 1, [], next)).toEqual({ kind: 'enter', messages: ['context'] })
    expect(await firstStepWithInput(true, 1, [], next)).toEqual({ kind: 'reject' })
    const worker = new LoopModel(WORKER_PRESET, true, takeOut, firstStepWithInput)
    await worker.queue(message())
    expect(worker.modelCalls).toBe(1)
  })
})

it('makes a message sent straight into a ticket a direct chat Trigger on the Thread of the request that started it', async () => {
  const { chatFollowupTrigger } = await import('../src/sources/chat-store.ts')
  const trigger = chatFollowupTrigger({ id: 'm2', thread: 'r1', session: 'orchestrator-1', actor: 'chief', text: '按钮再大一点', at: '2026-11-11T00:00:00.000Z', ticketId: 'f'.repeat(32) })
  expect(trigger).toMatchObject({ source: 'chat', threads: [{ source: 'chat', id: 'r1' }], actor: { source: 'chat', id: 'chief' }, human: true, addressed: 'direct', text: '按钮再大一点',
    channel: { source: 'chat', thread: 'chat:r1', address: { thread: 'r1', session: 'orchestrator-1' } }, meta: { thread: 'r1', messageId: 'm2' } })
  // Its own id, so it is a new message on that Thread, not the request again.
  const { chatTrigger } = await import('../src/sources/chat-store.ts')
  expect(trigger.id).not.toBe(chatTrigger({ id: 'r1', session: 'orchestrator-1', actor: 'chief', text: 'x', at: 'x' }).id)
})

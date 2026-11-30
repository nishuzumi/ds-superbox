/**
 * Main-Session chat Source: a person who talks to the main Session (such as a total manager over DSH's own Session API) hands
 * it work by queueing a message; the message becomes a Trigger of this Source and goes through admission like any other
 * request, and the acknowledgement and result come back into the main Session as `dsh-superagent/chat-reply` events. A steered
 * message stays a correction of the running turn. The routing rule lives in `chat-store.ts`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { appendPluginRecord, type SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { ROUTER_PRESET } from '../app/sessions.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { ContextMessage, SourceKind } from './kind.ts'
import { actorOf, CHAT_KV, chatTrigger, firstStepWithInput, messageText, REPLY_EVENT, REQUEST_EVENT, route, SOURCE, storeReply, WAKE_EVENT, type ChatRequest, type InboxAgent, type InboxMessage }
  from './chat-store.ts'
import { pause } from './poll.ts'

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    /** A message queued into the main Session became the request of Thread `chat:<thread>` (see chat-store.ts). */
    'plugin:dsh-superagent/chat-request': { thread: string; actor: string; text: string; at: string }
    /** An acknowledgement, reply or notice to the request of Thread `chat:<thread>`. */
    'plugin:dsh-superagent/chat-reply': { thread: string; id: string; kind: string; text: string; at: string; ticketId?: string }
    /** A person's message sent straight into the ticket of Thread `chat:<thread>` (chat-store.ts FOLLOWUP_EVENT). */
    'plugin:dsh-superagent/chat-followup': { thread: string; id: string; actor: string; text: string; at: string; ticketId: string }
    /** A queued wake marker (WAKE_TEXT) started the next turn; it makes no request. */
    'plugin:dsh-superagent/chat-wake': { actor: string; at: string }
  }
}

const ChatConfigSchema = z.object({ owner: z.string().trim().regex(/^[A-Za-z0-9._-]+$/, 'letters, digits, dot, underscore or dash').default('owner') }).strict()
export type ChatConfig = z.infer<typeof ChatConfigSchema>

/** Appends one event to a Session's log; the plugin resolves the Session through DSH's session controller. */
export type AppendToSession = (sessionId: string, type: string, data: Record<string, unknown>) => Promise<boolean>

export function chatKind(source: () => SourceContext | undefined, append: AppendToSession): SourceKind<ChatConfig> {
  const state = () => {
    const context = source()
    if (!context) throw new Error('The chat Source is not running yet')
    return context.state
  }
  const asMessage = (request: ChatRequest): ContextMessage => ({ id: request.id, from: request.actor, at: request.at, text: request.text })
  return {
    kind: SOURCE,
    // Opt-in: the shared bundle loads this plugin everywhere, and while it is on, a queued message to the main Session from a
    // sender the Policy does not list is taken out and ignored. A deployment without it stored keeps its main Session as it was.
    enabledByDefault: false,
    title: { zh: '主会话聊天', en: 'Main Session chat' },
    description: { zh: '在主会话里排队（queue）发来的消息算请求，走评估、决定、工单；插话（steer）的消息照常交给模型。回复写回主会话。', en: 'Messages queued into the main Session are requests that go through assessment, decision and tickets; steered messages reach the model as typed. Replies are written back into the main Session.' },
    schema: ChatConfigSchema,
    fields: [
      { key: 'owner', type: 'text', pattern: '[A-Za-z0-9._\\-]+', label: { zh: '所有者的名称', en: 'Owner name' },
        hint: { zh: 'DSH 所有者（浏览器或 API 登录）发来的消息记在这个名称下；受限身份用它自己的 id。', en: 'Messages from the DSH owner (browser or API login) are recorded under this name; a restricted Peer uses its own id.' } },
    ],
    health: ['chat'],
    channel: {
      send: async (_host, outbound) => {
        const thread = outbound.channel.address.thread ?? '', session = outbound.channel.address.session ?? ''
        const reply = { id: outbound.id, kind: outbound.kind, text: outbound.text, at: new Date().toISOString() }
        const known = state().get(CHAT_KV.replies(thread))?.some(item => item.id === outbound.id)
        if (!storeReply(state(), thread, reply)) return 'gone'
        if (!known && !await append(session, REPLY_EVENT, { thread, ...reply, ...outbound.ticketId ? { ticketId: outbound.ticketId } : {} })) return 'gone'
        return 'sent'
      },
      link: address => ({ url: '', label: { zh: `主会话请求 ${address.thread ?? ''}`, en: `Main Session request ${address.thread ?? ''}` } }),
    },
    threadContext: {
      messageId: trigger => String(trigger.meta.messageId ?? ''),
      read: async (_commands, trigger, part) => {
        const thread = String(trigger.meta.thread ?? '')
        const request = state().get(CHAT_KV.request(thread))
        if (!request || part === 'parent') return { messages: [], body: { messages: [] } }
        const replies = (state().get(CHAT_KV.replies(thread)) ?? []).map(reply => ({ id: reply.id, from: 'agent', at: reply.at, text: reply.text, bot: true as const }))
        const messages = part === 'root' ? [asMessage(request)] : [asMessage(request), ...replies]
        return { messages, body: { messages } }
      },
    },
    find: query => {
      const id = /^chat:([A-Za-z0-9_-]+)$/.exec(query.trim())?.[1]
      return { threads: id ? [`${SOURCE}:${id}`] : [], terms: [] }
    },
    policy: {
      schema: z.object({ allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9._-]+$/), name: z.string().optional() }).strict()).default([]) }).strict(),
      fields: [{ key: 'allowed', type: 'rows', label: { zh: '能在主会话里派活的人', en: 'Senders that may hand work over the main Session' },
        columns: [{ key: 'id', type: 'text', label: { zh: '身份 id', en: 'Identity id' }, pattern: '[A-Za-z0-9._\\-]+' }] }],
      explicit: { zh: '名单里的人排队发进主会话的消息。', en: 'A message a listed sender queues into the main Session.' },
    },
  }
}

export const name = 'dsh-superagent-chat'
export const inject = ['orchestrator', 'sessionController']
export function apply(ctx: Context): void {
  let source: SourceContext | undefined
  const append: AppendToSession = async (sessionId, type, data) => {
    const resolved = await ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in resolved) return false
    // The record types are declared in PluginRecordMap above; `type` is one of them.
    appendPluginRecord(resolved.agent.session, type as typeof REPLY_EVENT, data as never)
    return true
  }
  const kind = chatKind(() => source, append)
  ctx.effect(() => ctx.orchestrator.sources.register(kind), 'chat: source kind')
  ctx.effect(() => {
    source = sourceContext(ctx.orchestrator, kind)
    const running = source
    const controller = new AbortController()
    const watching = watch(running, controller.signal).catch((error: unknown) => { running.report('chat', { state: 'error', detail: String(error) }) })
    // A person's queued message to the main Session becomes a request; it is taken out of the inbox synchronously, before the
    // turn the same prompt wakes can claim it.
    const off = ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      const config = running.configured() ? running.config<{ owner: string }>(SOURCE) : undefined
      if (!config) return
      const inbox = agent as unknown as InboxAgent, item = message as unknown as InboxMessage
      const routed = route(inbox, item, ROUTER_PRESET)
      if (routed === 'pass' || !inbox.inbox.remove(item.id)) return
      if (routed === 'wake') { void append(inbox.id, WAKE_EVENT, { actor: actorOf(item, config.owner), at: new Date().toISOString() }); return }
      const request: ChatRequest = { id: item.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64), session: inbox.id, actor: actorOf(item, config.owner),
        text: messageText(item), at: new Date().toISOString() }
      running.state.set(CHAT_KV.request(request.id), request)
      // The prompt that queued the message still wakes the Session (DSH starts the turn right after this listener). When the
      // Session was idle, that turn finds nothing and ends; a candidate delivered while it runs would be left waiting in the
      // queue with no turn to take it up, so the request goes to the Engine once that turn has ended. A turn already running
      // takes the candidate at its next step.
      const idle = (agent as unknown as { status?: string }).status === 'idle'
      const settled = idle ? new Promise<void>(resolve => setTimeout(resolve, 0)).then(() => (agent as unknown as { whenIdle(): Promise<void> }).whenIdle()) : Promise.resolve()
      void settled.then(() => append(inbox.id, REQUEST_EVENT, { thread: request.id, actor: request.actor, text: request.text, at: request.at }))
        .then(() => running.receive(chatTrigger(request)))
        .then(() => running.threads.describe(`${SOURCE}:${request.id}`, { label: request.text.split('\n', 1)[0]!.slice(0, 80) }))
        .catch((error: unknown) => { running.report('chat', { state: 'error', detail: `request ${request.id}: ${String(error)}`, at: new Date().toISOString() }) })
    })
    // A turn that finds nothing to read on the main Session (the one a taken-out message opens) ends without a model call;
    // DSH's own pre-step would otherwise call the model with only the runtime context (firstStepWithInput).
    // Only while this Source is on: with it off nothing is taken out, and the main Session keeps DSH's own behaviour.
    const on = () => running.configured() && running.config(SOURCE) !== undefined
    const offStep = ctx.on('agent/pre-step', (payload, next) =>
      firstStepWithInput((payload.agent as unknown as InboxAgent).session.header.agentPreset === ROUTER_PRESET && on(), payload.step, payload.messages, next))
    return async () => { off(); offStep(); controller.abort(); await watching; source = undefined }
  }, 'chat: requests')
}
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  while (!signal.aborted) {
    if (!ctx.configured()) ctx.report('chat', health('paused', 'setupPending'))
    else if (!ctx.config(SOURCE)) ctx.report('chat', health('paused', 'sourceOff'))
    else ctx.report('chat', { state: 'ready', detail: 'Taking queued main-Session messages as requests', at: new Date().toISOString() })
    await pause(10_000, signal)
  }
}

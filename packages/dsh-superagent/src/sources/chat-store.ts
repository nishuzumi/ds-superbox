/**
 * Main-Session chat Source: the routing rule for a person's message typed into the main Session, its Trigger, and the
 * records it keeps. Shared by the Source plugin (`chat.ts`) and its tests.
 *
 * Routing by delivery mode: a message a person **queues** into the main Session (`next-turn`) is a request, which this Source
 * takes out of the Session's inbox and hands to the Engine as a Trigger (Eval → decide → Ticket); a message a person **steers**
 * into the running turn (`next-step`) is a correction of that turn and reaches the model as typed. Messages of dsh-superagent's
 * own (`source.kind !== 'user'`) and messages to any other Session are never touched.
 */
import { key, type Trigger } from '../core/index.ts'
import { family } from '../kv.ts'
import type { SourceContext } from './host.ts'

export const SOURCE = 'chat'
/**
 * The Session record a reply to a chat request is written as, so whoever follows the main Session reads it in the same
 * conversation. Records are DSH plugin records (`plugin:` types, marked ignorable): a Session holding an event type DSH does
 * not know refuses to resume unless the event is ignorable, and plugin records never enter the model-visible surface.
 */
export const REPLY_EVENT = 'plugin:dsh-superagent/chat-reply'
/** The Session record noting that a queued message became a request, in place of the user message the model would have read. */
export const REQUEST_EVENT = 'plugin:dsh-superagent/chat-request'
export type ChatState = SourceContext['state']

/** One request a person queued into the main Session. Its own conversation (Thread `chat:<id>`) holds it and the replies to it. */
export interface ChatRequest { id: string; session: string; actor: string; text: string; at: string }
export interface ChatReply { id: string; kind: string; text: string; at: string }
export const CHAT_KV = {
  request: family<ChatRequest, [id: string]>('chat-request:'),
  replies: family<ChatReply[], [id: string]>('chat-replies:'),
}

/** The parts of a DSH user message this Source reads. */
export interface InboxMessage {
  id: string
  role: string
  content: readonly { type: string; text?: string }[]
  source: { kind: string; principal?: { kind: string; id?: string } }
}
/** The parts of an Agent this Source reads: its id, its preset, and its two pending lists. */
export interface InboxAgent {
  id: string
  session: { header: { agentPreset?: string } }
  inbox: { nextTurn: readonly { id: string }[]; nextStep: readonly { id: string }[]; remove(id: string): boolean }
}

/**
 * The text of a queued message that only wakes the main Session: DSH does not resume a queue left behind by a cancel (rc.3
 * resumes only messages sent after the abort), so the total manager queues this to start the next turn. It is taken out like
 * a request, and the turn its prompt opens claims what was waiting; it makes no request.
 */
export const WAKE_TEXT = '[dsh-superagent:wake]'
/** The Session event recording a wake. */
export const WAKE_EVENT = 'plugin:dsh-superagent/chat-wake'

/**
 * Keeps a turn with no input on the main Session from calling the model. DSH inserts a prompted message and then wakes the
 * agent (rc.3 `dsh-agent-loop` `send`); that wake opens a turn even when this Source has already taken the message out (a
 * request, a wake marker, or a request from a sender the Policy does not list), and so does a driver that was already about
 * to open a turn. The first step of such a turn claims nothing, but other `agent/pre-step` listeners wrap this one and add
 * their own messages to whatever it decides: rc.3 `dsh-time-context` appends a time snapshot to any `enter` decision once its
 * refresh interval has passed (lib/index.js:215-227), so an `enter` with no messages still became a model call after a long
 * idle (turn 40, turn 94). It leaves a `reject` as it is (index.js:217). So on the main Session a first step that claims
 * nothing is rejected: the turn ends (`blocked`) with no step and no model call. A first step that claims anything (a steer, a
 * candidate, a notice) enters as usual, as does every later step and every other Session.
 */
export async function firstStepWithInput<D>(main: boolean, step: number, claimed: readonly unknown[], next: () => Promise<D>): Promise<D | { kind: 'reject' }> {
  return main && step === 1 && claimed.length === 0 ? { kind: 'reject' } : next()
}

/** The text of a message, or '' when it holds no text. */
export const messageText = (message: InboxMessage): string => message.content.flatMap(part => part.type === 'text' && part.text ? [part.text] : []).join('\n').trim()

/**
 * What to do with a message that entered an inbox: `request` takes it as a chat request, `pass` leaves it to the model.
 * Only a person's queued text message to the main Session is a request; a steered one passes, as does everything else.
 * A person's message steered while the turn is already aborting lands in `next-turn` (DSH's own rule) and counts as queued.
 */
export function route(agent: InboxAgent, message: InboxMessage, mainPreset: string): 'request' | 'wake' | 'pass' {
  if (agent.session.header.agentPreset !== mainPreset || message.role !== 'user' || message.source.kind !== 'user') return 'pass'
  const text = messageText(message)
  if (!text || !agent.inbox.nextTurn.some(item => item.id === message.id)) return 'pass'
  return text === WAKE_TEXT ? 'wake' : 'request'
}

/**
 * Who sent a message: the principal id of a non-owner Peer (DSH stamps it on the message source), or the configured owner name
 * for the owner, whose messages DSH records without a principal. A principal without an id is nobody the Policy can list.
 */
export function actorOf(message: InboxMessage, owner: string): string {
  const principal = message.source.principal
  if (!principal || principal.kind === 'owner') return owner
  // A Peer named like the owner must not pass as the owner.
  const named = typeof principal.id === 'string' && /^[A-Za-z0-9._-]+$/.test(principal.id) && principal.id !== owner
  return named ? principal.id! : `unnamed-${principal.kind}`
}

/** The Trigger of one chat request: a direct request from its sender, on its own conversation. */
export function chatTrigger(request: ChatRequest): Trigger {
  return { id: key('chat-message', request.id), source: SOURCE, threads: [{ source: SOURCE, id: request.id }],
    actor: { source: SOURCE, id: request.actor }, human: true, addressed: 'direct', at: request.at, text: request.text,
    channel: { source: SOURCE, thread: `${SOURCE}:${request.id}`, address: { thread: request.id, session: request.session } },
    meta: { thread: request.id, messageId: request.id, session: request.session } }
}

/** The Session record of a person's message sent straight into a ticket (`tickets/:id/messages`), on its request's Thread. */
export const FOLLOWUP_EVENT = 'plugin:dsh-superagent/chat-followup'
/** A person's later message on the Thread of an earlier chat request, sent straight into the ticket that request started. */
export interface ChatFollowup { id: string; thread: string; session: string; actor: string; text: string; at: string; ticketId: string }
/**
 * The Trigger of a follow-up: a direct message from its sender on the earlier request's own Thread, so the ticket that follows
 * that Thread decides it as any follow-up (an ended one resumes), and replies go back to the same Thread.
 */
export function chatFollowupTrigger(message: ChatFollowup): Trigger {
  return { id: key('chat-message', message.id), source: SOURCE, threads: [{ source: SOURCE, id: message.thread }],
    actor: { source: SOURCE, id: message.actor }, human: true, addressed: 'direct', at: message.at, text: message.text,
    channel: { source: SOURCE, thread: `${SOURCE}:${message.thread}`, address: { thread: message.thread, session: message.session } },
    meta: { thread: message.thread, messageId: message.id, session: message.session } }
}

/** Stores a reply once by ID; answers false when the request was never stored. */
export function storeReply(state: ChatState, thread: string, reply: ChatReply): boolean {
  if (!state.get(CHAT_KV.request(thread))) return false
  const replies = state.get(CHAT_KV.replies(thread)) ?? []
  if (!replies.some(item => item.id === reply.id)) state.set(CHAT_KV.replies(thread), [...replies, reply])
  return true
}

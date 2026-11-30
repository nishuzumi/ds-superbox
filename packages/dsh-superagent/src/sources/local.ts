/** Local Source: tasks and follow-ups submitted through the management panel or its HTTP routes, with the agent's replies stored beside them. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { ContextMessage, SourceKind } from './kind.ts'
import { appendEntry, entriesOf, hasThread, SOURCE, threadOf } from './local-store.ts'
import { pause } from './poll.ts'

const LocalConfigSchema = z.object({ operator: z.string().trim().regex(/^[A-Za-z0-9._-]+$/, 'letters, digits, dot, underscore or dash').default('me') }).strict()
export type LocalConfig = z.infer<typeof LocalConfigSchema>

const message = (entry: ReturnType<typeof entriesOf>[number], operator: string): ContextMessage =>
  ({ id: entry.id, from: entry.role === 'user' ? operator : 'agent', at: entry.at, text: entry.text, ...entry.role === 'agent' ? { bot: true as const } : {} })

/**
 * Builds the Local Source kind. Replies and context come from the Source's own stored conversations, which the kind reaches
 * through `source`, the Source context the plugin builds once the kind is registered.
 */
export function localKind(source: () => SourceContext | undefined): SourceKind<LocalConfig> {
  const state = () => {
    const context = source()
    if (!context) throw new Error('The Local Source is not running yet')
    return context.state
  }
  return {
    kind: SOURCE,
    title: { zh: '本地任务', en: 'Local tasks' },
    description: { zh: '在面板或通过 HTTP 接口提交的任务和追问；智能体的回复和进度写回本地，在面板里看。不需要 GitHub 或飞书。', en: 'Tasks and follow-ups submitted in the panel or through its HTTP routes; the agent\'s replies and progress are stored locally and shown in the panel. Needs neither GitHub nor Feishu.' },
    schema: LocalConfigSchema,
    fields: [
      { key: 'operator', type: 'text', pattern: '[A-Za-z0-9._\\-]+', label: { zh: '提交者名称', en: 'Submitter name' },
        hint: { zh: '面板和 HTTP 接口提交的任务都记在这个名称下。要让它们成为明确的请求，请把同一个名称加进策略里本地来源的“能发起工作的人”。', en: 'Tasks submitted in the panel or over HTTP are recorded under this name. For them to count as explicit requests, add the same name to the Policy\'s list of people who may originate work for the Local Source.' } },
    ],
    health: ['local'],
    channel: {
      // Delivery is idempotent by message ID; a conversation that was never stored cannot receive replies.
      send: async (_host, outbound) => {
        const thread = outbound.channel.address.thread ?? ''
        if (!thread || !hasThread(state(), thread)) return 'gone'
        appendEntry(state(), thread, { id: outbound.id, role: 'agent', kind: outbound.kind, text: outbound.text, at: new Date().toISOString() })
        return 'sent'
      },
      link: address => ({ url: '', label: { zh: `本地任务 ${address.thread ?? ''}`, en: `Local task ${address.thread ?? ''}` } }),
    },
    threadContext: {
      messageId: trigger => String(trigger.meta.messageId ?? ''),
      read: async (_commands, trigger, part, _cursor, config) => {
        const thread = String(trigger.meta.thread ?? '')
        const entries = entriesOf(state(), thread).map(entry => message(entry, config.operator))
        if (part === 'parent') return { messages: [], body: { messages: [] } }
        const messages = part === 'root' ? entries.slice(0, 1) : entries
        return { messages, body: { title: threadOf(state(), thread)?.title ?? '', messages } }
      },
    },
    find: query => {
      const id = /^local:([A-Za-z0-9_-]+)$/.exec(query.trim())?.[1]
      return { threads: id ? [`${SOURCE}:${id}`] : [], terms: [] }
    },
    policy: {
      schema: z.object({ allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9._-]+$/) }).strict()).default([]) }).strict(),
      fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的提交者', en: 'Submitters that may originate work' },
        columns: [{ key: 'id', type: 'text', label: { zh: '名称', en: 'Name' }, pattern: '[A-Za-z0-9._\\-]+' }] }],
      explicit: { zh: '名单里的提交者在面板或 HTTP 接口里提交的任务和追问。', en: 'A task or follow-up that a submitter on the list sends in the panel or over HTTP.' },
    },
    environment: {
      variables: [{ key: 'DSH_SUPERAGENT_LOCAL_THREAD', description: { zh: '接下工单的本地任务会话 ID；工单不是从本地任务来的时为空', en: 'ID of the local task conversation that started the ticket; empty when the ticket did not start there' } }],
      values: ({ trigger }) => ({ DSH_SUPERAGENT_LOCAL_THREAD: trigger?.source === SOURCE ? String(trigger.meta.thread ?? '') : '' }),
    },
  }
}

export const name = 'dsh-superagent-local'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  let source: SourceContext | undefined
  const kind = localKind(() => source)
  ctx.effect(() => ctx.orchestrator.sources.register(kind), 'local: source kind')
  ctx.effect(() => {
    source = sourceContext(ctx.orchestrator, kind)
    const running = source
    const controller = new AbortController()
    const watching = watch(running, controller.signal).catch((error: unknown) => { running.report('local', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await watching; source = undefined }
  })
}
/** The Source has nothing to poll: submissions arrive through the HTTP routes, so this only keeps the health entry current. */
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  while (!signal.aborted) {
    if (!ctx.configured()) ctx.report('local', health('paused', 'setupPending'))
    else if (!ctx.config(SOURCE)) ctx.report('local', health('paused', 'sourceOff'))
    else ctx.report('local', { state: 'ready', detail: 'Accepting tasks from the panel and HTTP routes', at: new Date().toISOString() })
    await pause(10_000, signal)
  }
}

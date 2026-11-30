/** Resolves and seeds per-role default models on newly created sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { BlockAssembler, createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel } from '../policy.ts'

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/** Resolve a utility model from role settings, the DSH default, or the provider catalog. */
export async function resolveUtilityModel(ctx: Context, preferred: RoleModel | null, unavailable: string): Promise<ModelSelection> {
  if (preferred) return resolveRoleModel(ctx, preferred)
  const defaults = (typeof ctx.get === 'function' ? ctx.get('settings') : undefined) as
    { describe(options: { redactSecrets: boolean }): { ns: string; value: unknown }[] } | undefined
  const configured = defaults?.describe({ redactSecrets: true }).find(item => item.ns === 'agent-default-model')?.value as Partial<RoleModel> | undefined
  if (configured?.provider && configured.model) return resolveRoleModel(ctx, {
    provider: configured.provider, model: configured.model, ...(configured.reasoningEffort ? { reasoningEffort: configured.reasoningEffort } : {}),
  })
  for (const provider of typeof ctx.llm?.listProviders === 'function' ? ctx.llm.listProviders() : []) {
    const [model] = typeof ctx.llm?.listModels === 'function' ? await ctx.llm.listModels(provider.id) : []
    if (model) return ctx.llm.resolveCallConfig({ provider: provider.id, model: model.id })
  }
  throw new Error(unavailable)
}

/** Read text from a single utility model turn with no tools. */
export async function streamSingleTurnText(ctx: Context, selected: ModelSelection, system: string, prompt: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const assembler = new BlockAssembler()
  for await (const chunk of ctx.llm.stream({
    ...selected, system, messages: [createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } })],
    tools: [], signal,
  })) assembler.push(chunk)
  if (assembler.finish.kind === 'error') throw new Error(assembler.finish.failure.message || 'Utility model stream failed')
  const { content } = assembler.message({ ...selected, ...(assembler.replayState ? { replayState: assembler.replayState } : {}) })
  return content.filter(block => block.type === 'text').map(block => block.text).join('\n')
}

/** Parse plain or fenced JSON, allowing surrounding text around the expected shape. */
export function extractJsonBlock(raw: string, allowArray = false): unknown {
  const candidate = (/```(?:json)?\s*([\s\S]*?)```/i.exec(raw.trim())?.[1] ?? raw).trim()
  try { return JSON.parse(candidate) } catch (error) {
    for (const delimiters of allowArray ? ['[]', '{}'] : ['{}']) {
      const start = candidate.indexOf(delimiters.charAt(0))
      const end = candidate.lastIndexOf(delimiters.charAt(1))
      if (end > start && start >= 0) {
        try { return JSON.parse(candidate.slice(start, end + 1)) } catch { /* Try next delimiter pair. */ }
      }
    }
    throw error
  }
}

/** Seed a role's configured model onto a brand-new session before its first request, leaving later manual or durable selections intact. */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null): Promise<void> {
  if (!model) return
  if (agent.session.requestHeader() || agent.session.snapshotEvents().some(event => event.type === 'model/selection')) return
  const selected = await resolveRoleModel(ctx, model)
  // Avoid selectModel because it mutates the global DSH default; inject the selection for the initial request only.
  agent.session.append('model/selection', selected)
  let initial = true
  let assembled: ModelSelection | undefined
  agent.ctx.effect(() => {
    const disposers = [
      agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
        const selection = initial ? selected : undefined
        const result = await next()
        assembled = selection
        return selection ? { ...result, variables: { ...result.variables, provider: selection.provider, model: selection.model } } : result
      }, { prepend: true }),
      agent.ctx.on('agent/request', async (_payload, next) => {
        const result = await next()
        if (!assembled) return result
        const { reasoningEffort: _inherited, ...rest } = result
        return { ...rest, ...assembled }
      }, { prepend: true }),
      ctx.on('session/event', (session, event) => {
        if (session === agent.session && (event.type === 'request/header' || event.type === 'model/selection')) initial = false
      }),
    ]
    return () => disposers.forEach(dispose => dispose())
  })
  await ctx.sessionPersistence.flush()
}

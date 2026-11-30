/** Source message link resolution and candidate card assembly for the main Session. */
import type { Candidate, Ticket, Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { readFeishuLink } from '../sources/feishu-read.ts'
import { feishuRef, feishuSettings } from '../sources/feishu.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { triggerMessage } from '../executor/dsh.ts'
import { relatedTickets, ticketCard, triggerCard } from './cards.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'

export interface LinkHost {
  readonly store: Pick<Store, 'settings' | 'triggers' | 'threads' | 'tickets'>
  readonly links: TextCache
  readonly commands: Commands
  readonly sources: SourceRegistry
  readonly lifetime: AbortSignal
}

/** Resolves and caches a trigger's external message URL, falling back to a readable resource path when lookup fails. */
export async function sourceLink(host: LinkHost, trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }> {
  if (trigger.url) return { source_url: trigger.url }
  const ref = feishuRef(trigger)
  if (!ref) return {}
  const cacheKey = `${ref.chatId}:${ref.messageId}`
  const cached = host.links.get(cacheKey)
  if (cached) return { source_url: cached }
  let url: string
  try {
    const timeout = AbortSignal.timeout(feishuSettings(host.sources).linkTimeoutMs)
    url = await readFeishuLink(host.commands.withSignal(AbortSignal.any([signal ?? host.lifetime, timeout])), ref)
  } catch {
    host.lifetime.throwIfAborted()
    signal?.throwIfAborted()
    // Optional link enrichment may fail independently of the retained source message.
    return { source_url_read: `feishu/${trigger.id}/message` }
  }
  host.links.set(cacheKey, url)
  return { source_url: url }
}

export function repliedTo({ store, sources }: { store: Pick<Store, 'triggers'>; sources: Pick<SourceRegistry, 'repliesTo'> },
  trigger: Trigger): Trigger | undefined {
  const parent = sources.repliesTo(trigger)
  return parent === undefined ? undefined : store.triggers.get(parent)
}
function controlledRepositories(host: LinkHost): { repository: string; repositories: string[] } {
  const dep = host.commands.deployment
  const seen = new Set<string>(), repositories: string[] = []
  const add = (repo: string | undefined) => {
    if (!repo) return
    const lower = repo.toLowerCase()
    if (!seen.has(lower)) { seen.add(lower); repositories.push(repo) }
  }
  for (const repo of dep?.repositories ?? []) add(repo)
  add(dep?.repository)
  for (const repo of availableRepositories(host.store.settings().executor.environments)) {
    if (repo.includes('/')) add(repo)
  }
  return { repository: dep?.repository ?? repositories[0] ?? '', repositories }
}
/** Finds tickets subscribed to threads referenced in `trigger.text` (such as `#12`, `owner/repo#12`, or URLs) that are not already in `known`. */
function referencedTickets(host: LinkHost, trigger: Trigger, known: readonly Ticket[]): Ticket[] {
  const links = controlledRepositories(host)
  const threads = (trigger.text.match(/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+|https?:\/\/[^\s)>\]]+/g) ?? [])
    .flatMap(reference => host.sources.find(reference, links).threads)
  const ids = new Set(threads.flatMap(thread => host.store.threads.get(thread)?.subscriptions ?? []))
  for (const ticket of known) ids.delete(ticket.id)
  return [...ids].flatMap(id => host.store.tickets.get(id) ?? []).slice(0, 4)
}
function availableRepositories(environments: readonly { repo: { path: string; name?: string }; github?: { repository: string } }[] | undefined): string[] {
  const seen = new Set<string>(), out: string[] = []
  for (const env of environments ?? []) {
    const repo = env.github?.repository ?? env.repo.name ?? env.repo.path.split('/').at(-1)!.replace(/\.git$/, '')
    const lower = repo.toLowerCase()
    if (!seen.has(lower)) { seen.add(lower); out.push(repo) }
  }
  return out
}
/** Builds the main Session's candidate card with routing metadata, handback history, and related or referenced tickets. */
export async function candidateCard(host: LinkHost, candidate: Candidate) {
  const primary = candidate.triggers.at(-1)!
  const settings = host.store.settings()
  const repos = availableRepositories(settings.executor.environments)
  const repoMeta = typeof primary.meta.repository === 'string' && primary.meta.repository
    ? { repository: primary.meta.repository }
    : typeof primary.meta.defaultRepository === 'string' && primary.meta.defaultRepository
      ? { default_repository: primary.meta.defaultRepository }
      : {}
  const delivered = host.store.triggers.disposition(primary.id)?.fanout ?? []
  const referenced = referencedTickets(host, primary, candidate.tickets)
  // Triggers that a worker Session handed back as outside its ticket's scope, with the worker's reason.
  const handedBack = candidate.triggers.flatMap(trigger => (host.store.triggers.disposition(trigger.id)?.handbacks ?? [])
    .map(item => ({ trigger_id: trigger.id, ticket_id: item.ticketId, reason: item.reason })))
  // Format the primary trigger like a worker input (including the message it replies to) and summarize earlier batch triggers as cards.
  const others = candidate.triggers.filter(trigger => trigger.id !== primary.id)
  const hasDraft = candidate.tickets.some(ticket => !ticket.ended && (ticket.speculative?.state === 'running' || ticket.speculative?.state === 'draft_ready'))
  return { ...triggerMessage(primary, await sourceLink(host, primary), undefined, repliedTo(host, primary)), strength: candidate.strength,
    mode: settings.eval.mode, ...repoMeta, ...(repos.length > 1 ? { available_repositories: repos } : {}),
    ...others.length ? { batch: others.map(trigger => triggerCard(trigger)) } : {},
    ...handedBack.length ? { handed_back: handedBack } : {}, ...relatedTickets(candidate.tickets),
    ...(delivered.length ? { delivered_to: delivered } : {}), ...(referenced.length ? { referenced_tickets: referenced.map(ticketCard) } : {}),
    next_action: candidate.strength === 'explicit' ? (hasDraft ? 'Use orchestrator_route to promote a matching draft the person adopts, or route normally.' : 'Route it with orchestrator_route as dispatch says: accept, attach, stop or ignore.')
      : 'Ignore it with orchestrator_route if the card shows it touches no enabled rule; else assess it with orchestrator_eval, orchestrator_eval_read, then orchestrator_eval_decide.' }
}

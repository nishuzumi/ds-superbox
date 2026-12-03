/** Matches published releases to ticket pull requests and queues notices to the original conversation. */
import { z } from 'zod'
import { isActiveSpeculative, key, threadKey, type Ticket } from '../core/index.ts'
import { KV } from '../kv.ts'
import { readPull, pullRefOfThread } from './github-pull.ts'
import type { SourceContext } from './host.ts'

const Release = z.object({
  tag_name: z.string(),
  html_url: z.url(),
  published_at: z.iso.datetime().nullable(),
  draft: z.boolean(),
  prerelease: z.boolean().default(false),
  body: z.string().nullish(),
})
const CHANNELS = ['github', 'x', 'feishu', 'telegram']

const eligibleTicket = (ticket: Ticket): boolean =>
  !ticket.deleted && !isActiveSpeculative(ticket) && ticket.speculative?.state !== 'discarded'

function notifyTicketOrigin(ctx: SourceContext, repo: string, release: { tag_name: string; html_url: string }, ticket: Ticket, signal?: AbortSignal): void {
  const trigger = ctx.triggers.get(ticket.origin.triggerId)
  const channel = trigger?.channel
  if (!channel || !CHANNELS.includes(channel.source)) return
  const origin = trigger.threads[0]
  if (!origin) return
  const originKey = threadKey(origin)
  const id = JSON.stringify([repo, release.tag_name, originKey])
  const receipt = KV.github.releaseNotice(id)
  signal?.throwIfAborted()
  ctx.atomic(() => {
    if (ctx.state.get(receipt)) return
    ctx.notify({
      id: key('github-release', repo, release.tag_name, originKey),
      channel,
      text: `Released ${release.tag_name}\n${release.html_url}`,
      kind: 'notice',
      ticketId: ticket.id,
    })
    ctx.state.set(receipt, true)
  })
}

export async function pollReleases(ctx: SourceContext, repository: string, signal?: AbortSignal): Promise<void> {
  const repo = repository.toLowerCase()
  const cursorKey = KV.github.releaseCursor(repo)
  const initial = ctx.state.get(cursorKey)
  const started = new Date().toISOString()
  const releases = (await ctx.commands.withSignal(signal).forRepo(repository).pages(Release, 'releases?per_page=100'))
    .flatMap(release => !release.draft && !release.prerelease && release.published_at ? [{ ...release, at: new Date(release.published_at).toISOString() }] : [])
    .sort((a, b) => a.at.localeCompare(b.at))
  signal?.throwIfAborted()
  if (!initial) {
    const at = releases.at(-1)?.at ?? started
    ctx.state.set(cursorKey, { at, tags: releases.filter(release => release.at === at).map(release => release.tag_name) })
    return
  }
  const multiRepo = (ctx.deployment.repositories?.length ?? 0) > 1
  let cursor = initial
  for (const release of releases) {
    if (release.at < cursor.at || (release.at === cursor.at && cursor.tags.includes(release.tag_name))) continue
    const previous = cursor.at
    const next = { at: release.at, tags: [...(previous === release.at ? cursor.tags : []), release.tag_name] }
    const body = release.body ?? ''
    const mentioned = new Set(Array.from(body.matchAll(/(?<![\w/#-])#(\d+)\b/g), match => Number(match[1])))
    for (const match of body.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\b/ig)) {
      if (match[1]?.toLowerCase() === repo) mentioned.add(Number(match[2]))
    }
    const coveredTickets = new Set<string>()
    for (const thread of ctx.threads.subscribed('github')) {
      const ref = pullRefOfThread(thread.key)
      const threadRepo = ref?.repository
        ?? (typeof thread.meta.repository === 'string' ? thread.meta.repository : (multiRepo ? undefined : ctx.deployment.repository))
      if (!ref || !threadRepo || threadRepo.toLowerCase() !== repo) continue
      const tickets = thread.subscriptions.flatMap(id => ctx.tickets.get(id) ?? [])
        .filter(ticket => eligibleTicket(ticket) && ticket.follows?.some(follow => follow.thread === thread.key))
      const closes = tickets.flatMap(ticket => (ticket.follows ?? []).filter(follow => follow.thread === thread.key && follow.closed?.outcome === 'merged'))
      let mergedAt = closes[0]?.closed?.at
      if (!mergedAt && tickets.length && thread.meta.isPr === true && mentioned.has(ref.number)) {
        mergedAt = (await readPull(ctx, ref.number, signal, repository)).merged_at ?? undefined
      }
      if (!mergedAt) continue
      const merged = new Date(mergedAt).toISOString()
      if (merged > release.at || (!mentioned.has(ref.number) && merged <= previous)) continue
      for (const ticket of tickets) {
        coveredTickets.add(ticket.id)
        notifyTicketOrigin(ctx, repo, release, ticket, signal)
      }
    }
    for (const ticket of ctx.tickets.list?.() ?? []) {
      if (coveredTickets.has(ticket.id) || !eligibleTicket(ticket)) continue
      const pull = ticket.execution?.pull
      if (!pull || pull.repository.toLowerCase() !== repo) continue
      let mergedAt = pull.state === 'merged' ? (ticket.ended?.outcome === 'merged' ? ticket.ended.at : pull.checkedAt) : undefined
      if (!mergedAt && mentioned.has(pull.number)) {
        mergedAt = (await readPull(ctx, pull.number, signal, repository)).merged_at ?? undefined
      }
      if (!mergedAt) continue
      const merged = new Date(mergedAt).toISOString()
      if (merged > release.at || (!mentioned.has(pull.number) && merged <= previous)) continue
      notifyTicketOrigin(ctx, repo, release, ticket, signal)
    }
    ctx.state.set(cursorKey, next)
    cursor = next
  }
}

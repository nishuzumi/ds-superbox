/** Pull request binding, lifecycle observation, and terminal IM notification helpers. */
import { z } from 'zod'
import { key, liveTicket, type Follow, type OutboundMessage, type ThreadFact, type Ticket } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import { githubPage, githubThreadId, parseGithubThreadId, SOURCE, UserSchema, type GithubScopeOptions } from './github-trigger.ts'

const PullSchema = z.looseObject({
  title: z.string().optional(), state: z.string(), html_url: z.string(), user: UserSchema,
  body: z.string().nullish(), created_at: z.string().optional(),
  merged: z.boolean().optional(), merged_at: z.string().nullish(), closed_at: z.string().nullish(), auto_merge: z.unknown().optional(),
  head: z.looseObject({ sha: z.string(), ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }),
  base: z.looseObject({ repo: z.looseObject({ full_name: z.string() }).nullish() }).optional(),
})
export type Pull = z.infer<typeof PullSchema> & { number: number; repository?: string }
export interface FollowedPull { threadId: string; repository?: string; number: number }
export const readPull = async (ctx: SourceContext, number: number, signal?: AbortSignal, repository?: string): Promise<Pull> => {
  const scoped = ctx.commands.withSignal(signal).forRepo(repository)
  const pr = await scoped.api(PullSchema, `pulls/${number}`)
  const resolvedRepo = repository ?? pr.base?.repo?.full_name ?? pr.head.repo?.full_name ?? scoped.repository
  return { ...pr, number, ...(resolvedRepo ? { repository: resolvedRepo } : {}) }
}
export function pullRefOfThread(thread: string): FollowedPull | undefined {
  if (!thread.startsWith(`${SOURCE}:`)) return undefined
  const threadId = thread.slice(SOURCE.length + 1)
  const parsed = parseGithubThreadId(threadId)
  if (!parsed.number) return undefined
  return { threadId, ...(parsed.repository ? { repository: parsed.repository } : {}), number: parsed.number }
}
export const pullRefsOf = (ticket: Pick<Ticket, 'follows'>, open = false): FollowedPull[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => pullRefOfThread(item.thread) ?? [])
export const pullsOf = (ticket: Pick<Ticket, 'follows'>, open = false): number[] =>
  pullRefsOf(ticket, open).map(item => item.number)
export const pullOf = (ticket: Pick<Ticket, 'follows'>): number | undefined => pullsOf(ticket, true).at(-1) ?? pullsOf(ticket).at(-1)
/** True when the PR was opened by the agent account from a branch in one of the watched repositories (not a fork). */
export const agentPull = (
  pr: { user: { login: string }; head?: { repo?: { full_name: string } | null } | null },
  deployment: Pick<Deployment, 'github' | 'repository'> & { repositories?: readonly string[] },
  repository?: string,
): boolean => {
  const fullName = pr.head?.repo?.full_name ?? ''
  if (!sameName(pr.user.login, deployment.github.login) || !fullName) return false
  const allowed = deployment.repositories?.length ? deployment.repositories : deployment.repository ? [deployment.repository] : []
  if (!allowed.some(item => sameName(fullName, item))) return false
  return repository ? sameName(fullName, repository) : true
}
/** True when a branch belongs to the ticket: its last path segment is the ticket's short name, such as `agent/<name>`. */
export const ticketBranch = (ticket: Pick<Ticket, 'execution'>, ref: string): boolean =>
  !!ticket.execution?.name && ref.split('/').at(-1) === ticket.execution.name
const AUTO_MERGE_ON: ThreadFact = { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } }

function resolvePullScope(ctx: SourceContext, pr: Pull, options?: GithubScopeOptions): { repository: string; scoped: boolean; threadId: string } {
  const repository = options?.repository ?? pr.repository ?? pr.base?.repo?.full_name ?? ctx.deployment.repository
  const multi = (ctx.deployment.repositories?.length ?? 0) > 1
  const scoped = options?.scoped ?? multi
  return { repository, scoped, threadId: githubThreadId(pr.number, { repository, scoped }) }
}
function samePullRef(ref: FollowedPull, repository: string, number: number, defaultRepo: string): boolean {
  return ref.number === number && sameName(ref.repository ?? defaultRepo, repository)
}
function ticketTargetRepo(ctx: SourceContext, ticket: Ticket): string | undefined {
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const fromExec = ticket.execution?.repository
  const fromTrigger = typeof source?.meta.repository === 'string' ? source.meta.repository : undefined
  const candidate = fromExec || fromTrigger
  return candidate && candidate.includes('/') ? candidate : undefined
}

/**
 * Validates and binds an open PR to a ticket when the PR is either the ticket's origin PR or an agent-authored PR on the ticket's branch, enforcing that one PR binds to at most one open ticket.
 * Returns an error message when binding is rejected, or undefined when the PR is bound or when the PR is not open (which is not an error).
 */
export function claimPull(ctx: SourceContext, ticketId: string, pr: Pull, options?: GithubScopeOptions): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its PR was closed'
  const { repository, scoped, threadId } = resolvePullScope(ctx, pr, options)
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const sourceRepo = typeof source?.meta.repository === 'string' ? source.meta.repository : ctx.deployment.repository
  const started = source?.source === SOURCE && source.meta.isPr === true && source.meta.number === pr.number && sameName(sourceRepo, repository)
  const expectedRepo = ticketTargetRepo(ctx, ticket)
  const opened = agentPull(pr, ctx.deployment, expectedRepo) && ticketBranch(ticket, pr.head.ref)
  if (!started && !opened) {
    const { login } = ctx.deployment.github
    return `PR does not belong to this ticket: use the source PR or a PR by ${login} from a branch whose last path segment is DSH_SUPERAGENT_NAME; omit pr_number when no PR exists`
  }
  const owner = ctx.tickets.open().find(item => pullRefsOf(item, true).some(ref => samePullRef(ref, repository, pr.number, ctx.deployment.repository)))
  if (owner && owner.id !== ticketId) return 'PR already belongs to another active ticket'
  const follow = ticket.follows?.find(item => {
    const ref = pullRefOfThread(item.thread)
    return !!ref && samePullRef(ref, repository, pr.number, ctx.deployment.repository)
  })
  const actualThreadId = follow ? follow.thread.slice(SOURCE.length + 1) : threadId
  if (pr.state === 'open' && (!follow || follow.closed || (opened && !follow.own))) bind(ctx, ticketId, pr, opened, actualThreadId, scoped ? repository : undefined)
  return undefined
}
/**
 * Reconciles a polled PR's open/merged/closed state and auto-merge fact with any bound or branch-matching ticket.
 * An open agent PR auto-binds to the single open ticket on its branch unless that ticket already follows another open PR
 * (which only the Executor's report changes).
 * @returns whether the PR has ended.
 */
export async function observePull(ctx: SourceContext, pr: Pull, options?: GithubScopeOptions): Promise<boolean> {
  const { repository, scoped, threadId } = resolvePullScope(ctx, pr, options)
  const ended = pr.state === 'closed' || !!pr.merged
  if (ended) closePull(ctx, pr, repository)
  else {
    const candidates = agentPull(pr, ctx.deployment, repository)
      ? ctx.tickets.open().filter(ticket => {
          const target = ticketTargetRepo(ctx, ticket)
          return (!target || sameName(target, repository)) && ticketBranch(ticket, pr.head.ref)
        })
      : []
    const ticket = candidates.length === 1 ? candidates[0]! : undefined
    // A PR the ticket followed until it closed, and that is open again, is followed again.
    const reopened = ticket?.follows?.some(item => {
      const ref = pullRefOfThread(item.thread)
      return !!ref && samePullRef(ref, repository, pr.number, ctx.deployment.repository) && item.closed
    })
    if (ticket && (reopened || pullRefsOf(ticket, true).every(ref => samePullRef(ref, repository, pr.number, ctx.deployment.repository)))) {
      claimPull(ctx, ticket.id, pr, { repository, scoped })
    }
  }
  ctx.threads.describe(`${SOURCE}:${threadId}`, { facts: { autoMerge: !ended && pr.auto_merge != null ? AUTO_MERGE_ON : null } })
  return ended
}
function bind(ctx: SourceContext, ticketId: string, pr: Pull, own: boolean, threadId: string, repository?: string): void {
  ctx.atomic(() => {
    ctx.tickets.bindThread(ticketId, { source: SOURCE, id: threadId }, own)
    ctx.threads.patch(`${SOURCE}:${threadId}`, {
      number: pr.number,
      isPr: true,
      url: pr.html_url,
      prAuthor: pr.user.login,
      ...(repository ? { repository } : {}),
    })
  })
}
/**
 * Reports a merged or closed PR once to the open tickets that follow it, whose end the core decides.
 * Their subscription to the PR stays so a later human comment there resumes the ticket.
 */
function closePull(ctx: SourceContext, pr: Pull, repository: string): void {
  const matching = new Set<string>()
  for (const ticket of ctx.tickets.open()) {
    for (const ref of pullRefsOf(ticket, true)) {
      if (samePullRef(ref, repository, pr.number, ctx.deployment.repository)) matching.add(ref.threadId)
    }
  }
  if (!matching.size) return
  const at = pr.merged_at ?? pr.closed_at ?? new Date().toISOString()
  for (const threadId of matching) ctx.tickets.threadClosed({ source: SOURCE, id: threadId }, pr.merged ? 'merged' : 'closed', at)
}
/**
 * Builds idempotent outbound notices for IM conversations when a ticket ends with its PR (selecting the last-closed PR it
 * opened, else the last one it followed). The notice language follows the ticket's source request: Chinese when it contains
 * Han characters and no kana, otherwise English.
 */
export function pullEndNotices(ticket: Ticket, request: string, repository: string): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).filter(item => item.closed && pullRefOfThread(item.thread) !== undefined)
  const latest = (items: Follow[]) => items.sort((a, b) => b.closed!.at.localeCompare(a.closed!.at))[0]
  const follow = latest(follows.filter(item => item.own)) ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow) return []
  const ref = pullRefOfThread(follow.thread)!
  const targetRepo = ref.repository || ticket.execution?.pull?.repository || (ticket.execution?.repository?.includes('/') ? ticket.execution.repository : '') || repository
  const { number } = ref
  const url = githubPage(targetRepo, number, true)
  const chinese = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request)
  const text = chinese
    ? outcome === 'merged' ? `[PR #${number}](${url}) 已合并。` : `[PR #${number}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[PR #${number}](${url}) has merged.` : `[PR #${number}](${url}) was closed without merging.`
  const idParts = ref.repository ? ['pr-terminal', ref.repository, String(number)] : ['pr-terminal', String(number)]
  // GitHub timelines and linked issues already show the merge or closure, so GitHub channels are skipped.
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: key(...idParts, channel.source, JSON.stringify(channel.address), outcome), channel, text, kind: 'notice', ticketId: ticket.id }))
}

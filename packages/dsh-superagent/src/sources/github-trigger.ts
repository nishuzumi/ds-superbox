/** Normalizes GitHub issues, pull requests, comments, reviews, and CI transitions into domain Triggers. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import { escapeRegExp, sameName } from '../infra/text.ts'

export const SOURCE = 'github'
export interface GithubScopeOptions { repository?: string; scoped?: boolean }
/** Parses a GitHub Thread ID or Thread key (`12`, `owner/name#12`, `ci:main`, `ci:owner/name:main`). */
export function parseGithubThreadId(raw: string): { repository?: string; number?: number; branch?: string } {
  const id = raw.startsWith(`${SOURCE}:`) ? raw.slice(SOURCE.length + 1) : raw
  const scopedCi = /^ci:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+):(.+)$/.exec(id)
  if (scopedCi) return { repository: scopedCi[1]!, branch: scopedCi[2]! }
  if (id.startsWith('ci:')) return { branch: id.slice(3) }
  const scopedItem = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(id)
  if (scopedItem) return { repository: scopedItem[1]!, number: Number(scopedItem[2]) }
  const plain = /^(\d+)$/.exec(id)
  return plain ? { number: Number(plain[1]) } : {}
}
export const githubThreadId = (number: number, options?: GithubScopeOptions): string =>
  options?.scoped && options.repository ? `${options.repository}#${number}` : String(number)
export const githubCiThreadId = (branch: string, options?: GithubScopeOptions): string =>
  options?.scoped && options.repository ? `ci:${options.repository}:${branch}` : `ci:${branch}`
/** GitHub reply address: issue/PR conversation, or a review thread when `url` points at a discussion comment. */
export const githubChannel = (number: number, url?: string, options?: GithubScopeOptions): ChannelRef => ({
  source: SOURCE,
  thread: `github:${githubThreadId(number, options)}`,
  address: {
    number: String(number),
    ...(options?.scoped && options.repository ? { repository: options.repository } : {}),
    ...(url ? { url } : {}),
  },
})
export const githubPage = (repository: string, number: number, pr = false): string =>
  `https://github.com/${repository}/${pr ? 'pull' : 'issues'}/${number}`
/** Parses a web or API URL for an Issue, PR, or review comment in `repository`; returns undefined for other URLs or repositories. */
export function githubAddress(url: string, repository: string): { number: number; pr: boolean; discussion?: number } | undefined {
  const address = /^https:\/\/(?:api\.github\.com\/repos|github\.com)\/([^/]+\/[^/]+)\/(issues|pulls?)\/(\d+)\/?(?:#discussion_r(\d+)|#[\w-]*)?$/i
  const match = address.exec(url)
  if (!match || !sameName(match[1]!, repository)) return undefined
  return { number: Number(match[3]), pr: match[2]!.toLowerCase() !== 'issues', ...match[4] ? { discussion: Number(match[4]) } : {} }
}
/** Parses a web or API URL against any repository in `repositories`, returning the matched canonical `repository`. */
export function githubRepoAddress(
  url: string,
  repositories: readonly string[],
): { repository: string; number: number; pr: boolean; discussion?: number } | undefined {
  for (const repository of repositories) {
    const parsed = githubAddress(url, repository)
    if (parsed) return { repository, ...parsed }
  }
  return undefined
}
/** GitHub returns a deleted account as `null` and displays it as `ghost`. */
export const UserSchema = z.looseObject({ login: z.string(), type: z.string().optional() }).nullable()
  .transform(user => user ?? { login: 'ghost', type: 'User' })
/**
 * A GitHub comment or review; a review carries `state` and `commit_id`, and an inline review comment carries its file,
 * line, diff hunk, and `in_reply_to_id` (the root comment ID of its review thread).
 */
export const CommentSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), user: UserSchema, html_url: z.string().nullish(),
  created_at: z.string().nullish(), updated_at: z.string().nullish(), submitted_at: z.string().nullish(),
  state: z.string().nullish(), commit_id: z.string().nullish(),
  path: z.string().nullish(), line: z.number().nullish(), original_line: z.number().nullish(), diff_hunk: z.string().nullish(),
  in_reply_to_id: z.number().nullish(),
})
export type GithubComment = z.infer<typeof CommentSchema>
/** An Issue as `issues/<number>` returns it; GitHub sets `pull_request` when the number is a pull request. */
export const IssueSchema = CommentSchema.extend({
  number: z.number(), title: z.string(), state: z.string(), created_at: z.string(), html_url: z.string(),
  pull_request: z.looseObject({ url: z.string() }).nullish(),
})
export type GithubIssue = z.infer<typeof IssueSchema>
type Opened = Pick<GithubIssue, 'number' | 'title' | 'body' | 'user' | 'created_at' | 'html_url'>
export interface PullRef { number: number; isPr: boolean; url?: string; prAuthor?: string; repository?: string; scoped?: boolean }
/**
 * True when GitHub reports the account as a regular user rather than a bot or GitHub App.
 * Review bots running under ordinary user accounts count as human here; the prompts identify which accounts are automated.
 */
export const isHumanLogin = (user: { login: string; type?: string }): boolean =>
  !/\[bot\]$/.test(user.login) && (!user.type || user.type === 'User')
/** Formats an inline review comment's file:line and the trailing lines of its diff hunk, which GitHub ends at the commented line. */
export function reviewPlace(comment: GithubComment): string {
  const line = comment.line ?? comment.original_line
  const hunk = (comment.diff_hunk ?? '').split('\n').slice(-3).join('\n')
  return [`${comment.path}${line != null ? `:${line}` : ''}`, hunk].filter(Boolean).join('\n')
}
function commentText(comment: GithubComment, kind: 'conversation' | 'inline' | 'review'): string {
  const decided = kind === 'review' && comment.state && comment.state !== 'COMMENTED'
  const decision = decided ? `${comment.state} review of commit ${comment.commit_id ?? 'unknown'}` : ''
  const place = kind === 'inline' && comment.path ? reviewPlace(comment) : ''
  return [decision, place, comment.body ?? ''].filter(Boolean).join('\n\n')
}
export const mentions = (text: string, login: string): boolean =>
  new RegExp(`(?:^|[^a-zA-Z0-9_@])@${escapeRegExp(login)}(?![a-zA-Z0-9_-])`, 'i').test(text)
const author = (user: { login: string; type?: string }, agent: string) =>
  ({ actor: { source: SOURCE, id: user.login }, human: isHumanLogin(user) && !sameName(user.login, agent) })
/** Builds a trigger for a comment or review; text is empty for a bodyless comment or a `COMMENTED` review without a body. */
export function commentTrigger(comment: GithubComment, ref: PullRef, kind: 'conversation' | 'inline' | 'review', agent: string): Trigger {
  const at = comment.updated_at ?? comment.submitted_at ?? comment.created_at ?? new Date().toISOString()
  const version = comment.updated_at ?? comment.submitted_at ?? ''
  const scope = ref.repository ? { repository: ref.repository, ...(ref.scoped ? { scoped: true } : {}) } : undefined
  const threadId = githubThreadId(ref.number, scope)
  const id = key('github-comment', comment.html_url ?? `github:${threadId}`, String(comment.id), version)
  return { id, source: SOURCE, threads: [{ source: SOURCE, id: threadId }], ...author(comment.user, agent), at,
    text: commentText(comment, kind),
    ...(mentions(comment.body ?? '', agent) ? { addressed: 'mention' as const } : {}),
    channel: githubChannel(ref.number, comment.html_url ?? undefined, scope),
    ...(comment.html_url ?? ref.url ? { url: comment.html_url ?? ref.url } : {}),
    meta: { number: ref.number, isPr: ref.isPr, ...(ref.scoped && ref.repository ? { repository: ref.repository } : {}),
      ...(ref.prAuthor ? { prAuthor: ref.prAuthor } : {}), commentId: comment.id, kind,
      ...comment.path ? { path: comment.path, line: comment.line ?? comment.original_line ?? null } : {},
      ...comment.in_reply_to_id ? { inReplyTo: comment.in_reply_to_id } : {} } }
}
/**
 * Builds the trigger for a newly opened Issue's title and body.
 */
export function issueTrigger(issue: Opened, agent: string, options?: GithubScopeOptions): Trigger {
  const body = issue.body ?? ''
  const scoped = Boolean(options?.scoped && options.repository)
  const threadId = githubThreadId(issue.number, options)
  return { id: scoped ? key('github-issue', options!.repository!, String(issue.number)) : key('github-issue', String(issue.number)), source: SOURCE,
    threads: [{ source: SOURCE, id: threadId }], ...author(issue.user, agent), at: issue.created_at,
    text: `${issue.title}\n\n${body}`,
    ...(mentions(body, agent) ? { addressed: 'mention' as const } : {}),
    channel: githubChannel(issue.number, issue.html_url, options), url: issue.html_url,
    meta: { number: issue.number, isPr: false, ...(scoped ? { repository: options!.repository! } : {}), kind: 'issue' } }
}
/**
 * Builds the trigger for a newly opened PR's title and description.
 * PR and Issue numbers share one sequence in GitHub and never collide, so this reuses `issueTrigger`'s `github-issue` ID format.
 */
export function pullTrigger(pull: Opened, agent: string, options?: GithubScopeOptions): Trigger {
  const scoped = Boolean(options?.scoped && options.repository)
  return { ...issueTrigger(pull, agent, options),
    meta: { number: pull.number, isPr: true, ...(scoped ? { repository: options!.repository! } : {}), prAuthor: pull.user.login, kind: 'pull' } }
}
/** Builds a trigger for a default-branch CI transition; default-branch CI has no person to reply to, so it has no `channel`. */
export function branchCiTrigger(branch: string, sha: string, revision: number, summary: string, url: string, options?: GithubScopeOptions): Trigger {
  const scoped = Boolean(options?.scoped && options.repository)
  return { id: scoped ? key('github-ci', options!.repository!, `branch:${branch}`, String(revision)) : key('github-ci', `branch:${branch}`, String(revision)),
    source: SOURCE, threads: [{ source: SOURCE, id: githubCiThreadId(branch, options) }], actor: { source: SOURCE, id: '' }, human: false,
    at: new Date().toISOString(), text: summary, url,
    meta: { ci: true, branch, sha, revision, ...(scoped ? { repository: options!.repository! } : {}) } }
}
export function ciTrigger(
  pr: { number: number; html_url: string; user: { login: string } },
  revision: number,
  summary: string,
  options?: GithubScopeOptions,
): Trigger {
  const scoped = Boolean(options?.scoped && options.repository)
  const threadId = githubThreadId(pr.number, options)
  return { id: scoped ? key('github-ci', options!.repository!, String(pr.number), String(revision)) : key('github-ci', String(pr.number), String(revision)),
    source: SOURCE, threads: [{ source: SOURCE, id: threadId }],
    actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(),
    text: summary, channel: githubChannel(pr.number, undefined, options), url: pr.html_url,
    meta: { number: pr.number, isPr: true, ...(scoped ? { repository: options!.repository! } : {}), prAuthor: pr.user.login, ci: true, revision } }
}

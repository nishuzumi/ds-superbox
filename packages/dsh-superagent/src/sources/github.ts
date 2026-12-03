/** GitHub source kind definition, notification and repository polling loops, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { key, type Thread } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import { GithubConfigSchema, githubConfigured } from '../deployment.ts'
import { CliError, validItems, type Tally } from '../infra/commands.ts'
import { ciCounts, ciFact, ciFailures, ciSummary, githubThreadContext, pullChecks } from './github-read.ts'
import {
  branchCiTrigger, ciTrigger, commentTrigger, CommentSchema, githubCiThreadId, githubRepoAddress, githubThreadId,
  issueTrigger, IssueSchema, mentions, parseGithubThreadId, pullTrigger, SOURCE, type GithubScopeOptions,
} from './github-trigger.ts'
import { githubLink, reactGithub, sendGithub } from './github-channel.ts'
import type { GithubComment, PullRef } from './github-trigger.ts'
import { observePull, pullRefsOf, readPull, type Pull } from './github-pull.ts'
import { pollReleases } from './github-release.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import { KV } from '../kv.ts'
import { cursorAt, pause, POLL_HORIZON_MS, pollThreads as pollEach } from './poll.ts'
import type { Localized, SourceKind } from './kind.ts'
import { z } from 'zod'

export { commentTrigger, type GithubComment } from './github-trigger.ts'
/** A notification of the agent account; `subject.url` is the API address of its Issue or PR. */
const NotificationSchema = z.looseObject({
  repository: z.looseObject({ full_name: z.string() }), subject: z.looseObject({ url: z.string().nullish() }),
})

export type GithubConfig = z.infer<typeof GithubConfigSchema>
const OBSERVED = { issues: 'observeIssues', pulls: 'observePulls', comments: 'observeComments', ci: 'observeCi' } as const
type Scope = keyof typeof OBSERVED
function scopeOf(meta: Record<string, unknown>): Scope | undefined {
  if (meta.ci === true) return typeof meta.branch === 'string' ? 'ci' : undefined
  if (meta.kind === 'issue') return 'issues'
  if (meta.kind === 'pull') return 'pulls'
  return meta.kind === 'conversation' || meta.kind === 'inline' || meta.kind === 'review' ? 'comments' : undefined
}
export const githubKind: SourceKind<GithubConfig> = {
  kind: SOURCE,
  title: { zh: 'GitHub', en: 'GitHub' },
  description: { zh: '智能体的 GitHub 账号；接收仓库里发给它的通知、已订阅 Issue 与 PR 的讨论、CI 状态变化和 PR 合并关闭。', en: 'The agent\'s GitHub accounts; receives notifications to it in the repository, discussion on subscribed Issues and PRs, CI changes, and PR merge or close.' },
  schema: GithubConfigSchema,
  fields: [
    { key: 'repositories', type: 'rows', label: { zh: '监听的仓库', en: 'Watched repositories' },
      hint: { zh: '同一个智能体 GitHub 账号监听的仓库列表（写作 owner/name）。保存时逐个检查推送权限，保存后立即生效。', en: 'Watched owner/name repositories under the same agent GitHub account; saving checks push access to each and applies immediately.' },
      columns: [{ key: 'repository', type: 'text', label: { zh: '仓库', en: 'Repository' }, pattern: '[A-Za-z0-9_.\\-]+/[A-Za-z0-9_.\\-]+' }] },
    { key: 'cli', type: 'text', advanced: true, label: { zh: '自定义 GitHub CLI（可选）', en: 'Custom GitHub CLI (optional)' },
      hint: { zh: '命令名或绝对路径，通常是用 GH_CONFIG_DIR 登录智能体账号的 gh 包装脚本。智能体以它登录的账号行事，执行器以 gh 调用它。保存时检查它登录的账号能否推送到仓库，然后重启 dsh-superagent。', en: 'A command name or absolute path, usually a gh wrapper signed in to the agent account through GH_CONFIG_DIR. The agent acts as the account it is signed in to, and the Executor calls it as gh. Saving checks that this account can push to the repository, then restarts dsh-superagent.' } },
    { key: 'tokenRef', type: 'text', advanced: true, pattern: '[A-Za-z_][A-Za-z0-9_]{0,63}', label: { zh: '凭据引用名', en: 'Credential reference' },
      hint: { zh: '在 DSH 凭据服务或环境变量中查找的键名（默认 GITHUB_TOKEN）。', en: 'Reference name looked up in DSH credentials or environment variables (default GITHUB_TOKEN).' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' }, hint: { zh: 'GitHub 要求更长间隔时以 GitHub 为准。', en: 'A longer interval requested by GitHub wins.' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' }, hint: { zh: '单次网络中断会在下一次轮询时自动重试，不必报告。', en: 'A single network interruption is retried on the next poll and need not be reported.' } },
    { key: 'notifyReleases', type: 'switch', label: { zh: '发版通知', en: 'Release notifications' },
      hint: { zh: '向关联已合并 PR 的工单原始来源发送新版本通知。', en: 'Notify original ticket channels when a new release includes their merged pull requests.' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收仓库里的新 Issue', en: 'Receive new Issues in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 Issue 也会收到，由策略的接收表决定是否成为候选。从打开的时候开始，不读以前的。', en: 'New Issues that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates. Starts when switched on; earlier ones are not read.' } },
    { key: 'observePulls', type: 'switch', label: { zh: '接收仓库里的新 PR', en: 'Receive new pull requests in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 PR 也会收到，由策略的接收表决定是否成为候选。', en: 'New pull requests that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收仓库里的评论', en: 'Receive comments in the repository' },
      hint: { zh: '打开后，Issue 和 PR 上没有 @ 智能体的评论和代码评论也会收到，由策略的接收表决定是否成为候选。', en: 'Comments and review comments on Issues and PRs that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeCi', type: 'switch', label: { zh: '接收默认分支的 CI', en: 'Receive the default branch\'s CI' },
      hint: { zh: '打开后，默认分支的 CI 失败和恢复会收到，由策略的接收表决定是否成为候选。', en: 'Failures of the default branch\'s CI, and its recovery, are received, and the Policy\'s admission table decides whether they become candidates.' } }],
  // What the Source observes across the repository it receives in full; elsewhere, only what addresses the agent.
  scope: ({ meta }, config) => {
    const row = scopeOf(meta)
    return { listened: true, observed: row !== undefined && config[OBSERVED[row]], ...row ? { row } : {} }
  },
  health: ['github'],
  channel: { send: sendGithub, react: reactGithub, link: githubLink },
  threadContext: githubThreadContext,
  // `#12`, `12`, `owner/repo#12`, or the page of an Issue or PR names its GitHub Thread.
  find: (query, links) => {
    const trimmed = query.trim()
    const repos = links?.repositories ?? (links?.repository ? [links.repository] : [])
    const canonicalize = (raw: string) => repos.find(r => sameName(r, raw)) ?? raw
    const repositoryThread = (rawRepo: string, num: string) => {
      const canonical = canonicalize(rawRepo)
      const key = repos.length > 1 ? `${SOURCE}:${canonical}#${num}` : `${SOURCE}:${num}`
      return { threads: repos.length && !repos.includes(canonical) ? [] : [key], terms: [] }
    }
    const explicitRepo = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(trimmed)
    if (explicitRepo) return repositoryThread(explicitRepo[1]!, explicitRepo[2]!)
    const urlMatch = /github\.com\/([^/]+\/[^/#?]+)\/(?:pull|issues)\/(\d+)/i.exec(trimmed)
    if (urlMatch) {
      return repositoryThread(urlMatch[1]!, urlMatch[2]!)
    }
    const number = /^#?(\d+)$/.exec(trimmed)?.[1]
    if (!number) return { threads: [], terms: [] }
    return { threads: repos.length > 1 ? repos.map(repo => `${SOURCE}:${repo}#${number}`) : [`${SOURCE}:${number}`], terms: [] }
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+$/) }).strict()).default([]),
      bots: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+(\[bot\])?$/) }).strict()).optional() }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 GitHub 账号', en: 'GitHub accounts that may originate work' },
      hint: { zh: '填写 GitHub 用户名（不含 @，例如 octocat）。', en: 'Enter GitHub usernames without @ (for example, octocat).' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9\\-]+' }] },
    { key: 'bots', type: 'rows', label: { zh: '评论可以成为候选的机器人', en: 'Bots whose comments may become candidates' },
      hint: { zh: '名单里的机器人账号（例如 dependabot[bot]）的评论在来源收到时成为推断的候选，交给评估：评论 @ 了智能体，或者打开了“接收仓库里的评论”。它们不能发起明确的请求，也不能停止工单；其他机器人的评论不接收。', en: 'A comment of a bot account on this list, such as dependabot[bot], becomes an inferred candidate for an assessment when the Source receives it: when it mentions the agent, or with Receive comments in the repository on. Such a comment never makes an explicit request or stops a ticket; other bots\' comments are not admitted.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9\\-]+(\\[bot\\])?' }] }],
    explicit: { zh: '名单里的账号在 Issue 或评论里 @ 智能体的账号。', en: 'An account on the list mentions the agent\'s account in an Issue or a comment.' },
    rows(stored) {
      const config = GithubConfigSchema.partial().parse(stored)
      const note = (observed: boolean | undefined) => observed ? { zh: '全部', en: 'All' } : { zh: '仅 @', en: '@ only' }
      const row = (id: Scope, label: { zh: string; en: string }) => ({ id, label, note: note(config[OBSERVED[id]]),
        cells: { listedUnaddressed: !!config[OBSERVED[id]], unlistedAddressed: true, unlistedUnaddressed: !!config[OBSERVED[id]] } })
      return [row('issues', { zh: '新 Issue', en: 'New Issues' }), row('pulls', { zh: '新 PR', en: 'New pull requests' }),
        row('comments', { zh: '评论', en: 'Comments' }),
        // CI has no sender, so only the cell of a sender off the list who does not address the agent applies.
        { id: 'ci', label: { zh: '默认分支的 CI', en: 'Default branch CI' }, note: config.observeCi ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: !!config.observeCi } }]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', description: { zh: '这个来源监听的仓库，owner/name。智能体在这里开的 PR，分支最后一段是 DSH_SUPERAGENT_NAME 时（例如 agent/$DSH_SUPERAGENT_NAME）会关联到工单', en: 'The repository this Source watches, as owner/name. A PR the agent opens here from a branch whose last path segment is DSH_SUPERAGENT_NAME (for example agent/$DSH_SUPERAGENT_NAME) binds to the ticket' } },
      { key: 'DSH_SUPERAGENT_GITHUB_ACCOUNT', description: { zh: '智能体的 GitHub 账号；gh 以它登录，除自动合并外的 GitHub 操作都用 gh，不用其他账号或凭据。工单的仓库不在 GitHub 上时为空：用目录里已有的 git 身份提交', en: 'The agent\'s GitHub account. gh is signed in to it; use gh for every GitHub operation except auto-merge, and never another account or credential. Empty for a ticket whose repository is not on GitHub: commit there with the git identity its directory has' } },
      { key: 'DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL', description: { zh: '智能体账号的提交邮箱。这里的 git 没有身份：按提示词写明的作者提交，没有写明时用智能体账号和这个邮箱', en: 'Commit email of the agent\'s account. git has no identity here: commit as the author these instructions name, or as the agent\'s account with this email when they name none' } },
      { key: 'DSH_SUPERAGENT_GITHUB_NUMBER', description: { zh: '接下工单的 Issue 或 PR 编号；工单不是从 GitHub 来的时为空', en: 'Number of the Issue or PR that started the ticket; empty when the ticket did not start on GitHub' } },
      { key: 'DSH_SUPERAGENT_GITHUB_PR_HEAD', description: { zh: '接下工单的 PR 的 head 引用 refs/pull/<编号>/head；不是 PR 时为空', en: 'Head ref refs/pull/<number>/head of the PR that started the ticket; empty when it was not a PR' } },
    ],
    values: ({ deployment, trigger, repository }) => {
      const number = trigger?.threads[0]?.source === SOURCE ? Number(trigger.meta.number) || 0 : 0
      const resolvedRepo = repository
        || (typeof trigger?.meta.repository === 'string' ? trigger.meta.repository : '')
        || deployment.repository
      return {
        DSH_SUPERAGENT_GITHUB_REPOSITORY: resolvedRepo,
        DSH_SUPERAGENT_GITHUB_ACCOUNT: deployment.github.login,
        DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL: deployment.github.noreply,
        DSH_SUPERAGENT_GITHUB_NUMBER: number ? String(number) : '',
        DSH_SUPERAGENT_GITHUB_PR_HEAD: number && trigger?.meta.isPr === true ? `refs/pull/${number}/head` : '',
      }
    },
  },
  facts: (deployment): Record<string, Localized | string> => {
    if (!deployment || !githubConfigured(deployment)) return {}
    const account = { zh: `@${deployment.github.login}`, en: `@${deployment.github.login}` }
    const repos = deployment.repositories?.length ? deployment.repositories : deployment.repository ? [deployment.repository] : []
    if (repos.length > 1) {
      return {
        account,
        cli: {
          zh: `当前账号 @${deployment.github.login} · ${repos.length} 个仓库 (${repos.join(', ')})`,
          en: `Current account @${deployment.github.login} · ${repos.length} repositories (${repos.join(', ')})`,
        },
      }
    }
    const suffix = repos[0] ? ` · ${repos[0]}` : ''
    return { account, cli: { zh: `当前账号 @${deployment.github.login}${suffix}`, en: `Current account @${deployment.github.login}${suffix}` } }
  },
}
export const name = 'dsh-superagent-github'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(githubKind), 'github: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, githubKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so a failure escaping the polling loop is reported as source health instead.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('github', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
/** Returns an error health once `failures` consecutive polls fail, or undefined so a single network interruption stays quiet. */
export function pollFailure(failures: number, threshold: number, error: unknown): Health | undefined {
  return failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
}
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let interval = 60
  let failures = 0
  await ctx.ready
  let activeWake: AbortController | undefined
  let wakeQueued = false
  let sleeping = false
  const triggerWake = () => { wakeQueued = true; activeWake?.abort() }
  const offWake = ctx.onWake?.(triggerWake)
  const offWebhook = ctx.githubWebhook?.subscribe(() => {
    wakeQueued = true
    if (sleeping) activeWake?.abort()
  })
  const waitCycle = async (ms: number): Promise<void> => {
    if (signal.aborted || wakeQueued) {
      wakeQueued = false
      return
    }
    const waitAbort = new AbortController()
    activeWake = waitAbort
    sleeping = true
    const onStop = () => waitAbort.abort()
    signal.addEventListener('abort', onStop, { once: true })
    try {
      await pause(ms, waitAbort.signal)
    } finally {
      sleeping = false
      signal.removeEventListener('abort', onStop)
      if (activeWake === waitAbort) activeWake = undefined
      wakeQueued = false
    }
  }
  try {
    while (!signal.aborted) {
      wakeQueued = false
      if (!ctx.configured()) {
        ctx.report('github', health('paused', 'setupPending'))
        await waitCycle(5_000)
        continue
      }
      const config = ctx.config<GithubConfig>(SOURCE)
      if (!config) {
        failures = 0
        ctx.report('github', health('paused', 'sourceOff'))
        await waitCycle(5_000)
        continue
      }
      if (!githubConfigured(ctx.deployment)) {
        failures = 0
        ctx.report('github', health('paused', 'githubCliUnset'))
        await waitCycle(5_000)
        continue
      }
      if (watchedRepos(ctx).length === 0) {
        failures = 0
        ctx.report('github', health('paused', 'githubRepoUnset'))
        await waitCycle(5_000)
        continue
      }
      const roundAbort = new AbortController()
      activeWake = roundAbort
      const onStop = () => roundAbort.abort()
      signal.addEventListener('abort', onStop, { once: true })
      try {
        interval = await pollRound(ctx, roundAbort.signal)
        failures = 0
      } catch (error) {
        if (signal.aborted) break
        if (roundAbort.signal.aborted) continue
        failures += 1
        const failed = pollFailure(failures, config.failuresBeforeError ?? 1, error)
        if (!signal.aborted && failed) ctx.report('github', failed)
      } finally {
        signal.removeEventListener('abort', onStop)
        if (activeWake === roundAbort) activeWake = undefined
      }
      const seconds = ctx.config<GithubConfig>(SOURCE)?.pollSeconds ?? 60
      await waitCycle(Math.max(interval, seconds, ctx.githubWebhook?.covered() ? 300 : 0) * 1000)
    }
  } finally {
    offWake?.()
    offWebhook?.()
  }
}
const watchedRepos = (ctx: Pick<SourceContext, 'deployment'>): string[] =>
  ctx.deployment.repositories?.length ? [...ctx.deployment.repositories] : ctx.deployment.repository ? [ctx.deployment.repository] : []
function resolveRepoScope(ctx: SourceContext, repository?: string): { repository: string; scoped: boolean; options: GithubScopeOptions } {
  const repos = watchedRepos(ctx)
  const canonical = (repository && repos.find(item => sameName(item, repository))) ?? repository ?? ctx.deployment.repository
  const scoped = repos.length > 1
  return { repository: canonical, scoped, options: { repository: canonical, scoped } }
}
const displayTag = (threadId: string) => threadId.includes('#') ? threadId : `#${threadId}`
interface Round {
  started: string; signal?: AbortSignal | undefined
  pulls: Map<string, Promise<Pull>>; read: Set<string>; failures: string[]; dropped: string[]; abandoned: string[]
  tally: Tally
}
const newRound = (signal?: AbortSignal): Round => ({ started: new Date().toISOString(), signal, pulls: new Map(), read: new Set(),
  failures: [], dropped: [], abandoned: [], tally: { skipped: 0 } })
const stopped = (ctx: SourceContext, round: Round): boolean => !!round.signal?.aborted || !ctx.config(SOURCE)
export interface Retry { since: string; pr: boolean; repository?: string; failedAt?: string; attempts?: number }
const RETRY_WINDOW_MS = 24 * 3600_000
/** True when GitHub returns HTTP 410 (Gone); HTTP 404 is retried because it can indicate revoked access to a private repository. */
const deleted = (error: unknown): boolean => error instanceof CliError && error.code === 410
/** Records a failed read on the Thread and in the round; deleted (410) or abandoned (24h+) threads do not fail the round. */
function failed(ctx: SourceContext, round: Round, threadId: string, error: unknown, abandoned = false): void {
  const tag = displayTag(threadId)
  if (deleted(error)) round.dropped.push(tag)
  else if (abandoned) round.abandoned.push(tag)
  else round.failures.push(`${tag}: ${String(error)}`)
  ctx.threads.patch(`${SOURCE}:${threadId}`, { pollError: String(error) })
}
function included(raw: string): { headers: string; body: string } {
  const split = raw.search(/\r?\n\r?\n/)
  if (split < 0) throw new Error('GitHub returned no HTTP headers')
  return { headers: raw.slice(0, split), body: raw.slice(split).trim() }
}
const ListedSchema = CommentSchema.extend({ issue_url: z.string().nullish(), pull_request_url: z.string().nullish() })
/** Repository-wide event streams; GitHub's `/issues` endpoint includes PRs, and `/issues/comments` covers issue and PR conversation comments (excluding inline review comments). */
const STREAMS = [
  { id: 'issues', observed: (config: GithubConfig) => config.observeIssues || config.observePulls, path: 'issues?state=all' },
  { id: 'comments', observed: (config: GithubConfig) => config.observeComments, path: 'issues/comments?' },
  { id: 'review-comments', observed: (config: GithubConfig) => config.observeComments, path: 'pulls/comments?' },
] as const
const isNotificationsForbidden = (error: unknown): boolean =>
  error instanceof CliError && error.code === 403 && /resource not accessible by personal access token/i.test(error.message)

/** Polls repository-wide streams (new Issues/PRs, comments, default-branch CI) across every watched repository; each stream fails independently. */
async function pollRepository(ctx: SourceContext, round: Round, fallbackMentions = false): Promise<void> {
  const config = ctx.config<GithubConfig>(SOURCE)
  if (!config) return
  const repos = watchedRepos(ctx)
  const multi = repos.length > 1
  for (const repository of repos) {
    const scope = { repository, scoped: multi }
    for (const stream of STREAMS) {
      if (stopped(ctx, round)) return
      const streamKey = multi ? `${repository}:${stream.id}` : stream.id
      if (!fallbackMentions && !stream.observed(config)) { ctx.state.set(KV.github.stream(streamKey), undefined); continue }
      try { await readStream(ctx, round, stream.id, streamKey, stream.path, config, scope, fallbackMentions) }
      catch (error) { if (!stopped(ctx, round)) round.failures.push(`${multi ? `${repository} ` : ''}${stream.id}: ${String(error)}`) }
    }
    const ciKey = multi ? KV.github.branchCiRepo(repository) : KV.github.branchCi
    // When CI observation is turned off, clear the failure baseline but preserve the revision counter so future triggers have unique IDs.
    if (!config.observeCi) {
      const seen = ctx.state.get(ciKey)
      ctx.state.set(ciKey, seen && { revision: seen.revision })
      continue
    }
    try { await pollBranchCi(ctx, round, scope, ciKey) }
    catch (error) { if (!stopped(ctx, round)) round.failures.push(`${multi ? `${repository} ` : ''}default branch CI: ${String(error)}`) }
  }
}
/**
 * Polls one repository-wide event stream (oldest first) since its cursor and steps the cursor to five seconds before the
 * newest item (`cursorAt`), relying on Trigger ID deduplication so repeated messages are no-ops. While the cursor stays
 * unchanged (including when clamped to the hourly horizon), sending the last page's ETag makes an unchanged list return
 * HTTP 304 and cost no rate limit. Items from before their kind was switched on or beyond the horizon are ignored.
 */
async function readStream(
  ctx: SourceContext,
  round: Round,
  id: string,
  streamKey: string,
  path: string,
  config: GithubConfig,
  scope: { repository: string; scoped: boolean },
  fallbackMentions = false,
): Promise<void> {
  const name = KV.github.stream(streamKey)
  const stored = ctx.state.get(name)
  const observedKinds = new Set<string>(
    id === 'issues'
      ? [...config.observeIssues ? ['issues'] : [], ...config.observePulls ? ['pulls'] : []]
      : config.observeComments ? ['comments'] : [],
  )
  const kinds = id === 'issues'
    ? [...(config.observeIssues || fallbackMentions ? ['issues'] : []), ...(config.observePulls || fallbackMentions ? ['pulls'] : [])]
    : ['comments']
  const before = typeof stored?.started === 'object' ? stored.started : {}
  const fallbackStart = ctx.state.get(KV.github.since) ?? round.started
  const started: Record<string, string> = Object.fromEntries(
    kinds.map(kind => [kind, before[kind] ?? (observedKinds.has(kind) ? round.started : fallbackStart)]),
  )
  const horizon = Math.floor((Date.parse(round.started) - POLL_HORIZON_MS) / 3_600_000) * 3_600_000
  const baseSince = stored?.since ?? (fallbackMentions && observedKinds.size === 0 ? fallbackStart : round.started)
  const since = new Date(Math.max(Date.parse(baseSince), horizon)).toISOString()
  const conditional = stored?.etag && stored.since === since ? ['-H', `If-None-Match: ${stored.etag}`] : []
  let raw: string
  const listed = `${path}&sort=updated&direction=asc&per_page=100&since=${encodeURIComponent(since)}`
  try { raw = await ctx.commands.withSignal(round.signal).forRepo(scope.repository).api(listed, '--include', ...conditional) }
  catch (error) {
    if (error instanceof CliError && error.code === 304) return
    throw error
  }
  const { headers, body } = included(raw)
  const items = validItems(ListedSchema, z.array(z.unknown()).parse(JSON.parse(body)), round.tally)
  const { login } = ctx.deployment.github
  const fresh = (at: string | null | undefined, kind: string) =>
    kind in started && Date.parse(at ?? '') >= Math.max(Date.parse(started[kind]!), horizon)
  for (const item of items) {
    // Stopping mid-stream aborts before advancing the cursor so unread items are retried.
    if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
    if (sameName(item.user.login, login)) continue
    if (id === 'issues') {
      const issue = IssueSchema.safeParse(item)
      const pr = issue.success && !!issue.data.pull_request
      const kindName = pr ? 'pulls' : 'issues'
      if (!issue.success || !fresh(issue.data.created_at, kindName)) continue
      const threadId = githubThreadId(issue.data.number, scope)
      const triggerScope: GithubScopeOptions = { repository: scope.repository, scoped: threadId.includes('#') }
      const trigger = pr ? pullTrigger(issue.data, login, triggerScope) : issueTrigger(issue.data, login, triggerScope)
      if (!observedKinds.has(kindName) && !trigger.addressed && !mentions(issue.data.title, login)) continue
      await ctx.receive(trigger)
      nameThread(ctx, threadId, issue.data.number, issue.data.title, triggerScope)
      continue
    }
    const number = Number(/\/(?:issues|pulls)\/(\d+)$/.exec((id === 'comments' ? item.issue_url : item.pull_request_url) ?? '')?.[1])
    if (!number || !fresh(item.updated_at ?? item.created_at, 'comments')) continue
    const threadId = githubThreadId(number, scope)
    const isPr = id === 'review-comments' || /\/pull\//.test(item.html_url ?? '')
    const ref: PullRef = { number, isPr, repository: scope.repository, scoped: threadId.includes('#'), ...item.html_url ? { url: item.html_url } : {} }
    const trigger = commentTrigger(item, ref, id === 'comments' ? 'conversation' : 'inline', login)
    if (!observedKinds.has('comments') && !trigger.addressed) continue
    if (trigger.text) await ctx.receive(trigger)
  }
  const newest = Math.max(...items.map(item => Date.parse(item.updated_at ?? '')).filter(Number.isFinite))
  const moved = Number.isFinite(newest) ? cursorAt(new Date(newest).toISOString()) : since
  const next = Date.parse(moved) > Date.parse(since) ? moved : since
  const etag = /^etag:\s*(.+)$/im.exec(headers)?.[1]?.trim()
  // The ETag belongs to this request, which the next round repeats only while the cursor stays unchanged.
  ctx.state.set(name, { since: next, started, ...etag && next === since ? { etag } : {} })
}
/** Polls default-branch CI checks, emitting a trigger only when the set of failing checks changes after the initial baseline. */
async function pollBranchCi(
  ctx: SourceContext,
  round: Round,
  scope: { repository: string; scoped: boolean },
  ciKey: ReturnType<typeof KV.github.branchCiRepo> | typeof KV.github.branchCi,
): Promise<void> {
  const commands = ctx.commands.withSignal(round.signal).forRepo(scope.repository)
  const { default_branch: branch } = await commands.api(z.looseObject({ default_branch: z.string() }), '')
  const head = await commands.api(z.looseObject({ sha: z.string() }), `commits/${encodeURIComponent(branch)}`)
  const snapshot = await pullChecks(commands, head.sha, round.tally)
  const previous = ctx.state.get(ciKey)
  // The first observation after switching on or renaming the default branch establishes the baseline.
  const known = previous?.branch === branch ? previous.failures : undefined
  const failures = ciFailures(snapshot)
  const counts = ciCounts(snapshot)
  // Retain previous failures while checks are still running so recovery is reported only once all checks pass.
  const now = failures.length || !counts.running ? failures : known ?? []
  let revision = previous?.revision ?? 0
  if (known && JSON.stringify(now) !== JSON.stringify(known)) {
    revision += 1
    const readResource = scope.scoped ? `github/repos/${scope.repository}/commits/${head.sha}/checks` : `github/commits/${head.sha}/checks`
    const where = scope.scoped ? `${scope.repository} (${branch})` : branch
    const summary = ciSummary(snapshot, where, readResource)
    const url = `https://github.com/${scope.repository}/commit/${head.sha}`
    const triggerScope: GithubScopeOptions = { repository: scope.repository, scoped: scope.scoped }
    await ctx.receive(branchCiTrigger(branch, head.sha, revision, summary, url, triggerScope))
    const ciThread = githubCiThreadId(branch, triggerScope)
    ctx.threads.describe(`${SOURCE}:${ciThread}`, { label: scope.scoped ? `CI on ${scope.repository}:${branch}` : `CI on ${branch}`, facts: { ci: ciFact(counts) } })
  }
  ctx.state.set(ciKey, { branch, failures: now, revision })
}
/**
 * One polling round: notifications, then observed repository streams, then the PRs of open tickets with their CI, then
 * subscribed Threads. Each step and each Issue, PR, or Thread fails independently so all steps run before the round fails.
 * Other read failures (including 404) fail the round toward the error threshold, whereas deleted (410) or abandoned
 * (24h+) threads are recorded only on the thread and in health detail.
 * @returns the polling interval requested by GitHub, in seconds.
 */
export async function pollRound(ctx: SourceContext, signal?: AbortSignal): Promise<number> {
  const round = newRound(signal)
  const notified = await pollNotifications(ctx, round).then(value => ({ value }), (error: unknown) => ({ error }))
  const fallbackMentions = 'error' in notified && isNotificationsForbidden(notified.error)
  await pollRepository(ctx, round, fallbackMentions)
  await pollTicketPulls(ctx, signal, round)
  await pollThreads(ctx, signal, round)
  if (ctx.config<GithubConfig>(SOURCE)?.notifyReleases === true) {
    for (const repository of watchedRepos(ctx)) {
      if (stopped(ctx, round)) break
      try { await pollReleases(ctx, repository, signal) }
      catch (error) { if (!stopped(ctx, round)) round.failures.push(`${repository} releases: ${String(error)}`) }
    }
  } else {
    for (const repository of watchedRepos(ctx)) ctx.state.set(KV.github.releaseCursor(repository.toLowerCase()), undefined)
  }
  if ('error' in notified && !fallbackMentions) throw notified.error
  const { count, interval } = fallbackMentions ? { count: 0, interval: 60 } : (notified as { value: { count: number; interval: number } }).value
  if (signal?.aborted) return interval
  if (round.failures.length) throw new Error(`${round.failures.length} GitHub reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  const named = (tags: string[]) => [...new Set(tags)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).join(', ')
  const dropped = (round.dropped.length ? `; deleted on GitHub: ${named(round.dropped)}` : '')
    + (round.abandoned.length ? `; dropped after their reads kept failing: ${named(round.abandoned)}` : '')
    + (round.tally.skipped ? `; ${round.tally.skipped} unreadable items skipped` : '')
  const detail = fallbackMentions
    ? `repository stream mode (fine-grained token); next poll ≥ ${interval}s${dropped}`
    : `${count} notifications; next poll ≥ ${interval}s${dropped}`
  ctx.report('github', { state: 'ready', detail, at: round.started })
  return interval
}
/** Reads notifications since the cursor and each Issue or PR they name, advancing the cursor atomically with the retry map for failed reads; deleted (410) Issues are dropped once their error is recorded. */
async function pollNotifications(ctx: SourceContext, round: Round): Promise<{ count: number; interval: number }> {
  const { state } = ctx
  const commands = ctx.commands.withSignal(round.signal)
  const since = state.get(KV.github.since) ?? round.started
  if (state.get(KV.github.since) === undefined) state.set(KV.github.since, since)
  const repos = watchedRepos(ctx)
  const multi = repos.length > 1
  const path = `notifications?all=true&per_page=50&since=${encodeURIComponent(since)}`
  const raw = multi ? await commands.notificationsApi(path, '--include') : await commands.api(path, '--include')
  const split = raw.search(/\r?\n\r?\n/)
  if (split < 0) throw new Error('GitHub returned no HTTP headers')
  const headers = raw.slice(0, split)
  const body = raw.slice(split).trim()
  const asked = Number(/x-poll-interval:\s*(\d+)/i.exec(headers)?.[1] ?? 60)
  const interval = Math.max(60, Number.isFinite(asked) ? asked : 60)
  const notifications = /rel="next"/.test(headers)
    ? multi
      ? validItems(NotificationSchema, z.array(z.array(z.unknown())).parse(await commands.gh(['api', path, '--paginate', '--slurp'])).flat(), round.tally)
      : await commands.pages(NotificationSchema, path, round.tally)
    : validItems(NotificationSchema, z.array(z.unknown()).parse(JSON.parse(body)), round.tally)
  const retries = { ...state.get(KV.github.retries) }
  // Failed items from the previous round run first, followed by newly notified items in chronological order; each is read once.
  const items = new Map<string, Retry>(Object.entries(retries))
  for (const notification of notifications.reverse()) {
    const matchedRepo = repos.find(item => sameName(item, notification.repository.full_name))
    if (!matchedRepo) continue
    const address = githubRepoAddress(notification.subject.url ?? '', [matchedRepo])
    if (!address || address.discussion) continue
    const { number, pr } = address
    const threadId = githubThreadId(number, { repository: matchedRepo, scoped: multi })
    if (items.has(threadId)) continue
    items.set(threadId, {
      since: [state.get(KV.github.cursor(threadId)) ?? since, since].sort().at(-1)!,
      pr,
      ...(threadId.includes('#') ? { repository: matchedRepo } : {}),
    })
  }
  for (const [threadId, item] of items) {
    if (stopped(ctx, round)) return { count: notifications.length, interval }
    const parsed = parseGithubThreadId(threadId)
    const number = parsed.number
    if (!number) { delete retries[threadId]; continue }
    const repository = item.repository ?? parsed.repository ?? ctx.deployment.repository
    round.read.add(threadId)
    try {
      await readNotified(ctx, round, threadId, number, repository, item)
      delete retries[threadId]
    } catch (error) {
      if (stopped(ctx, round)) return { count: notifications.length, interval }
      const retry = { ...item, failedAt: item.failedAt ?? round.started, attempts: (item.attempts ?? 0) + 1 }
      // Abandon notification retries after 24 hours of failures so a permanently unreadable thread does not hold source health in error; its cursor stays so a later notification or thread poll still reads what was missed.
      const abandoned = Date.parse(round.started) - Date.parse(retry.failedAt) >= RETRY_WINDOW_MS
      failed(ctx, round, threadId, error, abandoned)
      if (!deleted(error) && !abandoned) { retries[threadId] = retry; continue }
      delete retries[threadId]
    }
  }
  ctx.atomic(() => { state.set(KV.github.since, cursorAt(round.started)); state.set(KV.github.retries, retries) })
  return { count: notifications.length, interval }
}
async function readNotified(ctx: SourceContext, round: Round, threadId: string, number: number, repository: string, item: Retry): Promise<void> {
  const { since } = item
  const scoped = threadId.includes('#')
  const scope: GithubScopeOptions = { repository, scoped }
  const commands = ctx.commands.withSignal(round.signal).forRepo(repository)
  let isPr = item.pr
  if (!isPr) {
    const issue = await commands.api(IssueSchema, `issues/${number}`)
    // `issues/<n>` also returns PRs with `pull_request` set; handle them in the PR branch below.
    isPr = !!issue.pull_request
    if (!isPr) {
      // An Issue opened by someone other than the agent since the cursor brings its body so a mention in it reaches the gate.
      // A mention added by a later edit to the body is not read: only the author can be the actor of the body.
      const { login } = ctx.deployment.github
      const opened = Date.parse(issue.created_at) >= Date.parse(since) && !sameName(issue.user.login, login)
      if (opened) await ctx.receive(issueTrigger(issue, login, scope))
      await intakeComments(ctx, { number, isPr: false, url: issue.html_url, repository, scoped }, since, round)
      nameThread(ctx, threadId, number, issue.title, scope)
    }
  }
  if (isPr) {
    const pr = await pull(ctx, round, threadId, number, repository, scoped)
    // Emit a PR description trigger for PRs opened since the cursor; its ID is the same as the one produced by the repository PR stream.
    const { login } = ctx.deployment.github
    if (pr.created_at && Date.parse(pr.created_at) >= Date.parse(since) && !sameName(pr.user.login, login)) {
      const opened = { number, title: pr.title ?? '', body: pr.body, user: pr.user, created_at: pr.created_at, html_url: pr.html_url }
      await ctx.receive(pullTrigger(opened, login, scope))
    }
    await intakeComments(ctx, { number, isPr: true, url: pr.html_url, prAuthor: pr.user.login, repository, scoped }, since, round)
    if (pr.title) nameThread(ctx, threadId, number, pr.title, scope)
  }
  ctx.state.set(KV.github.cursor(threadId), cursorAt(round.started))
  ctx.threads.patch(`${SOURCE}:${threadId}`, { pollError: undefined, ...(scoped ? { repository } : {}) })
}
/** Reads and observes a PR at most once per polling round. */
function pull(ctx: SourceContext, round: Round, threadId: string, number: number, repository: string, scoped: boolean): Promise<Pull> {
  let read = round.pulls.get(threadId)
  if (!read) {
    read = readPull(ctx, number, round.signal, repository).then(async pr => { await observePull(ctx, pr, { repository, scoped }); return pr })
    round.pulls.set(threadId, read)
  }
  return read
}
async function intakeComments(ctx: SourceContext, ref: PullRef, since: string, round: Round): Promise<void> {
  const commands = ctx.commands.withSignal(round.signal).forRepo(ref.repository)
  const { login } = ctx.deployment.github
  const kinds = ref.isPr ? ['conversation', 'inline', 'review'] as const : ['conversation'] as const
  for (const kind of kinds) {
    const suffix = `&since=${encodeURIComponent(since)}`
    const path = kind === 'conversation' ? `issues/${ref.number}/comments?per_page=100${suffix}` : kind === 'inline' ? `pulls/${ref.number}/comments?per_page=100${suffix}` : `pulls/${ref.number}/reviews?per_page=100`
    const comments = await commands.pages(CommentSchema, path, round.tally)
    for (const comment of comments) {
      // Stopping mid-read throws so the thread's cursor stays where it was.
      if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
      const timestamp = Date.parse(comment.updated_at ?? comment.submitted_at ?? comment.created_at ?? '')
      if (!Number.isFinite(timestamp) || timestamp < Date.parse(since)) continue
      if (sameName(comment.user.login, login)) continue
      // A review decision without a body still reaches the ticket: a worker may be waiting for that approval.
      const trigger = commentTrigger(comment, ref, kind, login)
      if (trigger.text) await ctx.receive(trigger)
    }
  }
}
export async function pollTicketPulls(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  const followed = new Map<string, { threadId: string; repository: string; number: number; scoped: boolean }>()
  for (const ticket of ctx.tickets.open()) {
    for (const ref of pullRefsOf(ticket, true)) {
      if (followed.has(ref.threadId)) continue
      const { repository } = resolveRepoScope(ctx, ref.repository)
      followed.set(ref.threadId, { threadId: ref.threadId, repository, number: ref.number, scoped: ref.threadId.includes('#') })
    }
  }
  for (const item of followed.values()) {
    if (stopped(ctx, round)) return
    try {
      const pr = await pull(ctx, round, item.threadId, item.number, item.repository, item.scoped)
      if (pr.state !== 'closed' && !pr.merged) await pollChecks(ctx, round, item.threadId, item.number, item.repository, item.scoped, pr)
    } catch (error) { if (!stopped(ctx, round)) failed(ctx, round, item.threadId, error) }
  }
}
/** Polls a PR's CI checks; only changes after the first baseline observation become Triggers. */
async function pollChecks(ctx: SourceContext, round: Round, threadId: string, number: number, repository: string, scoped: boolean, pr: Pull): Promise<void> {
  const snapshot = await pullChecks(ctx.commands.withSignal(round.signal).forRepo(repository), pr.head.sha, round.tally)
  const fingerprint = key(JSON.stringify(snapshot))
  const ciKey = KV.github.ci(threadId)
  const previous = ctx.state.get(ciKey)
  if (previous?.fingerprint === fingerprint) return
  const revision = previous ? previous.revision + 1 : 0
  const readResource = scoped ? `github/repos/${repository}/pulls/${number}/checks` : `github/pulls/${number}/checks`
  const where = scoped ? `${repository}#${number}` : `PR #${number}`
  if (previous) await ctx.receive(ciTrigger(pr, revision, ciSummary(snapshot, where, readResource), { repository, scoped }))
  ctx.state.set(ciKey, { fingerprint, revision })
  ctx.threads.describe(`${SOURCE}:${threadId}`, { facts: { ci: ciFact(ciCounts(snapshot)) } })
}
function nameThread(ctx: SourceContext, threadId: string, number: number, title: string, scope?: GithubScopeOptions): void {
  const tag = scope?.scoped && scope.repository ? `${scope.repository}#${number}` : `#${number}`
  ctx.threads.patch(`${SOURCE}:${threadId}`, { title, ...(scope?.scoped && scope.repository ? { repository: scope.repository } : {}) })
  ctx.threads.describe(`${SOURCE}:${threadId}`, { label: `${tag} ${title}`, facts: { number: { value: tag } } })
}
/** Polls subscribed Issue and PR Threads not already read in this round; a deleted (410) Issue is still polled within the horizon (costing one read) and does not fail the round. */
export async function pollThreads(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  await pollEach(ctx, SOURCE, () => stopped(ctx, round), async thread => {
    try { await pollThread(ctx, round, thread) }
    catch (error) {
      if (stopped(ctx, round)) throw error
      if (deleted(error)) round.dropped.push(displayTag(thread.ref.id)); else round.failures.push(`${thread.key}: ${String(error)}`)
      throw error
    }
  }, thread => round.read.has(thread.ref.id))
}
async function pollThread(ctx: SourceContext, round: Round, thread: Thread): Promise<void> {
  // The default branch's CI Thread has no Issue or PR to read; its CI arrives as Triggers.
  if (thread.ref.id.startsWith('ci:')) return
  const parsed = parseGithubThreadId(thread.ref.id)
  const number = parsed.number
  if (!number) throw new Error('Subscribed thread has no GitHub issue or PR number')
  const { repository } = resolveRepoScope(ctx, parsed.repository ?? (typeof thread.meta.repository === 'string' ? thread.meta.repository : undefined))
  const scoped = thread.ref.id.includes('#')
  const scope: GithubScopeOptions = { repository, scoped }
  round.read.add(thread.ref.id)
  if (typeof thread.meta.isPr !== 'boolean' || typeof thread.meta.title !== 'string') {
    const issue = await ctx.commands.withSignal(round.signal).forRepo(repository).api(IssueSchema, `issues/${number}`)
    ctx.threads.patch(thread.key, { number, isPr: !!issue.pull_request, url: issue.html_url, ...(scoped ? { repository } : {}) })
    if (issue.title) nameThread(ctx, thread.ref.id, number, issue.title, scope)
    thread = ctx.threads.get(thread.key) ?? thread
  }
  const checkpoint = KV.github.cursor(thread.ref.id)
  const since = ctx.state.get(checkpoint) ?? thread.createdAt
  if (thread.meta.isPr === true) {
    const pr = await pull(ctx, round, thread.ref.id, number, repository, scoped)
    await intakeComments(ctx, { number, isPr: true, url: pr.html_url, prAuthor: pr.user.login, repository, scoped }, since, round)
  } else await intakeComments(ctx, { number, isPr: false, repository, scoped }, since, round)
  ctx.state.set(checkpoint, cursorAt(round.started))
}

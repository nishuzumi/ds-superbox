/** GitHub outbound channel: posts issue/PR comments and review thread replies under the agent account. */
import { z } from 'zod'
import type { ChannelRef, OutboundMessage, Trigger } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import { githubAddress, githubPage, githubRepoAddress, parseGithubThreadId } from './github-trigger.ts'

const CommentSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), in_reply_to_id: z.number().nullish(), user: z.looseObject({ login: z.string() }).nullish(),
})
/** True when an issue is permanently deleted (410) or locked (403); 404 is retried because it can indicate temporary permission loss on a private repo. */
const gone = (error: unknown): boolean => error instanceof CliError
  && (error.code === 410 || (error.code === 403 && /locked/i.test(error.message)))
const missing = (error: unknown): boolean => error instanceof CliError && (error.code === 404 || error.code === 410)
function githubRepository(commands: SourceContext['commands'], channel?: ChannelRef, url = ''): string {
  const { deployment } = commands
  const watched = deployment.repositories?.length ? deployment.repositories : deployment.repository ? [deployment.repository] : []
  return channel?.address.repository
    || parseGithubThreadId(channel?.thread ?? '').repository
    || githubRepoAddress(channel?.address.url ?? url, watched)?.repository
    || commands.repository
}

/** Posts a comment or review-thread reply with an embedded HTML marker so retries do not create duplicate comments. */
export async function sendGithub(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { deployment } = host.commands
  const repository = githubRepository(host.commands, message.channel)
  const commands = typeof host.commands.forRepo === 'function' ? host.commands.forRepo(repository) : host.commands
  const { github } = deployment
  const number = Number(message.channel.address.number ?? parseGithubThreadId(message.channel.thread).number)
  if (!number) throw new Error('Missing GitHub reply target')
  try {
    // Retained trigger URLs also route replies queued before thread-aware delivery.
    const address = githubAddress(message.channel.address.url ?? '', repository)
    let rootId: number | undefined
    if (address?.pr && address.discussion && address.number === number) {
      // Fall back to a top-level PR comment if the target inline review comment was deleted.
      const source = await commands.api(CommentSchema, `pulls/comments/${address.discussion}`)
        .catch((error: unknown) => { if (missing(error)) return undefined; throw error })
      rootId = source ? source.in_reply_to_id ?? source.id : undefined
    }
    const path = rootId === undefined ? `issues/${number}/comments` : `pulls/${number}/comments`
    const marker = `<!-- dsh-superagent:${message.id} -->`
    const mine = (comment: z.infer<typeof CommentSchema>) => sameName(comment.user?.login ?? '', github.login)
      && (rootId === undefined || comment.in_reply_to_id === rootId) && (comment.body ?? '').includes(marker)
    if ((await commands.pages(CommentSchema, path)).some(mine)) return 'sent'
    const target = rootId === undefined ? path : `${path}/${rootId}/replies`
    await commands.api(z.unknown(), target, '--method', 'POST', '-f', `body=${message.text}\n\n${marker}`)
    return 'sent'
  } catch (error) {
    if (gone(error)) return 'gone'
    throw error
  }
}

const URL_REPO = /^https:\/\/(?:api\.github\.com\/repos|github\.com)\/([^/]+\/[^/]+)\/(?:issues|pulls?)\//i
function reactionRepository(commands: SourceContext['commands'], trigger: Trigger): string | undefined {
  const { deployment } = commands
  const watched = deployment.repositories?.length ? deployment.repositories : deployment.repository ? [deployment.repository] : []
  const explicit = (typeof trigger.meta.repository === 'string' && trigger.meta.repository)
    || trigger.channel?.address.repository
    || parseGithubThreadId(trigger.channel?.thread ?? '').repository
    || parseGithubThreadId(trigger.threads[0]?.id ?? '').repository
    || URL_REPO.exec(trigger.channel?.address.url ?? trigger.url ?? '')?.[1]
  const candidate = explicit || (watched.length === 1 ? watched[0] : undefined)
  return candidate ? watched.find(repo => sameName(repo, candidate)) : undefined
}

/** Acknowledges an issue, pull request or comment under the agent's GitHub account. */
export async function reactGithub(host: Pick<SourceContext, 'commands'>, trigger: Trigger, reaction: 'eyes'): Promise<'sent' | 'gone' | 'skipped'> {
  if (trigger.source !== 'github' || trigger.meta.ci === true || trigger.meta.panelFollowUp === true) return 'skipped'
  const { kind, number, commentId } = trigger.meta
  let target: string
  if ((kind === 'issue' || kind === 'pull') && typeof number === 'number' && Number.isSafeInteger(number) && number > 0) {
    target = `issues/${number}/reactions`
  } else if ((kind === 'conversation' || kind === 'inline') && typeof commentId === 'number' && Number.isSafeInteger(commentId) && commentId > 0) {
    target = `${kind === 'inline' ? 'pulls' : 'issues'}/comments/${commentId}/reactions`
  } else return 'skipped'
  const repository = reactionRepository(host.commands, trigger)
  if (!repository) return 'skipped'
  const commands = typeof host.commands.forRepo === 'function' ? host.commands.forRepo(repository) : host.commands
  try {
    await commands.api(z.unknown(), target, '--method', 'POST', '-f', `content=${reaction}`)
    return 'sent'
  } catch (error) {
    if (error instanceof CliError && error.code !== undefined && error.code >= 400 && error.code < 500
        && error.code !== 408 && error.code !== 429) return 'gone'
    throw error
  }
}

export function githubLink(address: Record<string, string>, links: ChannelLinks): ChannelLink {
  const number = address.number ?? ''
  const addrRepo = address.repository ?? ''
  const repository = addrRepo || links.repository || ''
  const review = !!repository && !!githubAddress(address.url ?? '', repository)?.discussion
  const multi = Boolean(addrRepo) && ((links.repositories?.length ?? 0) > 1 || (Boolean(links.repository) && !sameName(addrRepo, links.repository!)))
  const target = multi ? `${repository}#${number}` : `#${number}`
  return { url: address.url ?? (repository ? githubPage(repository, Number(number)) : ''),
    label: review ? { zh: `GitHub ${target} 的 review 讨论`, en: `Review discussion on GitHub ${target}` }
      : { zh: `GitHub ${target}`, en: `GitHub ${target}` } }
}

/** Authorizes and creates temporary HTTP previews for a ticket's current Truebot VM. */
import { GITHUB_REPO_SLUG, repoPolicyFor, type AutoPreviewMode, type Deployment } from '../deployment.ts'
import type { ChannelRef, Ticket, Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import type { Settings } from '../policy.ts'
import { parseGithubThreadId } from '../sources/github-trigger.ts'
import type { Store } from './store.ts'
import type { VmHost } from './vm-host.ts'

const VISIBILITY_TTL_MS = 5 * 60_000
const MODE_RANK: Record<AutoPreviewMode, number> = { off: 0, private: 1, all: 2 }

type PreviewFailureReason = 'disabled' | 'reserved_port' | 'no_vm' | 'public_repo' | 'repo_visibility_unknown' | 'preview_failed'

export interface TicketPreviewArgs { port: number; label?: string; ttlMinutes?: number }
export type TicketPreviewResult =
  | { ok: false; allowed: false; policyMode: AutoPreviewMode; reason: PreviewFailureReason; message: string }
  | { ok: true; allowed: true; policyMode: AutoPreviewMode; box: string; port: number; label?: string; previewId: string;
      url: string; tunnelHost: string; expiresAt: number | null; idleTimeoutMinutes: number | null }

type PreviewSettings = Pick<Settings, 'sources'> & { executor: Partial<Pick<Settings['executor'], 'autoPreview'>> }

export function resolveAutoPreviewMode(settings: PreviewSettings, repository?: string): AutoPreviewMode {
  const local = repository ? repoPolicyFor(settings, repository)?.autoPreview : undefined
  return local ?? settings.executor.autoPreview ?? 'off'
}

interface TicketPreviewDeps {
  store: Pick<Store, 'settings' | 'triggers' | 'threads' | 'atomic' | 'get' | 'set'>
  deployment(): Deployment | undefined
  vmHost(): Pick<VmHost, 'adminTruebot'> | undefined
  commands: Pick<Commands, 'withSignal'>
  onCreated?(ticketId: string): void
}

function repoSlug(value: unknown): string | undefined {
  if (typeof value !== 'string' || !GITHUB_REPO_SLUG.test(value) || value.split('/').some(part => part === '.' || part === '..')) return undefined
  return value.toLowerCase()
}

function githubTargets(ticket: Ticket, store: TicketPreviewDeps['store'], deployment: Deployment | undefined, executionRepo?: string) {
  const repos = new Set<string | undefined>()
  const channelThreads = new Set<string>()
  const fallback = (deployment?.repositories.length ?? 0) > 1 ? undefined : deployment?.repository || executionRepo
  const addChannel = (channel?: ChannelRef) => {
    if (!channel || (channel.source !== 'github' && !channel.thread.startsWith('github:'))) return
    const repository = channel.address.repository || parseGithubThreadId(channel.thread).repository
    const fromUrl = repoSlug(/^https:\/\/(?:github\.com|api\.github\.com\/repos)\/([^/]+\/[^/?#]+)(?:[/?#]|$)/i.exec(channel.address.url ?? '')?.[1])
    if (fromUrl) repos.add(fromUrl)
    if (repository || !fromUrl) repos.add(repoSlug(repository || fallback))
    channelThreads.add(channel.thread)
  }
  const addThread = (key: string, metadataRepo?: unknown) => {
    const parsed = parseGithubThreadId(key)
    const recorded = repoSlug(metadataRepo) ?? repoSlug(store.threads.get(key)?.meta?.repository)
    if (!parsed.repository && !recorded && channelThreads.has(key)) return
    repos.add(repoSlug(parsed.repository ?? recorded ?? (parsed.number || parsed.branch ? fallback : undefined)))
  }
  const addTrigger = (trigger: Trigger) => {
    addChannel(trigger.channel)
    const refs = trigger.threads.filter(ref => ref.source === 'github')
    for (const ref of refs) addThread(`github:${ref.id}`, trigger.meta.repository)
    if (trigger.source === 'github' && !refs.length && !trigger.channel) repos.add(repoSlug(trigger.meta.repository ?? fallback))
  }

  for (const channel of ticket.channels) addChannel(channel)
  const triggerIds = new Set([ticket.origin.triggerId, ...(ticket.origin.triggerIds ?? [])])
  for (const input of ticket.inputs) {
    if (input.kind === 'resumed' || (input.kind === 'trigger' && !input.context)) triggerIds.add(input.triggerId)
  }
  for (const id of triggerIds) {
    const trigger = store.triggers.get(id)
    if (trigger) addTrigger(trigger)
  }
  for (const follow of ticket.follows ?? []) {
    if (follow.own && follow.thread.startsWith('github:')) addThread(follow.thread)
  }
  if (ticket.execution?.pull) repos.add(repoSlug(ticket.execution.pull.repository))
  if (!repos.size && ticket.mandate.basis.source === 'github') repos.add(repoSlug(fallback))
  return repos
}

const MANUAL_OPEN = 'Continue the ticket and suggest opening the port manually under VM Management → Web Preview.'
const failureText: Record<PreviewFailureReason, string> = {
  disabled: 'Automatic preview links are disabled by policy.',
  reserved_port: 'This port is reserved for an internal service.',
  no_vm: 'This ticket has no configured Truebot VM for previewing its port.',
  public_repo: 'This ticket can reply to a public GitHub repository.',
  repo_visibility_unknown: 'The GitHub reply repository could not be verified as private.',
  preview_failed: 'Truebot could not create the preview link. Check that the app is listening on the requested HTTP port.',
}

export function createTicketPreview(deps: TicketPreviewDeps) {
  const visibilityByDeployment = new WeakMap<Deployment, Map<string, { private: boolean; expiresAt: number }>>()

  async function repositoryPrivate(repository: string, deployment: Deployment | undefined, signal: AbortSignal): Promise<boolean | undefined> {
    if (!deployment?.github.cli) return undefined
    let visibility = visibilityByDeployment.get(deployment)
    if (!visibility) visibilityByDeployment.set(deployment, visibility = new Map())
    const cached = visibility.get(repository)
    if (cached && cached.expiresAt > Date.now()) return cached.private
    try {
      const checkSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
      const output = (await deps.commands.withSignal(checkSignal).forRepo(repository).api('', '--jq', '.private')).trim()
      if (output !== 'true' && output !== 'false') return undefined
      const isPrivate = output === 'true'
      visibility.set(repository, { private: isPrivate, expiresAt: Date.now() + VISIBILITY_TTL_MS })
      return isPrivate
    } catch {
      signal.throwIfAborted()
      return undefined
    }
  }

  return async (ticket: Ticket, args: TicketPreviewArgs, signal: AbortSignal): Promise<TicketPreviewResult> => {
    signal.throwIfAborted()
    const { port, label, ttlMinutes } = args
    const settings = deps.store.settings()
    const deployment = deps.deployment()
    const env = settings.executor.environments?.find(item => item.id === ticket.execution?.environment)
    const executionRepo = repoSlug(ticket.execution?.repository) ?? repoSlug(env?.github?.repository)
    const targets = githubTargets(ticket, deps.store, deployment, executionRepo)
    const policyRepos = new Set(targets)
    if (!targets.size) policyRepos.add(undefined)
    if (executionRepo) policyRepos.add(executionRepo)
    let policyMode: AutoPreviewMode = 'all'
    for (const repo of policyRepos) {
      const mode = resolveAutoPreviewMode(settings, repo)
      if (MODE_RANK[mode] < MODE_RANK[policyMode]) policyMode = mode
    }
    const refuse = (reason: PreviewFailureReason): TicketPreviewResult => ({
      ok: false, allowed: false, policyMode, reason, message: `${failureText[reason]} ${MANUAL_OPEN}`,
    })

    if (port === 3082 || port === 3083) return refuse('reserved_port')
    if (policyMode === 'off') return refuse('disabled')
    if (!env) return refuse('no_vm')
    const vmHost = deps.vmHost()
    if (!vmHost) return refuse('no_vm')
    if (policyMode === 'private' && targets.size) {
      const statuses = await Promise.all([...targets].map(repo => repo ? repositoryPrivate(repo, deployment, signal) : undefined))
      if (statuses.includes(false)) return refuse('public_repo')
      if (!statuses.every(value => value === true)) return refuse('repo_visibility_unknown')
    } else if (targets.has(undefined)) {
      return refuse('repo_visibility_unknown')
    }

    const box = (typeof env.transport.box === 'string' && env.transport.box) || env.id
    const ttlSeconds = ttlMinutes != null ? Math.min(604_800, Math.max(60, ttlMinutes * 60)) : null
    try {
      signal.throwIfAborted()
      // Keep receiving the preview ID if the worker is stopped while Truebot is creating it.
      const created = await vmHost.adminTruebot('POST', `/v1/boxes/${encodeURIComponent(box)}/previews`, { port })
      const preview = created.body?.preview
      if (created.status !== 201 || typeof preview?.id !== 'string' || !preview.id || typeof preview.tunnelHost !== 'string' || !preview.tunnelHost) {
        return refuse('preview_failed')
      }
      deps.store.atomic(() => {
        const key = KV.previews.ticket(ticket.id)
        const ids = deps.store.get(key) ?? []
        if (!ids.includes(preview.id)) deps.store.set(key, [...ids, preview.id])
        deps.onCreated?.(ticket.id)
      })
      signal.throwIfAborted()
      const minted = await vmHost.adminTruebot('POST', `/v1/previews/${encodeURIComponent(preview.id)}/links`, {
        ttlSeconds, confirm: true, reusable: true,
      }, undefined, signal)
      const { url, expiresAt } = minted.body ?? {}
      const link = typeof url === 'string' ? URL.parse(url) : null
      if (minted.status !== 201 || link?.origin !== `https://${preview.tunnelHost}` || link.searchParams.get('confirm') !== '1'
        || (expiresAt !== null && (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)))) {
        return refuse('preview_failed')
      }
      return { ok: true, allowed: true, policyMode, box, port, ...label === undefined ? {} : { label }, previewId: preview.id,
        url, tunnelHost: preview.tunnelHost, expiresAt, idleTimeoutMinutes: preview.idleTimeoutMs > 0 ? preview.idleTimeoutMs / 60_000 : null }
    } catch {
      signal.throwIfAborted()
      return refuse('preview_failed')
    }
  }
}

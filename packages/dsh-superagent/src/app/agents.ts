/**
 * Unified static Agent identity registry (`orchestrator`, `worker:<repo>`, and `role:<roleId>`)
 * backing the top-level Agents panel, main-Session identity tools, `Dispatch` team roster, and per-identity `AgentMemoryStore`.
 */
import { UserError, type Ticket } from '../core/index.ts'
import { canonicalRepoOf } from '../executor/environments.ts'
import { GITHUB_REPO_SLUG } from '../deployment.ts'
import { KV } from '../kv.ts'
import type { Settings } from '../policy.ts'
import { MAX_INLINE_CHARS, assertMemorySafe, type AgentMemoryStore } from './memory.ts'
import { ROLE_ID, ROLE_LIMIT, defaultRoles, type Role } from './roles.ts'
import type { Store } from './store.ts'

export type AgentIdentityKind = 'orchestrator' | 'worker' | 'role'

export interface StoredCustomRole {
  id: string
  repo?: string
  name: string
  duty: string
  write: boolean
  persona: string
  createdAt: string
  updatedAt: string
}

export interface StoredRoleOverride {
  name?: string
  duty?: string
  persona?: string
  updatedAt: string
}

export interface AgentIdentityView {
  id: string
  kind: AgentIdentityKind
  roleId?: string
  repo?: string
  name: string
  duty: string
  write: boolean
  persona: string
  builtin: boolean
  overridden?: boolean
  memoryCount: number
  inlineChars: number
  inlineLimit: number
  topicCount: number
  activeTicketCount: number
}

export interface CreateRoleInput {
  id: string
  repo?: string
  name: string
  duty: string
  write: boolean
  persona: string
}

export interface UpdateRolePatch {
  name?: string
  duty?: string
  write?: boolean
  persona?: string
  reset?: boolean
}

export interface AgentRegistryHost {
  readonly store: Pick<Store, 'get' | 'set' | 'delete' | 'keys' | 'atomic' | 'settings' | 'tickets' | 'threads' | 'triggers'>
  readonly memory: AgentMemoryStore
  /** Resolved canonical GitHub repositories (`owner/repo`) when setup has completed. */
  repositories?(): readonly string[]
}

const RESERVED_ROLE_IDS = new Set(['orchestrator', 'default', 'worker', 'lead'])

const ORCHESTRATOR_PERSONA =
  'Assess incoming candidates, route authorized requests to repository workers, coordinate human answers and reviews, and hold cross-repository observations with automatic preference disambiguation.'

const workerPersonaFor = (repo: string): string =>
  repo === 'default'
    ? 'Execute authorized tickets in the local default workspace, lead role teammates when team dispatch is active, and retain project-local conventions.'
    : `Execute authorized tickets for repository ${repo}, lead role teammates when team dispatch is active, and retain ${repo}-specific architecture, commands and conventions.`

function validateFieldLength(field: 'name' | 'duty' | 'persona', raw: string): string {
  const trimmed = field === 'persona' ? raw.trim() : raw.replace(/\s+/g, ' ').trim()
  const max = ROLE_LIMIT[field]
  if (!trimmed || trimmed.length > max) {
    throw new Error(`Role ${field} is required and must be at most ${max} characters`)
  }
  assertMemorySafe(trimmed)
  return trimmed
}

/**
 * Static registry of all Agent identities (`orchestrator`, derived `worker:<repo>` identities, and built-in/custom `role:<id>` identities).
 */
export class AgentRegistry {
  private readonly builtins: Map<string, Role>

  constructor(private readonly host: AgentRegistryHost) {
    this.builtins = new Map(defaultRoles().map(role => [role.id, role]))
  }

  /** Collects known canonical GitHub repositories (`owner/repo`) across deployment, settings, VMs, tickets, and stored memories. */
  knownRepositories(
    settings = this.host.store.settings(),
    allTickets: readonly Ticket[] = this.host.store.tickets.list(),
  ): string[] {
    const byLower = new Map<string, string>()
    const add = (raw: unknown, authoritative = false) => {
      const trimmed = typeof raw === 'string' ? raw.trim() : ''
      if (!trimmed || !GITHUB_REPO_SLUG.test(trimmed)) return
      const lower = trimmed.toLowerCase()
      if (!byLower.has(lower) || authoritative) byLower.set(lower, trimmed)
    }

    for (const repo of this.host.repositories?.() ?? []) add(repo, true)
    const ghCfg = (settings.sources.github?.config ?? {}) as Record<string, unknown>
    add(ghCfg.repository)
    if (Array.isArray(ghCfg.repositories)) {
      for (const item of ghCfg.repositories) add((item as { repository?: unknown } | null)?.repository)
    }
    for (const env of settings.executor.environments ?? []) {
      if (env.github?.repository) add(env.github.repository)
    }
    for (const ticket of allTickets) {
      if (ticket.execution?.repository && GITHUB_REPO_SLUG.test(ticket.execution.repository)) {
        add(ticket.execution.repository)
      }
      const origin = this.host.store.triggers.get(ticket.origin.triggerId)
      if (typeof origin?.meta?.repository === 'string') add(origin.meta.repository)
    }
    for (const storedId of this.host.memory.storedAgentIds()) {
      if (storedId.startsWith('worker:')) {
        const suffix = storedId.slice('worker:'.length)
        if (suffix !== 'default') add(suffix)
      }
    }
    return [...byLower.values()]
  }

  /** Resolves the canonical repository (`owner/repo` or `'default'`) a ticket belongs to. */
  ticketRepository(
    ticket: Ticket,
    cached?: { known?: readonly string[]; environments?: Settings['executor']['environments'] },
  ): string {
    const known = cached?.known ?? this.knownRepositories()
    const canonicalize = (candidate: string | undefined): string | undefined => {
      const trimmed = candidate?.trim()
      if (!trimmed) return undefined
      if (GITHUB_REPO_SLUG.test(trimmed)) {
        const hit = known.find(r => r.toLowerCase() === trimmed.toLowerCase())
        return hit ?? trimmed
      }
      const byShort = known.filter(r => r.split('/')[1]?.toLowerCase() === trimmed.toLowerCase())
      return byShort.length === 1 ? byShort[0] : undefined
    }

    if (ticket.execution?.environment) {
      const environments = cached?.environments ?? this.host.store.settings().executor.environments ?? []
      const env = environments.find(e => e.id === ticket.execution!.environment)
      if (env) {
        const fromEnv = canonicalize(env.github?.repository ?? canonicalRepoOf(env))
        if (fromEnv) return fromEnv
      }
    }
    const fromExec = canonicalize(ticket.execution?.repository)
    if (fromExec) return fromExec
    const origin = this.host.store.triggers.get(ticket.origin.triggerId)
    if (typeof origin?.meta?.repository === 'string') {
      const fromMeta = canonicalize(origin.meta.repository)
      if (fromMeta) return fromMeta
    }
    for (const text of [ticket.title, origin?.text]) {
      const match = typeof text === 'string' ? /\[repo:([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?)\]/i.exec(text) : null
      if (match?.[1]) {
        const fromTag = canonicalize(match[1])
        if (fromTag) return fromTag
      }
    }
    if (known.length === 1) return known[0]!
    return 'default'
  }

  /** Normalizes user/model shorthand (`frontend`, `front-end`, `repo:owner/name`, `owner/name`) to a canonical identity ID. */
  resolveAgentId(raw: string): string {
    const trimmed = raw.trim()
    if (!trimmed || trimmed === 'orchestrator' || trimmed === 'main') return 'orchestrator'
    if (trimmed === 'worker:default' || trimmed === 'default') return 'worker:default'

    const knownRepos = this.knownRepositories()
    const matchRepo = (candidate: string): string => {
      if (candidate === 'default') return 'default'
      const exact = knownRepos.find(r => r.toLowerCase() === candidate.toLowerCase())
      if (exact) return exact
      const byShort = knownRepos.filter(r => r.split('/')[1]?.toLowerCase() === candidate.toLowerCase())
      return byShort.length === 1 ? byShort[0]! : candidate
    }

    if (trimmed.startsWith('worker:')) return `worker:${matchRepo(trimmed.slice('worker:'.length).trim())}`
    const scoped = /^role:([^:]+):([^:]+)$/.exec(trimmed)
    if (scoped && GITHUB_REPO_SLUG.test(scoped[1]!) && ROLE_ID.test(scoped[2]!)) {
      const [repo, roleId] = [scoped[1]!, scoped[2]!]
      const role = this.host.store.get(KV.agents.repoCustom(repo.toLowerCase(), roleId))
      return `role:${role?.repo ?? matchRepo(repo)}:${roleId}`
    }
    if (trimmed.startsWith('repo:')) return `worker:${matchRepo(trimmed.slice('repo:'.length).trim())}`
    if (GITHUB_REPO_SLUG.test(trimmed)) return `worker:${matchRepo(trimmed)}`

    const rawRole = trimmed.startsWith('role:') ? trimmed.slice('role:'.length).trim() : trimmed
    const customExists = Boolean(this.host.store.get(KV.agents.custom(rawRole)))
    if (!customExists && !this.builtins.has(rawRole)) {
      if (rawRole === 'front-end' && this.builtins.has('frontend')) return 'role:frontend'
      if (rawRole === 'back-end' && this.builtins.has('backend')) return 'role:backend'
    }
    if (ROLE_ID.test(rawRole)) return `role:${rawRole}`
    return trimmed
  }

  private customRoles(): StoredCustomRole[] {
    return this.host.store
      .keys(KV.agents.custom)
      .map(k => this.host.store.get(k))
      .filter((item): item is StoredCustomRole => Boolean(item && ROLE_ID.test(item.id)))
      .sort((a, b) => a.id.localeCompare(b.id))
  }
  private repositoryRoles(repo?: string): StoredCustomRole[] {
    const prefix = repo === undefined ? KV.agents.repoCustom.prefix : KV.agents.repoCustom(repo.toLowerCase(), '')
    return this.host.store.keys(KV.agents.repoCustom)
      .filter(key => key.startsWith(prefix))
      .map(key => this.host.store.get(key))
      .filter((item): item is StoredCustomRole & { repo: string } => Boolean(item?.repo))
      .sort((a, b) => a.repo.localeCompare(b.repo) || a.id.localeCompare(b.id))
  }

  private canonicalRepository(repo: string): string {
    const lower = repo.toLowerCase()
    return this.repositoryRoles(lower)[0]?.repo
      ?? this.knownRepositories().find(known => known.toLowerCase() === lower) ?? lower
  }

  private disabledRoleIds(repo: string): Set<string> {
    return new Set(this.host.store.get(KV.agents.repoDisabled(repo)))
  }

  /** Lists persisted global-role exclusions by repository. */
  repositoryDisabledRoles(): Record<string, string[]> {
    return Object.fromEntries(this.host.store.keys(KV.agents.repoDisabled).map(key => [
      this.canonicalRepository(key.slice(KV.agents.repoDisabled.prefix.length)),
      this.host.store.get(key)!,
    ]))
  }

  private saveDisabledRoles(repo: string, disabledRoles: string[]): void {
    const key = KV.agents.repoDisabled(repo)
    if (disabledRoles.length) this.host.store.set(key, disabledRoles)
    else this.host.store.delete(key)
  }

  private mergeRepositoryRoster(global: Role[], local: Role[], disabled: Set<string>): Role[] {
    const roles = new Map(global.filter(role => !disabled.has(role.id)).map(role => [role.id, role]))
    for (const { id, name, duty, write, persona } of local) roles.set(id, { id, name, duty, write, persona })
    return [...roles.values()]
  }

  private validRoster(roles: Role[]): boolean {
    return roles.some(role => role.write) && roles.some(role => !role.write)
  }

  /** Changes whether a repository inherits a global role. */
  setRepositoryRoleEnabled(repoRaw: string, roleIdRaw: string, enabled: boolean): { repo: string; disabledRoles: string[] } {
    const candidate = repoRaw.trim()
    if (!GITHUB_REPO_SLUG.test(candidate)) throw new UserError('invalidRoleRepository', { repo: candidate })
    const repo = this.canonicalRepository(candidate)
    const roleId = roleIdRaw.trim()
    const global = this.roster()
    if (!global.some(role => role.id === roleId)) throw new UserError('unknownAgent', { agent: roleIdRaw })
    const disabled = this.disabledRoleIds(repo)
    if (enabled) disabled.delete(roleId)
    else disabled.add(roleId)
    if (!this.validRoster(this.mergeRepositoryRoster(global, this.repositoryRoles(repo), disabled))) {
      throw new UserError('invalidRoleRoster', { repo })
    }
    const disabledRoles = [...disabled]
    this.saveDisabledRoles(repo, disabledRoles)
    return { repo, disabledRoles }
  }

  /** Resolve the identity whose memory a ticket role uses. */
  roleAgentId(roleId: string, repo?: string): string {
    const role = repo && this.host.store.get(KV.agents.repoCustom(repo.toLowerCase(), roleId))
    return role && role.repo ? `role:${role.repo}:${roleId}` : `role:${roleId}`
  }

  private checkRosterChange(roleId: string, repo: string | undefined, next?: StoredCustomRole): void {
    let global = this.roster()
    if (!repo) {
      global = global.filter(role => role.id !== roleId)
      if (next) global.push(next)
    }
    const repos = repo ? [repo] : new Set([
      ...this.repositoryRoles().map(role => role.repo!),
      ...Object.keys(this.repositoryDisabledRoles()),
    ])
    for (const scope of repos) {
      let local = this.repositoryRoles(scope)
      if (repo) {
        local = local.filter(role => role.id !== roleId)
        if (next) local.push(next)
      }
      if (!this.validRoster(this.mergeRepositoryRoster(global, local, this.disabledRoleIds(scope)))) {
        throw new UserError('invalidRoleRoster', { repo: scope })
      }
    }
  }

  private roleWithOverride(base: Role): { role: Role; overridden: boolean } {
    const ov = this.host.store.get(KV.agents.override(base.id))
    if (!ov) return { role: base, overridden: false }
    const merged: Role = {
      id: base.id,
      name: ov.name ?? base.name,
      duty: ov.duty ?? base.duty,
      write: base.write,
      persona: ov.persona ?? base.persona,
    }
    const overridden = merged.name !== base.name || merged.duty !== base.duty || merged.persona !== base.persona
    return { role: merged, overridden }
  }

  /** Returns the live roster after repository exclusions and scoped overrides. */
  roster(repo?: string): Role[] {
    const builtInList = [...this.builtins.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(role => this.roleWithOverride(role).role)
    const customList = this.customRoles()
      .filter(role => !this.builtins.has(role.id))
      .map(({ id, name, duty, write, persona }): Role => ({ id, name, duty, write, persona }))
    const global = [...builtInList, ...customList]
    if (repo && GITHUB_REPO_SLUG.test(repo)) {
      const roster = this.mergeRepositoryRoster(global, this.repositoryRoles(repo), this.disabledRoleIds(repo))
      if (this.validRoster(roster)) return roster
    }
    return global
  }

  private enrichMemoryCounts(base: Omit<AgentIdentityView, 'memoryCount' | 'inlineChars' | 'inlineLimit' | 'topicCount'>): AgentIdentityView {
    const mem = this.host.memory.readAgentMemory(base.id)
    const topics = this.host.memory.listTopics(base.id)
    return {
      ...base,
      memoryCount: mem.entries.length,
      inlineChars: mem.inlineChars,
      inlineLimit: MAX_INLINE_CHARS,
      topicCount: topics.length,
    }
  }

  /** Lists all static Agent identities (`orchestrator`, derived `worker:<repo>`, and built-in/custom `role:<id>`). */
  listIdentities(): AgentIdentityView[] {
    const settings = this.host.store.settings()
    const environments = settings.executor.environments ?? []
    const allTickets = this.host.store.tickets.list()
    const openTickets = this.host.store.tickets.open()
    const activeEvals = this.host.store.threads.active().length
    const repos = this.knownRepositories(settings, allTickets)
    const repoCtx = { known: repos, environments }
    const workerActiveCounts = new Map<string, number>()
    const roleActiveCounts = new Map<string, number>()

    for (const tk of openTickets) {
      const repo = this.ticketRepository(tk, repoCtx)
      const wid = `worker:${repo}`
      workerActiveCounts.set(wid, (workerActiveCounts.get(wid) ?? 0) + 1)
      const dState = this.host.store.get(KV.dispatch.ticket(tk.id))
      if (dState?.agents) {
        for (const [roleId, member] of Object.entries(dState.agents)) {
          const id = member.identity ?? this.roleAgentId(roleId, repo)
          roleActiveCounts.set(id, (roleActiveCounts.get(id) ?? 0) + 1)
        }
      }
    }

    const out: AgentIdentityView[] = []

    // 1. Orchestrator
    out.push(
      this.enrichMemoryCounts({
        id: 'orchestrator',
        kind: 'orchestrator',
        name: '调度器对话',
        duty: '全局评估路由、跨渠道协调与跨项目用户偏好消歧',
        write: false,
        persona: ORCHESTRATOR_PERSONA,
        builtin: true,
        activeTicketCount: activeEvals,
      }),
    )

    // 2. Repository Workers
    const defaultHasMemory = this.host.memory.readAgentMemory('worker:default').entries.length > 0 ||
      this.host.memory.listTopics('worker:default').length > 0 || this.host.memory.readObservations('worker:default').length > 0
    const workerRepos = [...repos]
    if (workerRepos.length === 0 || defaultHasMemory || allTickets.some(tk => this.ticketRepository(tk, repoCtx) === 'default')) {
      workerRepos.push('default')
    }
    for (const repo of workerRepos) {
      const id = `worker:${repo}`
      const shortName = repo === 'default' ? '默认本地工作区' : (repo.split('/')[1] ?? repo)
      out.push(
        this.enrichMemoryCounts({
          id,
          kind: 'worker',
          repo,
          name: shortName,
          duty: repo === 'default'
            ? '承载未绑定特定远端仓库时的本地工作区经验与构建测试约定'
            : `承载仓库 ${repo} 专属技术选型、目录结构、构建测试命令与局部约定`,
          write: true,
          persona: workerPersonaFor(repo),
          builtin: true,
          activeTicketCount: workerActiveCounts.get(id) ?? 0,
        }),
      )
    }

    // 3. Team Roles (built-in first in frontend/backend/audit order, then custom sorted by id)
    const preferredOrder = ['frontend', 'backend', 'audit']
    const orderedBuiltins = [...this.builtins.values()].sort((a, b) => {
      const ia = preferredOrder.indexOf(a.id)
      const ib = preferredOrder.indexOf(b.id)
      if (ia >= 0 && ib >= 0) return ia - ib
      if (ia >= 0) return -1
      if (ib >= 0) return 1
      return a.id.localeCompare(b.id)
    })

    for (const base of orderedBuiltins) {
      const { role, overridden } = this.roleWithOverride(base)
      out.push(
        this.enrichMemoryCounts({
          id: `role:${role.id}`,
          kind: 'role',
          roleId: role.id,
          name: role.name,
          duty: role.duty,
          write: role.write,
          persona: role.persona,
          builtin: true,
          ...(overridden ? { overridden: true } : {}),
          activeTicketCount: roleActiveCounts.get(`role:${role.id}`) ?? 0,
        }),
      )
    }

    for (const custom of [...this.customRoles().filter(role => !this.builtins.has(role.id)), ...this.repositoryRoles()]) {
      const id = custom.repo ? `role:${custom.repo}:${custom.id}` : `role:${custom.id}`
      out.push(
        this.enrichMemoryCounts({
          id,
          ...(custom.repo ? { repo: custom.repo } : {}),
          kind: 'role',
          roleId: custom.id,
          name: custom.name,
          duty: custom.duty,
          write: custom.write,
          persona: custom.persona,
          builtin: false,
          activeTicketCount: roleActiveCounts.get(id) ?? 0,
        }),
      )
    }

    return out
  }

  /** Resolves a single Agent identity by ID or shorthand, throwing `UserError('unknownAgent')` when absent. */
  getIdentity(rawId: string): AgentIdentityView {
    const canonical = this.resolveAgentId(rawId)
    const all = this.listIdentities()
    const hit = all.find(item => item.id === canonical)
    if (hit) return hit
    if (canonical.startsWith('worker:')) {
      const repo = canonical.slice('worker:'.length)
      if (repo === 'default' || GITHUB_REPO_SLUG.test(repo)) {
        return this.enrichMemoryCounts({
          id: canonical,
          kind: 'worker',
          repo,
          name: repo === 'default' ? '默认本地工作区' : (repo.split('/')[1] ?? repo),
          duty: `承载仓库 ${repo} 专属技术选型、目录结构与局部约定`,
          write: true,
          persona: workerPersonaFor(repo),
          builtin: true,
          activeTicketCount: 0,
        })
      }
    }
    throw new UserError('unknownAgent', { agent: rawId })
  }

  /** Creates a custom role in the global or repository roster. */
  createRole(input: CreateRoleInput): AgentIdentityView {
    const roleId = input.id.replace(/^role:/, '').trim()
    if (!ROLE_ID.test(roleId) || RESERVED_ROLE_IDS.has(roleId)) {
      throw new UserError('invalidRoleId', { id: roleId || input.id })
    }
    const candidate = input.repo?.trim()
    if (candidate !== undefined && !GITHUB_REPO_SLUG.test(candidate)) throw new UserError('invalidRoleRepository', { repo: candidate })
    const lower = candidate?.toLowerCase()
    const repo = candidate === undefined ? undefined : this.canonicalRepository(candidate)
    const key = lower === undefined ? KV.agents.custom(roleId) : KV.agents.repoCustom(lower, roleId)
    if ((!repo && this.builtins.has(roleId)) || this.host.store.get(key)) {
      throw new UserError('duplicateRole', { id: roleId })
    }
    const name = validateFieldLength('name', input.name)
    const duty = validateFieldLength('duty', input.duty)
    const persona = validateFieldLength('persona', input.persona)
    const now = new Date().toISOString()
    const record: StoredCustomRole = {
      id: roleId,
      ...(repo ? { repo } : {}),
      name,
      duty,
      write: Boolean(input.write),
      persona,
      createdAt: now,
      updatedAt: now,
    }
    this.checkRosterChange(roleId, repo, record)
    this.host.store.set(key, record)
    return this.getIdentity(this.roleAgentId(roleId, repo))
  }

  /** Updates a custom role or overrides/resets a built-in role's `name`, `duty`, or `persona` (preserving built-in `write`). */
  updateRole(rawId: string, patch: UpdateRolePatch): AgentIdentityView {
    const canonical = this.resolveAgentId(rawId)
    if (!canonical.startsWith('role:')) throw new UserError('unknownAgent', { agent: rawId })
    const [, scope, scopedRole, extra] = canonical.split(':')
    const repo = scopedRole === undefined ? undefined : scope
    const roleId = scopedRole ?? scope!
    if (extra !== undefined || !ROLE_ID.test(roleId) || (repo !== undefined && !GITHUB_REPO_SLUG.test(repo))) throw new UserError('unknownAgent', { agent: rawId })
    const builtin = repo ? undefined : this.builtins.get(roleId)
    if (builtin) {
      if (patch.reset) {
        this.host.store.delete(KV.agents.override(roleId))
        return this.getIdentity(`role:${roleId}`)
      }
      if (patch.write !== undefined && patch.write !== builtin.write) {
        throw new UserError('builtinRoleProtected', { id: roleId })
      }
      const existing = this.host.store.get(KV.agents.override(roleId)) ?? { updatedAt: '' }
      const nextName = patch.name !== undefined ? validateFieldLength('name', patch.name) : (existing.name ?? builtin.name)
      const nextDuty = patch.duty !== undefined ? validateFieldLength('duty', patch.duty) : (existing.duty ?? builtin.duty)
      const nextPersona = patch.persona !== undefined ? validateFieldLength('persona', patch.persona) : (existing.persona ?? builtin.persona)

      if (nextName === builtin.name && nextDuty === builtin.duty && nextPersona === builtin.persona) {
        this.host.store.delete(KV.agents.override(roleId))
      } else {
        this.host.store.set(KV.agents.override(roleId), {
          ...(nextName !== builtin.name ? { name: nextName } : {}),
          ...(nextDuty !== builtin.duty ? { duty: nextDuty } : {}),
          ...(nextPersona !== builtin.persona ? { persona: nextPersona } : {}),
          updatedAt: new Date().toISOString(),
        })
      }
      return this.getIdentity(`role:${roleId}`)
    }

    const key = repo ? KV.agents.repoCustom(repo.toLowerCase(), roleId) : KV.agents.custom(roleId)
    const custom = this.host.store.get(key)
    if (!custom) throw new UserError('unknownAgent', { agent: rawId })
    const updated: StoredCustomRole = {
      ...custom,
      name: patch.name !== undefined ? validateFieldLength('name', patch.name) : custom.name,
      duty: patch.duty !== undefined ? validateFieldLength('duty', patch.duty) : custom.duty,
      write: patch.write !== undefined ? Boolean(patch.write) : custom.write,
      persona: patch.persona !== undefined ? validateFieldLength('persona', patch.persona) : custom.persona,
      updatedAt: new Date().toISOString(),
    }
    this.checkRosterChange(roleId, repo, updated)
    this.host.store.set(key, updated)
    return this.getIdentity(canonical)
  }

  /** Deletes a custom role and moves its memories into `memory/archive/` without hard-deleting historical notes. */
  deleteRole(rawId: string): { deleted: string; archived?: string } {
    const canonical = this.resolveAgentId(rawId)
    if (!canonical.startsWith('role:')) throw new UserError('unknownAgent', { agent: rawId })
    const [, scope, scopedRole, extra] = canonical.split(':')
    const repo = scopedRole === undefined ? undefined : scope
    const roleId = scopedRole ?? scope!
    if (extra !== undefined || !ROLE_ID.test(roleId) || (repo !== undefined && !GITHUB_REPO_SLUG.test(repo))) throw new UserError('unknownAgent', { agent: rawId })
    if (!repo && this.builtins.has(roleId)) {
      throw new UserError('builtinRoleProtected', { id: roleId })
    }
    const key = repo ? KV.agents.repoCustom(repo.toLowerCase(), roleId) : KV.agents.custom(roleId)
    if (!this.host.store.get(key)) throw new UserError('unknownAgent', { agent: rawId })
    this.checkRosterChange(roleId, repo)
    const archived = this.host.memory.archiveAgent(canonical)
    this.host.store.atomic(() => {
      this.host.store.delete(key)
      if (!repo) {
        for (const disabledKey of this.host.store.keys(KV.agents.repoDisabled)) {
          const disabled = this.host.store.get(disabledKey) ?? []
          if (!disabled.includes(roleId)) continue
          const next = disabled.filter(id => id !== roleId)
          if (next.length) this.host.store.set(disabledKey, next)
          else this.host.store.delete(disabledKey)
        }
      }
    })
    return { deleted: canonical, ...(archived ? { archived } : {}) }
  }
}

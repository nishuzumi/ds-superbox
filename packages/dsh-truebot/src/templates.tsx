/**
 * Environment Template Studio (「镜像模版」页签):
 *   1. Upper catalog table of saved environment templates (`sa-repo:0` official base + custom `sa-tpl-<name>:<tag>`),
 *      with 1-click actions to create a Worker VM from a template, view its generated `Dockerfile`, iterate on it, or delete it.
 *   2. Lower builder studio embedding DSH's native `Session` (`conversation.content` `variant: 'embedded'`),
 *      an on-demand collapsible WebSocket PTY container terminal (`打开容器终端` / `收起容器终端`, hidden by default),
 *      live `Dockerfile` synthesis preview (`查看 Dockerfile`), and commit-to-template / discard-builder modals.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button, Icon, Input, Modal, Pill, StateDot, Tag } from '../../dsh-superagent/src/client/controls.tsx'
import { copyTextSafe, fmtTime, Select } from './ui-shared.tsx'

export interface TemplateItem {
  image: string
  name: string
  tag: string
  baseImage: string
  description: string
  dockerfile?: string
  sizeBytes?: number
  createdAt: string
  builtin?: boolean
  docker?: boolean
  allow?: string[]
}

/** One `source:github` repository row's VM policy, as `GET /orchestrator/api/vms` returns it in `repoPolicies`. */
export interface RepoPolicyRow {
  repository: string
  vmMode?: 'shared' | 'per-ticket'
  template?: string
  ephemeralMax?: number
  autoPreview?: 'off' | 'private' | 'all'
}

/** What committing a build session does after the image is saved. */
export type CommitAction = 'commit-only' | 'bind-per-ticket' | 'bind-shared-vm'

/** The commit dialog's primary action for the session repository's saved policy (`undefined` when not watched). */
export function primaryCommitAction(policy: RepoPolicyRow | undefined): CommitAction {
  if (!policy) return 'commit-only'
  return policy.vmMode === 'per-ticket' ? 'bind-per-ticket' : 'bind-shared-vm'
}

/** Catalog badge for the repositories binding one template: label by VM mode, tooltip one line per repository. */
export function boundRepoBadge(rows: readonly RepoPolicyRow[]): { label: string; title: string } {
  const perTicket = rows.filter(row => row.vmMode === 'per-ticket').length
  const label = perTicket === rows.length ? `临时 VM · ${rows.length} 仓`
    : perTicket === 0 ? `默认模版 · ${rows.length} 仓`
    : `绑定 ${rows.length} 仓`
  const title = rows.map(row => `${row.repository} · ${row.vmMode === 'per-ticket' ? '临时 VM' : '长驻默认'}`).join('\n')
  return { label, title }
}

/** Post-commit binding runner: never throws back into the closed commit dialog once the image is saved. */
export async function finishTemplateCommit(args: {
  committedImage: string
  action: CommitAction
  repoPolicy: RepoPolicyRow | undefined
  superagentCall: (method: string, path: string, body?: unknown) => Promise<any>
  reload: () => Promise<void>
  onCreateVmWithTemplate: (image: string, targetGithub?: string) => void
}): Promise<{ tone: 'success' | 'error'; text: string } | null> {
  const { committedImage, action, repoPolicy, superagentCall, reload, onCreateVmWithTemplate } = args
  if (action === 'commit-only' || !repoPolicy) {
    await reload()
    return null
  }
  let bindError = ''
  try {
    await superagentCall('PUT', 'repos/policy', { ...repoPolicy, template: committedImage })
  } catch (e) {
    bindError = e instanceof Error ? e.message : String(e)
  }
  await reload()
  if (bindError) {
    return {
      tone: 'error',
      text: `模版 ${committedImage} 已保存，但自动绑定仓库 ${repoPolicy.repository} 失败：${bindError}。可前往 Superagent › 来源 › GitHub 手动绑定。`,
    }
  }
  if (action === 'bind-per-ticket') {
    return { tone: 'success', text: `已固化 ${committedImage} 并绑定为 ${repoPolicy.repository} 的每工单临时 VM 模版` }
  }
  onCreateVmWithTemplate(committedImage, repoPolicy.repository)
  return null
}

export interface TemplateCommandRun {
  cmd: string
  exitCode: number
  outputSnippet: string
}

export interface TemplateSessionMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  commands?: TemplateCommandRun[]
  at: string
}

export interface RecommendedDomainRule {
  name: string
  hosts: string[]
  ports?: number[]
  reason?: string
}

export interface TemplateBuildSession {
  id: string
  box: string
  baseImage: string
  dshSessionId?: string
  github?: string
  repoNotice?: string
  status: 'idle' | 'running' | 'committing' | 'error'
  error?: string
  suggestedName?: string
  suggestedDescription?: string
  dockerfile?: string
  messages: TemplateSessionMessage[]
  createdAt: string
  recommendedBaseImage?: string
  recommendedBaseReason?: string
  recommendedAllow?: string[]
  recommendedDomains?: RecommendedDomainRule[]
  memoryMB?: number
  cpus?: number
}

export interface StudioIntent {
  seq: number
  github?: string
  baseImage?: string
}

const PRESETS: readonly { label: string; prompt: string; supplement: string }[] = [
  {
    label: 'Python 3.12 + uv + Ruff',
    prompt: '请安装 Python 3.12、uv 与 ruff 到全局目录（/opt/uv-python 与 /opt/tpl/bin），配置 /etc/profile.d/truebot-tpl.sh，并切换 ubuntu 用户验证 python3、uv、ruff 版本可用。',
    supplement: '额外全局预装 Python 3.12、uv 与 ruff（放入 /opt/uv-python 与 /opt/tpl/bin）',
  },
  {
    label: 'Rust stable + Cargo',
    prompt: '请在 /opt/rustup 与 /opt/cargo 全局安装 Rust stable 工具链（rustc、cargo、clippy、rustfmt），配置全局 PATH 并切换 ubuntu 用户验证版本。',
    supplement: '额外全局预装 Rust stable 工具链（/opt/rustup 与 /opt/cargo，含 clippy 与 rustfmt）',
  },
  {
    label: 'Foundry (forge/cast) + Rust',
    prompt: '请在 /opt 全局安装 Rust stable 与 Foundry（forge、cast、anvil、chisel 放入 /opt/tpl/bin），设置全体可读可执行权限并切换 ubuntu 用户验证。',
    supplement: '额外全局预装 Rust stable 与 Foundry（forge、cast、anvil、chisel 放入 /opt/tpl/bin）',
  },
  {
    label: 'Go 1.23 + 构建工具',
    prompt: '请安装 Go 编译器与常用 C/C++ 构建依赖（build-essential、pkg-config、jq、ripgrep）到全局目录，配置 /etc/profile.d/truebot-tpl.sh 并切换 ubuntu 用户验证。',
    supplement: '额外全局预装 Go 编译器与 C/C++ 常用构建依赖（build-essential、pkg-config、jq、ripgrep）',
  },
]

/** Native `<option>` label: `image — desc`, truncated, without a redundant `· Docker` suffix. */
export function templateOptionLabel(tpl: TemplateItem, fallback: string): string {
  const raw = (tpl.description || fallback).trim()
  const desc = raw.length > 44 ? `${raw.slice(0, 43)}…` : raw
  const docker = tpl.docker && !/docker/i.test(raw) ? ' · Docker' : ''
  return `${tpl.image} — ${desc}${docker}`
}

export function defaultDockerfileFor(baseImage = 'sa-repo:0'): string {
  return [
    `FROM ${baseImage || 'sa-repo:0'}`,
    'USER root',
    'ENV DEBIAN_FRONTEND=noninteractive \\',
    '    CARGO_HOME=/opt/cargo \\',
    '    RUSTUP_HOME=/opt/rustup \\',
    '    UV_PYTHON_INSTALL_DIR=/opt/uv-python \\',
    '    UV_INSTALL_DIR=/opt/tpl/bin \\',
    '    FOUNDRY_DIR=/opt/foundry \\',
    '    NPM_CONFIG_PREFIX=/usr/local \\',
    '    PATH=/opt/tpl/bin:/opt/cargo/bin:/opt/foundry/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'RUN mkdir -p /opt/tpl/bin /etc/profile.d && \\',
    "    printf '%s\\n' \\",
    "      'export CARGO_HOME=/opt/cargo RUSTUP_HOME=/opt/rustup UV_PYTHON_INSTALL_DIR=/opt/uv-python FOUNDRY_DIR=/opt/foundry' \\",
    '      \'export PATH="/opt/tpl/bin:/opt/cargo/bin:/opt/foundry/bin:/usr/local/sbin:/usr/local/bin:$PATH"\' \\',
    '      > /etc/profile.d/truebot-tpl.sh && \\',
    '    chmod 0644 /etc/profile.d/truebot-tpl.sh',
    '',
    'USER ubuntu',
    'WORKDIR /home/ubuntu',
    '',
  ].join('\n')
}

export function sanitizeTemplateSlug(raw: string, maxLen = 31): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^sa-tpl-/, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '')
}

export function suggestTemplateSlugFromRepo(github: string): string {
  const tail = github.split('/')[1] ?? github
  const base = sanitizeTemplateSlug(tail, 24) || 'repo'
  const candidate = sanitizeTemplateSlug(`${base}-env`, 28)
  return /^[a-z0-9][a-z0-9-]{0,30}$/.test(candidate) ? candidate : 'repo-env'
}

export function buildRepoScanPrompt(repoSlug: string, extra = ''): string {
  return `请直接通过网关代管的 GitHub 权限拉取仓库 ${repoSlug}（例如 git clone --depth 1 https://github.com/${repoSlug}.git /tmp/repo），扫描仓库内的依赖声明与构建脚本，在当前隔离容器内本地安装并验证该项目所需的全部语言运行时、编译器与全局工具（验证后清理 /tmp/repo）。\n\n补充要求：${extra}`
}

export function appendPresetToPrompt(
  currentPrompt: string,
  preset: { prompt: string; supplement: string },
  selectedRepo: string,
): string {
  const marker = '补充要求：'
  if (selectedRepo || currentPrompt.includes(marker)) {
    if (!currentPrompt.trim()) {
      return buildRepoScanPrompt(selectedRepo, preset.supplement)
    }
    const idx = currentPrompt.lastIndexOf(marker)
    if (idx >= 0) {
      const prefix = currentPrompt.slice(0, idx + marker.length)
      const after = currentPrompt.slice(idx + marker.length).trim()
      if (after.includes(preset.supplement)) return currentPrompt
      return after ? `${prefix}${after}；${preset.supplement}` : `${prefix}${preset.supplement}`
    }
    return `${currentPrompt.trimEnd()}\n${marker}${preset.supplement}`
  }
  return preset.prompt
}

function formatSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '—'
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`
  return `${Math.round(bytes / (1024 * 1024))} MiB`
}

export type RulePolicy = {
  groups?: Record<string, { rules?: string[]; description?: string }>
  domains?: Record<string, { hosts?: string[]; ports?: number[]; inject?: unknown }>
  routes?: Record<string, { description?: string }>
  destinations?: Record<string, { description?: string }>
  limits?: { memoryMB?: number; cpus?: number; defaultMemoryMB?: number; defaultCpus?: number }
}

const MEMORY_PRESETS = [2048, 4096, 6144, 8192, 12288, 16384]
const CPU_PRESETS = [1, 2, 4, 6, 8]

function formatMemoryLabel(mb: number): string {
  return `${Number((mb / 1024).toFixed(2))} GB`
}

function formatBuilderResources(memoryMB?: number, cpus?: number): string {
  return [memoryMB ? formatMemoryLabel(memoryMB) : '', cpus ? `${cpus} 核` : ''].filter(Boolean).join(' · ')
}

/** Presets within `max` (max appended when missing) and the largest preset ≤ `preferred` as default. */
function clampPresets(presets: readonly number[], max: number, preferred: number): { options: number[]; initial: number } {
  const options = presets.filter(v => v <= max)
  if (!options.includes(max)) options.push(max)
  options.sort((a, b) => a - b)
  const target = Math.min(preferred, max)
  const initial = [...options].reverse().find(v => v <= target) ?? options[0]!
  return { options, initial }
}

function memoryOptionLabel(mb: number, max: number, recommended: number): string {
  const tag = mb === max ? '策略上限' : mb === recommended ? '推荐，适合编译' : mb <= 2048 ? '仅轻量脚本' : '常规安装'
  const rec = mb === max && mb === recommended ? '推荐 · ' : ''
  return `${formatMemoryLabel(mb)} (${mb} MB) · ${rec}${tag}`
}

export const PKG_GROUPS = ['pkg-npm', 'pkg-python', 'pkg-rust', 'pkg-go', 'pkg-apt', 'pkg-docker']
const AUTO_GRANTS = new Set(['models', 'control', 'github-push'])
const GH_INJECT_HOSTS = new Set(['github.com', 'api.github.com', 'uploads.github.com', '*.github.com'])
/** Rules that shadow the gateway's `gh-git` credential injection on GitHub-bound VMs. */
export const GITHUB_SHADOWING = new Set(['github', 'worker-dev', 'pkg-build'])

const isUninjectedGhDomain = (d?: { hosts?: string[]; inject?: unknown }): boolean =>
  Boolean(d && !d.inject && Array.isArray(d.hosts) && d.hosts.some(h => GH_INJECT_HOSTS.has(h.toLowerCase())))

/** Computes all rule/group names in `policy` that carry uninjected GitHub hosts and would shadow `github-push`. */
export function githubShadowingSet(policy: RulePolicy | undefined): Set<string> {
  const blocked = new Set<string>(GITHUB_SHADOWING)
  for (const [name, dom] of Object.entries(policy?.domains ?? {})) {
    if (isUninjectedGhDomain(dom)) blocked.add(name)
  }
  for (const [name, group] of Object.entries(policy?.groups ?? {})) {
    if (group?.rules?.some(member => blocked.has(member))) blocked.add(name)
  }
  return blocked
}

/** Recommended allow rules that exist in `policy`, minus auto-grants and GitHub-shadowing rules; deduped, max 16. */
export function filterRecommendedAllow(policy: RulePolicy | null | undefined, recommendedAllow?: readonly string[]): string[] {
  if (!policy || !recommendedAllow?.length) return []
  const known = new Set((['groups', 'domains', 'routes', 'destinations'] as const).flatMap(kind => Object.keys(policy[kind] ?? {})))
  const shadowing = githubShadowingSet(policy)
  return [...new Set(recommendedAllow)].filter(k => known.has(k) && !AUTO_GRANTS.has(k) && !shadowing.has(k)).slice(0, 16)
}

export interface RuleAdviceItem {
  kind: 'reuse' | 'create'
  /** Policy rule reused as-is (`reuse` only). */
  existingName?: string
  name: string
  hosts: string[]
  ports: number[]
  reason: string
  coveredNote?: string
  defaultChecked: boolean
}

const RESERVED_RULE_NAMES = new Set(['web-docs', 'public-web', 'pkg-build', 'pkg-build-gh', 'models', 'control', 'github-push', 'github', 'worker-dev'])
const RULE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/
const HOST_RE = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/
const DEFAULT_DOMAIN_PORTS = [443, 80]

function policyRuleNames(policy: RulePolicy | null | undefined): Set<string> {
  return new Set((['groups', 'domains', 'routes', 'destinations'] as const).flatMap(kind => Object.keys(policy?.[kind] ?? {})))
}

function hostCovers(pattern: string, host: string): boolean {
  const p = pattern.toLowerCase()
  const h = host.toLowerCase()
  return p === h || (p.startsWith('*.') && h.endsWith(p.slice(1)))
}

/**
 * Merges the builder's advice with `policy`: recommended rule names that exist and domain advice already
 * covered by an existing domain rule become `reuse` (checked); uncovered domain advice becomes `create`
 * (unchecked, name auto-suffixed on collision).
 */
export function reconcileRecommendedRules(
  policy: RulePolicy | null | undefined,
  recommendedAllow: readonly string[] | undefined,
  recommendedDomains: readonly RecommendedDomainRule[] | undefined,
  isGithubBound: boolean,
): RuleAdviceItem[] {
  if (!policy) return []
  const items: RuleAdviceItem[] = filterRecommendedAllow(policy, recommendedAllow).map(name => {
    const dom = policy.domains?.[name]
    return {
      kind: 'reuse',
      existingName: name,
      name,
      hosts: dom?.hosts ?? [],
      ports: dom ? dom.ports ?? DEFAULT_DOMAIN_PORTS : [],
      reason: policy.groups?.[name]?.description || '策略库已有规则',
      defaultChecked: true,
    }
  })
  const shadowing = isGithubBound ? githubShadowingSet(policy) : new Set<string>()
  const taken = policyRuleNames(policy)
  for (const rec of recommendedDomains ?? []) {
    const rawHosts = (rec.hosts ?? []).map(h => h.trim().toLowerCase()).filter(Boolean)
    const hosts = isGithubBound ? rawHosts.filter(h => !GH_INJECT_HOSTS.has(h)) : rawHosts
    if (!rec.name || hosts.length === 0) continue
    const ports = rec.ports?.length ? rec.ports : [443]
    const covering = Object.entries(policy.domains ?? {}).find(([name, dom]) => {
      if (name === 'public-web' || AUTO_GRANTS.has(name) || shadowing.has(name) || !dom?.hosts?.length || dom.hosts.includes('*')) return false
      const existingPorts = dom.ports?.length ? dom.ports : DEFAULT_DOMAIN_PORTS
      return hosts.every(h => dom.hosts!.some(p => hostCovers(p, h))) && ports.every(p => existingPorts.includes(p))
    })?.[0]
    if (covering) {
      if (items.some(i => i.existingName === covering || (i.existingName && policy.groups?.[i.existingName]?.rules?.includes(covering)))) continue
      items.push({
        kind: 'reuse',
        existingName: covering,
        name: covering,
        hosts,
        ports,
        reason: rec.reason || `已有规则 ${covering} 已覆盖该域名`,
        coveredNote: `已由 ${covering} 覆盖 · 直接复用`,
        defaultChecked: true,
      })
      continue
    }
    let name = rec.name
    for (let n = 2; taken.has(name); n++) name = `${rec.name}-${n}`
    taken.add(name)
    items.push({ kind: 'create', name, hosts, ports, reason: rec.reason || '', defaultChecked: false })
  }
  return items
}

export interface CreateRuleDraft {
  name: string
  hostsText: string
  portsText: string
}

/** Validates one checked `create` draft; returns the parsed rule or an error message. */
export function parseCreateRuleDraft(
  draft: CreateRuleDraft,
  opts: { taken: Set<string>; isGithubBound: boolean },
): { name: string; hosts: string[]; ports: number[] } | { error: string } {
  const name = draft.name.trim()
  if (!RULE_NAME_RE.test(name)) return { error: `规则名「${name || '(空)'}」须为小写字母、数字或连字符（1–31 位）` }
  if (RESERVED_RULE_NAMES.has(name)) return { error: `规则名「${name}」为系统保留名称，请改名` }
  if (opts.taken.has(name)) return { error: `规则名「${name}」已存在，请改名` }
  const hosts = [...new Set(draft.hostsText.split(/[\s,，]+/).map(h => h.trim().toLowerCase()).filter(Boolean))]
  if (hosts.length === 0) return { error: `规则「${name}」至少需要一个域名` }
  if (hosts.length > 32) return { error: `规则「${name}」最多包含 32 个域名` }
  for (const h of hosts) {
    const bare = h.startsWith('*.') ? h.slice(2) : h
    if (!HOST_RE.test(h) || bare.length > 253) return { error: `规则「${name}」含无效域名（支持子域通配 *.example.com，禁止 * / IP / localhost）：${h}` }
    if (opts.isGithubBound && GH_INJECT_HOSTS.has(h)) {
      return { error: `规则「${name}」含 ${h}，会遮蔽绑定仓库的 GitHub 凭证注入，请移除` }
    }
  }
  const portParts = draft.portsText.split(/[\s,，]+/).filter(Boolean)
  const ports = portParts.length ? portParts.map(Number) : [443]
  if (ports.some(p => !Number.isInteger(p) || p < 1 || p > 65535)) return { error: `规则「${name}」的端口须为 1–65535 的整数` }
  const uniquePorts = [...new Set(ports)]
  if (uniquePorts.length > 8) return { error: `规则「${name}」最多包含 8 个端口` }
  return { name, hosts, ports: uniquePorts }
}

/** Shared extra-egress picker: package-manager groups first, then other groups / domains / destinations. */
export function TemplateAllowPicker({
  policy,
  value,
  onChange,
  blocked,
  label,
  hint,
}: {
  policy: RulePolicy | undefined
  value: string[]
  onChange: (next: string[]) => void
  blocked?: Set<string>
  label?: string
  hint?: string
}) {
  const { pkg, rest } = useMemo(() => {
    const desc = new Map<string, string>()
    for (const kind of ['groups', 'domains', 'destinations'] as const) {
      for (const [k, v] of Object.entries(policy?.[kind] ?? {})) if (!desc.has(k)) desc.set(k, v?.description ?? '')
    }
    for (const k of value) if (!desc.has(k)) desc.set(k, '')
    const pkgNames = PKG_GROUPS.filter(k => policy?.groups?.[k])
    const restNames = [...desc.keys()].filter(k => !AUTO_GRANTS.has(k) && !pkgNames.includes(k))
    return { pkg: pkgNames.map(k => [k, desc.get(k) ?? ''] as const), rest: restNames.map(k => [k, desc.get(k) ?? ''] as const) }
  }, [policy, value])
  const item = ([k, d]: readonly [string, string]) => {
    const isBlocked = blocked?.has(k) ?? false
    const checked = value.includes(k) && !isBlocked
    const atLimit = !checked && value.length >= 16
    return (
      <label key={k} className="tb-check-item" data-blocked={isBlocked ? 'true' : undefined} title={isBlocked ? '绑定 GitHub 的 VM 不可使用：会遮蔽 gh-git 凭证注入' : atLimit ? '最多选择 16 项规则' : d || k}>
        <input
          type="checkbox"
          disabled={isBlocked || atLimit}
          checked={checked}
          onChange={e => onChange(e.target.checked ? [...value, k] : value.filter(x => x !== k))}
          data-template-allow-rule={k}
        />
        <span className="tb-mono">{k}</span>
        {isBlocked && <span className="tb-check-badge">冲突</span>}
      </label>
    )
  }
  return (
    <div className="tb-field" data-template-allow-picker="">
      {label && <strong>{label}</strong>}
      {hint && <small className="dt-hint">{hint}</small>}
      {pkg.length > 0 && (
        <>
          <span>包管理规则组（推荐）</span>
          <div className="tb-check-grid">{pkg.map(item)}</div>
        </>
      )}
      {rest.length > 0 && (
        <>
          <span>其他规则组 / 域名 / 直连规则</span>
          <div className="tb-check-grid">{rest.map(item)}</div>
        </>
      )}
      <small className="dt-hint">
        基础权限 models / control 与绑定仓库时的 github-push 会在建机时自动附带；绑定 GitHub 的 VM 请勿勾选未注入的 github / worker-dev / pkg-build。
      </small>
    </div>
  )
}

function TemplateAllowModal({
  template,
  policy,
  apiCall,
  onClose,
  onSaved,
}: {
  template: TemplateItem
  policy: RulePolicy | undefined
  apiCall: (method: string, path: string, body?: unknown) => Promise<any>
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const [draft, setDraft] = useState<string[]>(() => template.allow ?? [])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const save = async () => {
    setBusy(true)
    setErr('')
    try {
      await apiCall('PUT', `templates/${encodeURIComponent(template.image)}/allow`, { allow: draft })
      await onSaved()
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      open
      className="tb-modal"
      onClose={busy ? () => {} : onClose}
      title="模版默认网络规则"
      closeLabel="关闭"
      description={`基于 ${template.image} 新建 VM 时自动允许以下出站规则（最多 16 项）。`}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={busy || draft.length > 16} onClick={() => { void save() }} data-truebot-confirm-template-allow="">
            {busy ? '正在保存…' : '保存'}
          </Button>
        </>
      }
    >
      <TemplateAllowPicker policy={policy} value={draft} onChange={setDraft} />
      {err && <p className="tb-err" role="alert">{err}</p>}
    </Modal>
  )
}

export function ensureBaseTemplateList(raw?: TemplateItem[]): TemplateItem[] {
  const list = (raw ?? []).map(item => item.image === 'sa-repo-docker:0'
    ? { ...item, builtin: true, docker: true }
    : item)
  if (list.some(item => item.image === 'sa-repo:0')) return list
  return [
    {
      image: 'sa-repo:0',
      name: 'sa-repo',
      tag: '0',
      baseImage: 'ubuntu:24.04',
      description: '官方标准底座：Ubuntu 24.04 + Node 24 + Git',
      createdAt: '',
      builtin: true,
    },
    ...list,
  ]
}

function DockerfileModal({
  title,
  subtitle,
  dockerfile,
  onClose,
}: {
  title: string
  subtitle?: string
  dockerfile: string
  onClose: () => void
}) {
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    const ok = await copyTextSafe(dockerfile)
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    }
  }

  return (
    <Modal
      open
      className="tb-modal tb-modal-wide"
      onClose={onClose}
      title={title}
      closeLabel="关闭"
      description={
        subtitle
          ? `${subtitle} · 该 Dockerfile 等价复现当前模版的全局工具链与环境变量（不含 /tmp/repo 临时源码或任何凭据）。`
          : '该 Dockerfile 等价复现当前环境模版的全局工具链与环境变量配置。'
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>关闭</Button>
          <Button
            variant="primary"
            style={{ minWidth: 132, justifyContent: 'center' }}
            onClick={() => { void handleCopy() }}
            data-truebot-copy-dockerfile=""
          >
            {copied ? '已复制 ✓' : '复制 Dockerfile'}
          </Button>
        </>
      }
    >
      <pre
        className="tb-log-pre"
        style={{ maxHeight: 420, scrollbarGutter: 'stable', whiteSpace: 'pre', overflow: 'auto' }}
        data-truebot-dockerfile-code=""
      >
        {dockerfile}
      </pre>
    </Modal>
  )
}

function StartSessionModal({
  templates,
  githubRepos,
  initialBaseImage,
  initialGithub,
  superagentCall,
  policy,
  onClose,
  onCreated,
}: {
  templates: TemplateItem[]
  githubRepos: string[]
  initialBaseImage: string
  initialGithub?: string
  superagentCall: (method: string, path: string, body?: unknown) => Promise<any>
  policy: RulePolicy | undefined
  onClose: () => void
  onCreated: (session: TemplateBuildSession) => Promise<void>
}) {
  const repoChoices = useMemo(
    () => Array.from(new Set([...(initialGithub ? [initialGithub] : []), ...githubRepos].map(r => r.trim()).filter(Boolean))),
    [initialGithub, githubRepos],
  )
  const defaultSelectedRepo = initialGithub ?? (repoChoices.length === 1 ? repoChoices[0]! : '')
  const [baseImage, setBaseImage] = useState(initialBaseImage || 'sa-repo:0')
  const [selectedRepo, setSelectedRepo] = useState(defaultSelectedRepo)
  const [prompt, setPrompt] = useState(() => (defaultSelectedRepo ? buildRepoScanPrompt(defaultSelectedRepo) : ''))
  const [busy, setBusy] = useState(false)
  const maxMemoryMB = Number.isFinite(policy?.limits?.memoryMB) && policy!.limits!.memoryMB! >= 256
    ? Math.min(65_536, Math.floor(policy!.limits!.memoryMB!))
    : 8192
  const maxCpus = Number.isFinite(policy?.limits?.cpus) && policy!.limits!.cpus! >= 0.5
    ? Math.min(64, policy!.limits!.cpus!)
    : 4
  const memoryPresets = useMemo(() => clampPresets(MEMORY_PRESETS, maxMemoryMB, 6144), [maxMemoryMB])
  const cpuPresets = useMemo(() => clampPresets(CPU_PRESETS, maxCpus, 4), [maxCpus])
  const [memoryMB, setMemoryMB] = useState(memoryPresets.initial)
  const [cpus, setCpus] = useState(cpuPresets.initial)
  useEffect(() => {
    setMemoryMB(prev => (memoryPresets.options.includes(prev) ? prev : memoryPresets.initial))
  }, [memoryPresets])
  useEffect(() => {
    setCpus(prev => (cpuPresets.options.includes(prev) ? prev : cpuPresets.initial))
  }, [cpuPresets])
  const [err, setErr] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const lastAutoRepoRef = useRef<string>(defaultSelectedRepo)

  const focusEnd = useCallback(() => {
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      const end = el.value.length
      try {
        el.setSelectionRange(end, end)
      } catch {
        /* ignore unsupported selection range */
      }
    })
  }, [])

  useEffect(() => {
    focusEnd()
  }, [focusEnd])

  const onRepoChange = (nextRepo: string) => {
    const prevAutoRepo = lastAutoRepoRef.current
    const prevAutoPrefix = prevAutoRepo ? buildRepoScanPrompt(prevAutoRepo, '') : ''
    if (!prompt.trim() || (prevAutoPrefix && prompt.startsWith(prevAutoPrefix))) {
      const extra = prevAutoPrefix ? prompt.slice(prevAutoPrefix.length) : ''
      setPrompt(nextRepo ? buildRepoScanPrompt(nextRepo, extra) : extra.trim())
      focusEnd()
    }
    lastAutoRepoRef.current = nextRepo
    setSelectedRepo(nextRepo)
  }

  const submit = async () => {
    setErr('')
    setBusy(true)
    try {
      const res = await superagentCall('POST', 'template-sessions', {
        baseImage,
        memoryMB,
        cpus,
        ...(selectedRepo ? { github: selectedRepo } : {}),
        ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
      })
      const created = (res?.session ?? res) as TemplateBuildSession
      await onCreated(created)
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      className="tb-modal tb-modal-wide"
      onClose={busy ? () => {} : onClose}
      title="启动环境构建 Session"
      closeLabel="关闭"
      description="系统将拉起一台零宿主机文件挂载的隔离构建容器：构建期自动临时放行软件源（pkg-build）与公网 HTTP/HTTPS（web-docs，严格封禁内网 / 宿主机 / 云元数据地址），该出网权限仅限构建期、绝不继承到固化后的模版；若已配置 GITHUB_TOKEN，网关将透明代注入 GitHub 访问权限（明文 Token 不进容器），固化镜像时自动擦除 /tmp 临时目录。"
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={busy} onClick={() => { void submit() }} data-truebot-confirm-start-session="">
            {busy ? '正在拉起隔离构建容器…' : '启动构建 Session'}
          </Button>
        </>
      }
    >
      <div className="tb-form">
        <label className="tb-field">
          <span>基础底座镜像</span>
          <Select value={baseImage} onChange={e => setBaseImage(e.target.value)} data-truebot-session-base="">
            {templates.map(tpl => (
              <option key={tpl.image} value={tpl.image}>
                {templateOptionLabel(tpl.builtin ? { ...tpl, description: '' } : tpl, tpl.builtin ? '官方底座' : '自建模版')}
              </option>
            ))}
          </Select>
        </label>

        <label className="tb-field">
          <span>参考 GitHub 仓库（可选，零宿主机挂载 · 网关透明代注入 GitHub 权限）</span>
          <Select value={selectedRepo} onChange={e => onRepoChange(e.target.value)} data-truebot-session-repo="">
            <option value="">不关联特定仓库（手写或自由对话定制环境）</option>
            {repoChoices.map(r => (
              <option key={r} value={r}>
                {r}（容器内经网关代注入拉取扫描 · 固化模版时自动剔除 /tmp/repo）
              </option>
            ))}
          </Select>
        </label>

        <div className="tb-form-grid">
          <label className="tb-field">
            <span>构建容器内存上限</span>
            <Select value={String(memoryMB)} onChange={e => setMemoryMB(Number(e.target.value))} data-truebot-session-memory="">
              {memoryPresets.options.map(mb => (
                <option key={mb} value={mb}>{memoryOptionLabel(mb, maxMemoryMB, memoryPresets.initial)}</option>
              ))}
            </Select>
          </label>
          <label className="tb-field">
            <span>CPU 核数</span>
            <Select value={String(cpus)} onChange={e => setCpus(Number(e.target.value))} data-truebot-session-cpus="">
              {cpuPresets.options.map(n => (
                <option key={n} value={n}>
                  {n} 核{n === maxCpus ? ' · 策略上限' : n === cpuPresets.initial ? ' · 推荐' : ''}
                </option>
              ))}
            </Select>
          </label>
        </div>
        <p className="tb-resource-hint" data-warn={memoryMB <= 2048 ? 'true' : 'false'}>
          {memoryMB <= 2048
            ? `⚠ ${formatMemoryLabel(memoryMB)} 无 Swap，Go / Rust / Node 编译较易触发 OOM（退出码 137）${maxMemoryMB >= 4096 ? '，建议 ≥ 4 GB' : ''}。`
            : '构建容器无 Swap，Go / Rust / Node 编译建议 ≥ 4 GB；切换推荐底座时自动沿用。'}
        </p>

        <div className="tb-field">
          <span>{selectedRepo ? '叠加额外工具链快捷项（可选，自动追加到补充要求）' : '常用环境快捷填充（可选）'}</span>
          <div className="tb-chips">
            {PRESETS.map(p => (
              <button
                key={p.label}
                type="button"
                className="tb-preset-chip"
                onClick={() => {
                  setPrompt(prev => appendPresetToPrompt(prev, p, selectedRepo))
                  focusEnd()
                }}
              >
                + {p.label}
              </button>
            ))}
          </div>
        </div>

        <label className="tb-field">
          <span>初始构建指令（可选，留空则直接打开空对话会话）</span>
          <textarea
            ref={textareaRef}
            className="tb-textarea"
            rows={5}
            value={prompt}
            onChange={e => setPrompt(e.target.value)}
            placeholder="例如：帮我装好 Python 3.12 + uv、Rust stable 和 Foundry（forge/cast），装在 /opt 全局目录并切 ubuntu 用户验证版本…"
            data-truebot-session-prompt=""
          />
        </label>

        {err && <p className="tb-err" role="alert">{err}</p>}
      </div>
    </Modal>
  )
}

interface CreateAdviceState extends CreateRuleDraft {
  key: string
  reason: string
  checked: boolean
  editing: boolean
}

const COMMIT_PRIMARY_LABEL: Record<CommitAction, string> = {
  'commit-only': '固化镜像并加入模版库',
  'bind-per-ticket': '固化并设为本仓临时 VM 模版',
  'bind-shared-vm': '固化、设为默认模版并去建长驻 VM →',
}

function CommitTemplateModal({
  session,
  policy,
  repoPolicies,
  superagentCall,
  apiCall,
  onReload,
  onClose,
  onCommitted,
}: {
  session: TemplateBuildSession
  policy: RulePolicy | undefined
  /** Saved policies from `GET /orchestrator/api/vms`; latched once loaded so background reloads cannot swap the footer mid-commit. */
  repoPolicies: RepoPolicyRow[] | undefined
  superagentCall: (method: string, path: string, body?: unknown) => Promise<any>
  apiCall: (method: string, path: string, body?: unknown) => Promise<any>
  onReload: () => Promise<void>
  onClose: () => void
  onCommitted: (template: TemplateItem, action: CommitAction, repoPolicy: RepoPolicyRow | undefined) => Promise<void>
}) {
  const matchRepoPolicy = (list: RepoPolicyRow[] | undefined) =>
    session.github ? list?.find(row => row.repository.toLowerCase() === session.github!.toLowerCase()) : undefined
  const policyLatchedRef = useRef(repoPolicies !== undefined)
  const [bindPolicy, setBindPolicy] = useState<RepoPolicyRow | undefined>(() => matchRepoPolicy(repoPolicies))
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (policyLatchedRef.current || repoPolicies === undefined || busy) return
    policyLatchedRef.current = true
    setBindPolicy(matchRepoPolicy(repoPolicies))
  }, [repoPolicies, busy, session.github])
  const primaryAction = primaryCommitAction(bindPolicy)
  const [name, setName] = useState(() =>
    sanitizeTemplateSlug(session.suggestedName || (session.github ? suggestTemplateSlugFromRepo(session.github) : '')),
  )
  const [tag, setTag] = useState('v1')
  const [description, setDescription] = useState(() => session.suggestedDescription ?? '')
  const [dockerfileText, setDockerfileText] = useState(
    () => session.dockerfile?.trim() || defaultDockerfileFor(session.baseImage).trim(),
  )
  const [copiedDockerfile, setCopiedDockerfile] = useState(false)
  const [cleanup, setCleanup] = useState(true)
  const [allow, setAllow] = useState<string[]>([])
  const [allowFromAdvice, setAllowFromAdvice] = useState(false)
  const shadowing = useMemo(() => githubShadowingSet(policy), [policy])
  // Advice is reconciled once against the first policy snapshot so reloads mid-submit don't reshuffle rows.
  const [reuseAdvice, setReuseAdvice] = useState<RuleAdviceItem[]>([])
  const [creates, setCreates] = useState<CreateAdviceState[]>([])
  const adviceAppliedRef = useRef(false)
  const createdRef = useRef(new Map<string, string>())
  useEffect(() => {
    if (adviceAppliedRef.current || !policy) return
    adviceAppliedRef.current = true
    const items = reconcileRecommendedRules(policy, session.recommendedAllow, session.recommendedDomains, Boolean(session.github))
    const reuse = items.filter(i => i.kind === 'reuse')
    setReuseAdvice(reuse)
    setCreates(
      items
        .filter(i => i.kind === 'create')
        .map((i, idx) => ({
          key: `${idx}:${i.name}`,
          name: i.name,
          hostsText: i.hosts.join(', '),
          portsText: i.ports.join(', '),
          reason: i.reason,
          checked: i.defaultChecked,
          editing: false,
        })),
    )
    if (reuse.length) {
      setAllow(prev => [...new Set([...prev, ...reuse.map(i => i.existingName!)])].slice(0, 16))
      setAllowFromAdvice(true)
    }
  }, [policy, session.recommendedAllow, session.recommendedDomains, session.github])
  const updateCreate = (key: string, patch: Partial<CreateAdviceState>) =>
    setCreates(prev => prev.map(c => (c.key === key ? { ...c, ...patch } : c)))
  const adviceTotal = reuseAdvice.length + creates.length
  const reuseChecked = reuseAdvice.filter(i => allow.includes(i.existingName!)).length
  const createChecked = creates.filter(c => c.checked).length
  const adviceSummary =
    reuseChecked || createChecked
      ? `固化时将${[reuseChecked ? `复用 ${reuseChecked} 条已有规则` : '', createChecked ? `自动新建 ${createChecked} 条域名规则` : ''].filter(Boolean).join(' + ')}`
      : '未启用建议的运行态网络规则'
  const [err, setErr] = useState('')

  const cleanSlug = sanitizeTemplateSlug(name)
  const previewImage = `sa-tpl-${cleanSlug || '<名称>'}:${tag.trim() || 'v1'}`

  const onCopyDockerfile = async () => {
    const ok = await copyTextSafe(dockerfileText)
    if (ok) {
      setCopiedDockerfile(true)
      setTimeout(() => setCopiedDockerfile(false), 1800)
    }
  }

  const submit = async (action: CommitAction) => {
    setErr('')
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(cleanSlug)) {
      setErr('模版名称须由小写字母、数字或连字符组成（1–31 位，无需手写 sa-tpl- 前缀）')
      return
    }
    const cleanTag = tag.trim() || 'v1'
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(cleanTag)) {
      setErr('版本号 Tag 须由字母、数字、点、下划线或连字符组成（例如 v1、2026.11）')
      return
    }
    const isGithubBound = Boolean(session.github)
    const taken = policyRuleNames(policy)
    for (const created of createdRef.current.keys()) taken.delete(created)
    const toCreate: Array<{ name: string; hosts: string[]; ports: number[] }> = []
    for (const draft of creates.filter(c => c.checked)) {
      const parsed = parseCreateRuleDraft(draft, { taken, isGithubBound })
      if ('error' in parsed) {
        setErr(parsed.error)
        updateCreate(draft.key, { editing: true })
        return
      }
      taken.add(parsed.name)
      toCreate.push(parsed)
    }
    const finalAllow = [...new Set([...allow, ...toCreate.map(c => c.name)])]
    if (finalAllow.length > 16) {
      setErr(`模版默认网络规则最多 16 条（当前 ${finalAllow.length} 条），请取消部分勾选`)
      return
    }
    setBusy(true)
    try {
      for (const item of toCreate) {
        const fingerprint = JSON.stringify({ hosts: item.hosts, ports: item.ports })
        if (createdRef.current.get(item.name) === fingerprint) continue
        try {
          await apiCall('PUT', `rules/domains/${encodeURIComponent(item.name)}`, {
            hosts: item.hosts,
            ports: item.ports,
          })
        } catch (e) {
          if (createdRef.current.size) await onReload().catch(() => {})
          throw new Error(`新建网络规则 ${item.name} 失败，已中止固化：${e instanceof Error ? e.message : String(e)}`)
        }
        createdRef.current.set(item.name, fingerprint)
      }
      if (toCreate.length) await onReload()
      const res = await superagentCall('POST', `template-sessions/${encodeURIComponent(session.id)}/commit`, {
        name: cleanSlug,
        tag: cleanTag,
        description: description.trim(),
        ...(dockerfileText.trim() ? { dockerfile: dockerfileText.trim() } : {}),
        cleanup,
        ...(finalAllow.length ? { allow: finalAllow } : {}),
        destroyBox: true,
      })
      const committed = (res?.template ?? res) as TemplateItem
      await onCommitted(committed, action, bindPolicy)
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      className="tb-modal tb-modal-wide"
      onClose={busy ? () => {} : onClose}
      title="固化保存为环境镜像模版"
      closeLabel="关闭"
      description={`将构建容器 ${session.box} 固化为不可变镜像并自动加入可用模版库，保存后即可在新建 Worker VM 时直接选用。`}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
          {primaryAction !== 'commit-only' && (
            <Button variant="outline" disabled={busy} onClick={() => { void submit('commit-only') }} data-truebot-commit-only="">
              仅保存到模版库
            </Button>
          )}
          <Button variant="primary" disabled={busy} onClick={() => { void submit(primaryAction) }} data-truebot-confirm-commit=""
            data-truebot-commit-action={primaryAction}>
            {busy ? '正在清理并固化镜像…' : COMMIT_PRIMARY_LABEL[primaryAction]}
          </Button>
        </>
      }
    >
      <div className="tb-form">
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.6fr) minmax(0, 1fr)', gap: 10 }}>
          <label className="tb-field">
            <span>模版名称</span>
            <Input
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder="例如 rust-foundry 或 py312-uv"
              data-truebot-commit-name=""
            />
          </label>
          <label className="tb-field">
            <span>版本号 Tag</span>
            <Input
              value={tag}
              onChange={e => setTag(e.target.value)}
              placeholder="v1"
              data-truebot-commit-tag=""
            />
          </label>
        </div>

        <small className="dt-hint" style={{ marginTop: -4 }}>
          目标镜像标识：<strong className="tb-mono">{previewImage}</strong>（底座：{session.baseImage}
          {session.github ? ` · 参考仓 ${session.github}` : ''}）
        </small>

        <label className="tb-field">
          <span>预装环境摘要（由构建 Agent 自动汇总，可按需修改）</span>
          <textarea
            className="tb-textarea"
            rows={2}
            value={description}
            onChange={e => setDescription(e.target.value)}
            placeholder="例如：Ubuntu 24.04 + Node 22 + Python 3.12 (uv) + Rust 1.85 + Foundry"
            data-truebot-commit-desc=""
          />
        </label>

        <div className="tb-field">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
              等价 Dockerfile（已自动生成，可复制或微调后随模版保存）
            </span>
            <button
              type="button"
              className="tb-link-btn"
              style={{ minWidth: 104, textAlign: 'right' }}
              onClick={() => { void onCopyDockerfile() }}
              data-truebot-commit-copy-dockerfile=""
            >
              {copiedDockerfile ? '已复制 ✓' : '复制 Dockerfile'}
            </button>
          </div>
          <textarea
            className="tb-textarea tb-mono"
            rows={7}
            style={{ fontSize: 12, lineHeight: '18px', scrollbarGutter: 'stable', whiteSpace: 'pre' }}
            value={dockerfileText}
            onChange={e => setDockerfileText(e.target.value)}
            spellCheck={false}
            data-truebot-commit-dockerfile=""
          />
        </div>

        {adviceTotal > 0 && (
          <div className="tb-advise-box" data-truebot-rule-advisor="">
            <div className="tb-advise-head">
              <span className="tb-advise-title">
                构建助手建议的运行态网络规则
                <Tag tone="quiet">{reuseChecked + createChecked} / {adviceTotal} 已允许</Tag>
              </span>
              <small className="dt-hint">仅作用于固化后模版；已有规则直接复用，缺失规则勾选后自动新建</small>
            </div>
            {reuseAdvice.map(item => (
              <div className="tb-advise-row" key={`reuse:${item.existingName}`} data-advice-reuse={item.existingName}>
                <div className="tb-advise-main">
                  <input
                    type="checkbox"
                    checked={allow.includes(item.existingName!)}
                    disabled={busy}
                    onChange={e => {
                      const ruleName = item.existingName!
                      const on = e.target.checked
                      setAllow(prev => (on ? [...new Set([...prev, ruleName])].slice(0, 16) : prev.filter(r => r !== ruleName)))
                    }}
                    aria-label={`允许规则 ${item.name}`}
                  />
                  <div className="tb-advise-copy">
                    <div className="tb-advise-line">
                      <span className="tb-mono">{item.name}</span>
                      <Tag tone="success">{item.coveredNote ? `已覆盖 · 复用 ${item.existingName}` : '策略库已有 · 直接复用'}</Tag>
                      {item.hosts.length > 0 && (
                        <span className="tb-advise-hosts tb-mono">{item.hosts.join(', ')}:{item.ports.join(',')}</span>
                      )}
                    </div>
                    {item.reason && <div className="tb-advise-reason">{item.reason}</div>}
                  </div>
                </div>
              </div>
            ))}
            {creates.map(c => (
              <div className="tb-advise-row" key={c.key} data-advice-create={c.name}>
                <div className="tb-advise-main">
                  <input
                    type="checkbox"
                    checked={c.checked}
                    disabled={busy}
                    onChange={e => updateCreate(c.key, { checked: e.target.checked })}
                    aria-label={`新建规则 ${c.name}`}
                  />
                  <div className="tb-advise-copy">
                    <div className="tb-advise-line">
                      <span className="tb-mono">{c.name || '(未命名)'}</span>
                      <Tag tone="info">策略库缺失 · 勾选自动新建</Tag>
                      <span className="tb-advise-hosts tb-mono">{c.hostsText}:{c.portsText || '443'}</span>
                    </div>
                    {c.reason && <div className="tb-advise-reason">{c.reason}</div>}
                  </div>
                  <button
                    type="button"
                    className="tb-link-btn tb-advise-toggle"
                    disabled={busy}
                    onClick={() => updateCreate(c.key, { editing: !c.editing })}
                    aria-expanded={c.editing}
                  >
                    {c.editing ? '收起' : '编辑'}
                  </button>
                </div>
                {c.editing && (
                  <div className="tb-advise-edit">
                    <label className="tb-field">
                      <span>规则名</span>
                      <Input value={c.name} disabled={busy} onChange={e => updateCreate(c.key, { name: e.target.value })} data-advice-field="name" />
                    </label>
                    <label className="tb-field">
                      <span>域名（逗号分隔，支持 *.example.com）</span>
                      <Input value={c.hostsText} disabled={busy} onChange={e => updateCreate(c.key, { hostsText: e.target.value })} data-advice-field="hosts" />
                    </label>
                    <label className="tb-field">
                      <span>端口</span>
                      <Input value={c.portsText} disabled={busy} onChange={e => updateCreate(c.key, { portsText: e.target.value })} placeholder="443" data-advice-field="ports" />
                    </label>
                  </div>
                )}
              </div>
            ))}
            <small className="dt-hint tb-advise-summary" data-truebot-advice-summary="">{adviceSummary}</small>
          </div>
        )}

        <TemplateAllowPicker
          policy={policy}
          value={allow}
          onChange={setAllow}
          blocked={session.github ? shadowing : undefined}
          label="模版默认网络规则（可选，基于此模版新建 VM 时自动允许）"
          hint={allowFromAdvice ? '已带入构建助手建议规则，可按需调整' : undefined}
        />

        <label className="tb-check-item" style={{ cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={cleanup}
            onChange={e => setCleanup(e.target.checked)}
            data-truebot-commit-cleanup=""
          />
          <span>
            固化前强制清除 /tmp/repo 仓库快照及 apt / pip / cargo / npm 缓存（确保模版镜像 0 业务代码、0 凭据），保存后销毁临时构建机
          </span>
        </label>

        {err && <p className="tb-err" role="alert">{err}</p>}
      </div>
    </Modal>
  )
}

export function TemplatesTab({
  templates: rawTemplates,
  policy,
  githubRepos,
  repoPolicies,
  studioIntent,
  onConsumeStudioIntent,
  apiCall,
  superagentCall,
  onReload,
  onCreateVmWithTemplate,
  renderTerminal,
  renderNativeConversation,
}: {
  templates?: TemplateItem[]
  policy: RulePolicy | undefined
  githubRepos: string[]
  repoPolicies?: RepoPolicyRow[]
  studioIntent: StudioIntent
  onConsumeStudioIntent?: () => void
  apiCall: (method: string, path: string, body?: unknown) => Promise<any>
  superagentCall: (method: string, path: string, body?: unknown) => Promise<any>
  onReload: () => Promise<void>
  onCreateVmWithTemplate: (image: string, targetGithub?: string) => void
  renderTerminal: (boxName: string) => ReactNode
  renderNativeConversation?: (dshSessionId: string) => ReactNode
}) {
  const templates = useMemo(() => ensureBaseTemplateList(rawTemplates), [rawTemplates])
  /** Template image → repository policies that bind it as their default. */
  const boundRepos = useMemo(() => {
    const map = new Map<string, RepoPolicyRow[]>()
    for (const row of repoPolicies ?? []) {
      if (row.template) map.set(row.template, [...(map.get(row.template) ?? []), row])
    }
    return map
  }, [repoPolicies])
  const [commitNotice, setCommitNotice] = useState<{ tone: 'error' | 'success'; text: string } | null>(null)
  const [sessions, setSessions] = useState<TemplateBuildSession[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string>()
  const [loadingSessions, setLoadingSessions] = useState(true)
  const [sessionError, setSessionError] = useState('')
  const [terminalOpen, setTerminalOpen] = useState(false)

  const [startModalState, setStartModalState] = useState<{ baseImage: string; github?: string } | null>(null)
  const [commitSessionId, setCommitSessionId] = useState<string | null>(null)
  const [dockerfilePreview, setDockerfilePreview] = useState<{ title: string; subtitle?: string; dockerfile: string } | null>(null)
  const [discardTarget, setDiscardTarget] = useState<TemplateBuildSession | null>(null)
  const [deleteTemplateTarget, setDeleteTemplateTarget] = useState<TemplateItem | null>(null)
  const [allowTarget, setAllowTarget] = useState<TemplateItem | null>(null)
  const [busyModal, setBusyModal] = useState(false)
  const [modalErr, setModalErr] = useState('')
  const [switchingBase, setSwitchingBase] = useState(false)
  const switchingBaseRef = useRef(false)
  const [switchBaseErr, setSwitchBaseErr] = useState<{ sessionId: string; text: string } | null>(null)

  const switchBase = async (session: TemplateBuildSession) => {
    const baseImage = session.recommendedBaseImage
    if (!baseImage || switchingBaseRef.current) return
    switchingBaseRef.current = true
    setSwitchingBase(true)
    setSwitchBaseErr(null)
    try {
      const github = session.github
      const prompt = session.messages
        .filter(m => m.role === 'user')
        .map(m => m.text.trim())
        .filter(Boolean)
        .join('\n\n')
        .slice(0, 16_000)
      let created: TemplateBuildSession
      try {
        const res = await superagentCall('POST', 'template-sessions', {
          baseImage,
          ...(github ? { github } : {}),
          ...(prompt ? { prompt } : {}),
          ...(session.memoryMB ? { memoryMB: session.memoryMB } : {}),
          ...(session.cpus ? { cpus: session.cpus } : {}),
        })
        created = (res?.session ?? res) as TemplateBuildSession
      } catch (e) {
        setSwitchBaseErr({ sessionId: session.id, text: `切换底座失败（原构建机未改动，可重试）：${e instanceof Error ? e.message : String(e)}` })
        return
      }
      let cleanupErr = ''
      try {
        await superagentCall('DELETE', `template-sessions/${encodeURIComponent(session.id)}`)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        if (!/404|not found/i.test(msg)) cleanupErr = `新构建机已创建，但旧构建机清理失败：${msg}`
      }
      await Promise.all([loadSessions(), onReload()])
      setActiveSessionId(created.id)
      if (cleanupErr) setSwitchBaseErr({ sessionId: created.id, text: cleanupErr })
    } finally {
      switchingBaseRef.current = false
      setSwitchingBase(false)
    }
  }

  const lastSignalRef = useRef(0)

  const loadSessions = useCallback(async () => {
    try {
      const res = await superagentCall('GET', 'template-sessions')
      const list: TemplateBuildSession[] = Array.isArray(res?.sessions) ? res.sessions : Array.isArray(res) ? res : []
      setSessions(list)
      setActiveSessionId(prev => (prev && list.some(s => s.id === prev) ? prev : list[0]?.id))
      setSessionError('')
    } catch (e) {
      setSessionError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoadingSessions(false)
    }
  }, [superagentCall])

  useEffect(() => {
    void loadSessions()
  }, [loadSessions])

  useEffect(() => {
    if (studioIntent.seq === 0) {
      lastSignalRef.current = 0
      return
    }
    if (studioIntent.seq !== lastSignalRef.current) {
      lastSignalRef.current = studioIntent.seq
      setStartModalState({
        baseImage: studioIntent.baseImage || 'sa-repo:0',
        github: studioIntent.github,
      })
      onConsumeStudioIntent?.()
    }
  }, [studioIntent, onConsumeStudioIntent])

  const activeSession = useMemo(
    () => sessions.find(s => s.id === activeSessionId) ?? sessions[0],
    [sessions, activeSessionId],
  )
  const commitSession = useMemo(
    () => (commitSessionId ? sessions.find(s => s.id === commitSessionId) ?? null : null),
    [sessions, commitSessionId],
  )
  const adviceCount = useMemo(
    () =>
      activeSession
        ? reconcileRecommendedRules(policy, activeSession.recommendedAllow, activeSession.recommendedDomains, Boolean(activeSession.github)).length
        : 0,
    [policy, activeSession],
  )

  // Collapse the terminal whenever the active build session changes
  useEffect(() => {
    setTerminalOpen(false)
  }, [activeSession?.id])

  // Poll active session metadata (`status`, `suggestedName`, `suggestedDescription`, `dockerfile`) every 1800ms
  useEffect(() => {
    if (!activeSession?.id) return
    const targetId = activeSession.id
    const timer = setInterval(() => {
      void superagentCall('GET', `template-sessions/${encodeURIComponent(targetId)}`)
        .then((raw: any) => {
          const fresh = (raw?.session ?? raw) as TemplateBuildSession
          if (!fresh?.id) return
          setSessions(prev => prev.map(item => (item.id === fresh.id ? fresh : item)))
        })
        .catch(() => {})
    }, 1800)
    return () => clearInterval(timer)
  }, [activeSession?.id, superagentCall])

  const nativeSessionId = renderNativeConversation ? activeSession?.dshSessionId : undefined

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }} data-truebot-templates="">
      {commitNotice && (
        <div className="tb-commit-notice" data-tone={commitNotice.tone} role={commitNotice.tone === 'error' ? 'alert' : 'status'}
          data-truebot-commit-notice={commitNotice.tone}>
          <span className="tb-commit-notice-text">{commitNotice.text}</span>
          <Button variant="ghost" size="sm" onClick={() => setCommitNotice(null)}>关闭</Button>
        </div>
      )}
      {/* 1. Saved Templates Catalog */}
      <div className="tb-card tb-card-flush" data-truebot-templates-catalog="">
        <div className="tb-card-bar">
          <div>
            <h3 className="tb-sec-title">
              <span>已保存的环境模版库</span>
              <span className="tb-count">{templates.length}</span>
            </h3>
            <p className="tb-head-sub" style={{ marginTop: 2 }}>
              官方底座与自建模版均可直接作为 Worker VM 的运行环境镜像；自建模版预装的工具链对所有绑定该模版的 VM 立即可用。
            </p>
          </div>
          <Button
            variant="primary"
            size="sm"
            onClick={() => setStartModalState({ baseImage: 'sa-repo:0' })}
            data-truebot-start-session=""
          >
            ＋ 启动新构建 Session
          </Button>
        </div>

        <div className="tb-table-wrap">
          <table className="tb-table">
            <thead>
              <tr>
                <th>模版</th>
                <th>预装工具链说明</th>
                <th>默认网络规则</th>
                <th className="tb-num">大小 / 创建时间</th>
                <th className="tb-actions-cell">操作</th>
              </tr>
            </thead>
            <tbody>
              {templates.map(tpl => (
                <tr key={tpl.image} data-template-row={tpl.image}>
                  <td>
                    <strong className="tb-mono tb-nowrap">{tpl.image}</strong>
                    <div className="tb-sub-meta">
                      {tpl.builtin ? <Tag tone="info">官方底座</Tag> : <Tag tone="success">自建模版</Tag>}
                      {tpl.docker && <Tag tone="outline">Docker</Tag>}
                      <span className="tb-mono tb-muted">· 底座 {tpl.baseImage || '—'}</span>
                      {(boundRepos.get(tpl.image)?.length ?? 0) > 0 && (() => {
                        const badge = boundRepoBadge(boundRepos.get(tpl.image)!)
                        return <Tag tone="info" title={badge.title}>{badge.label}</Tag>
                      })()}
                    </div>
                  </td>
                  <td className="tb-cell-wrap">
                    {tpl.description || (tpl.builtin ? 'Ubuntu 24.04 + Node 22 + Git 标准底座' : '—')}
                  </td>
                  <td data-template-allow-cell={tpl.image}>
                    <div className="tb-chips">
                      {(tpl.allow ?? []).slice(0, 3).map(r => <Tag key={r} tone="quiet">{r}</Tag>)}
                      {(tpl.allow?.length ?? 0) > 3 && <Tag tone="quiet">+{tpl.allow!.length - 3}</Tag>}
                      {!tpl.allow?.length && <span className="dt-hint">—</span>}
                    </div>
                  </td>
                  <td className="tb-mono tb-num">
                    {formatSize(tpl.sizeBytes)}
                    {tpl.createdAt && <div className="tb-sub-meta tb-mono tb-num">{fmtTime(tpl.createdAt)}</div>}
                  </td>
                  <td className="tb-actions-cell">
                    <span className="tb-btn-group">
                      <button
                        type="button"
                        data-template-use={tpl.image}
                        title="以此模版新建 Worker VM"
                        onClick={() => onCreateVmWithTemplate(tpl.image)}
                      >
                        新建 VM
                      </button>
                      <button
                        type="button"
                        data-template-iterate={tpl.image}
                        title="基于此模版启动构建 Session 迭代"
                        onClick={() => setStartModalState({ baseImage: tpl.image })}
                      >
                        迭代
                      </button>
                      {Boolean(tpl.dockerfile?.trim()) && (
                        <button
                          type="button"
                          data-template-dockerfile={tpl.image}
                          onClick={() =>
                            setDockerfilePreview({
                              title: `镜像模版 Dockerfile · ${tpl.image}`,
                              subtitle: tpl.description || `底座 ${tpl.baseImage}`,
                              dockerfile: tpl.dockerfile!,
                            })
                          }
                        >
                          Dockerfile
                        </button>
                      )}
                      {!tpl.builtin && (
                        <button type="button" data-template-allow={tpl.image} onClick={() => setAllowTarget(tpl)}>
                          网络规则
                        </button>
                      )}
                      {!tpl.builtin && (
                        <button
                          type="button"
                          className="tb-btn-danger"
                          data-template-delete={tpl.image}
                          onClick={() => { setModalErr(''); setDeleteTemplateTarget(tpl) }}
                        >
                          删除
                        </button>
                      )}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* 2. Active Environment Build Session Studio */}
      {sessionError && <p className="tb-err" role="alert">{sessionError}</p>}

      {!activeSession ? (
        <div className="tb-card" data-truebot-studio-empty="">
          <div className="tb-empty">
            <p className="tb-empty-title">
              {loadingSessions ? '正在检查进行中的构建 Session…' : '当前没有进行中的环境构建 Session'}
            </p>
            <p className="tb-empty-desc">
              需要 Python、Rust、Go、Foundry 等特定编译器或 CLI 依赖时，点击「＋ 启动新构建 Session」即可通过原生 DSH AI 对话与按需开启的容器终端定制专属镜像模版，并自动产出等价 Dockerfile。
            </p>
            {!loadingSessions && (
              <div style={{ marginTop: 4 }}>
                <Button variant="outline" size="sm" onClick={() => setStartModalState({ baseImage: 'sa-repo:0' })}>
                  ＋ 启动新构建 Session
                </Button>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="tb-card" data-truebot-template-studio={activeSession.id}>
          <div className="tb-sec-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
              <StateDot
                state={
                  activeSession.status === 'running' || activeSession.status === 'committing'
                    ? 'ongoing'
                    : activeSession.status === 'error'
                      ? 'error'
                      : 'done'
                }
              />
              <h3 className="tb-sec-title">
                环境构建工作台：<span className="tb-mono">{activeSession.box}</span>
              </h3>
              <Tag tone="quiet">底座 {activeSession.baseImage}</Tag>
              {Boolean(activeSession.memoryMB || activeSession.cpus) && (
                <Tag tone="quiet">{formatBuilderResources(activeSession.memoryMB, activeSession.cpus)}</Tag>
              )}
              {activeSession.github && (
                <Tag tone="info" data-truebot-studio-repo={activeSession.github}>
                  参考仓库：{activeSession.github}
                </Tag>
              )}
              <Tag tone={activeSession.status === 'running' || activeSession.status === 'committing' ? 'info' : activeSession.status === 'error' ? 'danger' : 'success'}>
                {activeSession.status === 'running'
                  ? 'Agent 构建执行中…'
                  : activeSession.status === 'committing'
                    ? '正在固化镜像…'
                    : activeSession.status === 'error'
                      ? '上次执行异常（可继续对话或打开容器终端微调）'
                      : '就绪 · 等待指令或固化保存'}
              </Tag>
              {activeSession.suggestedName && (
                <Tag tone="outline">建议模版名：sa-tpl-{activeSession.suggestedName}</Tag>
              )}
              {adviceCount > 0 && (
                <Tag tone="info">{adviceCount} 条运行态规则建议</Tag>
              )}
            </div>

            <div className="tb-inline">
              {sessions.length > 1 && (
                <div className="tb-chips" role="tablist" aria-label="切换构建 Session">
                  {sessions.map(s => (
                    <Pill key={s.id} active={s.id === activeSession.id} onClick={() => setActiveSessionId(s.id)}>
                      {s.box}
                    </Pill>
                  ))}
                </div>
              )}
              <Button
                variant="outline"
                size="sm"
                style={{ minWidth: 116, justifyContent: 'center', fontVariantNumeric: 'tabular-nums' }}
                onClick={() => setTerminalOpen(prev => !prev)}
                aria-expanded={terminalOpen}
                data-truebot-toggle-terminal=""
              >
                {terminalOpen ? '收起容器终端' : '打开容器终端'}
              </Button>
            </div>
          </div>

          <div className="tb-guide-banner" data-truebot-studio-guard="">
            <strong>真隔离环境持久化保障：</strong>构建机零宿主机目录挂载，构建期已临时开放软件源与公网 HTTP/HTTPS 出网（<span className="tb-mono">pkg-build</span> + <span className="tb-mono">web-docs</span>，封禁内网 / 宿主机 / 元数据地址，绝不继承到固化后模版），全局工具链默认安装至{' '}
            <span className="tb-mono">/opt</span> 或 <span className="tb-mono">/usr/local</span> 并写入{' '}
            <span className="tb-mono">/etc/profile.d</span>；容器终端与当前构建会话共享同一隔离容器，固化保存时自动擦除 <span className="tb-mono">/tmp</span>、生成等价 Dockerfile 并收回临时构建出网。
            {activeSession.github && (
              <div style={{ marginTop: 4 }} data-truebot-studio-repo-banner="">
                <strong>参考仓库：</strong>
                <span className="tb-mono">{activeSession.github}</span>（零宿主机文件挂载 · 网关透明代注入 GitHub 权限，明文 Token 不进容器
                {activeSession.repoNotice ? ` · ${activeSession.repoNotice}` : ''}）
              </div>
            )}
            {activeSession.recommendedBaseImage && activeSession.recommendedBaseImage !== activeSession.baseImage && (
              <div className="tb-inline" style={{ marginTop: 6 }} data-truebot-recommended-base="">
                <span>
                  <strong>推荐切换底座：</strong>
                  <span className="tb-mono">{activeSession.recommendedBaseImage}</span>
                  {activeSession.recommendedBaseReason ? `（${activeSession.recommendedBaseReason}）` : ''}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={activeSession.status === 'running' || activeSession.status === 'committing' || switchingBase}
                  onClick={() => { void switchBase(activeSession) }}
                  data-truebot-switch-base=""
                >
                  改用该底座重建
                </Button>
              </div>
            )}
            {switchBaseErr?.sessionId === activeSession.id && <p className="tb-err" style={{ marginTop: 6 }} role="alert">{switchBaseErr.text}</p>}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
            {/* Primary Pane: Native DSH Embedded Conversation */}
            <div className="tb-studio-pane" data-truebot-builder-chat="">
              {nativeSessionId ? (
                renderNativeConversation!(nativeSessionId)
              ) : (
                <div className="tb-empty">
                  <p className="tb-empty-title">构建会话准备中</p>
                  <p className="tb-empty-desc">构建容器 {activeSession.box} 的 DSH 会话尚未就绪，可先打开容器终端手动安装与验证。</p>
                  {activeSession.error && <p className="tb-err" role="alert">{activeSession.error}</p>}
                </div>
              )}
            </div>

            {/* Collapsible On-Demand Container WebSocket PTY Terminal */}
            {terminalOpen && (
              <div className="tb-studio-pane" data-truebot-builder-term="">
                {renderTerminal(activeSession.box)}
              </div>
            )}
          </div>

          <div className="tb-studio-footer">
            <Button
              variant="outline"
              size="sm"
              className="tb-btn-danger-outline"
              disabled={activeSession.status === 'committing' || switchingBase}
              onClick={() => { setModalErr(''); setDiscardTarget(activeSession) }}
              data-truebot-discard-session=""
            >
              放弃并销毁临时构建机
            </Button>

            <div className="tb-inline">
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  setDockerfilePreview({
                    title: `构建产出的等价 Dockerfile · ${activeSession.box}`,
                    subtitle: `底座 ${activeSession.baseImage}${activeSession.github ? ` · 参考仓 ${activeSession.github}` : ''}`,
                    dockerfile: activeSession.dockerfile || defaultDockerfileFor(activeSession.baseImage),
                  })
                }
                data-truebot-view-dockerfile=""
              >
                查看 Dockerfile
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={activeSession.status === 'running' || activeSession.status === 'committing' || switchingBase}
                onClick={() => setCommitSessionId(activeSession.id)}
                data-truebot-open-commit=""
              >
                ✓ 环境验证无误，固化保存为模版…
              </Button>
            </div>
          </div>
        </div>
      )}

      {startModalState !== null && (
        <StartSessionModal
          templates={templates}
          githubRepos={githubRepos}
          initialBaseImage={startModalState.baseImage}
          initialGithub={startModalState.github}
          superagentCall={superagentCall}
          policy={policy}
          onClose={() => setStartModalState(null)}
          onCreated={async created => {
            await Promise.all([loadSessions(), onReload()])
            setActiveSessionId(created.id)
          }}
        />
      )}

      {commitSession && (
        <CommitTemplateModal
          key={commitSession.id}
          session={commitSession}
          policy={policy}
          repoPolicies={repoPolicies}
          superagentCall={superagentCall}
          apiCall={apiCall}
          onReload={onReload}
          onClose={() => setCommitSessionId(null)}
          onCommitted={async (committedTpl, action, repoPolicy) => {
            setCommitNotice(null)
            const notice = await finishTemplateCommit({
              committedImage: committedTpl.image,
              action,
              repoPolicy,
              superagentCall,
              reload: async () => { await Promise.all([onReload(), loadSessions()]) },
              onCreateVmWithTemplate,
            })
            if (notice) setCommitNotice(notice)
          }}
        />
      )}

      {allowTarget && (
        <TemplateAllowModal
          key={allowTarget.image}
          template={allowTarget}
          policy={policy}
          apiCall={apiCall}
          onClose={() => setAllowTarget(null)}
          onSaved={onReload}
        />
      )}

      {dockerfilePreview && (
        <DockerfileModal
          title={dockerfilePreview.title}
          subtitle={dockerfilePreview.subtitle}
          dockerfile={dockerfilePreview.dockerfile}
          onClose={() => setDockerfilePreview(null)}
        />
      )}

      {discardTarget && (
        <Modal
          open
          className="tb-modal"
          onClose={busyModal ? () => {} : () => setDiscardTarget(null)}
          title="放弃并销毁临时构建机"
          closeLabel="关闭"
          description={`确定放弃当前构建 Session 并立即销毁临时容器 ${discardTarget.box}？未固化保存的环境修改将被清除。`}
          footer={
            <>
              <Button variant="ghost" disabled={busyModal} onClick={() => setDiscardTarget(null)}>取消</Button>
              <Button
                variant="primary"
                disabled={busyModal}
                onClick={() => {
                  setBusyModal(true)
                  setModalErr('')
                  superagentCall('DELETE', `template-sessions/${encodeURIComponent(discardTarget.id)}`)
                    .then(() => Promise.all([loadSessions(), onReload()]))
                    .then(() => setDiscardTarget(null))
                    .catch(e => setModalErr(e instanceof Error ? e.message : String(e)))
                    .finally(() => setBusyModal(false))
                }}
                data-truebot-confirm-discard=""
              >
                {busyModal ? '正在销毁…' : '确认放弃并销毁'}
              </Button>
            </>
          }
        >
          {modalErr && <p className="tb-err" role="alert">{modalErr}</p>}
        </Modal>
      )}

      {deleteTemplateTarget && (
        <Modal
          open
          className="tb-modal"
          onClose={busyModal ? () => {} : () => setDeleteTemplateTarget(null)}
          title="删除环境模版"
          closeLabel="关闭"
          description={`确定删除自建环境模版 ${deleteTemplateTarget.image}？正在运行且已基于该镜像启动的容器会被 Docker 引用保护拦截删除。`}
          footer={
            <>
              <Button variant="ghost" disabled={busyModal} onClick={() => setDeleteTemplateTarget(null)}>取消</Button>
              <Button
                variant="primary"
                disabled={busyModal || (boundRepos.get(deleteTemplateTarget.image)?.length ?? 0) > 0}
                onClick={() => {
                  setBusyModal(true)
                  setModalErr('')
                  apiCall('DELETE', `templates/${encodeURIComponent(deleteTemplateTarget.image)}`)
                    .then(() => onReload())
                    .then(() => setDeleteTemplateTarget(null))
                    .catch(e => setModalErr(e instanceof Error ? e.message : String(e)))
                    .finally(() => setBusyModal(false))
                }}
                data-truebot-confirm-delete-template=""
              >
                {busyModal ? '正在删除…' : '确认删除模版'}
              </Button>
            </>
          }
        >
          {(boundRepos.get(deleteTemplateTarget.image)?.length ?? 0) > 0 && (
            <p className="tb-err" role="status">
              该模版正被仓库 {boundRepos.get(deleteTemplateTarget.image)!.map(row => row.repository).join(', ')} 绑定为默认模版，删除会被拒绝；请先在 Superagent › 来源 › GitHub 中改绑。
            </p>
          )}
          {modalErr && <p className="tb-err" role="alert">{modalErr}</p>}
        </Modal>
      )}
    </div>
  )
}

/**
 * dsh-truebot v0.2.2 Web console (「VM 管理」):
 *   - Stable full-viewport scroll container (scrollbar-gutter: stable) + centered 1360px widescreen layout
 *   - Fixed equal-width top tabs (VM 列表 | 镜像模版 | 网络规则 | 密钥 | 端口占用 | 网络日志) & persistent header actions (zero layout shift)
 *   - Linear-style KPI Strip + responsive rules grid (<1600px single-column full-width, >=1600px 2x2) + network request log (global and per VM) + port claims
 *   - <= 3-click direct reachability via joined row action groups and 'dsh-truebot:open-vm' { name, subtab }
 *   - Built-in noVNC「桌面」(view-only by default) and one-click Quick Tunnel「网页预览」per VM, global cap managed in「端口占用」
 *   - Protected boxes remain strictly view-only in UI and refused with 403 on the server.
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type KeyboardEvent, type ReactNode } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import XTERM_CSS from '@xterm/xterm/css/xterm.css?raw'
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarPanelIconOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    truebotBuilder: unknown
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'truebot.builder.conversation': {
      kind: 'single'
      scope: 'session-maybe'
    }
  }
}
import BASE_STYLES from '../../dsh-superagent/src/client/client.css?raw'
import {
  Button,
  Icon,
  Input,
  Modal,
  SegmentedControl,
  StateDot,
  Tag,
  type DotState,
  type TagTone,
} from '../../dsh-superagent/src/client/controls.tsx'
import { ensureBaseTemplateList, githubShadowingSet, TemplateAllowPicker, TemplatesTab, templateOptionLabel, type RepoPolicyRow, type StudioIntent, type TemplateItem } from './templates.tsx'
import { VncDesktopView } from './desktop.tsx'
import {
  activePreviews, capReachedText, desktopTabVisible, idleHint, openWithPopup, previewCapReached, previewErrorText, previewRows, vncPortOf,
  type BoxPortsData, type PreviewRecord, type PreviewsData,
} from './preview.ts'
import { api, ConfirmModal, copyTextSafe, EmptyState, errText, FixedTabs, fmtTime, request, Select } from './ui-shared.tsx'
import { isRepoSlug, RepoEnvsTab, repoOptions } from './repo-envs.tsx'
import { LlmGatewayTab } from './llm-gateway.tsx'
import TRUEBOT_CSS from './truebot.css?raw'

const NS = 'dshTruebot'
const PANEL_ID = 'dsh-truebot' as MainPanelId

type TopTab = 'vms' | 'templates' | 'envs' | 'llm' | 'rules' | 'secrets' | 'ports' | 'netlogs'
type DetailTab = 'overview' | 'terminal' | 'desktop' | 'network' | 'logs' | 'netlogs'
type RuleKind = 'groups' | 'domains' | 'routes' | 'destinations'

interface RuleItem {
  builtin?: boolean
  overridden?: boolean
  description?: string
  rules?: string[]
  hosts?: string[]
  ports?: number[]
  udp?: boolean
  inject?: { header?: string; prefix?: string; secret: string }
  upstream?: string
  header?: string
  prefix?: string
  secret?: string
  ip?: string
  port?: number
}
type Policy = { images?: string[] } & Partial<Record<RuleKind, Record<string, RuleItem>>>
interface PortClaim { box: string; ip?: string | null; ports: { container: number; host: number }[] }
interface PortsData { claims?: PortClaim[] }
interface EgressDeny { at?: string; source?: string; box?: string | null; method?: string; target?: string; path?: string; dest?: string; status?: number; reason?: string }
export type EgressKind = 'route' | 'inject' | 'domain'
export type EgressAction = 'allow' | 'deny'
export interface EgressTargetSummary {
  target: string
  host: string
  rootDomain?: string
  kind: EgressKind
  count: number
  allowed: number
  denied: number
  boxes: string[]
  lastStatus: number | null
  lastAt: string
}
export interface EgressEvent {
  at: string
  box: string | null
  ip: string
  kind: EgressKind
  action: EgressAction
  method: string | null
  target: string
  host: string
  rule: string | null
  status: number | null
  ms: number | null
  reason: string | null
}
export interface EgressBucket { from: string; to: string; count: number; allowed: number; denied: number }
export interface EgressSummary { total: number; allowed: number; denied: number; uniqueTargets: number; byTarget: EgressTargetSummary[]; buckets?: EgressBucket[] }
export interface EgressData {
  denies?: EgressDeny[]
  records?: EgressDeny[]
  usage?: Record<string, { count: number; lastAt?: string }>
  boxes?: { name: string; network?: string; ip?: string; allow?: string[] }[]
  summary?: EgressSummary
  events?: EgressEvent[]
}
type VmFilter = 'all' | 'running' | 'stopped' | 'editable' | 'protected' | 'ephemeral'

function normalizeSubTab(raw?: string): DetailTab {
  if (raw === 'terminal' || raw === 'desktop' || raw === 'network' || raw === 'logs' || raw === 'overview' || raw === 'netlogs') return raw
  if (raw === 'egress') return 'netlogs'
  if (raw === 'ports') return 'network'
  return 'overview'
}

interface PendingVmJump {
  name?: string
  subtab?: DetailTab
  bindGithub?: string
  filterRepo?: string
  initialImage?: string
  tab?: 'vms' | 'templates'
  createTemplate?: boolean
}

function readPendingVm(): PendingVmJump | undefined {
  const raw = (window as unknown as { __dshTruebotPendingVm?: unknown }).__dshTruebotPendingVm
  if (raw === undefined) return undefined
  delete (window as unknown as { __dshTruebotPendingVm?: unknown }).__dshTruebotPendingVm
  if (raw && typeof raw === 'object') {
    const obj = raw as { name?: unknown; subtab?: unknown; bindGithub?: unknown; filterRepo?: unknown; tab?: unknown; initialImage?: unknown; createTemplate?: unknown }
    return {
      name: typeof obj.name === 'string' && obj.name ? obj.name : undefined,
      subtab: normalizeSubTab(typeof obj.subtab === 'string' ? obj.subtab : undefined),
      ...(typeof obj.bindGithub === 'string' && obj.bindGithub ? { bindGithub: obj.bindGithub } : {}),
      ...(typeof obj.filterRepo === 'string' && obj.filterRepo ? { filterRepo: obj.filterRepo } : {}),
      ...(typeof obj.initialImage === 'string' && obj.initialImage ? { initialImage: obj.initialImage } : {}),
      ...(obj.tab === 'vms' || obj.tab === 'templates' ? { tab: obj.tab } : {}),
      ...(obj.createTemplate === true ? { createTemplate: true } : {}),
    }
  }
  return undefined
}

interface LocalDomain { hosts: string[]; ports?: number[] }
interface LocalDestination { ip: string; port: number }

const splitList = (text: string) => text.split(',').map(s => s.trim()).filter(Boolean)

/** `host1,host2:443,8443` per line ⇄ `{ hosts, ports? }`. */
const formatLocalDomains = (domains: LocalDomain[] = []) =>
  domains.map(d => `${(d.hosts ?? []).join(',')}${d.ports?.length ? ':' + d.ports.join(',') : ''}`).join('\n')
const parseLocalDomains = (text: string): LocalDomain[] =>
  text.split('\n').map(l => l.trim()).filter(Boolean).map(line => {
    const [hostPart, portPart] = line.split(':')
    const hosts = splitList(hostPart ?? '')
    const ports = portPart ? portPart.split(',').map(s => Number(s.trim())).filter(Number.isFinite) : undefined
    return ports?.length ? { hosts, ports } : { hosts }
  })

/** `ip:port` per line ⇄ `{ ip, port }`. */
const formatLocalDestinations = (dests: LocalDestination[] = []) => dests.map(d => `${d.ip}:${d.port}`).join('\n')
const parseLocalDestinations = (text: string): LocalDestination[] =>
  text.split('\n').map(l => l.trim()).filter(Boolean).map(line => {
    const [ip, portStr] = line.split(':')
    return { ip: (ip ?? '').trim(), port: Number((portStr ?? '').trim()) }
  })

interface Box {
  name: string
  protected?: boolean
  blocked?: string
  state: string
  image: string
  docker?: boolean
  allow: string[]
  grants?: { name: string; expiresAt?: string }[]
  local?: { domains: LocalDomain[]; destinations: LocalDestination[] }
  deny?: string[]
  ip?: string | null
  network?: string
  cpus?: number | null
  pids?: number | null
  memoryMB: number | null
  mounts?: { src: string; dst: string; readonly: boolean }[]
  autostart?: boolean
  exitCode?: number | null
  startedAt: string | null
  ports: { container: number; host: number }[]
  repo?: string | null
}

interface SaVm {
  id: string
  state: string
  reachable: boolean
  repository?: string
  github?: string
  version?: string
  runs?: { dsh?: string; superagent?: string }
  disk?: { dsh?: string; superagent?: string }
  restartNeeded?: boolean
  memory?: { usedBytes: number; totalBytes: number }
  running: number
  maxWorkers: number
  error?: string
  skills?: string[]
  ephemeral?: { ticketId: string; repository: string; template: string; createdAt: string }
}

interface SaVmsPage {
  configured: boolean
  repos: string[]
  githubRepos?: string[]
  skills: string[]
  versions: string[]
  vms: SaVm[]
  repoPolicies?: RepoPolicyRow[]
}

interface SecretItem {
  name: string
  updatedAt?: string
  length: number
  routes: string[]
  domains: string[]
}

const superagent = request('/orchestrator/api/', 'x-orchestrator-request')


const dotState = (state: string): DotState =>
  state === 'running' ? 'done' : state === 'exited' || state === 'created' ? 'idle' : state === 'restarting' ? 'ongoing' : 'warning'

const mib = (bytes: number) => `${Math.round(bytes / 1048576)} MiB`

function suggestVmName(slugOrRepo: string, existingNames: ReadonlySet<string>): string {
  const tail = (slugOrRepo.split('/').pop() ?? slugOrRepo).toLowerCase()
  const cleaned = tail.replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
  const stem = (cleaned || 'worker').slice(0, 14).replace(/-+$/g, '') || 'worker'
  for (let i = 1; i <= 99; i++) {
    const candidate = `vm-${stem}-${i}`
    if (/^[a-z][a-z0-9-]{1,20}$/.test(candidate) && !existingNames.has(candidate)) {
      return candidate
    }
  }
  return `vm-${stem.slice(0, 12)}`
}

function NewVmModal({
  repos,
  githubRepos,
  templates: rawTemplates,
  vms,
  boxes,
  policy,
  initialGithub,
  initialImage,
  repoPolicies,
  onClose,
  onOpenStudio,
  onDone,
}: {
  repos: string[]
  githubRepos: string[]
  templates?: TemplateItem[]
  vms: SaVm[]
  boxes: Box[]
  policy: Policy | undefined
  initialGithub?: string
  initialImage?: string
  repoPolicies?: RepoPolicyRow[]
  onClose: () => void
  onOpenStudio: (opts?: { github?: string; baseImage?: string }) => void
  onDone: (createdName: string) => Promise<void>
}) {
  const templates = useMemo(() => ensureBaseTemplateList(rawTemplates), [rawTemplates])
  const allGithubChoices = useMemo(
    () => Array.from(new Set([...(initialGithub ? [initialGithub] : []), ...githubRepos])),
    [initialGithub, githubRepos],
  )
  const existingBoxNames = useMemo(() => new Set(boxes.map(b => b.name)), [boxes])
  const protectedNames = useMemo(() => new Set(boxes.filter(b => b.protected).map(b => b.name)), [boxes])
  const blockedByBox = useMemo(() => new Map(boxes.map(b => [b.name, b.blocked])), [boxes])

  const rebindableVms = useMemo(() => {
    return vms
      .filter(v => !protectedNames.has(v.id) && !v.ephemeral)
      .map(v => {
        const blocked = blockedByBox.get(v.id)
        const busyVm = v.running > 0 || Boolean(blocked)
        return { vm: v, busyVm, reason: blocked || (v.running > 0 ? `正在运行 ${v.running} 个任务` : '') }
      })
      .sort((a, b) => Number(a.busyVm) - Number(b.busyVm) || Number(Boolean(a.vm.github)) - Number(Boolean(b.vm.github)))
  }, [vms, protectedNames, blockedByBox])

  const canWorker = repos.length > 0 || allGithubChoices.length > 0
  const canRebind = rebindableVms.length > 0 && allGithubChoices.length > 0

  const images = policy?.images?.length ? policy.images : ['sa-repo:0']
  const inPolicy = useCallback((name: string) => {
    if (!policy) return true
    return Boolean(policy.groups?.[name] || policy.routes?.[name] || policy.domains?.[name] || policy.destinations?.[name])
  }, [policy])
  const allGrantChoices = useMemo(() => {
    const names = new Set<string>(policy ? [] : ['models', 'control', 'github-push'])
    for (const k of Object.keys(policy?.groups ?? {})) names.add(k)
    for (const k of Object.keys(policy?.routes ?? {})) names.add(k)
    for (const k of Object.keys(policy?.domains ?? {})) names.add(k)
    for (const k of Object.keys(policy?.destinations ?? {})) names.add(k)
    return [...names]
  }, [policy])

  const defaultGithub = initialGithub ?? (repos.length === 0 && allGithubChoices.length > 0 ? allGithubChoices[0]! : '')
  const defaultDerivedRepo = defaultGithub ? defaultGithub.split('/').pop() ?? '' : ''
  const defaultRepoValue = defaultDerivedRepo
    ? repos.includes(defaultDerivedRepo)
      ? defaultDerivedRepo
      : `__auto__:${defaultDerivedRepo}`
    : (repos[0] ?? '')

  const [mode, setMode] = useState<'worker' | 'rebind' | 'box'>(canWorker ? 'worker' : 'box')
  const [name, setName] = useState(() => (defaultGithub ? suggestVmName(defaultGithub, existingBoxNames) : ''))
  const [nameTouched, setNameTouched] = useState(false)
  const [github, setGithub] = useState(defaultGithub)
  const [repo, setRepo] = useState(defaultRepoValue)
  const repoTemplate = (target: string) => {
    const key = target.trim().toLowerCase()
    return key ? repoPolicies?.find(row => row.repository.trim().toLowerCase() === key)?.template || undefined : undefined
  }
  const [workerImage, setWorkerImage] = useState(() => initialImage || repoTemplate(defaultGithub) || templates[0]?.image || 'sa-repo:0')
  /** An image passed in or picked by hand wins over the repository's default template. */
  const [imageTouched, setImageTouched] = useState(Boolean(initialImage))
  const templateAllow = useCallback((img: string) => templates.find(t => t.image === img)?.allow ?? [], [templates])
  const [workerAllow, setWorkerAllow] = useState<string[]>(() => templateAllow(workerImage))
  const [allowTouched, setAllowTouched] = useState(false)
  useEffect(() => {
    if (!allowTouched) setWorkerAllow(templateAllow(workerImage))
  }, [allowTouched, templateAllow, workerImage])
  const applyWorkerImage = (img: string) => {
    setWorkerImage(img)
    setAllowTouched(false)
    setWorkerAllow(templateAllow(img))
  }
  const onWorkerImageChange = (img: string) => {
    applyWorkerImage(img)
    setImageTouched(true)
  }
  const presetRepo = !imageTouched && repoTemplate(github) ? github : ''
  const [rebindVmId, setRebindVmId] = useState(() => rebindableVms.find(item => !item.busyVm)?.vm.id ?? rebindableVms[0]?.vm.id ?? '')

  const [image, setImage] = useState(images[0] ?? 'sa-repo:0')
  const [network, setNetwork] = useState<'allowlist' | 'none'>('allowlist')
  const [memoryMB, setMemoryMB] = useState('1536')
  const defaultBoxAllow = useMemo(() => [...new Set(['models', 'control', ...templateAllow(image)].filter(inPolicy))],
    [image, inPolicy, templateAllow])
  const [allow, setAllow] = useState<string[]>(() => defaultBoxAllow)
  const [boxAllowTouched, setBoxAllowTouched] = useState(false)
  useEffect(() => {
    if (!boxAllowTouched) setAllow(defaultBoxAllow)
  }, [boxAllowTouched, defaultBoxAllow])
  const onBoxImageChange = (img: string) => {
    setImage(img)
    setBoxAllowTouched(false)
  }
  const [autostart, setAutostart] = useState(true)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const derivedRepoName = github.trim() ? github.trim().split('/').pop() ?? '' : ''
  const needsAutoBareRepo = Boolean(derivedRepoName && !repos.includes(derivedRepoName))

  const onGithubChange = (nextGithub: string) => {
    setGithub(nextGithub)
    const nextRepoTail = nextGithub.trim() ? nextGithub.trim().split('/').pop() ?? '' : ''
    if (nextRepoTail) {
      setRepo(repos.includes(nextRepoTail) ? nextRepoTail : `__auto__:${nextRepoTail}`)
      if (!nameTouched) {
        setName(suggestVmName(nextGithub, existingBoxNames))
      }
    } else if (repo.startsWith('__auto__:')) {
      setRepo(repos[0] ?? '')
    }
    if (!imageTouched) applyWorkerImage(repoTemplate(nextGithub) ?? templates[0]?.image ?? 'sa-repo:0')
  }

  const githubShadowing = useMemo(() => githubShadowingSet(policy), [policy])
  const effectiveWorkerAllow = github.trim() ? workerAllow.filter(r => !githubShadowing.has(r)) : workerAllow

  const save = async () => {
    setErr('')
    if (mode === 'rebind') {
      if (!rebindVmId) {
        setErr('请选择要改绑的空闲 Worker VM')
        return
      }
      setBusy(true)
      try {
        await superagent('POST', `vms/${encodeURIComponent(rebindVmId)}/bind`, {
          github: github.trim(),
        })
        await onDone(rebindVmId)
        onClose()
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e))
      } finally {
        setBusy(false)
      }
      return
    }

    const trimmed = name.trim()
    if (mode === 'worker') {
      if (!/^[a-z][a-z0-9-]{1,20}$/.test(trimmed)) {
        setErr('Worker VM 名称须以小写字母开头，仅含小写字母、数字或连字符（2–21 位）')
        return
      }
    } else if (!/^[a-z][a-z0-9-]{1,28}$/.test(trimmed)) {
      setErr('名称须以小写字母开头，仅含小写字母、数字或连字符（2–29 位）')
      return
    }

    setBusy(true)
    try {
      if (mode === 'worker') {
        const autoPrefix = '__auto__:'
        const isAuto = repo.startsWith(autoPrefix)
        const cleanRepo = isAuto ? repo.slice(autoPrefix.length) : repo
        if (!cleanRepo) throw new Error('请选择宿主机代码库或要绑定的 GitHub 仓库')
        await superagent('POST', 'vms', {
          name: trimmed,
          repo: cleanRepo,
          ...(isAuto ? { autoInitRepo: true } : {}),
          ...(workerImage ? { image: workerImage } : {}),
          allow: effectiveWorkerAllow,
          autostart,
          ...(github.trim() ? { github: github.trim() } : {}),
        })
      } else {
        const mem = Number(memoryMB)
        await api('POST', 'boxes', {
          name: trimmed,
          image,
          network,
          allow: network === 'allowlist' ? allow.filter(inPolicy) : [],
          autostart,
          ...(Number.isFinite(mem) && mem >= 64 ? { memoryMB: Math.round(mem) } : {}),
        })
      }
      await onDone(trimmed)
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const modeOptions = useMemo(() => {
    const opts: { value: 'worker' | 'rebind' | 'box'; label: string }[] = []
    if (canWorker) opts.push({ value: 'worker', label: '新建专属 Worker VM' })
    if (canRebind) opts.push({ value: 'rebind', label: '绑定到已有空闲 VM' })
    opts.push({ value: 'box', label: '自定义容器 Box' })
    return opts
  }, [canWorker, canRebind])

  const submitLabel = mode === 'rebind'
    ? (busy ? '绑定中…' : '保存仓库绑定')
    : mode === 'worker' && github.trim()
      ? (busy ? '正在初始化并创建…' : '创建并完成绑定')
      : (busy ? '创建中…' : '创建')

  return (
    <Modal
      open
      className="tb-modal tb-modal-wide"
      onClose={busy ? () => {} : onClose}
      title={initialGithub ? '绑定 GitHub 仓库 / 新建 Worker VM' : '新建 / 绑定 VM'}
      closeLabel="关闭"
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={busy} onClick={() => { void save() }} data-truebot-modal-submit="">
            {submitLabel}
          </Button>
        </>
      }
    >
      <div className="tb-form">
        {canWorker && (
          <div className="tb-guide-banner" data-truebot-bind-guide="">
            ① 确认目标 GitHub 仓库 → ② 选择运行环境模版（默认底座或自建模版） → ③ 创建或绑定后，该仓工单会自动派发到此 VM 隔离执行（同仓多台自动组成并发池）。
          </div>
        )}

        {modeOptions.length > 1 && (
          <SegmentedControl
            label="绑定或新建方式"
            value={mode}
            onChange={setMode}
            options={modeOptions}
          />
        )}

        {mode === 'rebind' ? (
          <>
            <label className="tb-field">
              <span>选择已有空闲 Worker VM</span>
              <Select value={rebindVmId} onChange={e => setRebindVmId(e.target.value)} data-truebot-field="rebind-vm">
                {rebindableVms.map(({ vm, busyVm, reason }) => (
                  <option key={vm.id} value={vm.id} disabled={busyVm}>
                    {vm.id}
                    {vm.github ? `（当前绑定 ${vm.github}）` : vm.repository ? `（当前本地仓 ${vm.repository}）` : '（未绑定）'}
                    {busyVm ? ` · 忙碌不可改绑（${reason}）` : ' · 空闲可改绑'}
                  </option>
                ))}
              </Select>
            </label>
            <label className="tb-field">
              <span>目标 GitHub 监听仓库</span>
              <Select value={github} onChange={e => setGithub(e.target.value)} data-truebot-field="github">
                <option value="">解除 GitHub 绑定（仅保留本地仓库）</option>
                {allGithubChoices.map(r => <option key={r} value={r}>{r}</option>)}
              </Select>
            </label>
          </>
        ) : mode === 'worker' ? (
          <>
            <label className="tb-field">
              <span>目标 GitHub 监听仓库{initialGithub ? '（已自动预选）' : '（可选）'}</span>
              {allGithubChoices.length > 0 ? (
                <Select value={github} onChange={e => onGithubChange(e.target.value)} data-truebot-field="github">
                  <option value="">不绑定（仅本地仓库）</option>
                  {allGithubChoices.map(r => <option key={r} value={r}>{r}</option>)}
                </Select>
              ) : (
                <>
                  <Select value="" disabled data-truebot-field="github">
                    <option value="">暂未配置 GitHub 监听仓库（仅本地仓库）</option>
                  </Select>
                  <small className="dt-hint">如需关联 GitHub，请先在 Superagent › 设置 › 来源 › GitHub 中添加监听仓库。</small>
                </>
              )}
            </label>

            <div className="tb-field">
              <span>运行环境模版（基础镜像）</span>
              <Select value={workerImage} onChange={e => onWorkerImageChange(e.target.value)} data-truebot-field="template">
                {templates.map(tpl => (
                  <option key={tpl.image} value={tpl.image}>
                    {templateOptionLabel(tpl, tpl.builtin ? '官方底座' : '自建环境模版')}
                  </option>
                ))}
                {!templates.some(t => t.image === workerImage) && (
                  <option value={workerImage}>{workerImage}</option>
                )}
              </Select>
              {presetRepo && presetRepo === github && (
                <small className="dt-hint" data-truebot-template-preset="">已按仓库 {presetRepo} 的默认模版预选</small>
              )}
              {templates.find(t => t.image === workerImage)?.docker && (
                <small className="dt-hint" data-truebot-template-docker="">内置 Docker（runsc-dind）：盒内容器请使用 --network=host；如需拉取 Docker Hub / GHCR 镜像，请在下方勾选 pkg-docker。</small>
              )}
              <button
                type="button"
                className="tb-link-btn"
                data-truebot-link-studio=""
                onClick={() => {
                  const chosenGithub = github.trim() || undefined
                  const chosenBase = workerImage || 'sa-repo:0'
                  onClose()
                  onOpenStudio({ github: chosenGithub, baseImage: chosenBase })
                }}
              >
                {github.trim()
                  ? `按 ${github.trim()} 扫描制作环境？去「镜像模版工坊」→`
                  : '没有需要的语言或依赖环境？去「镜像模版工坊」启动构建 Session 制作 →'}
              </button>
            </div>

            <TemplateAllowPicker
              policy={policy}
              value={workerAllow}
              onChange={next => {
                setAllowTouched(true)
                setWorkerAllow(next)
              }}
              blocked={github.trim() ? githubShadowing : undefined}
              label="附加出站网络规则（可选 · 随模版自动带入）"
              hint={templateAllow(workerImage).length ? '已自动带入模版默认规则，可按需调整' : undefined}
            />

            <label className="tb-field">
              <span>VM 名称</span>
              <Input
                value={name}
                placeholder="例如 vm-repo-1"
                onChange={e => {
                  setNameTouched(true)
                  setName(e.target.value)
                }}
                data-truebot-field="name"
              />
            </label>

            <label className="tb-field">
              <span>宿主机代码库映射</span>
              <Select value={repo} onChange={e => setRepo(e.target.value)} data-truebot-field="repo">
                {needsAutoBareRepo && (
                  <option value={`__auto__:${derivedRepoName}`}>
                    自动从 GitHub 初始化 {derivedRepoName}.git（推荐）
                  </option>
                )}
                {repos.map(r => (
                  <option key={r} value={r}>
                    {needsAutoBareRepo ? `复用已有本地仓库：${r}` : r}
                  </option>
                ))}
              </Select>
            </label>
          </>
        ) : (
          <>
            <label className="tb-field">
              <span>VM 名称</span>
              <Input
                value={name}
                placeholder="例如 dev-box-1"
                onChange={e => {
                  setNameTouched(true)
                  setName(e.target.value)
                }}
                data-truebot-field="name"
              />
            </label>
            <label className="tb-field">
              <span>容器镜像</span>
              <Select value={image} onChange={e => onBoxImageChange(e.target.value)}>
                {images.map(img => (
                  <option key={img} value={img}>{img}{templates.some(tpl => tpl.image === img && tpl.docker) ? ' · Docker' : ''}</option>
                ))}
              </Select>
            </label>
            <label className="tb-field">
              <span>网络模式</span>
              <Select value={network} onChange={e => setNetwork(e.target.value as 'allowlist' | 'none')}>
                <option value="allowlist">allowlist（按白名单与网关出网）</option>
                <option value="none">none（完全断网）</option>
              </Select>
            </label>
            <label className="tb-field">
              <span>内存上限 (MB)</span>
              <Input value={memoryMB} onChange={e => setMemoryMB(e.target.value)} />
            </label>
            {network === 'allowlist' && (
              <div className="tb-field">
                <span>初始出站规则 / 规则组</span>
                <div className="tb-check-grid">
                  {allGrantChoices.map(g => (
                    <label key={g} className="tb-check-item">
                      <input
                        type="checkbox"
                        checked={allow.includes(g)}
                        onChange={e => { setBoxAllowTouched(true); setAllow(prev => e.target.checked ? [...prev, g] : prev.filter(x => x !== g)) }}
                      />
                      <span className="tb-mono">{g}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}
          </>
        )}

        {mode !== 'rebind' && (
          <div className="tb-autostart-field" data-truebot-field="autostart">
            <div className="tb-autostart-field-copy">
              <span className="tb-autostart-field-title">随宿主自启</span>
              <span className="tb-autostart-field-desc">宿主机或 Docker 重启后自动恢复运行</span>
            </div>
            <span className="tb-autostart-ctl">
              <button
                type="button"
                role="switch"
                aria-checked={autostart}
                aria-label="随宿主自启"
                className="tb-autostart-switch"
                disabled={busy}
                data-truebot-create-autostart={autostart ? 'on' : 'off'}
                onClick={() => setAutostart(prev => !prev)}
              >
                <span className="tb-autostart-track" aria-hidden="true"><span className="tb-autostart-thumb" /></span>
                <span className="tb-autostart-state">{autostart ? '开启 (是)' : '关闭 (否)'}</span>
              </button>
            </span>
          </div>
        )}
        {err && <p className="tb-err" role="alert">{err}</p>}
      </div>
    </Modal>
  )
}

export function TerminalPanel({ box, terminalOnly = false, title }: { box: Box; terminalOnly?: boolean; title?: string }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const [connState, setConnState] = useState<'connecting' | 'connected' | 'closed' | 'error'>('closed')
  const [statusText, setStatusText] = useState('')
  const [dims, setDims] = useState('80×24')
  const [reconnectSeq, setReconnectSeq] = useState(0)

  // File browser & editor state
  const [dirPath, setDirPath] = useState('/')
  const [entries, setEntries] = useState<{ name: string; type: string; size?: number }[]>([])
  const [dirBusy, setDirBusy] = useState(false)
  const [filePath, setFilePath] = useState('/tmp/note.txt')
  const [fileContent, setFileContent] = useState('')
  const [fileBusy, setFileBusy] = useState(false)
  const [fileMsg, setFileMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  const loadDir = useCallback(async (targetDir: string) => {
    if (box.protected || box.state !== 'running') return
    setDirBusy(true)
    try {
      const clean = targetDir.trim() || '/'
      const list = await api('GET', `boxes/${encodeURIComponent(box.name)}/files?path=${encodeURIComponent(clean)}&list=1`)
      const arr = Array.isArray(list) ? list : list?.entries ?? []
      setEntries(arr)
      setDirPath(clean)
    } catch (e) {
      setFileMsg({ kind: 'err', text: e instanceof Error ? e.message : String(e) })
    } finally {
      setDirBusy(false)
    }
  }, [box.name, box.protected, box.state])

  const openFile = useCallback(async (targetFile: string) => {
    setFileBusy(true)
    setFileMsg(null)
    try {
      const res = await api('GET', `boxes/${encodeURIComponent(box.name)}/files?path=${encodeURIComponent(targetFile)}`)
      setFilePath(res.path ?? targetFile)
      setFileContent(String(res.content ?? ''))
      setFileMsg({ kind: 'ok', text: `已读取 ${res.path ?? targetFile}（${res.size ?? 0} B）` })
    } catch (e) {
      setFileMsg({ kind: 'err', text: e instanceof Error ? e.message : String(e) })
    } finally {
      setFileBusy(false)
    }
  }, [box.name])

  const saveFile = useCallback(async () => {
    setFileBusy(true)
    setFileMsg(null)
    try {
      const res = await api('PUT', `boxes/${encodeURIComponent(box.name)}/files`, { path: filePath.trim(), content: fileContent })
      setFileMsg({ kind: 'ok', text: `已写入 ${res.path ?? filePath}（${res.written ?? new TextEncoder().encode(fileContent).length} B）` })
      void loadDir(dirPath)
    } catch (e) {
      setFileMsg({ kind: 'err', text: e instanceof Error ? e.message : String(e) })
    } finally {
      setFileBusy(false)
    }
  }, [box.name, dirPath, fileContent, filePath, loadDir])

  useEffect(() => {
    if (!terminalOnly && !box.protected && box.state === 'running') {
      void loadDir('/')
    }
  }, [box.name, box.protected, box.state, loadDir, terminalOnly])

  useEffect(() => {
    if (box.protected || box.state !== 'running') return
    const el = containerRef.current
    if (!el) return

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      theme: {
        background: '#0f172a',
        foreground: '#e2e8f0',
        cursor: '#38bdf8',
        selectionBackground: 'rgba(56, 189, 248, 0.28)',
      },
      scrollback: 3000,
    })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(el)
    try { fitAddon.fit() } catch { /* container sizing */ }
    termRef.current = term

    const cols = term.cols || 80
    const rows = term.rows || 24
    setDims(`${cols}×${rows}`)
    setConnState('connecting')
    setStatusText('正在连接容器 PTY…')

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const wsUrl = `${proto}//${window.location.host}/truebot/ws?box=${encodeURIComponent(box.name)}&cols=${cols}&rows=${rows}`
    const ws = new WebSocket(wsUrl)
    ws.binaryType = 'arraybuffer'
    wsRef.current = ws
    const encoder = new TextEncoder()

    ws.onopen = () => {
      setConnState('connected')
      setStatusText('已连接 (/bin/bash)')
      try {
        fitAddon.fit()
        setDims(`${term.cols}×${term.rows}`)
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }))
      } catch { /* ignore */ }
    }

    ws.onmessage = ev => {
      if (ev.data instanceof ArrayBuffer) {
        term.write(new Uint8Array(ev.data))
      } else if (typeof ev.data === 'string') {
        try {
          const ctrl = JSON.parse(ev.data)
          if (ctrl?.type === 'exit') {
            setConnState('closed')
            setStatusText(`进程已退出 (code ${ctrl.exitCode ?? 0})`)
            term.writeln(`\r\n\x1b[33m[会话结束: exit code ${ctrl.exitCode ?? 0}]\x1b[0m`)
          } else if (ctrl?.type === 'error') {
            setConnState('error')
            setStatusText(String(ctrl.message ?? '终端错误'))
          }
        } catch {
          term.write(ev.data)
        }
      }
    }

    ws.onerror = () => {
      setConnState('error')
      setStatusText('终端连接异常或被拒绝')
    }

    ws.onclose = ev => {
      setConnState(prev => (prev === 'error' ? 'error' : 'closed'))
      setStatusText(prev => (prev.startsWith('进程已退出') ? prev : `连接已关闭 (${ev.code})`))
    }

    const dataSub = term.onData(data => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(encoder.encode(data))
      }
    })

    const ro = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          try {
            fitAddon.fit()
            setDims(`${term.cols}×${term.rows}`)
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }))
            }
          } catch { /* ignore */ }
        })
      : undefined
    ro?.observe(el)

    return () => {
      ro?.disconnect()
      dataSub.dispose()
      try { ws.close() } catch { /* ignore */ }
      term.dispose()
      termRef.current = null
      wsRef.current = null
    }
  }, [box.name, box.protected, box.state, reconnectSeq])

  if (box.protected) {
    return (
      <div className="tb-card" data-truebot-terminal-protected="">
        <EmptyState
          title="受保护实例（只读模式）"
          description="该 VM 已被策略标记为受保护，服务端已禁止交互式 PTY 终端连接与容器文件读写。"
        />
      </div>
    )
  }

  if (box.state !== 'running') {
    return (
      <div className="tb-card">
        <EmptyState
          title={`VM 当前未运行 (${box.state})`}
          description="请先在右上角启动该 VM，运行后再打开交互式 PTY 终端与容器文件读写。"
        />
      </div>
    )
  }

  const parentDir = dirPath === '/' ? '/' : dirPath.replace(/\/[^/]+\/?$/, '') || '/'

  return (
    <>
      <div className="tb-card" style={terminalOnly ? { padding: '10px 12px', gap: 10 } : undefined} data-truebot-terminal="">
        <div className="tb-sec-head">
          <div className="tb-sec-title">
            <StateDot state={connState === 'connected' ? 'done' : connState === 'connecting' ? 'ongoing' : connState === 'error' ? 'error' : 'idle'} />
            <span>{title ?? '交互式终端（PTY）'}</span>
            <Tag tone="quiet">{dims}</Tag>
            {statusText && <span className="dt-hint">{statusText}</span>}
          </div>
          <div className="tb-head-actions">
            <Button variant="ghost" size="sm" onClick={() => termRef.current?.clear()}>清屏</Button>
            <Button variant="outline" size="sm" onClick={() => setReconnectSeq(n => n + 1)}>重连终端</Button>
          </div>
        </div>
        <div ref={containerRef} className="tb-term-box" style={terminalOnly ? { height: 396 } : undefined} data-truebot-xterm="" />
      </div>

      {!terminalOnly && <div className="tb-card" data-truebot-files="">
        <div className="tb-sec-head">
          <h3 className="tb-sec-title">容器文件浏览与读写</h3>
          <div className="tb-chips">
            {['/', '/tmp', '/etc', '/root'].map(p => (
              <Button key={p} variant="ghost" size="sm" onClick={() => { void loadDir(p) }}>{p}</Button>
            ))}
          </div>
        </div>
        <div className="tb-file-grid">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
            <div style={{ display: 'flex', gap: 6 }}>
              <Input style={{ flex: 1 }} value={dirPath} onChange={e => setDirPath(e.target.value)} placeholder="/目录路径" />
              <Button variant="outline" size="sm" disabled={dirBusy} onClick={() => { void loadDir(dirPath) }}>列出</Button>
              <Button variant="ghost" size="sm" disabled={dirBusy || dirPath === '/'} onClick={() => { void loadDir(parentDir) }}>上级</Button>
            </div>
            <ul className="tb-dir-list">
              {entries.length === 0 ? (
                <li className="tb-dir-item"><span className="dt-hint">{dirBusy ? '加载目录中…' : '（空目录）'}</span></li>
              ) : (
                entries.map(item => {
                  const full = (dirPath === '/' ? '' : dirPath.replace(/\/+$/, '')) + '/' + item.name
                  const isDir = item.type === 'directory' || item.type === 'dir'
                  return (
                    <li
                      key={item.name}
                      className="tb-dir-item"
                      onClick={() => {
                        if (isDir) void loadDir(full)
                        else void openFile(full)
                      }}
                    >
                      <span className="tb-mono">{isDir ? `📁 ${item.name}/` : `📄 ${item.name}`}</span>
                      <span className="dt-hint tb-num">{isDir ? '目录' : item.size !== undefined ? `${item.size} B` : ''}</span>
                    </li>
                  )
                })
              )}
            </ul>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <Input
                className="tb-mono"
                style={{ flex: 1, minWidth: 220 }}
                value={filePath}
                onChange={e => setFilePath(e.target.value)}
                placeholder="/容器内文件绝对路径"
                data-truebot-filepath=""
              />
              <Button variant="outline" size="sm" disabled={fileBusy || !filePath.trim()} onClick={() => { void openFile(filePath.trim()) }}>读取文件</Button>
              <Button variant="primary" size="sm" disabled={fileBusy || !filePath.trim()} onClick={() => { void saveFile() }} data-truebot-filesave="">保存写入</Button>
            </div>
            <textarea
              className="dt-textarea tb-code-area"
              value={fileContent}
              onChange={e => setFileContent(e.target.value)}
              placeholder="在此查看或编辑 UTF-8 文本文件内容…"
              data-truebot-filecontent=""
            />
            {fileMsg && (
              <p className={fileMsg.kind === 'err' ? 'tb-err' : 'tb-ok'} role={fileMsg.kind === 'err' ? 'alert' : 'status'}>
                {fileMsg.text}
              </p>
            )}
          </div>
        </div>
      </div>}
    </>
  )
}

/** VM ⇄ repo binding (drives repo env injection) plus jumps into that repo's 「环境变量」/「LLM 网关」. */
function RepoEnvBinding({ box, vm, githubRepos, onReload, onOpenRepo }: {
  box: Box
  vm: SaVm | undefined
  githubRepos: readonly string[]
  onReload: () => Promise<void>
  onOpenRepo: (repo: string, tab: 'envs' | 'llm') => void
}) {
  const [open, setOpen] = useState(false)
  const repo = box.repo ?? vm?.github ?? ''
  return (
    <div className="tb-kv-item tb-kv-wide" data-truebot-repo-binding={box.repo ?? ''}>
      <span className="tb-kv-label">仓库环境（环境变量 / LLM Key 注入）</span>
      <span className="tb-repo-bind">
        <span className="tb-kv-val tb-mono tb-ellipsis" title={repo}>
          {box.repo ?? (vm?.github ? <>{vm.github} <span className="tb-muted">(未绑定注入)</span></> : <span className="tb-muted">未绑定</span>)}
        </span>
        <span className="tb-btn-group">
          {!box.protected && <button type="button" onClick={() => setOpen(true)} data-truebot-repo-edit="">{box.repo ? '修改' : '绑定'}</button>}
          <button type="button" disabled={!repo} onClick={() => onOpenRepo(repo, 'envs')} data-truebot-repo-jump="envs">环境变量</button>
          <button type="button" disabled={!repo} onClick={() => onOpenRepo(repo, 'llm')} data-truebot-repo-jump="llm">LLM 网关</button>
        </span>
      </span>
      {open && <RepoBindModal box={box} suggested={repo} githubRepos={githubRepos} onClose={() => setOpen(false)} onSaved={async () => { setOpen(false); await onReload() }} />}
    </div>
  )
}

function RepoBindModal({ box, suggested, githubRepos, onClose, onSaved }: {
  box: Box
  suggested: string
  githubRepos: readonly string[]
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const options = useMemo(() => repoOptions(githubRepos, [suggested]), [githubRepos, suggested])
  const [repo, setRepo] = useState(suggested || options[0] || '')
  const [manual, setManual] = useState(options.length === 0)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const put = async (value: string | null) => {
    if (value !== null && !isRepoSlug(value)) { setErr('请输入 owner/repo 格式的仓库名'); return }
    setBusy(true)
    setErr('')
    try {
      await api('PUT', `boxes/${encodeURIComponent(box.name)}/repo`, { repo: value })
      await onSaved()
    } catch (e) {
      setErr(errText(e))
      setBusy(false)
    }
  }
  return (
    <Modal
      open
      className="tb-modal"
      onClose={busy ? () => {} : onClose}
      title={`仓库环境绑定 · ${box.name}`}
      description="绑定后，该仓库的环境变量与 Repo Key 会写入此 VM（~/.truebot-repo.env），高危变量按规则外发脱敏。"
      closeLabel="关闭"
      footer={
        <>
          {box.repo && <Button variant="ghost" className="tb-btn-danger-outline" disabled={busy} onClick={() => { void put(null) }} data-truebot-repo-unbind="">解除绑定</Button>}
          <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={busy} onClick={() => { void put(repo.trim()) }} data-truebot-repo-save="">{busy ? '保存中…' : '保存绑定'}</Button>
        </>
      }
    >
      <div className="tb-form">
        <label className="tb-field">
          <span>GitHub 仓库</span>
          {manual ? (
            <Input className="tb-mono" value={repo} onChange={e => setRepo(e.target.value)} placeholder="owner/repo" data-truebot-repo-bind-input="" />
          ) : (
            <Select className="tb-mono" aria-label="GitHub 仓库" value={repo} onChange={e => { if (e.target.value === '__other__') { setManual(true); setRepo('') } else setRepo(e.target.value) }}>
              {options.map(r => <option key={r} value={r}>{r}</option>)}
              <option value="__other__">＋ 手动输入…</option>
            </Select>
          )}
        </label>
        {err && <p className="tb-err" role="alert">{err}</p>}
      </div>
    </Modal>
  )
}

function VmDetailView({
  box,
  vm,
  saPage,
  policy,
  previewsData,
  portsCache,
  initialSubTab,
  navSeq,
  onBack,
  onReload,
  onPreviewsChanged,
  onOpenRepo,
}: {
  box: Box
  vm: SaVm | undefined
  saPage: SaVmsPage | undefined
  policy: Policy | undefined
  previewsData: PreviewsData | undefined
  portsCache: Map<string, BoxPortsData>
  initialSubTab: DetailTab
  navSeq: number
  onBack: () => void
  onReload: () => Promise<void>
  onPreviewsChanged: () => Promise<void>
  onOpenRepo: (repo: string, tab: 'envs' | 'llm') => void
}) {
  const [subTab, setSubTab] = useState<DetailTab>(initialSubTab)
  const [desktopRequested, setDesktopRequested] = useState(initialSubTab === 'desktop')
  const [confirm, setConfirm] = useState<{ title: string; text: string; run: () => Promise<void> } | null>(null)
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [savingAutostart, setSavingAutostart] = useState(false)
  const [optimisticAutostart, setOptimisticAutostart] = useState<boolean | undefined>(undefined)
  const [autostartErr, setAutostartErr] = useState('')

  useEffect(() => {
    setSubTab(initialSubTab)
    setDesktopRequested(initialSubTab === 'desktop')
  }, [box.name, initialSubTab, navSeq])

  // Listening ports inside the box (drives「桌面」and「网页预览」); cached per box so revisits render the same tabs at once.
  const portsEnabled = !box.protected && box.state === 'running'
  const [boxPorts, setBoxPorts] = useState<BoxPortsData | undefined>(() => (portsEnabled ? portsCache.get(box.name) : undefined))
  const [portsBusy, setPortsBusy] = useState(false)
  const [portsError, setPortsError] = useState('')
  const portsSeq = useRef(0)
  const loadBoxPorts = useCallback(async () => {
    const seq = ++portsSeq.current
    if (!portsEnabled) { setBoxPorts(undefined); setPortsBusy(false); return }
    setPortsBusy(true)
    try {
      const data = (await api('GET', `boxes/${encodeURIComponent(box.name)}/ports`)) as BoxPortsData
      if (seq !== portsSeq.current) return
      portsCache.set(box.name, data)
      setBoxPorts(data)
      setPortsError('')
    } catch (e) {
      if (seq === portsSeq.current) setPortsError(e instanceof Error ? e.message : String(e))
    } finally {
      if (seq === portsSeq.current) setPortsBusy(false)
    }
  }, [box.name, portsCache, portsEnabled])

  useEffect(() => {
    setBoxPorts(portsEnabled ? portsCache.get(box.name) : undefined)
    setPortsError('')
  }, [box.name, portsCache, portsEnabled])

  useEffect(() => { void loadBoxPorts() }, [loadBoxPorts, subTab])

  const showDesktop = desktopTabVisible(box, boxPorts, desktopRequested || subTab === 'desktop')
  const activeTab: DetailTab = subTab === 'desktop' && !showDesktop ? 'overview' : subTab
  const openDesktop = () => {
    setDesktopRequested(true)
    setSubTab('desktop')
  }

  useEffect(() => {
    setOptimisticAutostart(undefined)
    setAutostartErr('')
  }, [box.name, box.autostart])

  const effectiveAutostart = optimisticAutostart ?? Boolean(box.autostart)

  const toggleAutostart = async () => {
    if (box.protected || savingAutostart) return
    const next = !effectiveAutostart
    setOptimisticAutostart(next)
    setSavingAutostart(true)
    setAutostartErr('')
    try {
      await api('PUT', `boxes/${encodeURIComponent(box.name)}/autostart`, { autostart: next })
      await onReload()
    } catch (e) {
      setOptimisticAutostart(undefined)
      setAutostartErr(e instanceof Error ? e.message : String(e))
    } finally {
      setSavingAutostart(false)
    }
  }

  // Egress grants & override state
  const grantChoices = useMemo(() => {
    const set = new Set<string>(['models', 'control', 'github-push'])
    for (const k of Object.keys(policy?.groups ?? {})) set.add(k)
    for (const k of Object.keys(policy?.routes ?? {})) set.add(k)
    for (const k of Object.keys(policy?.domains ?? {})) set.add(k)
    for (const k of Object.keys(policy?.destinations ?? {})) set.add(k)
    return [...set]
  }, [policy])

  const directGrants = useMemo(
    () => (box.grants?.length ? box.grants.map(g => g.name) : box.allow),
    [box.allow, box.grants],
  )
  const [allowDraft, setAllowDraft] = useState<string[]>(directGrants)
  const [denyText, setDenyText] = useState((box.deny ?? []).join(', '))
  const [localDomainsText, setLocalDomainsText] = useState(() => formatLocalDomains(box.local?.domains))
  const [localDestText, setLocalDestText] = useState(() => formatLocalDestinations(box.local?.destinations))
  const [savingEgress, setSavingEgress] = useState(false)

  useEffect(() => {
    setAllowDraft(box.grants?.length ? box.grants.map(g => g.name) : box.allow)
    setDenyText((box.deny ?? []).join(', '))
    setLocalDomainsText(formatLocalDomains(box.local?.domains))
    setLocalDestText(formatLocalDestinations(box.local?.destinations))
  }, [box])

  // Logs state
  const [logs, setLogs] = useState<string>('')
  const [logTail, setLogTail] = useState('300')
  const [logsBusy, setLogsBusy] = useState(false)
  const loadLogs = useCallback(async (tailVal = logTail) => {
    setLogsBusy(true)
    try {
      const r = await api('GET', `boxes/${encodeURIComponent(box.name)}/logs?tail=${encodeURIComponent(tailVal)}`)
      setLogs(String(r?.logs ?? ''))
    } catch (e) {
      setLogs(`读取日志失败: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setLogsBusy(false)
    }
  }, [box.name, logTail])

  useEffect(() => {
    if (subTab === 'logs') void loadLogs()
  }, [subTab, loadLogs])

  // Single-VM Superagent skill picker
  const [pickSkill, setPickSkill] = useState('')

  const saveAllow = async () => {
    setSavingEgress(true)
    setMsg(null)
    try {
      await api('POST', `boxes/${encodeURIComponent(box.name)}/allow`, { allow: allowDraft })
      await onReload()
      setMsg({ kind: 'ok', text: '共享出站授权已保存并实时生效' })
    } catch (e) {
      setMsg({ kind: 'err', text: e instanceof Error ? e.message : String(e) })
    } finally {
      setSavingEgress(false)
    }
  }

  const saveOverride = async () => {
    setSavingEgress(true)
    setMsg(null)
    try {
      await api('PUT', `boxes/${encodeURIComponent(box.name)}/override`, {
        local: { domains: parseLocalDomains(localDomainsText), destinations: parseLocalDestinations(localDestText) },
        deny: splitList(denyText),
      })
      await onReload()
      setMsg({ kind: 'ok', text: '单机覆盖规则 (override) 已保存并实时生效' })
    } catch (e) {
      setMsg({ kind: 'err', text: e instanceof Error ? e.message : String(e) })
    } finally {
      setSavingEgress(false)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }} data-truebot-detail={box.name}>
      <div className="tb-head" style={{ minHeight: 36 }}>
        <div className="tb-inline">
          <Button variant="ghost" size="sm" onClick={onBack} data-truebot-back="">← VM 列表</Button>
          <StateDot state={dotState(box.state)} />
          <h2 className="tb-head-title tb-mono">{box.name}</h2>
          <Tag tone={box.state === 'running' ? 'success' : 'quiet'}>{box.state}</Tag>
          {box.protected && <Tag tone="outline">受保护 · 只读</Tag>}
          {vm?.restartNeeded && <Tag tone="warning">需重启加载</Tag>}
        </div>
        <div className="tb-head-actions">
          {box.protected ? (
            <Tag tone="quiet">受保护实例，仅查看</Tag>
          ) : (
            <span className="tb-btn-group">
              {box.state === 'running' ? (
                <button
                  type="button"
                  onClick={() => setConfirm({
                    title: '停止 VM',
                    text: `确定停止 VM ${box.name}？正在运行的任务会中断。`,
                    run: async () => { await api('POST', `boxes/${encodeURIComponent(box.name)}/stop`); await onReload() },
                  })}
                >
                  停止
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirm({
                    title: '启动 VM',
                    text: `确定启动 VM ${box.name}？`,
                    run: async () => { await api('POST', `boxes/${encodeURIComponent(box.name)}/start`); await onReload() },
                  })}
                >
                  启动
                </button>
              )}
              <span className="tb-tip-wrap">
                <button
                  type="button"
                  className="tb-btn-danger"
                  disabled={!!box.blocked}
                  aria-describedby={box.blocked ? 'tb-vm-delete-tip' : undefined}
                  data-truebot-remove=""
                  data-truebot-blocked={box.blocked ? 'true' : undefined}
                  onClick={() => setConfirm({
                    title: '删除 VM',
                    text: `确定永久删除 VM ${box.name}？其专属目录会归档保存，容器将被移除。`,
                    run: async () => {
                      if (vm) await superagent('POST', `vms/${encodeURIComponent(box.name)}/delete`)
                      else await api('POST', `boxes/${encodeURIComponent(box.name)}/delete`)
                      await onReload()
                      onBack()
                    },
                  })}
                >
                  删除
                </button>
                {box.blocked && <span id="tb-vm-delete-tip" className="tb-tip" role="tooltip">{box.blocked}</span>}
              </span>
            </span>
          )}
        </div>
      </div>

      {box.blocked && <p className="dt-hint">暂不可删除：{box.blocked}</p>}

      <FixedTabs
        label="VM 详情页签"
        tabGroup="detail"
        colWidth={116}
        value={activeTab}
        onChange={setSubTab}
        items={[
          { value: 'overview', label: '概览与设置', id: 'tb-sub-overview', panelId: 'tb-panel-overview' },
          { value: 'terminal', label: 'Terminal', id: 'tb-sub-terminal', panelId: 'tb-panel-terminal' },
          { value: 'network', label: '网络与端口', id: 'tb-sub-network', panelId: 'tb-panel-network' },
          { value: 'logs', label: '运行日志', id: 'tb-sub-logs', panelId: 'tb-panel-logs' },
          { value: 'netlogs', label: '网络日志', id: 'tb-sub-netlogs', panelId: 'tb-panel-netlogs' },
          ...(showDesktop ? [{ value: 'desktop' as const, label: '桌面', id: 'tb-sub-desktop', panelId: 'tb-panel-desktop' }] : []),
        ]}
      />

      {activeTab === 'overview' && (
        <>
          <div className="tb-card">
            <div className="tb-sec-head" style={{ minHeight: 20 }}>
              <h3 className="tb-sec-title">容器与资源规格</h3>
              {autostartErr && <span className="tb-autostart-err" role="alert">{autostartErr}</span>}
            </div>
            <div className="tb-kv-grid">
              <div className="tb-kv-item"><span className="tb-kv-label">镜像</span><span className="tb-kv-val tb-mono">{box.image || '—'}</span></div>
              <div className="tb-kv-item"><span className="tb-kv-label">容器 IP / 网络</span><span className="tb-kv-val tb-mono">{box.ip ?? '—'} ({box.network ?? 'allowlist'})</span></div>
              <div className="tb-kv-item"><span className="tb-kv-label">内存上限 / 实时用量</span><span className="tb-kv-val">{vm?.memory ? `${mib(vm.memory.usedBytes)} / ${mib(vm.memory.totalBytes)}` : box.memoryMB ? `${box.memoryMB} MiB` : '—'}</span></div>
              <div className="tb-kv-item"><span className="tb-kv-label">CPU / PIDs 上限</span><span className="tb-kv-val">{box.cpus ?? '—'} 核 / {box.pids ?? '—'} PIDs</span></div>
              <div className="tb-kv-item">
                <span className="tb-kv-label">随宿主自启</span>
                <span
                  className="tb-autostart-ctl"
                  title={box.protected ? '受保护容器禁止在面板修改' : '切换宿主机或 Docker 重启后是否自动拉起该容器'}
                >
                  <button
                    type="button"
                    role="switch"
                    aria-checked={effectiveAutostart}
                    aria-label="随宿主自启"
                    disabled={Boolean(box.protected) || savingAutostart}
                    title={box.protected ? '受保护容器禁止在面板修改' : '切换宿主机或 Docker 重启后是否自动拉起该容器'}
                    className="tb-autostart-switch"
                    data-truebot-autostart={effectiveAutostart ? 'on' : 'off'}
                    data-saving={savingAutostart ? 'true' : undefined}
                    onClick={() => { void toggleAutostart() }}
                  >
                    <span className="tb-autostart-track" aria-hidden="true"><span className="tb-autostart-thumb" /></span>
                    <span className="tb-autostart-state">{effectiveAutostart ? '开启 (是)' : '关闭 (否)'}</span>
                  </button>
                </span>
              </div>
              <div className="tb-kv-item"><span className="tb-kv-label">最近启动时间</span><span className="tb-kv-val tb-mono">{box.startedAt ?? '—'}</span></div>
              <RepoEnvBinding box={box} vm={vm} githubRepos={saPage?.githubRepos ?? []} onReload={onReload} onOpenRepo={onOpenRepo} />
              {vm && (
                <>
                  <div className="tb-kv-item"><span className="tb-kv-label">绑定仓库</span><span className="tb-kv-val">{vm.github ? `${vm.repository} · GitHub ${vm.github}` : vm.repository ?? '—'}</span></div>
                  <div className="tb-kv-item"><span className="tb-kv-label">DSH 运行版本</span><span className="tb-kv-val">{vm.runs?.dsh ? `DSH ${vm.runs.dsh}` : vm.version ?? '—'}{vm.runs?.superagent ? ` · superagent ${vm.runs.superagent}` : ''}</span></div>
                  <div className="tb-kv-item"><span className="tb-kv-label">Worker 并发槽位</span><span className="tb-kv-val">{vm.running} / {vm.maxWorkers}</span></div>
                </>
              )}
            </div>
            {(() => {
              const GATEWAY_SYSTEM_DSTS = new Set([
                '/etc/resolv.conf',
                '/etc/ssl/certs/ca-certificates.crt',
                '/usr/local/share/ca-certificates/sa-gateway.crt',
              ])
              const allMounts = box.mounts ?? []
              const hostMounts = allMounts.filter(m => !GATEWAY_SYSTEM_DSTS.has(m.dst))
              const gatewayMounts = allMounts.filter(m => GATEWAY_SYSTEM_DSTS.has(m.dst))
              return (
                <div style={{ marginTop: 4 }} data-truebot-mounts-section="">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
                    <span className="tb-kv-label">宿主机挂载与隔离模式</span>
                    {hostMounts.length === 0 ? (
                      <Tag tone="success" data-truebot-zero-host-mounts="">
                        真隔离自包含模式（0 宿主机业务目录与二进制挂载）
                      </Tag>
                    ) : (
                      <Tag tone="warning">宿主机绑定挂载 ({hostMounts.length})</Tag>
                    )}
                  </div>
                  {hostMounts.length > 0 && (
                    <div className="tb-table-wrap" style={{ marginBottom: gatewayMounts.length > 0 ? 8 : 0 }}>
                      <table className="tb-table">
                        <thead><tr><th>宿主机源路径</th><th>容器内目标路径</th><th className="tb-actions-cell">权限</th></tr></thead>
                        <tbody>
                          {hostMounts.map((m, idx) => (
                            <tr key={idx}>
                              <td className="tb-mono">{m.src}</td>
                              <td className="tb-mono">{m.dst}</td>
                              <td className="tb-actions-cell"><Tag tone="quiet">{m.readonly ? '只读 (ro)' : '读写 (rw)'}</Tag></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {gatewayMounts.length > 0 && (
                    <details className="tb-cmd-details" data-truebot-gateway-mounts="">
                      <summary className="tb-cmd-summary">
                        <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }}>
                          网关透明网络 / CA 注入 ({gatewayMounts.length} 项只读系统文件)
                        </span>
                        <Tag tone="info">网关透明网络 / CA 注入</Tag>
                      </summary>
                      <div className="tb-table-wrap" style={{ borderTop: '0.5px solid var(--dsw-alias-border-l3)' }}>
                        <table className="tb-table">
                          <thead><tr><th>容器内系统路径</th><th>用途说明</th><th className="tb-actions-cell">权限</th></tr></thead>
                          <tbody>
                            {gatewayMounts.map((m, idx) => (
                              <tr key={idx}>
                                <td className="tb-mono">{m.dst}</td>
                                <td className="tb-cell-wrap">
                                  {m.dst === '/etc/resolv.conf'
                                    ? '沙盒白名单 DNS 解析转发'
                                    : '网关 HTTPS 透明代注入根证书信任链（容器内零明文密钥）'}
                                </td>
                                <td className="tb-actions-cell"><Tag tone="quiet">{m.readonly ? '只读 (ro)' : '读写 (rw)'}</Tag></td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </details>
                  )}
                </div>
              )
            })()}
          </div>

          {vm && saPage && !box.protected && (() => {
            const vmSkills = vm.skills ?? []
            const catSkills = (saPage.skills ?? []).filter(s => !vmSkills.includes(s))
            const catVersions = saPage.versions ?? []
            return (
              <div className="tb-card">
                <h3 className="tb-sec-title">Superagent Worker 运行时设置（Skills / 版本升级）</h3>

                <div className="tb-field">
                  <span>已安装 Skills</span>
                  {vmSkills.length ? (
                    <div className="tb-chips">
                      {vmSkills.map(sk => (
                        <span key={sk} className="tb-check-item">
                          <span className="tb-mono">{sk}</span>
                          <Button variant="ghost" size="sm" onClick={() => {
                            void superagent('POST', `vms/${encodeURIComponent(vm.id)}/skills/delete`, { name: sk }).then(onReload)
                          }}>移除</Button>
                        </span>
                      ))}
                    </div>
                  ) : <span className="dt-hint">暂无额外 Skill</span>}
                  {catSkills.length > 0 && (
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 }}>
                      <Select style={{ width: 260 }} value={pickSkill || catSkills[0]} onChange={e => setPickSkill(e.target.value)}>
                        {catSkills.map(s => <option key={s} value={s}>{s}</option>)}
                      </Select>
                      <Button variant="outline" size="sm" onClick={() => {
                        const name = pickSkill || catSkills[0]!
                        void superagent('POST', `vms/${encodeURIComponent(vm.id)}/skills/install`, { name }).then(onReload)
                      }}>安装 Skill</Button>
                    </div>
                  )}
                </div>

                {(catVersions.length > 0 || vm.github) && (
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', paddingTop: 4 }}>
                    {catVersions.map(ver => (
                      <Button key={ver} variant="outline" size="sm" onClick={() => setConfirm({
                        title: '升级 DSH 版本',
                        text: `将 ${vm.id} 升级到 DSH ${ver}？`,
                        run: async () => { await superagent('POST', `vms/${encodeURIComponent(vm.id)}/update`, { version: ver }); await onReload() },
                      })}>升级至 {ver}</Button>
                    ))}
                    {vm.github && (
                      <Button variant="outline" size="sm" onClick={() => setConfirm({
                        title: '同步 GitHub 仓库',
                        text: `从 GitHub (${vm.github}) 同步最新提交到 ${vm.id}？`,
                        run: async () => { await superagent('POST', `vms/${encodeURIComponent(vm.id)}/sync`); await onReload() },
                      })}>同步 GitHub</Button>
                    )}
                  </div>
                )}
              </div>
            )
          })()}
        </>
      )}

      {activeTab === 'terminal' && <TerminalPanel box={box} />}

      {activeTab === 'desktop' && <VncDesktopView key={box.name} box={box.name} port={vncPortOf(boxPorts)} />}

      {activeTab === 'network' && (
        <>
        <WebPreviewCard
          box={box}
          ports={boxPorts}
          portsBusy={portsBusy}
          portsError={portsError}
          previewsData={previewsData}
          onRefreshPorts={() => { void loadBoxPorts() }}
          onPreviewsChanged={onPreviewsChanged}
          onOpenDesktop={openDesktop}
        />
        <div className="tb-detail-net-grid" data-truebot-vm-network="">
          <div className="tb-col-stack">
            <div className="tb-card">
              <div className="tb-sec-head">
                <h3 className="tb-sec-title">
                  <span>出站规则与规则组授权 (allow)</span>
                  <span className="tb-count">{box.allow.length}</span>
                </h3>
                {!box.protected && box.network !== 'none' && (
                  <Button variant="primary" size="sm" disabled={savingEgress} onClick={() => { void saveAllow() }}>
                    {savingEgress ? '保存中…' : '保存授权'}
                  </Button>
                )}
              </div>
              {msg && <p className={msg.kind === 'err' ? 'tb-err' : 'tb-ok'} role="status">{msg.text}</p>}
              <div className="tb-chips">
                <span className="tb-kv-label">当前生效：</span>
                {box.allow.length ? box.allow.map(r => <Tag key={r} tone="quiet">{r}</Tag>) : <span className="dt-hint">无出网权限</span>}
              </div>
              <div className="tb-check-grid">
                {grantChoices.map(g => (
                  <label key={g} className="tb-check-item">
                    <input
                      type="checkbox"
                      disabled={!!box.protected || box.network === 'none'}
                      checked={allowDraft.includes(g)}
                      onChange={e => setAllowDraft(prev => e.target.checked ? [...prev, g] : prev.filter(x => x !== g))}
                    />
                    <span className="tb-mono">{g}</span>
                  </label>
                ))}
              </div>
            </div>

            <div className="tb-card">
              <div className="tb-sec-head">
                <h3 className="tb-sec-title">单机覆盖与屏蔽规则 (override)</h3>
                {!box.protected && box.network !== 'none' && (
                  <Button variant="outline" size="sm" disabled={savingEgress} onClick={() => { void saveOverride() }}>
                    {savingEgress ? '保存中…' : '保存单机覆盖'}
                  </Button>
                )}
              </div>
              <div className="tb-form">
                <label className="tb-field">
                  <span>屏蔽的全局规则名（逗号分隔，例如 github-push）</span>
                  <Input disabled={!!box.protected || box.network === 'none'} value={denyText} onChange={e => setDenyText(e.target.value)} placeholder="留空表示不屏蔽" />
                </label>
                <label className="tb-field">
                  <span>单机专属域名白名单（每行一条，格式 host1,host2:443）</span>
                  <textarea
                    className="dt-textarea tb-mono"
                    style={{ minHeight: 68 }}
                    disabled={!!box.protected || box.network === 'none'}
                    value={localDomainsText}
                    onChange={e => setLocalDomainsText(e.target.value)}
                    placeholder="example.com:443"
                  />
                </label>
                <label className="tb-field">
                  <span>单机专属直连 IP:端口（每行一条，格式 192.0.2.10:8080）</span>
                  <textarea
                    className="dt-textarea tb-mono"
                    style={{ minHeight: 68 }}
                    disabled={!!box.protected || box.network === 'none'}
                    value={localDestText}
                    onChange={e => setLocalDestText(e.target.value)}
                    placeholder="192.0.2.10:8080"
                  />
                </label>
              </div>
            </div>
          </div>

          <div className="tb-col-stack">
            <div className="tb-card">
              <div className="tb-sec-head">
                <h3 className="tb-sec-title">
                  <span>已映射宿主机端口</span>
                  <span className="tb-count">{box.ports.length}</span>
                </h3>
                <Tag tone="quiet">{box.network ?? 'allowlist'}</Tag>
              </div>
              {box.ports.length === 0 ? (
                <EmptyState
                  title="暂未映射宿主机端口"
                  description="当容器内服务认领导出端口后，映射关系会自动显示在此处。"
                />
              ) : (
                <div className="tb-table-wrap">
                  <table className="tb-table">
                    <thead><tr><th>容器 IP</th><th className="tb-num">容器端口</th><th className="tb-actions-cell">宿主机监听地址</th></tr></thead>
                    <tbody>
                      {box.ports.map((p, i) => (
                        <tr key={i}>
                          <td className="tb-mono">{box.ip ?? '—'}</td>
                          <td className="tb-mono tb-num">{p.container}</td>
                          <td className="tb-mono tb-num tb-actions-cell">127.0.0.1:{p.host}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="tb-card">
              <h3 className="tb-sec-title">网络隔离概况</h3>
              <div className="tb-kv-grid">
                <div className="tb-kv-item"><span className="tb-kv-label">容器沙盒 IP</span><span className="tb-kv-val tb-mono">{box.ip ?? '—'}</span></div>
                <div className="tb-kv-item"><span className="tb-kv-label">网络策略模式</span><span className="tb-kv-val tb-mono">{box.network ?? 'allowlist'}</span></div>
                <div className="tb-kv-item"><span className="tb-kv-label">生效白名单项</span><span className="tb-kv-val">{box.allow.length} 项</span></div>
                <div className="tb-kv-item"><span className="tb-kv-label">宿主机转发端口</span><span className="tb-kv-val">{box.ports.length} 个</span></div>
              </div>
            </div>
          </div>
        </div>
        </>
      )}

      {activeTab === 'logs' && (
        <div className="tb-card">
          <div className="tb-sec-head">
            <h3 className="tb-sec-title">容器输出日志</h3>
            <div className="tb-head-actions">
              <Select style={{ width: 136 }} value={logTail} onChange={e => { setLogTail(e.target.value); void loadLogs(e.target.value) }}>
                <option value="100">最近 100 行</option>
                <option value="300">最近 300 行</option>
                <option value="1000">最近 1000 行</option>
              </Select>
              <Button variant="outline" size="sm" disabled={logsBusy} onClick={() => { void loadLogs() }}>刷新日志</Button>
            </div>
          </div>
          <pre className="tb-log-pre">{logsBusy && !logs ? '加载中…' : logs || '（暂无容器输出日志）'}</pre>
        </div>
      )}

      {activeTab === 'netlogs' && <NetworkTrafficPanel key={box.name} box={box.name} limit={200} />}

      {confirm && <ConfirmModal title={confirm.title} text={confirm.text} onClose={() => setConfirm(null)} onConfirm={confirm.run} />}
    </div>
  )
}

function RuleModal({
  kind,
  editName,
  initial,
  policy,
  secrets,
  onClose,
  onSaved,
}: {
  kind: RuleKind
  editName?: string
  initial?: RuleItem
  policy: Policy | undefined
  secrets: SecretItem[]
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const locked = Boolean(editName)
  const [name, setName] = useState(editName ?? '')
  // Group fields
  const [groupRules, setGroupRules] = useState<string[]>(() => initial?.rules ?? [])
  const [description, setDescription] = useState<string>(() => initial?.description ?? '')
  // Domain fields
  const [hosts, setHosts] = useState<string>(() => (initial?.hosts ?? []).join(', '))
  const [ports, setPorts] = useState<string>(() => (initial?.ports ?? [443]).join(', '))
  const [udp, setUdp] = useState<boolean>(() => Boolean(initial?.udp))
  const [useInject, setUseInject] = useState<boolean>(() => Boolean(initial?.inject))
  const [injHeader, setInjHeader] = useState<string>(() => initial?.inject?.header ?? 'Authorization')
  const [injPrefix, setInjPrefix] = useState<string>(() => initial?.inject?.prefix ?? 'Bearer ')
  const [injSecret, setInjSecret] = useState<string>(() => initial?.inject?.secret ?? secrets[0]?.name ?? '')
  // Route fields
  const [upstream, setUpstream] = useState<string>(() => initial?.upstream ?? '')
  const [rtHeader, setRtHeader] = useState<string>(() => initial?.header ?? 'authorization')
  const [rtPrefix, setRtPrefix] = useState<string>(() => initial?.prefix ?? 'Bearer ')
  const [rtSecret, setRtSecret] = useState<string>(() => initial?.secret ?? secrets[0]?.name ?? '')
  // Destination fields
  const [ip, setIp] = useState<string>(() => initial?.ip ?? '')
  const [port, setPort] = useState<string>(() => String(initial?.port ?? 443))

  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const leafRuleChoices = useMemo(() => {
    const out: string[] = []
    for (const k of Object.keys(policy?.routes ?? {})) out.push(k)
    for (const k of Object.keys(policy?.domains ?? {})) out.push(k)
    for (const k of Object.keys(policy?.destinations ?? {})) out.push(k)
    return out
  }, [policy])

  const kindLabel = kind === 'groups' ? '规则组' : kind === 'domains' ? '域名白名单' : kind === 'routes' ? '网关路由' : '直连目的地'

  const save = async () => {
    setErr('')
    const rname = name.trim()
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(rname)) {
      setErr('名称须由小写字母、数字或连字符组成（1–31 位）')
      return
    }
    let payload: Record<string, unknown>
    if (kind === 'groups') {
      if (!groupRules.length) { setErr('请至少勾选一条子规则'); return }
      payload = { rules: groupRules, ...(description.trim() ? { description: description.trim() } : {}) }
    } else if (kind === 'domains') {
      const hostList = splitList(hosts)
      const portList = ports.split(',').map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0 && n <= 65535)
      if (!hostList.length) { setErr('请填写至少一个域名'); return }
      payload = {
        hosts: hostList,
        ...(portList.length ? { ports: portList } : {}),
        ...(udp ? { udp: true } : {}),
        ...(useInject ? { inject: { header: injHeader.trim(), ...(injPrefix ? { prefix: injPrefix } : {}), secret: injSecret.trim() } } : {}),
      }
    } else if (kind === 'routes') {
      if (!upstream.trim() || !rtHeader.trim() || !rtSecret.trim()) {
        setErr('请完整填写上游地址、注入请求头与绑定密钥')
        return
      }
      payload = {
        upstream: upstream.trim(),
        header: rtHeader.trim(),
        ...(rtPrefix ? { prefix: rtPrefix } : {}),
        secret: rtSecret.trim(),
      }
    } else {
      const p = Number(port)
      if (!ip.trim() || !Number.isInteger(p) || p < 1 || p > 65535) {
        setErr('请填写合法的 IPv4 地址与端口（1–65535）')
        return
      }
      payload = { ip: ip.trim(), port: p }
    }

    setBusy(true)
    try {
      await api('PUT', `rules/${kind}/${encodeURIComponent(rname)}`, payload)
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
      title={`${locked ? '编辑' : '新建'}${kindLabel}`}
      closeLabel="关闭"
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={busy} onClick={() => { void save() }} data-truebot-rule-save="">{busy ? '保存中…' : '保存'}</Button>
        </>
      }
    >
      <div className="tb-form">
        <label className="tb-field">
          <span>规则名称{locked ? '（修改时锁定）' : ''}</span>
          <Input value={name} disabled={locked} readOnly={locked} onChange={e => setName(e.target.value)} placeholder="小写字母、数字或 -" data-truebot-rule-name="" />
        </label>

        {kind === 'groups' && (
          <>
            <label className="tb-field">
              <span>备注说明（可空）</span>
              <Input value={description} onChange={e => setDescription(e.target.value)} placeholder="用途简述" />
            </label>
            <div className="tb-field">
              <span>包含的子规则（路由 / 域名 / 目的地）</span>
              <div className="tb-check-grid">
                {leafRuleChoices.map(r => (
                  <label key={r} className="tb-check-item">
                    <input
                      type="checkbox"
                      checked={groupRules.includes(r)}
                      onChange={e => setGroupRules(prev => e.target.checked ? [...prev, r] : prev.filter(x => x !== r))}
                    />
                    <span className="tb-mono">{r}</span>
                  </label>
                ))}
              </div>
            </div>
          </>
        )}

        {kind === 'domains' && (
          <>
            <label className="tb-field">
              <span>允许域名（逗号分隔，支持 *.example.com）</span>
              <Input value={hosts} onChange={e => setHosts(e.target.value)} placeholder="api.github.com, *.githubusercontent.com" data-truebot-domain-hosts="" />
            </label>
            <label className="tb-field">
              <span>允许端口（逗号分隔）</span>
              <Input value={ports} onChange={e => setPorts(e.target.value)} placeholder="443" />
            </label>
            <label className="tb-check-item">
              <input type="checkbox" checked={udp} onChange={e => setUdp(e.target.checked)} />
              <span>允许 UDP</span>
            </label>
            <label className="tb-check-item">
              <input type="checkbox" checked={useInject} onChange={e => setUseInject(e.target.checked)} />
              <span>由网关代注入请求头密钥（TLS 拦截注入）</span>
            </label>
            {useInject && (
              <>
                <label className="tb-field"><span>Header 名称</span><Input value={injHeader} onChange={e => setInjHeader(e.target.value)} /></label>
                <label className="tb-field"><span>值前缀（如 Bearer ）</span><Input value={injPrefix} onChange={e => setInjPrefix(e.target.value)} /></label>
                <label className="tb-field">
                  <span>绑定密钥</span>
                  <Select value={injSecret} onChange={e => setInjSecret(e.target.value)}>
                    {secrets.map(s => <option key={s.name} value={s.name}>{s.name}</option>)}
                  </Select>
                </label>
              </>
            )}
          </>
        )}

        {kind === 'routes' && (
          <>
            <label className="tb-field">
              <span>上游地址 (Upstream URL)</span>
              <Input value={upstream} onChange={e => setUpstream(e.target.value)} placeholder="http://192.0.2.10:3425" data-truebot-route-upstream="" />
            </label>
            <label className="tb-field">
              <span>注入请求头 (Header)</span>
              <Input value={rtHeader} onChange={e => setRtHeader(e.target.value)} placeholder="Authorization" />
            </label>
            <label className="tb-field">
              <span>值前缀 (Prefix，可空)</span>
              <Input value={rtPrefix} onChange={e => setRtPrefix(e.target.value)} placeholder="Bearer " />
            </label>
            <label className="tb-field">
              <span>绑定密钥（在「密钥」页签管理）</span>
              {secrets.length > 0 ? (
                <Select value={rtSecret} onChange={e => setRtSecret(e.target.value)} data-truebot-route-secret="">
                  {secrets.map(s => <option key={s.name} value={s.name}>{s.name}</option>)}
                </Select>
              ) : (
                <Input value={rtSecret} onChange={e => setRtSecret(e.target.value)} placeholder="密钥名" />
              )}
            </label>
          </>
        )}

        {kind === 'destinations' && (
          <>
            <label className="tb-field">
              <span>目标 IPv4 地址</span>
              <Input value={ip} onChange={e => setIp(e.target.value)} placeholder="192.0.2.10" data-truebot-dest-ip="" />
            </label>
            <label className="tb-field">
              <span>目标端口</span>
              <Input value={port} onChange={e => setPort(e.target.value)} placeholder="443" data-truebot-dest-port="" />
            </label>
          </>
        )}

        {err && <p className="tb-err" role="alert">{err}</p>}
      </div>
    </Modal>
  )
}

interface RuleSpec {
  kind: RuleKind
  title: string
  noun: string
  emptyTitle: string
  emptyDesc: string
  head: string[]
  cells: (name: string, item: RuleItem) => ReactNode[]
}

const RULE_SPECS: readonly RuleSpec[] = [
  {
    kind: 'groups', title: '规则组 (Groups)', noun: '规则组', emptyTitle: '暂无规则组',
    emptyDesc: '将多条域名白名单、路由或直连点打包为一个规则组，便于批量授权给多台 VM。',
    head: ['名称', '包含子规则', '说明'],
    cells: (name, g) => [
      <td className="tb-mono tb-nowrap">{name}</td>,
      <td><div className="tb-chips">{(g.rules ?? []).map(r => <Tag key={r} tone="quiet">{r}</Tag>)}</div></td>,
      <td className="tb-cell-wrap">{g.description || '—'}</td>,
    ],
  },
  {
    kind: 'domains', title: '域名白名单 (Domains)', noun: '域名规则', emptyTitle: '暂无域名白名单规则',
    emptyDesc: '配置允许沙盒容器访问的外部域名，并支持由网关自动注入 API 密钥请求头。',
    head: ['名称', '域名列表', '端口 / 注入'],
    cells: (name, d) => [
      <td className="tb-mono tb-nowrap">{name}</td>,
      <td className="tb-mono tb-cell-wrap">{(d.hosts ?? []).join(', ')}</td>,
      <td className="tb-mono">
        <div className="tb-nowrap">{(d.ports ?? [443]).join(', ')}{d.udp ? ' (UDP)' : ''}</div>
        {d.inject && <div className="tb-sub-meta tb-mono tb-nowrap">inject {d.inject.secret}</div>}
      </td>,
    ],
  },
  {
    kind: 'routes', title: '网关路由 (Gateway Routes)', noun: '网关路由', emptyTitle: '暂无网关路由',
    emptyDesc: '将模型或内部 API 请求转发至指定上游，由网关代注入 Bearer 凭据。',
    head: ['路由名', '上游地址', '注入凭证'],
    cells: (name, r) => [
      <td className="tb-mono"><div className="tb-nowrap">{name}</div>{r.builtin && <Tag tone="quiet">{r.overridden ? '已覆盖' : '内置'}</Tag>}</td>,
      <td className="tb-mono tb-cell-wrap">{r.upstream}</td>,
      <td className="tb-mono">
        <div className="tb-nowrap">{r.secret}</div>
        <div className="tb-sub-meta tb-mono tb-nowrap">{r.header}{r.prefix ? ` (${r.prefix.trim()})` : ''}</div>
      </td>,
    ],
  },
  {
    kind: 'destinations', title: '直连目的地 (Destinations)', noun: '直连目的地', emptyTitle: '暂无直连目的地规则',
    emptyDesc: '允许容器直接连接指定的内网或固定 IPv4 地址与端口（例如私有 Git 或测试数据库）。',
    head: ['名称', '目标 IP : 端口'],
    cells: (name, d) => [
      <td className="tb-mono tb-nowrap">{name}</td>,
      <td className="tb-mono tb-num">{d.ip}:{d.port}</td>,
    ],
  },
]

function RuleCard({ spec, entries, onNew, renderActions }: {
  spec: RuleSpec
  entries: [string, RuleItem][]
  onNew: () => void
  renderActions: (name: string, item: RuleItem) => ReactNode
}) {
  const newLabel = `＋ 新建${spec.noun}`
  return (
    <div className="tb-card tb-card-flush">
      <div className="tb-card-bar">
        <h3 className="tb-sec-title"><span>{spec.title}</span><span className="tb-count">{entries.length}</span></h3>
        <Button variant="outline" size="sm" onClick={onNew} data-truebot-new-rule={spec.kind}>{newLabel}</Button>
      </div>
      {entries.length === 0 ? (
        <EmptyState title={spec.emptyTitle} description={spec.emptyDesc} action={<Button variant="outline" size="sm" onClick={onNew}>{newLabel}</Button>} />
      ) : (
        <div className="tb-table-wrap">
          <table className="tb-table">
            <thead><tr>{spec.head.map(h => <th key={h}>{h}</th>)}<th className="tb-actions-cell">操作</th></tr></thead>
            <tbody>
              {entries.map(([name, item]) => (
                <tr key={name} data-rule-row={`${spec.kind}:${name}`}>
                  {spec.cells(name, item).map((cell, i) => <Fragment key={i}>{cell}</Fragment>)}
                  <td className="tb-actions-cell">{renderActions(name, item)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function RulesTab({ policy, secrets, onReload }: { policy: Policy | undefined; secrets: SecretItem[]; onReload: () => Promise<void> }) {
  const [modal, setModal] = useState<{ kind: RuleKind; editName?: string; initial?: RuleItem } | null>(null)
  const [delTarget, setDelTarget] = useState<{ kind: RuleKind; name: string; restore?: boolean } | null>(null)

  const renderActions = (kind: RuleKind, name: string, item: RuleItem) => {
    const isBuiltin = Boolean(item.builtin)
    const isOverridden = Boolean(item.overridden)
    if (isBuiltin && kind !== 'routes') {
      return <Tag tone="quiet">内置</Tag>
    }
    const canDelete = !isBuiltin || isOverridden
    return (
      <span className="tb-btn-group">
        <button type="button" onClick={() => setModal({ kind, editName: name, initial: item })}>编辑</button>
        <button
          type="button"
          className="tb-btn-danger"
          disabled={!canDelete}
          title={!canDelete ? '内置路由默认生效，编辑覆盖后可还原' : undefined}
          onClick={() => setDelTarget({ kind, name, restore: isBuiltin && isOverridden })}
        >
          {isBuiltin && isOverridden ? '还原' : '删除'}
        </button>
      </span>
    )
  }

  return (
    <div className="tb-grid-2x2" data-truebot-rules="">
      {RULE_SPECS.map(spec => (
        <RuleCard
          key={spec.kind}
          spec={spec}
          entries={Object.entries(policy?.[spec.kind] ?? {})}
          onNew={() => setModal({ kind: spec.kind })}
          renderActions={(name, item) => renderActions(spec.kind, name, item)}
        />
      ))}

      {modal && (
        <RuleModal
          kind={modal.kind}
          editName={modal.editName}
          initial={modal.initial}
          policy={policy}
          secrets={secrets}
          onClose={() => setModal(null)}
          onSaved={onReload}
        />
      )}

      {delTarget && (
        <ConfirmModal
          title={delTarget.restore ? '还原内置路由' : '删除规则'}
          text={delTarget.restore ? `确定移除覆盖并还原内置路由 ${delTarget.name}？` : `确定删除规则 ${delTarget.name}？`}
          onClose={() => setDelTarget(null)}
          onConfirm={async () => {
            await api('DELETE', `rules/${delTarget.kind}/${encodeURIComponent(delTarget.name)}`)
            await onReload()
          }}
        />
      )}
    </div>
  )
}

function SecretsTab({ secrets, onReload }: { secrets: SecretItem[]; onReload: () => Promise<void> }) {
  const [modal, setModal] = useState<{ editName?: string } | null>(null)
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [reveal, setReveal] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [delName, setDelName] = useState<string | null>(null)

  const openModal = (editName?: string) => {
    setName(editName ?? '')
    setValue('')
    setReveal(false)
    setErr('')
    setModal({ editName })
  }

  const save = async () => {
    setErr('')
    const sname = name.trim()
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(sname)) {
      setErr('密钥名称须由小写字母、数字或连字符组成（1–41 位）')
      return
    }
    if (!value || /[\r\n]/.test(value)) {
      setErr('请输入单行非空密钥值')
      return
    }
    setBusy(true)
    try {
      await api('PUT', `secrets/${encodeURIComponent(sname)}`, { value })
      await onReload()
      setModal(null)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="tb-card tb-card-flush" data-truebot-secrets="">
      <div className="tb-card-bar">
        <div>
          <h3 className="tb-sec-title"><span>网关代注入密钥（只写不回显）</span><span className="tb-count">{secrets.length}</span></h3>
          <p className="tb-head-sub" style={{ marginTop: 2 }}>密钥仅保存在宿主机网关侧，容器内进程永远无法读取明文，仅在出站请求经过网关时自动注入。</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => openModal()} data-truebot-new-secret="">＋ 新建密钥</Button>
      </div>

      {secrets.length === 0 ? (
        <EmptyState
          title="暂无托管密钥"
          description="添加只写密钥后，可在「网络规则」页将其绑定到网关路由或域名白名单。"
          action={<Button variant="outline" size="sm" onClick={() => openModal()}>＋ 新建密钥</Button>}
        />
      ) : (
        <div className="tb-table-wrap">
          <table className="tb-table">
            <thead><tr><th>密钥名称</th><th className="tb-num">字符长度</th><th>绑定路由 / 域名</th><th className="tb-num">更新时间</th><th className="tb-actions-cell">操作</th></tr></thead>
            <tbody>
              {secrets.map(s => {
                const refs = [...(s.routes ?? []).map(r => `route:${r}`), ...(s.domains ?? []).map(d => `domain:${d}`)]
                return (
                  <tr key={s.name} data-secret-row={s.name}>
                    <td className="tb-mono">{s.name}</td>
                    <td className="tb-mono tb-num">{s.length} chars</td>
                    <td>{refs.length ? <div className="tb-chips">{refs.map(r => <Tag key={r} tone="quiet">{r}</Tag>)}</div> : <span className="dt-hint">未绑定</span>}</td>
                    <td className="tb-mono tb-num">{fmtTime(s.updatedAt)}</td>
                    <td className="tb-actions-cell">
                      <span className="tb-btn-group">
                        <button type="button" onClick={() => openModal(s.name)}>更新</button>
                        <button
                          type="button"
                          className="tb-btn-danger"
                          disabled={refs.length > 0}
                          title={refs.length > 0 ? `正被 ${refs.join(', ')} 引用，请先解绑` : undefined}
                          onClick={() => setDelName(s.name)}
                        >
                          删除
                        </button>
                      </span>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {modal && (
        <Modal
          open
          className="tb-modal"
          onClose={busy ? () => {} : () => setModal(null)}
          title={modal.editName ? `更新密钥值 · ${modal.editName}` : '新建密钥'}
          closeLabel="关闭"
          footer={
            <>
              <Button variant="ghost" disabled={busy} onClick={() => setModal(null)}>取消</Button>
              <Button variant="primary" disabled={busy} onClick={() => { void save() }} data-truebot-secret-save="">{busy ? '保存中…' : '保存密钥'}</Button>
            </>
          }
        >
          <div className="tb-form">
            <label className="tb-field">
              <span>密钥名称{modal.editName ? '（锁定）' : ''}</span>
              <Input
                value={name}
                disabled={Boolean(modal.editName)}
                readOnly={Boolean(modal.editName)}
                onChange={e => setName(e.target.value)}
                placeholder="例如 openai-key"
                data-truebot-secret-name=""
              />
            </label>
            <label className="tb-field">
              <span>新密钥值（保存后不可回显）</span>
              <div style={{ display: 'flex', gap: 6 }}>
                <Input
                  style={{ flex: 1 }}
                  type={reveal ? 'text' : 'password'}
                  value={value}
                  onChange={e => setValue(e.target.value)}
                  placeholder="粘贴 API Key 或 Token…"
                  data-truebot-secret-value=""
                />
                <Button variant="ghost" size="sm" onClick={() => setReveal(v => !v)}>{reveal ? '隐藏' : '显示'}</Button>
              </div>
            </label>
            {err && <p className="tb-err" role="alert">{err}</p>}
          </div>
        </Modal>
      )}

      {delName && (
        <ConfirmModal
          title="删除密钥"
          text={`确定永久删除密钥 ${delName}？`}
          onClose={() => setDelName(null)}
          onConfirm={async () => {
            await api('DELETE', `secrets/${encodeURIComponent(delName)}`)
            await onReload()
          }}
        />
      )}
    </div>
  )
}

export interface EgressFilters { box: string; action: 'all' | EgressAction; kind: 'all' | EgressKind; q: string; from: string; to: string }
export const EGRESS_NO_FILTER: EgressFilters = { box: '', action: 'all', kind: 'all', q: '', from: '', to: '' }
const EGRESS_KIND_TAG: Record<EgressKind | 'mixed', { label: string; tone: TagTone }> = {
  route: { label: '模型路由', tone: 'info' },
  inject: { label: '密钥注入', tone: 'neutral' },
  domain: { label: '公网访问', tone: 'outline' },
  mixed: { label: '混合', tone: 'outline' },
}
const TRAFFIC_TARGET_ROWS = 50

export type EgressWindowKey = '24h' | '6h' | '1h' | '15m' | 'all'
const EGRESS_WINDOWS: Record<EgressWindowKey, { label: string; ms: number | null; slices: number }> = {
  '24h': { label: '近 24 小时', ms: 86_400_000, slices: 6 },
  '6h': { label: '近 6 小时', ms: 21_600_000, slices: 6 },
  '1h': { label: '近 1 小时', ms: 3_600_000, slices: 6 },
  '15m': { label: '近 15 分钟', ms: 900_000, slices: 5 },
  all: { label: '全部', ms: null, slices: 6 },
}
/** Time window the slice strip divides; `from` is '' for「全部」(the strip then starts at the oldest event). */
export interface EgressWindow { from: string; to: string; slices: number }

export function egressWindow(key: EgressWindowKey, anchor: number): EgressWindow {
  const { ms, slices } = EGRESS_WINDOWS[key]
  return { from: ms === null ? '' : new Date(anchor - ms).toISOString(), to: new Date(anchor).toISOString(), slices }
}

/** `GET egress` path for the filters; `all` / empty filters are left to the server default. `from` / `to` are half-open `[from, to)`. */
export function egressPath(filters: EgressFilters, limit: number, extra: { target?: string; window?: EgressWindow } = {}): string {
  const params = new URLSearchParams()
  if (filters.box) params.set('box', filters.box)
  if (filters.action !== 'all') params.set('action', filters.action)
  if (filters.kind !== 'all') params.set('kind', filters.kind)
  const q = filters.q.trim()
  if (q) params.set('q', q)
  if (extra.target !== undefined) params.set('target', extra.target)
  if (filters.from) params.set('from', filters.from)
  if (filters.to) params.set('to', filters.to)
  if (extra.window) {
    if (extra.window.from) {
      params.set('windowFrom', extra.window.from)
      params.set('windowTo', extra.window.to)
    }
    params.set('slices', String(extra.window.slices))
  }
  params.set('limit', String(limit))
  return `egress?${params.toString()}`
}

/** Normalizes target keys the same way `sa-control` groups `summary.byTarget` (strips `?query` on route/inject). */
function egressTargetKey(e: Pick<EgressEvent, 'kind' | 'target'>): string {
  return e.kind === 'domain' ? e.target : e.target.split('?', 1)[0]!
}

function newestFirst(a: string, b: string): number {
  const ta = Date.parse(a), tb = Date.parse(b)
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta
  return b.replace(/Z$/, '').localeCompare(a.replace(/Z$/, ''))
}

/** Old gateways only report refusals (`denies` / `records`); read them as deny events. */
function legacyEgressEvents(data: EgressData | undefined): EgressEvent[] {
  return (data?.denies ?? data?.records ?? []).map(d => {
    const target = d.target ?? d.path ?? d.dest ?? ''
    const host = (target.includes('://') ? target.slice(target.indexOf('://') + 3) : target).split('/')[0] ?? ''
    return {
      at: d.at ?? '', box: d.box ?? null, ip: d.source ?? '', kind: 'domain', action: 'deny', method: d.method ?? null,
      target, host, rule: null, status: d.status ?? null, ms: null, reason: d.reason ?? null,
    }
  })
}

function egressMatches(e: EgressEvent, filters: EgressFilters): boolean {
  if (filters.box && e.box !== filters.box) return false
  if (filters.action !== 'all' && e.action !== filters.action) return false
  if (filters.kind !== 'all' && e.kind !== filters.kind) return false
  const t = Date.parse(e.at)
  if (filters.from && !(t >= Date.parse(filters.from))) return false
  if (filters.to && !(t < Date.parse(filters.to))) return false
  const q = filters.q.trim().toLowerCase()
  return !q || [e.target, e.host, e.rule, e.method, e.reason, e.box].some(v => v?.toLowerCase().includes(q))
}

function summarizeEgress(events: readonly EgressEvent[]): EgressSummary {
  const byTarget = new Map<string, EgressTargetSummary>()
  let allowed = 0
  for (const e of events) {
    const target = egressTargetKey(e)
    let s = byTarget.get(target)
    if (!s) {
      s = { target, host: e.host, kind: e.kind, count: 0, allowed: 0, denied: 0, boxes: [], lastStatus: e.status, lastAt: e.at }
      byTarget.set(target, s)
    }
    s.count++
    if (e.action === 'allow') { s.allowed++; allowed++ } else s.denied++
    if (e.box && !s.boxes.includes(e.box)) s.boxes.push(e.box)
    if (newestFirst(e.at, s.lastAt) < 0) { s.lastAt = e.at; s.lastStatus = e.status }
  }
  return { total: events.length, allowed, denied: events.length - allowed, uniqueTargets: byTarget.size, byTarget: [...byTarget.values()] }
}

export interface EgressView { summary: EgressSummary; targets: EgressTargetSummary[]; events: EgressEvent[]; legacy: boolean }

/**
 * What the traffic panel shows: the server's `summary` when it matches the active query (`useServerSummary`), else one counted from the events.
 * Events are filtered here too, so a gateway that ignores the query params (or only reports legacy denies) still shows the right rows.
 * `target` narrows only the events (the drawer's per-target log).
 */
export function egressView(data: EgressData | undefined, filters: EgressFilters, target: string | null, useServerSummary = true): EgressView {
  const native = data?.events ?? []
  const legacy = !Array.isArray(data?.events) && !data?.summary && Boolean((data?.denies ?? data?.records)?.length)
  const matched = (legacy ? legacyEgressEvents(data) : native).filter(e => egressMatches(e, filters))
  const summary = (!legacy && useServerSummary && data?.summary) || summarizeEgress(matched)
  const targets = [...summary.byTarget].sort((a, b) => b.count - a.count || newestFirst(a.lastAt, b.lastAt))
  const events = (target === null ? matched : matched.filter(e => egressTargetKey(e) === target)).sort((a, b) => newestFirst(a.at, b.at))
  return { summary, targets, events, legacy }
}

const SECOND_LEVEL_LABELS: Record<string, true> = {
  co: true, com: true, net: true, org: true, gov: true, edu: true, ac: true, ne: true, or: true,
}

/** Client fallback for `byTarget[].rootDomain`: registrable domain of a host (`api.github.com:443` → `github.com`); routes and IPs stay whole. */
export function rootDomainOf(host: string, kind: EgressKind): string {
  if (kind === 'route') return host.trim()
  let name = host.trim().toLowerCase()
  if (name.startsWith('[')) name = name.replace(/^\[([^\]]+)\](?::\d+)?$/, '$1')
  else if (name.indexOf(':') === name.lastIndexOf(':')) name = name.replace(/:\d+$/, '')
  name = name.replace(/\.+$/, '')
  if (!name.includes('.') || name.includes(':') || /^\d+(\.\d+){3}$/.test(name)) return name
  const labels = name.split('.').filter(Boolean)
  const take = labels.length >= 3 && Object.hasOwn(SECOND_LEVEL_LABELS, labels.at(-2)!) && labels.at(-1)!.length === 2 ? 3 : 2
  return labels.slice(-take).join('.')
}

export interface EgressDomainGroup {
  rootDomain: string
  kind: EgressKind | 'mixed'
  count: number
  allowed: number
  denied: number
  boxes: string[]
  lastAt: string
  paths: EgressTargetSummary[]
}

const busiestFirst = (a: { count: number; lastAt: string }, b: { count: number; lastAt: string }) => b.count - a.count || newestFirst(a.lastAt, b.lastAt)

/** Tree-table parents: targets grouped by root domain / route, both levels by request count then recency. */
export function groupTargetsByDomain(targets: readonly EgressTargetSummary[]): EgressDomainGroup[] {
  const groups = new Map<string, EgressDomainGroup>()
  for (const t of targets) {
    const rootDomain = t.rootDomain ?? rootDomainOf(t.host, t.kind)
    let g = groups.get(rootDomain)
    if (!g) {
      g = { rootDomain, kind: t.kind, count: 0, allowed: 0, denied: 0, boxes: [], lastAt: t.lastAt, paths: [] }
      groups.set(rootDomain, g)
    }
    if (g.kind !== t.kind) g.kind = 'mixed'
    g.count += t.count
    g.allowed += t.allowed
    g.denied += t.denied
    for (const b of t.boxes) if (!g.boxes.includes(b)) g.boxes.push(b)
    if (newestFirst(t.lastAt, g.lastAt) < 0) g.lastAt = t.lastAt
    g.paths.push(t)
  }
  return [...groups.values()].map(g => ({ ...g, paths: g.paths.sort(busiestFirst) })).sort(busiestFirst)
}

/** Client fallback for `summary.buckets`: up to `window.slices` equal half-open slices with strictly positive integer ms width. */
export function egressBuckets(events: readonly EgressEvent[], window: EgressWindow): EgressBucket[] {
  const times = events.map(e => Date.parse(e.at)).filter(Number.isFinite)
  const maxAt = times.length ? Math.max(...times) : NaN
  const start = window.from ? Date.parse(window.from) : (times.length ? Math.min(...times) : NaN)
  const end = !window.from && Number.isFinite(maxAt)
    ? Math.max(Date.parse(window.to), maxAt + (maxAt === start ? 60_000 : 1))
    : Date.parse(window.to)
  if (!Number.isFinite(start) || !(end > start)) return []
  const count = Math.min(window.slices, end - start)
  const step = (end - start) / count
  const ends = Array.from({ length: count }, (_, i) => i === count - 1 ? end : Math.ceil(start + (i + 1) * step))
  const buckets = ends.map((to, i) => ({
    from: new Date(i === 0 ? start : ends[i - 1]!).toISOString(), to: new Date(to).toISOString(),
    count: 0, allowed: 0, denied: 0,
  }))
  for (const e of events) {
    const t = Date.parse(e.at)
    if (!(t >= start && t < end)) continue
    const idx = ends.findIndex(to => t < to)
    if (idx === -1) continue
    const b = buckets[idx]!
    b.count++
    if (e.action === 'allow') b.allowed++
    else b.denied++
  }
  return buckets
}

const onActivate = (run: () => void) => (event: KeyboardEvent<HTMLElement>) => {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  run()
}

function KindTag({ kind }: { kind: EgressKind | 'mixed' }) {
  const tag = EGRESS_KIND_TAG[kind] ?? EGRESS_KIND_TAG.domain
  return <Tag tone={tag.tone}>{tag.label}</Tag>
}

function AllowDeny({ allowed, denied }: { allowed: number; denied: number }) {
  return (
    <>
      <span className="tb-allow-num" data-zero={allowed === 0 ? 'true' : undefined}>{allowed}</span>
      {' / '}
      <span className="tb-deny-num" data-zero={denied === 0 ? 'true' : undefined}>{denied}</span>
    </>
  )
}

function DomainTreeTable({ groups, scoped, expanded, onToggle, activeTarget, onOpen }: {
  groups: readonly EgressDomainGroup[]
  scoped: boolean
  expanded: ReadonlySet<string>
  onToggle: (rootDomain: string) => void
  activeTarget: string | null
  onOpen: (target: EgressTargetSummary) => void
}) {
  return (
    <div className="tb-table-wrap">
      <table className="tb-table tb-table-fixed" data-truebot-traffic-targets="">
        <colgroup>
          <col />
          <col style={{ width: 88 }} />
          <col style={{ width: 72 }} />
          <col style={{ width: 84 }} />
          <col style={{ width: 98 }} />
          {!scoped && <col style={{ width: 156 }} />}
          <col style={{ width: 164 }} />
        </colgroup>
        <thead>
          <tr>
            <th>顶级域名 / 路径</th>
            <th>类型</th>
            <th className="tb-num">路径数</th>
            <th className="tb-num">请求次数</th>
            <th className="tb-num">放行 / 拦截</th>
            {!scoped && <th>来源 VM</th>}
            <th>最近请求</th>
          </tr>
        </thead>
        <tbody>
          {groups.slice(0, TRAFFIC_TARGET_ROWS).map(g => {
            const open = expanded.has(g.rootDomain)
            const toggle = () => onToggle(g.rootDomain)
            const unit = g.paths.every(p => p.kind === 'domain') ? '端口' : '路径'
            return (
              <Fragment key={g.rootDomain}>
                <tr className="tb-row-click" tabIndex={0} aria-expanded={open} data-truebot-domain={g.rootDomain} onClick={toggle} onKeyDown={onActivate(toggle)}>
                  <td className="tb-ellipsis" title={g.rootDomain}>
                    <span className="tb-tree-chev" aria-hidden="true">{open ? '▾' : '▸'}</span>
                    <strong className="tb-mono">{g.rootDomain || '—'}</strong>
                  </td>
                  <td><KindTag kind={g.kind} /></td>
                  <td className="tb-num">{g.paths.length} {unit}</td>
                  <td className="tb-mono tb-num">{g.count}</td>
                  <td className="tb-mono tb-num"><AllowDeny allowed={g.allowed} denied={g.denied} /></td>
                  {!scoped && <td className="tb-mono tb-ellipsis" title={g.boxes.join(', ')}>{g.boxes.join(', ') || '—'}</td>}
                  <td className="tb-mono tb-num">{fmtTime(g.lastAt)}</td>
                </tr>
                {open && g.paths.map(p => (
                  <tr
                    key={p.target}
                    className="tb-row-click tb-tree-child"
                    tabIndex={0}
                    data-truebot-target={p.target}
                    data-active={p.target === activeTarget ? 'true' : undefined}
                    onClick={() => onOpen(p)}
                    onKeyDown={onActivate(() => onOpen(p))}
                  >
                    <td className="tb-mono tb-ellipsis" title={p.target}><span className="tb-tree-mark" aria-hidden="true">↳</span>{p.target || '—'}</td>
                    <td>{p.kind === g.kind ? <span className="tb-muted">—</span> : <KindTag kind={p.kind} />}</td>
                    <td className="tb-num tb-muted">—</td>
                    <td className="tb-mono tb-num">{p.count}</td>
                    <td className="tb-mono tb-num"><AllowDeny allowed={p.allowed} denied={p.denied} /></td>
                    {!scoped && <td className="tb-mono tb-ellipsis" title={p.boxes.join(', ')}>{p.boxes.join(', ') || '—'}</td>}
                    <td className="tb-mono tb-num">{fmtTime(p.lastAt)}</td>
                  </tr>
                ))}
              </Fragment>
            )
          })}
        </tbody>
      </table>
      {groups.length > TRAFFIC_TARGET_ROWS && (
        <p className="dt-hint tb-traffic-foot">仅显示请求最多的 {TRAFFIC_TARGET_ROWS} 个顶级域（共 {groups.length} 个），可用搜索缩小范围。</p>
      )}
    </div>
  )
}

function TrafficLogTable({ events, scoped, drawer = false }: { events: readonly EgressEvent[]; scoped: boolean; drawer?: boolean }) {
  return (
    <div className="tb-table-wrap">
      <table className="tb-table tb-table-fixed" data-truebot-traffic-log={drawer ? undefined : ''}>
        <colgroup>
          <col style={{ width: drawer ? 152 : 164 }} />
          {!scoped && <col style={{ width: drawer ? 96 : 136 }} />}
          <col style={{ width: drawer ? 60 : 72 }} />
          <col />
          <col style={{ width: drawer ? 108 : 156 }} />
          <col style={{ width: drawer ? 112 : 132 }} />
        </colgroup>
        <thead>
          <tr>
            <th>时间</th>
            {!scoped && <th>来源 VM</th>}
            <th>动作</th>
            <th>{drawer ? '方法与完整路径' : '方法与目标'}</th>
            <th>{drawer ? '规则 / 原因' : '规则'}</th>
            <th className="tb-num">状态 / 耗时</th>
          </tr>
        </thead>
        <tbody>
          {events.map((e, i) => {
            const statusText = `${e.status ?? '—'} · ${e.ms === null ? '—' : `${e.ms} ms`}`
            return (
              <tr key={`${e.at}-${i}`} data-action={e.action}>
                <td className="tb-mono tb-num">{fmtTime(e.at)}</td>
                {!scoped && <td className="tb-mono tb-ellipsis" title={e.ip ? `${e.box ?? '—'} (${e.ip})` : undefined}>{(e.box ?? e.ip) || '—'}</td>}
                <td>{e.action === 'allow' ? <Tag tone="success">放行</Tag> : <Tag tone="warning">拦截</Tag>}</td>
                <td className="tb-mono tb-ellipsis" title={e.method ? `${e.method} ${e.target}` : e.target}>
                  {e.method && <span className="tb-method">{e.method}</span>}
                  {e.target || '—'}
                </td>
                <td className="tb-ellipsis" title={[e.rule, e.reason].filter(Boolean).join(' · ') || undefined}>
                  {e.rule ? <span className="tb-mono">{e.rule}</span> : <span className="tb-method">{e.reason ?? '—'}</span>}
                </td>
                <td className="tb-mono tb-num tb-ellipsis" title={statusText}>{statusText}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/** Non-blocking right drawer: the tree table stays clickable so another path swaps the content in one click. */
function TargetRequestsDrawer({ target, box, from, to, scoped, seed, onClose }: {
  target: EgressTargetSummary
  box: string
  from: string
  to: string
  scoped: boolean
  seed: readonly EgressEvent[]
  onClose: () => void
}) {
  const [action, setAction] = useState<EgressFilters['action']>('all')
  const [q, setQ] = useState('')
  const [loaded, setLoaded] = useState<{ path: string; events: EgressEvent[] } | undefined>()
  const [err, setErr] = useState('')
  const seq = useRef(0)
  const path = egressPath({ ...EGRESS_NO_FILTER, box, from, to }, 200, { target: target.target })

  useEffect(() => {
    const id = ++seq.current
    setErr('')
    api('GET', path).then(
      res => { if (id === seq.current) { setLoaded({ path, events: (res as EgressData).events ?? [] }); setErr('') } },
      (e: unknown) => { if (id === seq.current) setErr(e instanceof Error ? e.message : String(e)) },
    )
    return () => { seq.current++ }
  }, [path])

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !document.querySelector('[aria-modal="true"]')) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const source = loaded?.path === path ? loaded.events : seed
  const events = useMemo(
    () => egressView({ events: [...source] }, { ...EGRESS_NO_FILTER, box, from, to, action, q }, target.target).events,
    [source, box, from, to, action, q, target.target],
  )

  return (
    <aside className="tb-drawer" role="dialog" aria-modal="false" aria-label={`请求明细：${target.target}`} data-truebot-traffic-drawer="">
      <header className="tb-drawer-head">
        <div className="tb-drawer-title">
          <span className="tb-mono tb-drawer-target" title={target.target}>{target.target || '—'}</span>
          <span className="tb-inline">
            <KindTag kind={target.kind} />
            <Tag tone="neutral">共 {target.count}</Tag>
            <Tag tone={target.allowed ? 'success' : 'neutral'}>放行 {target.allowed}</Tag>
            <Tag tone={target.denied ? 'warning' : 'neutral'}>拦截 {target.denied}</Tag>
          </span>
        </div>
        <Button variant="ghost" size="sm" aria-label="关闭抽屉" onClick={onClose}>× 关闭</Button>
      </header>
      <div className="tb-drawer-bar">
        <Select style={{ width: 104 }} aria-label="动作" value={action} onChange={e => setAction(e.target.value as EgressFilters['action'])}>
          <option value="all">全部</option>
          <option value="allow">放行</option>
          <option value="deny">拦截</option>
        </Select>
        <Input className="tb-traffic-search" icon={<Icon name="search" size={14} />} value={q} onChange={e => setQ(e.target.value)} placeholder="筛选路径 / 状态 / 原因…" aria-label="筛选请求明细" blurOnEscape />
      </div>
      {err && <p className="tb-err" role="alert">读取请求明细失败：{err}</p>}
      <div className="tb-drawer-body">
        {events.length === 0
          ? <EmptyState title="没有匹配的请求" description="当前时间范围与筛选条件下，该目标暂无请求记录。" />
          : <TrafficLogTable events={events} scoped={scoped} drawer />}
      </div>
    </aside>
  )
}

type TrafficMode = 'domains' | 'log'
const TRAFFIC_MODES = [{ value: 'domains', label: '域名纵览' }, { value: 'log', label: '实时流水' }] as const

/**
 * Network request log: one-row toolbar, time-slice strip, 4 metrics and ONE table — the domain tree (parents expand in place into
 * path rows; a path row opens the right drawer) or the chronological log. With `box` it is scoped to that VM (no VM picker / column).
 */
export function NetworkTrafficPanel({ box, boxes = [], initial, limit = 200 }: {
  box?: string
  boxes?: readonly string[]
  initial?: EgressData
  limit?: number
}) {
  const scoped = box !== undefined
  const [mode, setMode] = useState<TrafficMode>('domains')
  const [windowKey, setWindowKey] = useState<EgressWindowKey>('24h')
  const [anchor, setAnchor] = useState(() => Date.now())
  const [filters, setFilters] = useState<EgressFilters>(() => ({ ...EGRESS_NO_FILTER, box: box ?? '' }))
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [drawer, setDrawer] = useState<EgressTargetSummary | null>(null)
  const [dataState, setDataState] = useState<{ filterKey: string; data: EgressData } | undefined>(
    () => (initial ? { filterKey: '', data: initial } : undefined),
  )
  const [err, setErr] = useState('')
  const seq = useRef(0)

  useEffect(() => {
    if (box !== undefined) setFilters(f => (f.box === box ? f : { ...f, box }))
  }, [box])

  useEffect(() => {
    const timer = setTimeout(() => setFilters(f => (f.q === query ? f : { ...f, q: query })), 300)
    return () => clearTimeout(timer)
  }, [query])

  const range = useMemo(() => egressWindow(windowKey, anchor), [windowKey, anchor])
  const active = useMemo<EgressFilters>(() => ({ ...filters, from: range.from, to: '' }), [filters, range.from])
  const filterKey = JSON.stringify([active.box, active.action, active.kind, active.q.trim(), windowKey])
  const path = egressPath(active, limit)
  const load = useCallback(async () => {
    const id = ++seq.current
    try {
      const next = (await api('GET', path)) as EgressData
      if (id !== seq.current) return
      setDataState({ filterKey, data: next })
      setErr('')
    } catch (e) {
      if (id === seq.current) setErr(e instanceof Error ? e.message : String(e))
    }
  }, [path, filterKey])

  const refresh = useCallback(() => {
    if (windowKey !== 'all') setAnchor(Date.now())
    else void load()
  }, [windowKey, load])

  useEffect(() => {
    void load()
    const timer = setInterval(() => { refresh() }, 10_000)
    return () => {
      clearInterval(timer)
      seq.current++
    }
  }, [load, refresh])

  const data = dataState?.data
  const freshSummary = dataState?.filterKey === filterKey
  const view = useMemo(() => egressView(data, active, null, freshSummary), [data, active, freshSummary])
  const groups = useMemo(() => groupTargetsByDomain(view.targets), [view.targets])
  const boxOptions = useMemo(
    () => [...new Set([...boxes, ...(data?.boxes ?? []).map(b => b.name), ...(filters.box ? [filters.box] : [])])].sort(),
    [boxes, data, filters.box],
  )
  const filtered = filters.action !== 'all' || filters.kind !== 'all' || Boolean(filters.q.trim()) || (!scoped && Boolean(filters.box))
  const setFilter = (patch: Partial<EgressFilters>) => setFilters(f => ({ ...f, ...patch }))
  const changeWindow = (key: EgressWindowKey) => {
    setWindowKey(key)
    setAnchor(Date.now())
  }
  const changeMode = (next: TrafficMode) => {
    setMode(next)
    if (next === 'log') setDrawer(null)
  }
  const resetFilters = () => {
    setFilters({ ...EGRESS_NO_FILTER, box: box ?? '' })
    setQuery('')
  }
  const toggleDomain = useCallback((rootDomain: string) => {
    setExpanded(prev => {
      const next = new Set(prev)
      if (!next.delete(rootDomain)) next.add(rootDomain)
      return next
    })
  }, [])
  const closeDrawer = useCallback(() => setDrawer(null), [])
  const currentDrawer = useMemo(
    () => (drawer ? (view.targets.find(t => t.target === drawer.target) ?? drawer) : null),
    [drawer, view.targets],
  )
  const { summary, events, legacy } = view
  const metric = (value: number) => (data ? String(value) : '—')
  const rows = mode === 'domains' ? groups.length : events.length

  return (
    <div className="tb-traffic" data-truebot-traffic={box ?? ''}>
      <div className="tb-traffic-bar" role="search" aria-label="网络请求筛选">
        <SegmentedControl className="tb-traffic-mode" label="网络日志视图" options={TRAFFIC_MODES} value={mode} onChange={changeMode} />
        <Select style={{ width: 120 }} aria-label="时间窗口" value={windowKey} onChange={e => changeWindow(e.target.value as EgressWindowKey)}>
          {(Object.keys(EGRESS_WINDOWS) as EgressWindowKey[]).map(key => <option key={key} value={key}>{EGRESS_WINDOWS[key].label}</option>)}
        </Select>
        {!scoped && (
          <Select style={{ width: 148 }} aria-label="来源 VM" value={filters.box} onChange={e => setFilter({ box: e.target.value })}>
            <option value="">全部 VM</option>
            {boxOptions.map(name => <option key={name} value={name}>{name}</option>)}
          </Select>
        )}
        <Select style={{ width: 104 }} aria-label="动作" value={filters.action} onChange={e => setFilter({ action: e.target.value as EgressFilters['action'] })}>
          <option value="all">全部动作</option>
          <option value="allow">放行</option>
          <option value="deny">拦截</option>
        </Select>
        <Select style={{ width: 112 }} aria-label="类型" value={filters.kind} onChange={e => setFilter({ kind: e.target.value as EgressFilters['kind'] })}>
          <option value="all">全部类型</option>
          <option value="route">模型路由</option>
          <option value="inject">密钥注入</option>
          <option value="domain">公网访问</option>
        </Select>
        <Input
          className="tb-traffic-search"
          icon={<Icon name="search" size={14} />}
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="搜索域名 / Path / 规则…"
          aria-label="搜索网络请求"
          blurOnEscape
        />
        <Button
          variant="outline"
          size="sm"
          className="tb-traffic-refresh"
          icon={<Icon name="refresh" size={14} />}
          onClick={refresh}
          data-truebot-traffic-refresh=""
        >
          刷新
        </Button>
      </div>

      {err && <p className="tb-err" role="alert">读取网络日志失败：{err}</p>}

      <div className="tb-metrics" data-truebot-traffic-kpi="">
        <div className="tb-metric"><span className="tb-kpi-label">总请求数</span><span className="tb-metric-value">{metric(summary.total)}</span></div>
        <div className="tb-metric"><span className="tb-kpi-label">放行</span><span className="tb-metric-value" data-tone="allow" data-zero={data && summary.allowed === 0 ? 'true' : undefined}>{metric(summary.allowed)}</span></div>
        <div className="tb-metric"><span className="tb-kpi-label">拦截</span><span className="tb-metric-value" data-tone="deny" data-zero={data && summary.denied === 0 ? 'true' : undefined}>{metric(summary.denied)}</span></div>
        <div className="tb-metric"><span className="tb-kpi-label">顶级域 / 路径</span><span className="tb-metric-value">{data ? `${groups.length} 域 · ${summary.uniqueTargets} 路径` : '—'}</span></div>
      </div>

      <div className="tb-card tb-card-flush">
        <div className="tb-card-bar">
          <h3 className="tb-sec-title"><span>{mode === 'domains' ? '域名纵览' : '实时流水'}</span><span className="tb-count">{rows}</span></h3>
          <div className="tb-inline">
            {legacy && <span className="dt-hint">当前网关仅上报拦截记录</span>}
            {mode === 'log' && events.length >= limit && <span className="dt-hint">仅显示最近 {limit} 条</span>}
            {mode === 'domains' && <span className="dt-hint">点击域名展开路径 · 点击路径查看请求明细</span>}
          </div>
        </div>
        {rows === 0 ? (
          <EmptyState
            title={filtered ? '没有匹配当前筛选的网络请求' : '暂无网络请求记录'}
            description={filtered
              ? '当前筛选条件或时间分片下暂无匹配记录，可调整条件或重置筛选。'
              : '沙盒内 Agent 发起模型路由、密钥注入或公网访问后，请求记录会显示在此处。'}
            action={filtered ? <Button variant="outline" size="sm" onClick={resetFilters}>重置筛选</Button> : undefined}
          />
        ) : mode === 'domains' ? (
          <DomainTreeTable groups={groups} scoped={scoped} expanded={expanded} onToggle={toggleDomain} activeTarget={drawer?.target ?? null} onOpen={setDrawer} />
        ) : (
          <TrafficLogTable events={events} scoped={scoped} />
        )}
      </div>

      {mode === 'domains' && currentDrawer && (
        <TargetRequestsDrawer
          key={`${active.box}\0${currentDrawer.target}`}
          target={currentDrawer}
          box={active.box}
          from={active.from}
          to={active.to}
          scoped={scoped}
          seed={view.events}
          onClose={closeDrawer}
        />
      )}
    </div>
  )
}

type PreviewOp = 'start' | 'open' | 'stop' | 'copy'
interface PreviewNotice { kind: 'ok' | 'err'; text: string; link?: { href: string; label: string } }

/**
 * Start / open / stop / share previews. Every open runs through `openWithPopup`: the blank tab is opened synchronously in the
 * click (popup blockers allow it), then pointed at the one-time link once the server has minted it.
 */
function usePreviewActions(onChanged: () => Promise<void>, maxPreviews?: number) {
  const [busy, setBusy] = useState<Record<string, PreviewOp>>({})
  const [notice, setNotice] = useState<PreviewNotice | null>(null)
  const track = <T,>(key: string, op: PreviewOp, run: Promise<T>): Promise<T> => {
    setBusy(prev => ({ ...prev, [key]: op }))
    return run.finally(() => setBusy(prev => {
      const next = { ...prev }
      delete next[key]
      return next
    }))
  }
  const blockedNotice = (url: string, port: number): PreviewNotice =>
    ({ kind: 'ok', text: `:${port} 预览已就绪，但浏览器拦截了新标签页。`, link: { href: url, label: '点此打开预览' } })

  const start = (box: string, port: number, tunnelReady: boolean): Promise<boolean> => {
    setNotice(null)
    return track(`${box}:${port}`, 'start', openWithPopup(
      () => window.open('', '_blank'),
      async () => String((await api('POST', `boxes/${encodeURIComponent(box)}/previews`, { port })).openUrl),
    ))
      .then(({ url, blocked }) => {
        if (blocked) setNotice(blockedNotice(url, port))
        return true
      }, e => {
        setNotice({ kind: 'err', text: previewErrorText(errText(e), port, tunnelReady, maxPreviews) })
        return false
      })
      .finally(() => { void onChanged() })
  }
  const open = (preview: PreviewRecord) => {
    setNotice(null)
    void track(preview.id, 'open', openWithPopup(
      () => window.open('', '_blank'),
      async () => String((await api('POST', `previews/${encodeURIComponent(preview.id)}/links`, { ttlSeconds: 60 })).url),
    )).then(({ url, blocked }) => { if (blocked) setNotice(blockedNotice(url, preview.port)) }, e => setNotice({ kind: 'err', text: `打开预览失败：${errText(e)}` }))
  }
  const stop = (preview: PreviewRecord) => {
    setNotice(null)
    void track(preview.id, 'stop', api('DELETE', `previews/${encodeURIComponent(preview.id)}`))
      .then(() => setNotice({ kind: 'ok', text: `已停止 ${preview.box} :${preview.port} 的网页预览` }), e => setNotice({ kind: 'err', text: `停止预览失败：${errText(e)}` }))
      .finally(() => { void onChanged() })
  }
  const copyGuest = (preview: PreviewRecord) => {
    setNotice(null)
    void track(preview.id, 'copy', api('POST', `previews/${encodeURIComponent(preview.id)}/links`, { ttlSeconds: null, confirm: true, reusable: true }))
      .then(async res => {
        const url = String(res?.url ?? '')
        setNotice(await copyTextSafe(url)
          ? { kind: 'ok', text: `已复制 :${preview.port} 的访客链接（关闭预览前长期有效）` }
          : { kind: 'ok', text: '自动复制失败，可右键下方链接手动复制。', link: { href: url, label: '访客链接' } })
      }, e => setNotice({ kind: 'err', text: `生成访客链接失败：${errText(e)}` }))
  }
  return { busy, notice, setNotice, start, open, stop, copyGuest }
}

function PreviewNoticeLine({ notice }: { notice: PreviewNotice | null }) {
  if (!notice) return null
  return (
    <p className={notice.kind === 'err' ? 'tb-err' : 'tb-ok'} role={notice.kind === 'err' ? 'alert' : 'status'} title={notice.text} data-truebot-preview-notice="">
      {notice.text}
      {notice.link && <> <a className="tb-pv-link" href={notice.link.href} target="_blank" rel="noopener noreferrer">{notice.link.label}</a></>}
    </p>
  )
}

/** Compact `⋯` menu; closes on outside press or Escape. */
function PreviewMenu({ label, disabled, items }: { label: string; disabled?: boolean; items: { label: string; danger?: boolean; run: () => void }[] }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) setOpen(false) }
    const onKey = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  return (
    <span ref={ref} className="tb-menu-wrap">
      <button type="button" className="tb-menu-btn" aria-haspopup="menu" aria-expanded={open} aria-label={label} disabled={disabled} onClick={() => setOpen(o => !o)}>⋯</button>
      {open && (
        <span role="menu" className="tb-menu">
          {items.map(item => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              className="tb-menu-item"
              data-danger={item.danger ? 'true' : undefined}
              onClick={() => { setOpen(false); item.run() }}
            >
              {item.label}
            </button>
          ))}
        </span>
      )}
    </span>
  )
}

function ManualPortModal({ busy, notice, blockedReason, onStart, onClose }: {
  busy: (port: number) => boolean
  notice: PreviewNotice | null
  blockedReason: string
  onStart: (port: number) => Promise<boolean>
  onClose: () => void
}) {
  const [text, setText] = useState('')
  useEffect(() => {
    const id = setTimeout(() => { document.querySelector<HTMLInputElement>('[data-truebot-manual-port]')?.focus() }, 40)
    return () => clearTimeout(id)
  }, [])
  const port = Number(text)
  const valid = text.trim() !== '' && Number.isInteger(port) && port >= 1 && port <= 65535
  const starting = valid && busy(port)
  const submit = () => {
    if (valid && !starting && !blockedReason) void onStart(port).then(ok => { if (ok) onClose() })
  }
  return (
    <Modal
      open
      onClose={starting ? () => {} : onClose}
      title="手动输入端口"
      closeLabel="关闭"
      className="tb-modal"
      description="为容器内正在监听的 HTTP 端口开启临时公网 HTTPS 预览。"
      footer={
        <>
          <Button variant="ghost" disabled={starting} onClick={onClose}>取消</Button>
          <Button variant="primary" className="tb-pv-btn" disabled={!valid || starting || Boolean(blockedReason)} onClick={submit}>
            {starting ? '启动中…' : '预览'}
          </Button>
        </>
      }
    >
      <div className="tb-form">
        <label className="tb-field">
          <span>容器内端口</span>
          <Input
            type="number"
            min={1}
            max={65535}
            inputMode="numeric"
            autoFocus
            value={text}
            onChange={e => setText(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') submit() }}
            placeholder="例如 5173"
            data-truebot-manual-port=""
          />
        </label>
        {blockedReason && <p className="dt-hint">{blockedReason}</p>}
        <PreviewNoticeLine notice={notice} />
      </div>
    </Modal>
  )
}

/** VM detail「网络与端口」top card: detected listeners ⋈ this box's previews, one fixed-width action column per row. */
function WebPreviewCard({ box, ports, portsBusy, portsError, previewsData, onRefreshPorts, onPreviewsChanged, onOpenDesktop }: {
  box: Box
  ports: BoxPortsData | undefined
  portsBusy: boolean
  portsError: string
  previewsData: PreviewsData | undefined
  onRefreshPorts: () => void
  onPreviewsChanged: () => Promise<void>
  onOpenDesktop: () => void
}) {
  const actions = usePreviewActions(onPreviewsChanged, previewsData?.maxPreviews)
  const [manualOpen, setManualOpen] = useState(false)
  const rows = useMemo(() => previewRows(ports, previewsData, box.name), [ports, previewsData, box.name])
  const max = previewsData?.maxPreviews ?? 10
  const tunnelReady = previewsData?.cloudflaredAvailable !== false
  const blockedReason = !tunnelReady ? '公网隧道组件（cloudflared）未就绪，暂不能开启网页预览' : previewCapReached(previewsData) ? capReachedText(max) : ''
  const startingKey = (port: number) => actions.busy[`${box.name}:${port}`] === 'start'

  if (box.protected || box.state !== 'running') {
    return (
      <div className="tb-card" data-truebot-previews={box.name}>
        <h3 className="tb-sec-title">网页预览</h3>
        <EmptyState
          title={box.protected ? '受保护实例不提供网页预览与桌面' : `VM 当前未运行 (${box.state})`}
          description={box.protected ? '受保护 VM 仅只读展示，服务端拒绝探测端口与开启公网隧道。' : '启动 VM 后即可检测容器内监听端口并一键生成临时公网预览。'}
        />
      </div>
    )
  }

  return (
    <div className="tb-card" data-truebot-previews={box.name}>
      <div className="tb-sec-head">
        <h3 className="tb-sec-title">
          <span>网页预览</span>
          <span className="tb-count" title="全部 VM 的活跃预览 / 上限" data-truebot-preview-count="">
            {previewsData ? `${activePreviews(previewsData).length} / ${max}` : '—'}
          </span>
        </h3>
        <div className="tb-head-actions">
          <Button variant="ghost" size="sm" disabled={portsBusy} onClick={onRefreshPorts}>刷新端口</Button>
          <Button variant="outline" size="sm" onClick={() => { actions.setNotice(null); setManualOpen(true) }}>手动输入端口</Button>
        </div>
      </div>
      {!tunnelReady && <p className="dt-hint">公网隧道组件（cloudflared）未就绪，网页预览暂不可用；如已开启虚拟桌面，可在「桌面」内用盒内浏览器访问。</p>}
      {portsError && <p className="tb-err">读取容器监听端口失败：{portsError}</p>}
      {rows.length === 0 ? (
        <EmptyState
          title={ports || portsError ? '未检测到容器内监听端口' : '正在检测容器内监听端口…'}
          description="启动开发服务器（如 npm run dev）后点「刷新端口」，或「手动输入端口」。"
        />
      ) : (
        <ul className="tb-pv-list">
          {rows.map(row => {
            const preview = row.preview
            const op = preview ? actions.busy[preview.id] : undefined
            const starting = startingKey(row.port) || preview?.status === 'starting'
            const status = row.kind === 'vnc'
              ? '虚拟桌面（VNC）'
              : starting ? '正在建立公网隧道…'
                : preview?.status === 'ready' ? idleHint(preview.idleTimeoutMs)
                  : row.bind ? '' : '未检测到监听'
            const tipId = `tb-pv-tip-${box.name}-${row.port}`
            return (
              <li key={row.port} className="tb-pv-row" data-truebot-preview-port={row.port} data-state={row.kind === 'vnc' ? 'vnc' : starting ? 'starting' : preview?.status ?? 'idle'}>
                <span className="tb-pv-port tb-mono">:{row.port}</span>
                <span className="tb-pv-bind">{row.bind && <Tag tone="quiet">{row.bind.text}</Tag>}</span>
                <span className="tb-pv-status" title={status || undefined}>{status}</span>
                <span className="tb-pv-actions">
                  {row.kind === 'vnc' ? (
                    <Button variant="outline" size="sm" className="tb-pv-btn" onClick={onOpenDesktop} data-truebot-open-desktop="">打开桌面</Button>
                  ) : preview?.status === 'ready' && !starting ? (
                    <>
                      <Button variant="primary" size="sm" className="tb-pv-btn" disabled={Boolean(op)} onClick={() => actions.open(preview)} data-truebot-preview-open={row.port}>
                        {op === 'open' ? '打开中…' : '打开'}
                      </Button>
                      <PreviewMenu
                        label={`:${row.port} 更多操作`}
                        disabled={Boolean(op)}
                        items={[
                          { label: '复制访客链接', run: () => actions.copyGuest(preview) },
                          { label: '停止预览', danger: true, run: () => actions.stop(preview) },
                        ]}
                      />
                    </>
                  ) : starting ? (
                    <Button variant="outline" size="sm" className="tb-pv-btn" disabled icon={<StateDot state="ongoing" />}>启动中…</Button>
                  ) : (
                    <>
                      <span className="tb-tip-wrap">
                        <Button
                          variant="outline"
                          size="sm"
                          className="tb-pv-btn"
                          disabled={Boolean(blockedReason)}
                          aria-describedby={blockedReason ? tipId : undefined}
                          onClick={() => { void actions.start(box.name, row.port, tunnelReady) }}
                          data-truebot-preview-start={row.port}
                        >
                          预览
                        </Button>
                        {blockedReason && <span id={tipId} className="tb-tip" role="tooltip">{blockedReason}</span>}
                      </span>
                    </>
                  )}
                </span>
              </li>
            )
          })}
        </ul>
      )}
      <div className="tb-pv-foot-slot">
        {!manualOpen && actions.notice ? (
          <PreviewNoticeLine notice={actions.notice} />
        ) : (
          <p className="tb-pv-foot">公网 HTTPS 预览（Quick Tunnel；凭预览链接授权访问，关闭前长期有效）</p>
        )}
      </div>
      {manualOpen && (
        <ManualPortModal
          busy={startingKey}
          notice={actions.notice}
          blockedReason={blockedReason}
          onStart={port => actions.start(box.name, port, tunnelReady)}
          onClose={() => setManualOpen(false)}
        />
      )}
    </div>
  )
}

const PREVIEW_STATUS_TAG: Record<PreviewRecord['status'], { label: string; tone: TagTone }> = {
  starting: { label: '启动中', tone: 'info' },
  ready: { label: '就绪', tone: 'success' },
}

/** 「端口占用」: every box's previews in one place, so the global Quick Tunnel cap can be managed without visiting each VM. */
function ActivePreviewsCard({ previewsData, boxes, onChanged, onOpenBox }: {
  previewsData: PreviewsData | undefined
  boxes: readonly Box[]
  onChanged: () => Promise<void>
  onOpenBox: (name: string, subtab: DetailTab) => void
}) {
  const actions = usePreviewActions(onChanged, previewsData?.maxPreviews)
  const previews = previewsData?.previews ?? []
  const locked = useMemo(() => new Set(boxes.filter(b => b.protected).map(b => b.name)), [boxes])
  return (
    <div className="tb-card tb-card-flush" data-truebot-active-previews="">
      <div className="tb-card-bar">
        <h3 className="tb-sec-title">
          <span>活跃网页预览</span>
          <span className="tb-count">{previewsData ? `${activePreviews(previewsData).length} / ${previewsData.maxPreviews}` : '—'}</span>
        </h3>
        {previewsData && !previewsData.cloudflaredAvailable && <Tag tone="warning">cloudflared 未就绪</Tag>}
      </div>
      {previews.length === 0 ? (
        <p className="tb-pv-empty">暂无活跃预览 · 在 VM 详情「网络与端口」中一键开启</p>
      ) : (
        <div className="tb-table-wrap">
          <table className="tb-table">
            <thead><tr><th>VM 名称</th><th className="tb-num">端口</th><th>公网地址</th><th>状态</th><th className="tb-actions-cell">操作</th></tr></thead>
            <tbody>
              {previews.map(preview => {
                const host = preview.tunnelHost ?? ''
                const op = actions.busy[preview.id]
                const tag = PREVIEW_STATUS_TAG[preview.status] ?? PREVIEW_STATUS_TAG.starting
                return (
                  <tr key={preview.id} data-truebot-preview-id={preview.id}>
                    <td><button type="button" className="tb-link-btn tb-mono" onClick={() => onOpenBox(preview.box, 'network')}>{preview.box}</button></td>
                    <td className="tb-mono tb-num">:{preview.port}</td>
                    <td className="tb-mono"><span className="tb-pv-host tb-ellipsis" title={host || undefined}>{host || '—'}</span></td>
                    <td>
                      <span className="tb-inline">
                        <Tag tone={tag.tone}>{tag.label}</Tag>
                        {preview.status === 'ready' && <span className="dt-hint tb-nowrap">{idleHint(preview.idleTimeoutMs)}</span>}
                      </span>
                    </td>
                    <td className="tb-actions-cell">
                      <span className="tb-btn-group">
                        <button type="button" disabled={locked.has(preview.box) || preview.status !== 'ready' || Boolean(op)} onClick={() => actions.open(preview)}>打开</button>
                        <button type="button" className="tb-btn-danger" disabled={locked.has(preview.box) || Boolean(op)} onClick={() => actions.stop(preview)}>停止</button>
                      </span>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {actions.notice && <div className="tb-pv-notice"><PreviewNoticeLine notice={actions.notice} /></div>}
    </div>
  )
}

function PortClaimsTab({ portsData, previewsData, boxes, onOpenBox, onPreviewsChanged }: {
  portsData: PortsData | undefined
  previewsData: PreviewsData | undefined
  boxes: readonly Box[]
  onOpenBox: (name: string, subtab: DetailTab) => void
  onPreviewsChanged: () => Promise<void>
}) {
  const claims = portsData?.claims ?? []

  return (
    <>
    <ActivePreviewsCard previewsData={previewsData} boxes={boxes} onChanged={onPreviewsChanged} onOpenBox={onOpenBox} />
    <div className="tb-card tb-card-flush" data-truebot-ports="">
      <div className="tb-card-bar">
        <h3 className="tb-sec-title"><span>宿主机端口占用表 (Port Claims)</span><span className="tb-count">{claims.length}</span></h3>
      </div>
      {claims.length === 0 ? (
        <EmptyState
          title="暂无宿主机端口占用"
          description="当前没有容器认领宿主机转发端口。"
        />
      ) : (
        <div className="tb-table-wrap">
          <table className="tb-table">
            <thead><tr><th>VM 名称</th><th>容器 IP</th><th>端口映射 (容器 → 宿主机)</th><th className="tb-actions-cell">查看</th></tr></thead>
            <tbody>
              {claims.map(c => (
                <tr key={c.box}>
                  <td className="tb-mono"><strong>{c.box}</strong></td>
                  <td className="tb-mono tb-num">{c.ip ?? '—'}</td>
                  <td className="tb-mono tb-num">{(c.ports ?? []).map(p => `${p.container} → 127.0.0.1:${p.host}`).join(', ') || '—'}</td>
                  <td className="tb-actions-cell">
                    <span className="tb-btn-group">
                      <button type="button" onClick={() => onOpenBox(c.box, 'network')}>网络详情</button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
    </>
  )
}

interface TruebotSnapshot {
  boxes?: Box[]
  saPage?: SaVmsPage
  templates?: TemplateItem[]
  policy?: Policy
  secrets: SecretItem[]
  portsData?: PortsData
  egressData?: EgressData
  previewsData?: PreviewsData
  /** `GET boxes/:name/ports` per box: the VM detail tabs (「桌面」) render at once on revisit. */
  boxPorts?: Map<string, BoxPortsData>
}
const defaultTruebotSnapshots = new Map<string, TruebotSnapshot>()

function TruebotConsole({
  cache,
  renderNativeConversation,
}: {
  cache?: Map<string, TruebotSnapshot>
  renderNativeConversation?: (dshSessionId: string) => ReactNode
}) {
  const initialPending = useMemo(readPendingVm, [])
  const [tab, setTab] = useState<TopTab>(() => (initialPending?.tab === 'templates' ? 'templates' : 'vms'))
  const [selectedBox, setSelectedBox] = useState<string | undefined>(() =>
    initialPending?.bindGithub || initialPending?.filterRepo || initialPending?.tab ? undefined : initialPending?.name,
  )
  const [initialSubTab, setInitialSubTab] = useState<DetailTab>(initialPending?.subtab ?? 'overview')
  const [navSeq, setNavSeq] = useState(0)
  const [repoFocus, setRepoFocus] = useState<{ repo: string; seq: number } | undefined>()

  const [vmFilter, setVmFilter] = useState<VmFilter>('all')
  const [vmQuery, setVmQuery] = useState(() => initialPending?.filterRepo ?? '')
  const [studioIntent, setStudioIntent] = useState<StudioIntent>(() =>
    initialPending?.tab === 'templates' && initialPending.createTemplate
      ? { seq: 1, github: initialPending.bindGithub, baseImage: initialPending.initialImage || 'sa-repo:0' }
      : { seq: 0 },
  )
  const consumeStudioIntent = useCallback(() => setStudioIntent({ seq: 0 }), [])

  const cacheStore = cache ?? defaultTruebotSnapshots
  const cacheKey = typeof document !== 'undefined' ? document.baseURI : 'default'
  const cached = cacheStore.get(cacheKey)

  const [boxes, setBoxes] = useState<Box[] | undefined>(() => cached?.boxes)
  const [saPage, setSaPage] = useState<SaVmsPage | undefined>(() => cached?.saPage)
  const [templates, setTemplates] = useState<TemplateItem[] | undefined>(() => cached?.templates)
  const [policy, setPolicy] = useState<Policy | undefined>(() => cached?.policy)
  const [secrets, setSecrets] = useState<SecretItem[]>(() => cached?.secrets ?? [])
  const [portsData, setPortsData] = useState<PortsData | undefined>(() => cached?.portsData)
  const [egressData, setEgressData] = useState<EgressData | undefined>(() => cached?.egressData)
  const [previewsData, setPreviewsData] = useState<PreviewsData | undefined>(() => cached?.previewsData)
  const portsCache = useMemo(() => {
    const prev = cacheStore.get(cacheKey)
    if (prev?.boxPorts) return prev.boxPorts
    const map = new Map<string, BoxPortsData>()
    cacheStore.set(cacheKey, { secrets: [], ...prev, boxPorts: map })
    return map
  }, [cacheKey, cacheStore])
  const [error, setError] = useState<string>()
  const [newVmModalState, setNewVmModalState] = useState<{ open: boolean; initialGithub?: string; initialImage?: string }>(() =>
    initialPending?.bindGithub && !(initialPending.tab === 'templates' && initialPending.createTemplate)
      ? { open: true, initialGithub: initialPending.bindGithub, initialImage: initialPending.initialImage }
      : { open: false },
  )
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const openBox = useCallback((name: string, subtab: DetailTab = 'overview') => {
    setTab('vms')
    setSelectedBox(name)
    setInitialSubTab(subtab)
    setNavSeq(n => n + 1)
  }, [])

  const openNewVmModal = useCallback((opts?: { initialGithub?: string; initialImage?: string }) => {
    setNewVmModalState({ open: true, initialGithub: opts?.initialGithub, initialImage: opts?.initialImage })
  }, [])

  const loadAll = useCallback(async () => {
    // Decouple Superagent VM metadata probe from core Truebot box/policy endpoints so VM list renders in ~30ms.
    void (superagent('GET', 'vms').catch(() => undefined) as Promise<SaVmsPage | undefined>).then(sa => {
      if (!sa) return
      const prev = cacheStore.get(cacheKey)
      cacheStore.set(cacheKey, { secrets: [], ...prev, saPage: sa })
      if (mountedRef.current) setSaPage(sa)
    })
    try {
      const [boxList, tplRes, pol, sec, prt, egr, pv] = await Promise.all([
        api('GET', 'boxes') as Promise<Box[]>,
        api('GET', 'templates').catch(() => undefined),
        api('GET', 'policy').catch(() => undefined),
        api('GET', 'secrets').catch(() => []),
        api('GET', 'ports').catch(() => undefined),
        api('GET', 'egress?limit=80').catch(() => undefined),
        api('GET', 'previews').catch(() => undefined) as Promise<PreviewsData | undefined>,
      ])
      const tplList: TemplateItem[] | undefined = Array.isArray(tplRes?.templates)
        ? tplRes.templates
        : Array.isArray(tplRes)
          ? tplRes
          : undefined
      const secList: SecretItem[] = Array.isArray(sec) ? sec : sec?.secrets ?? []
      const prev = cacheStore.get(cacheKey)
      cacheStore.set(cacheKey, {
        ...prev,
        boxes: boxList,
        ...(tplList ? { templates: tplList } : {}),
        policy: pol,
        secrets: secList,
        portsData: prt,
        egressData: egr,
        previewsData: pv,
      })
      if (!mountedRef.current) return
      setBoxes(boxList)
      if (tplList) setTemplates(tplList)
      setPolicy(pol)
      setSecrets(secList)
      setPortsData(prt)
      setEgressData(egr)
      setPreviewsData(pv)
      setError(undefined)
    } catch (e) {
      if (mountedRef.current) setError(e instanceof Error ? e.message : String(e))
    }
  }, [cacheKey, cacheStore])

  const reloadPreviews = useCallback(async () => {
    const pv = (await api('GET', 'previews').catch(() => undefined)) as PreviewsData | undefined
    if (!pv) return
    const prev = cacheStore.get(cacheKey)
    cacheStore.set(cacheKey, { secrets: [], ...prev, previewsData: pv })
    if (mountedRef.current) setPreviewsData(pv)
  }, [cacheKey, cacheStore])

  // A tunnel another tab (or a slow start) is still bringing up: follow it faster than the 10 s console poll.
  useEffect(() => {
    if (!previewsData?.previews.some(p => p.status === 'starting')) return
    const timer = setTimeout(() => { void reloadPreviews() }, 2_000)
    return () => clearTimeout(timer)
  }, [previewsData, reloadPreviews])

  useEffect(() => {
    void loadAll()
    const timer = setInterval(() => { void loadAll() }, 10_000)
    return () => clearInterval(timer)
  }, [loadAll])

  useEffect(() => {
    const onOpenVm = (ev: Event) => {
      const raw = (ev as CustomEvent<
        { name?: string; subtab?: string; bindGithub?: string; filterRepo?: string; initialImage?: string; tab?: 'vms' | 'templates'; createTemplate?: boolean } | string
      >).detail
      // Also clear any pending global marker set alongside the event
      delete (window as unknown as { __dshTruebotPendingVm?: unknown }).__dshTruebotPendingVm
      if (typeof raw === 'string') {
        setTab('vms')
        setSelectedBox(raw || undefined)
        setInitialSubTab('overview')
        setNavSeq(n => n + 1)
        return
      }
      if (raw?.tab === 'templates') {
        setTab('templates')
        setSelectedBox(undefined)
        if (raw.createTemplate) {
          void loadAll()
          setStudioIntent(prev => ({
            seq: prev.seq + 1,
            github: raw.bindGithub || undefined,
            baseImage: raw.initialImage || 'sa-repo:0',
          }))
        }
        return
      }
      if (raw?.bindGithub) {
        void loadAll()
        setTab('vms')
        setSelectedBox(undefined)
        setNewVmModalState({ open: true, initialGithub: raw.bindGithub, initialImage: raw.initialImage || undefined })
        return
      }
      if (raw?.filterRepo) {
        setTab('vms')
        setSelectedBox(undefined)
        setVmFilter('all')
        setVmQuery(raw.filterRepo)
        return
      }
      const name = raw?.name
      const subtab = normalizeSubTab(raw?.subtab)
      setTab('vms')
      setSelectedBox(name || undefined)
      setInitialSubTab(subtab)
      setNavSeq(n => n + 1)
    }
    window.addEventListener('dsh-truebot:open-vm', onOpenVm)
    return () => window.removeEventListener('dsh-truebot:open-vm', onOpenVm)
  }, [loadAll])

  const vmByBox = useMemo(() => new Map((saPage?.vms ?? []).map(v => [v.id, v])), [saPage])
  const knownRepos = useMemo(
    () => repoOptions(saPage?.githubRepos ?? [], (boxes ?? []).map(b => b.repo), (saPage?.vms ?? []).map(v => v.github)),
    [saPage, boxes],
  )
  const boxNames = useMemo(() => (boxes ?? []).map(b => b.name), [boxes])
  const activeBox = useMemo(() => (selectedBox ? boxes?.find(b => b.name === selectedBox) : undefined), [boxes, selectedBox])

  const kpi = useMemo(() => {
    const list = boxes ?? []
    const running = list.filter(b => b.state === 'running').length
    const prot = list.filter(b => b.protected).length
    const groupCount = Object.keys(policy?.groups ?? {}).length
    const domainCount = Object.keys(policy?.domains ?? {}).length
    const routeCount = Object.keys(policy?.routes ?? {}).length
    const destCount = Object.keys(policy?.destinations ?? {}).length
    const claims = portsData?.claims ?? []
    const mappedPorts = claims.reduce((sum, c) => sum + (c.ports?.length ?? 0), 0)
    const denyCount = egressData?.summary?.denied ?? (egressData?.denies ?? egressData?.records ?? []).length
    const ephemeral = (saPage?.vms ?? []).filter(v => v.ephemeral && list.some(b => b.name === v.id)).length
    return { total: list.length, running, prot, ephemeral, groupCount, domainCount, routeCount, destCount, mappedPorts, denyCount }
  }, [boxes, policy, portsData, egressData, saPage])

  const filteredBoxes = useMemo(() => {
    if (!boxes) return []
    const q = vmQuery.trim().toLowerCase()
    return boxes.filter(b => {
      if (vmFilter === 'running' && b.state !== 'running') return false
      if (vmFilter === 'stopped' && b.state === 'running') return false
      if (vmFilter === 'editable' && b.protected) return false
      if (vmFilter === 'protected' && !b.protected) return false
      if (vmFilter === 'ephemeral' && !vmByBox.get(b.name)?.ephemeral) return false
      if (!q) return true
      const vm = vmByBox.get(b.name)
      return (
        b.name.toLowerCase().includes(q) ||
        b.image.toLowerCase().includes(q) ||
        (vm?.repository ?? '').toLowerCase().includes(q) ||
        (vm?.github ?? '').toLowerCase().includes(q) ||
        (vm?.ephemeral?.repository ?? '').toLowerCase().includes(q)
      )
    })
  }, [boxes, vmFilter, vmQuery, vmByBox])

  return (
    <div className="tb-page" data-truebot-page="">
      <style>{BASE_STYLES}</style>
      <style>{XTERM_CSS}</style>
      <style>{TRUEBOT_CSS}</style>

      <div className="tb-wrap">
        <header className="tb-head">
          <div className="tb-head-left">
            <h1 className="tb-head-title">VM 管理</h1>
            <p className="tb-head-sub">集中管理沙盒 VM、环境镜像模版、网络白名单/网关路由、只写密钥与交互终端。受保护实例仅只读展示。</p>
          </div>
          <div className="tb-head-actions">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setTab('templates')
                setSelectedBox(undefined)
                setStudioIntent(prev => ({ seq: prev.seq + 1 }))
              }}
              data-truebot-goto-studio=""
            >
              ＋ 构建环境模版
            </Button>
            <Button variant="ghost" size="sm" icon={<Icon name="refresh" size={14} />} onClick={() => { void loadAll() }}>
              刷新
            </Button>
            <Button variant="primary" size="sm" onClick={() => openNewVmModal()} data-truebot-new="">
              ＋ 新建 / 绑定 VM
            </Button>
          </div>
        </header>

        <FixedTabs
          label="VM 管理顶栏导航"
          tabGroup="top"
          colWidth={100}
          value={tab}
          onChange={next => {
            setTab(next)
            setSelectedBox(undefined)
          }}
          items={[
            { value: 'vms', label: 'VM 列表', id: 'tb-tab-vms', panelId: 'tb-pane-vms' },
            { value: 'templates', label: '镜像模版', id: 'tb-tab-templates', panelId: 'tb-pane-templates' },
            { value: 'envs', label: '环境变量', id: 'tb-tab-envs', panelId: 'tb-pane-envs' },
            { value: 'llm', label: 'LLM 网关', id: 'tb-tab-llm', panelId: 'tb-pane-llm' },
            { value: 'rules', label: '网络规则', id: 'tb-tab-rules', panelId: 'tb-pane-rules' },
            { value: 'secrets', label: '密钥', id: 'tb-tab-secrets', panelId: 'tb-pane-secrets' },
            { value: 'ports', label: '端口占用', id: 'tb-tab-ports', panelId: 'tb-pane-ports' },
            { value: 'netlogs', label: '网络日志', id: 'tb-tab-netlogs', panelId: 'tb-pane-netlogs' },
          ]}
        />

        {!activeBox && (
          <div className="tb-kpi-strip" data-truebot-kpi="">
            <button
              type="button"
              className="tb-kpi-card"
              data-active={tab === 'vms' && vmFilter !== 'protected' ? 'true' : undefined}
              onClick={() => { setTab('vms'); setSelectedBox(undefined); setVmFilter('all') }}
            >
              <span className="tb-kpi-label"><span>运行中 VM / 总数</span><StateDot state={kpi.running > 0 ? 'done' : 'idle'} /></span>
              <span className="tb-kpi-value">{boxes ? `${kpi.running} / ${kpi.total}` : '—'}</span>
              <span className="tb-kpi-caption">可管理 {Math.max(0, kpi.total - kpi.prot)} 台 · 点击查看全部实例</span>
            </button>

            <button
              type="button"
              className="tb-kpi-card"
              data-active={tab === 'vms' && vmFilter === 'protected' ? 'true' : undefined}
              onClick={() => { setTab('vms'); setSelectedBox(undefined); setVmFilter(prev => prev === 'protected' ? 'all' : 'protected') }}
            >
              <span className="tb-kpi-label"><span>受保护实例</span><Icon name="shield" size={14} /></span>
              <span className="tb-kpi-value">{boxes ? String(kpi.prot) : '—'}</span>
              <span className="tb-kpi-caption">只读锁定 · 变更与终端强制 403</span>
            </button>

            <button
              type="button"
              className="tb-kpi-card"
              data-active={tab === 'rules' ? 'true' : undefined}
              onClick={() => { setTab('rules'); setSelectedBox(undefined) }}
            >
              <span className="tb-kpi-label"><span>出站规则组 / 域名</span><Icon name="filter" size={14} /></span>
              <span className="tb-kpi-value">{policy ? `${kpi.groupCount} 组 · ${kpi.domainCount} 域` : '—'}</span>
              <span className="tb-kpi-caption">{kpi.routeCount} 条网关路由 · {kpi.destCount} 个直连目的地</span>
            </button>

            <button
              type="button"
              className="tb-kpi-card"
              data-active={tab === 'secrets' || tab === 'ports' || tab === 'netlogs' ? 'true' : undefined}
              onClick={() => { setTab(prev => (prev === 'secrets' ? 'ports' : prev === 'ports' ? 'netlogs' : 'secrets')); setSelectedBox(undefined) }}
            >
              <span className="tb-kpi-label"><span>托管密钥 / 端口映射</span><Icon name="settings" size={14} /></span>
              <span className="tb-kpi-value">{boxes ? `${secrets.length} 钥 · ${kpi.mappedPorts} 端口` : '—'}</span>
              <span className="tb-kpi-caption">{kpi.denyCount} 条近期拦截 · 点击切换密钥 / 端口 / 网络日志</span>
            </button>
          </div>
        )}

        {error && <p className="tb-err" role="alert">加载出错：{error}</p>}

        {!boxes ? (
          <div className="tb-card"><p className="dt-hint">正在加载沙盒实例与网络策略…</p></div>
        ) : tab === 'templates' ? (
          <TemplatesTab
            templates={templates}
            policy={policy}
            githubRepos={saPage?.githubRepos ?? []}
            repoPolicies={saPage?.repoPolicies}
            studioIntent={studioIntent}
            onConsumeStudioIntent={consumeStudioIntent}
            apiCall={api}
            superagentCall={superagent}
            onReload={loadAll}
            onCreateVmWithTemplate={(image, targetGithub) =>
              openNewVmModal({
                initialImage: image,
                ...(targetGithub ? { initialGithub: targetGithub } : {}),
              })
            }
            renderTerminal={boxName => {
              const found = boxes.find(b => b.name === boxName)
              const builderBox: Box = found ?? {
                name: boxName,
                state: 'running',
                image: 'sa-repo:0',
                allow: ['pkg-build'],
                memoryMB: null,
                startedAt: null,
                ports: [],
              }
              return <TerminalPanel box={builderBox} terminalOnly title={`构建容器终端 (${boxName})`} />
            }}
            renderNativeConversation={renderNativeConversation}
          />
        ) : tab === 'vms' ? (
          activeBox ? (
            <VmDetailView
              box={activeBox}
              vm={vmByBox.get(activeBox.name)}
              saPage={saPage}
              policy={policy}
              previewsData={previewsData}
              portsCache={portsCache}
              initialSubTab={initialSubTab}
              navSeq={navSeq}
              onBack={() => setSelectedBox(undefined)}
              onReload={loadAll}
              onPreviewsChanged={reloadPreviews}
              onOpenRepo={(repo, next) => {
                setRepoFocus(prev => ({ repo, seq: (prev?.seq ?? 0) + 1 }))
                setTab(next)
                setSelectedBox(undefined)
              }}
            />
          ) : (
            <div className="tb-card tb-card-flush" data-truebot-vmlist="">
              <div className="tb-card-bar">
                <h3 className="tb-sec-title">
                  <span>沙盒实例列表</span>
                  <span className="tb-count">{filteredBoxes.length}</span>
                </h3>
                <div className="tb-inline">
                  <Input
                    icon={<Icon name="search" size={14} />}
                    style={{ width: 210 }}
                    value={vmQuery}
                    onChange={e => setVmQuery(e.target.value)}
                    placeholder="搜索 VM / 仓库 / 镜像…"
                    aria-label="搜索 VM"
                  />
                  <Select
                    style={{ width: 156 }}
                    aria-label="状态筛选"
                    value={vmFilter}
                    onChange={e => setVmFilter(e.target.value as VmFilter)}
                  >
                    <option value="all">全部实例 ({boxes.length})</option>
                    <option value="running">运行中 ({kpi.running})</option>
                    <option value="stopped">已停止 ({boxes.length - kpi.running})</option>
                    <option value="editable">可管理实例 ({boxes.length - kpi.prot})</option>
                    <option value="protected">受保护只读 ({kpi.prot})</option>
                    <option value="ephemeral">临时 VM ({kpi.ephemeral})</option>
                  </Select>
                </div>
              </div>

              {filteredBoxes.length === 0 ? (
                <EmptyState
                  title={boxes.length === 0 ? '还没有任何沙盒 VM' : '没有匹配当前筛选条件的实例'}
                  description={boxes.length === 0 ? '点击右上角「＋ 新建 / 绑定 VM」创建绑定仓库的最小化 Worker VM 或自定义容器。' : '可清除搜索词或切换回「全部实例」查看所有沙盒容器。'}
                  action={
                    boxes.length === 0 ? (
                      <Button variant="primary" size="sm" onClick={() => openNewVmModal()}>＋ 新建 / 绑定 VM</Button>
                    ) : (
                      <Button variant="outline" size="sm" onClick={() => { setVmFilter('all'); setVmQuery('') }}>重置筛选</Button>
                    )
                  }
                />
              ) : (
                <div className="tb-table-wrap">
                  <table className="tb-table">
                    <thead>
                      <tr>
                        <th>VM 名称</th>
                        <th>状态</th>
                        <th>绑定仓库 / 镜像</th>
                        <th className="tb-num">内存</th>
                        <th className="tb-num">宿主机端口</th>
                        <th>出站规则</th>
                        <th className="tb-actions-cell">快捷直达</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredBoxes.map(box => {
                        const vm = vmByBox.get(box.name)
                        return (
                          <tr
                            key={box.name}
                            className="tb-row-click"
                            data-truebot-box={box.name}
                            data-truebot-blocked={box.blocked ? 'true' : undefined}
                            onClick={() => openBox(box.name, 'overview')}
                          >
                            <td>
                              <div className="tb-inline">
                                <StateDot state={dotState(box.state)} />
                                <strong className="tb-mono">{box.name}</strong>
                                {box.docker && <Tag tone="quiet">Docker</Tag>}
                                {box.protected && <Tag tone="outline" title="受保护 · 只读">只读</Tag>}
                                {vm?.restartNeeded && <Tag tone="warning">需重启加载</Tag>}
                                {vm?.ephemeral && (
                                  <Tag
                                    tone="info"
                                    title={`临时 VM · 工单 ${vm.ephemeral.ticketId} · 仓库 ${vm.ephemeral.repository} · 模版 ${vm.ephemeral.template}（结单后自动回收）`}
                                  >
                                    临时 · #{(vm.ephemeral.ticketId.split(':').pop() ?? '').slice(0, 6)}
                                  </Tag>
                                )}
                              </div>
                            </td>
                            <td>
                              <span data-truebot-state={box.state}>
                                <Tag tone={box.state === 'running' ? 'success' : 'quiet'}>{box.state}</Tag>
                              </span>
                            </td>
                            <td>
                              {vm?.github ? (
                                <span>{vm.github} <span className="dt-hint tb-mono">({box.image})</span></span>
                              ) : vm?.repository ? (
                                <span>{vm.repository} <span className="dt-hint tb-mono">({box.image})</span></span>
                              ) : (
                                <span className="tb-mono">{box.image}</span>
                              )}
                            </td>
                            <td className="tb-mono tb-num">
                              {vm?.memory ? `${mib(vm.memory.usedBytes)} / ${mib(vm.memory.totalBytes)}` : box.memoryMB ? `${box.memoryMB} MiB` : '—'}
                            </td>
                            <td className="tb-mono tb-num">
                              {box.ports.length ? box.ports.map(p => `:${p.host}`).join(', ') : '—'}
                            </td>
                            <td>
                              <div className="tb-chips">
                                {box.allow.slice(0, 3).map(r => <Tag key={r} tone="quiet">{r}</Tag>)}
                                {box.allow.length > 3 && <Tag tone="quiet">+{box.allow.length - 3}</Tag>}
                                {box.allow.length === 0 && <span className="dt-hint">—</span>}
                              </div>
                            </td>
                            <td className="tb-actions-cell" onClick={e => e.stopPropagation()}>
                              <span className="tb-btn-group">
                                <button type="button" data-vm-jump="overview" onClick={() => openBox(box.name, 'overview')}>概览</button>
                                {!box.protected && (
                                  <button type="button" data-vm-jump="terminal" onClick={() => openBox(box.name, 'terminal')}>终端</button>
                                )}
                                <button type="button" data-vm-jump="network" onClick={() => openBox(box.name, 'network')}>网络</button>
                                <button type="button" data-vm-jump="logs" onClick={() => openBox(box.name, 'logs')}>日志</button>
                              </span>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )
        ) : tab === 'envs' ? (
          <RepoEnvsTab knownRepos={knownRepos} focus={repoFocus} />
        ) : tab === 'llm' ? (
          <LlmGatewayTab knownRepos={knownRepos} secrets={secrets} focus={repoFocus} />
        ) : tab === 'rules' ? (
          <RulesTab policy={policy} secrets={secrets} onReload={loadAll} />
        ) : tab === 'secrets' ? (
          <SecretsTab secrets={secrets} onReload={loadAll} />
        ) : tab === 'ports' ? (
          <PortClaimsTab portsData={portsData} previewsData={previewsData} boxes={boxes} onOpenBox={openBox} onPreviewsChanged={reloadPreviews} />
        ) : (
          <NetworkTrafficPanel boxes={boxNames} initial={egressData} />
        )}
      </div>

      {newVmModalState.open && (
        <NewVmModal
          repos={saPage?.repos ?? []}
          githubRepos={saPage?.githubRepos ?? []}
          repoPolicies={saPage?.repoPolicies}
          templates={templates}
          vms={saPage?.vms ?? []}
          boxes={boxes ?? []}
          policy={policy}
          initialGithub={newVmModalState.initialGithub}
          initialImage={newVmModalState.initialImage}
          onClose={() => setNewVmModalState({ open: false })}
          onOpenStudio={opts => {
            setTab('templates')
            setSelectedBox(undefined)
            setStudioIntent(prev => ({
              seq: prev.seq + 1,
              github: opts?.github,
              baseImage: opts?.baseImage,
            }))
          }}
          onDone={async createdName => {
            await loadAll()
            setTab('vms')
            setSelectedBox(undefined)
            setVmFilter('all')
            setVmQuery('')
            void createdName
          }}
        />
      )}
    </div>
  )
}

function RackIcon({ size }: SidebarPanelIconOwnerProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="4" y="4" width="16" height="6" rx="1.5" />
      <rect x="4" y="14" width="16" height="6" rx="1.5" />
      <path d="M8 7h.01M8 17h.01" />
    </svg>
  )
}

type ClientContext = Context & { slots: any; sessions: ISessions }
export const inject = ['slots', 'sessions']

function BuilderSessionMount({
  ctx,
  dshSessionId,
  SessionProvider,
  renderSlot,
}: {
  ctx: ClientContext
  dshSessionId: string
  SessionProvider: ComponentType<{ session: SessionReference | undefined; children?: ReactNode }>
  renderSlot: (name: 'truebot.builder.conversation', props: Record<string, never>) => ReactNode
}) {
  const [ref, setRef] = useState<SessionReference>()

  useEffect(() => {
    let disposed = false
    let currentRef: SessionReference | undefined

    const acquire = async () => {
      const sid = dshSessionId as SessionId
      for (let attempt = 0; attempt < 8 && !disposed; attempt++) {
        const snap = ctx.sessions.list.getSnapshot()
        if (snap.ready && snap.byId[sid]) break
        await ctx.sessions.refresh().catch(() => {})
        if (disposed) return
        const after = ctx.sessions.list.getSnapshot()
        if (after.ready && after.byId[sid]) break
        await new Promise(resolve => setTimeout(resolve, 250))
      }
      if (disposed) return
      try {
        currentRef = ctx.sessions.retain(sid, { source: 'truebotBuilder' })
        setRef(currentRef)
      } catch {
        /* wait for session availability */
      }
    }

    void acquire()
    return () => {
      disposed = true
      setRef(undefined)
      currentRef?.release()
    }
  }, [ctx, dshSessionId])

  return (
    <div className="tb-native-conv" data-truebot-native-session={dshSessionId}>
      {ref ? (
        <SessionProvider session={ref}>
          {renderSlot('truebot.builder.conversation', {})}
        </SessionProvider>
      ) : (
        <div className="tb-empty" style={{ margin: 'auto 0' }}>
          <p className="tb-empty-title">正在连接原生 DSH 构建会话…</p>
        </div>
      )}
    </div>
  )
}

function BuilderConversationSlot(props: {
  sessionId?: SessionId
  useSession: (selector: (s: any) => any) => any
  useSessions: (selector: (s: any) => any) => any
  useConversation: (selector: (s: any) => any) => any
  renderFactorySlot: (name: string, ownerProps: Record<string, unknown>) => ReactNode
}) {
  const { sessionId, useSession, useSessions, useConversation, renderFactorySlot } = props
  const session = useSession(s => s)
  const conversation = useConversation(s => s)
  const shellPhase =
    session === undefined || conversation === undefined
      ? 'blank'
      : (conversation.activeTargets?.size ?? 0) > 0 || (!session.blank && !session.awaitingFirstTurn) || session.running
        ? 'active'
        : session.promptAttempted
          ? 'engaging'
          : 'blank'
  const openState = session?.openState
  const summaryBlank = useSessions(s => (sessionId === undefined ? undefined : s.byId[sessionId]?.blank))
  const settling = sessionId !== undefined && shellPhase === 'blank' && openState === 'loading' && summaryBlank !== true
  const hero = sessionId === undefined || (shellPhase === 'blank' && (openState === 'open' || summaryBlank === true))
  const phase = settling ? 'settling' : hero ? 'hero' : 'active'
  return <>{renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero })}</>
}

/** Registers the sidebar entry 「VM 管理」 and its full console. */
export function apply(ctx: ClientContext): void {
  const cache = new Map<string, TruebotSnapshot>()
  ctx.slots.inject('main', function* () {
    yield ctx.slots.register(
      {
        name: 'main',
        key: PANEL_ID,
        locale: NS,
        children: {
          'truebot.builder.conversation': {
            kind: 'single',
            scope: 'session-maybe',
          },
        },
        inject: () => ({}),
      },
      (slotProps: {
        SessionProvider: ComponentType<{ session: SessionReference | undefined; children?: ReactNode }>
        renderSlot: (name: 'truebot.builder.conversation', props: Record<string, never>) => ReactNode
      }) => (
        <TruebotConsole
          cache={cache}
          renderNativeConversation={dshSessionId => (
            <BuilderSessionMount
              ctx={ctx}
              dshSessionId={dshSessionId}
              SessionProvider={slotProps.SessionProvider}
              renderSlot={slotProps.renderSlot}
            />
          )}
        />
      ),
    )
    yield ctx.slots.register({ name: 'truebot.builder.conversation' }, BuilderConversationSlot as never)
  })
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 11, label: () => 'VM 管理' }, RackIcon),
  )
}

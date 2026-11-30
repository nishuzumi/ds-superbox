import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Icon, Input, Modal, SegmentedControl, Switch, Tag } from '../../dsh-superagent/src/client/controls.tsx'
import { api, ConfirmModal, copyTextSafe, EmptyState, errText, fmtTime, Select } from './ui-shared.tsx'
import { isRepoSlug, repoEnvKeyError, repoOptions, syncText } from './repo-envs.tsx'

export interface LlmUpstream {
  id: string
  label?: string
  routeName?: string
  upstream: string
  pathPrefix?: string
  header?: string
  prefix?: string
  secret?: string
  models?: string[]
  defaultModel?: string | null
  enabled?: boolean
  updatedAt?: string
  source?: 'custom' | 'synced'
}
export interface LlmKey {
  id: string
  name: string
  repo: string
  upstreamId: string
  allowedModels?: string[]
  enabled?: boolean
  expiresAt?: string | null
  keyPrefix?: string
  createdAt?: string
}
interface GatewayView { gatewayBaseUrl?: string; upstreams?: LlmUpstream[]; keys?: LlmKey[] }
interface CreatedKey { key?: LlmKey; plaintextKey: string; endpoint: string; syncedBoxes?: string[]; failedBoxes?: string[]; injected?: boolean }
type ModelScope = 'all' | 'pick'

const DEFAULT_BASE_URL = 'http://172.30.0.1:3427/llm'
const MODEL_SCOPES: readonly { value: ModelScope; label: string }[] = [
  { value: 'all', label: '全部模型（不限制）' },
  { value: 'pick', label: '仅允许勾选模型' },
]

/** Comma / newline separated list → distinct trimmed names. */
export function parseList(text: string): string[] {
  return [...new Set(text.split(/[,\n]/).map(s => s.trim()).filter(Boolean))]
}

/** First `max` models for a table cell plus the hidden remainder count. */
export function modelPreview(models: readonly string[], max = 2): { shown: string[]; rest: number } {
  return { shown: models.slice(0, max), rest: Math.max(0, models.length - max) }
}

/** Model used in the one-time usage snippets: first allowed → upstream default → first upstream model → fallback. */
export function exampleModel(allowed: readonly string[], upstream?: Pick<LlmUpstream, 'models' | 'defaultModel'>): string {
  return allowed[0] || upstream?.defaultModel || upstream?.models?.[0] || 'gpt-5-mini'
}

/** Split a saved whitelist into checkable models of the upstream and manually typed extras. */
export function splitAllowed(allowed: readonly string[], available: readonly string[]): { checked: string[]; extra: string[] } {
  const known = new Set(available)
  return { checked: allowed.filter(m => known.has(m)), extra: allowed.filter(m => !known.has(m)) }
}

function useCopy(): [string | null, (id: string, text: string) => void] {
  const [copied, setCopied] = useState<string | null>(null)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const copy = useCallback((id: string, text: string) => {
    void copyTextSafe(text).then(ok => {
      setCopied(ok ? id : `!${id}`)
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setCopied(null), 1600)
    })
  }, [])
  return [copied, copy]
}

function CopyButton({ id, text, copied, onCopy, label = '复制' }: { id: string; text: string; copied: string | null; onCopy: (id: string, text: string) => void; label?: string }) {
  return (
    <Button variant="outline" size="sm" className="tb-copy-btn" icon={<Icon name="copy" size={13} />} onClick={() => onCopy(id, text)} data-truebot-copy={id}>
      {copied === id ? '已复制' : copied === `!${id}` ? '失败' : label}
    </Button>
  )
}

function ModelChips({ models, defaultModel, max = 2 }: { models: readonly string[]; defaultModel?: string | null; max?: number }) {
  const ordered = defaultModel && models.includes(defaultModel) ? [defaultModel, ...models.filter(m => m !== defaultModel)] : models
  const { shown, rest } = modelPreview(ordered, max)
  return (
    <span className="tb-chips tb-chips-nowrap" title={ordered.join('\n')}>
      {shown.map(m => (
        <span key={m} className="tb-model-chip tb-mono" data-default={m === defaultModel ? 'true' : undefined}>
          {m === defaultModel && <span className="tb-model-default">默认</span>}{m}
        </span>
      ))}
      {rest > 0 && <span className="tb-model-more">+{rest}</span>}
    </span>
  )
}

export function LlmGatewayTab({ knownRepos, secrets, focus }: {
  knownRepos: readonly string[]
  secrets: readonly { name: string }[]
  focus?: { repo: string; seq: number }
}) {
  const [gw, setGw] = useState<GatewayView | undefined>()
  const [loadErr, setLoadErr] = useState('')
  const seq = useRef(0)

  const load = useCallback(async () => {
    const mine = ++seq.current
    try {
      const res = (await api('GET', 'llm-gateway')) as GatewayView
      if (mine !== seq.current) return
      setGw(res && typeof res === 'object' ? res : {})
      setLoadErr('')
    } catch (e) {
      if (mine === seq.current) setLoadErr(errText(e))
    }
  }, [])
  useEffect(() => { void load() }, [load])

  const repos = useMemo(() => repoOptions(knownRepos, (gw?.keys ?? []).map(k => k.repo), focus?.repo ? [focus.repo] : []), [knownRepos, gw?.keys, focus?.repo])

  return (
    <div className="tb-llm" data-truebot-llm="">
      {!gw && loadErr ? (
        <div className="tb-card">
          <EmptyState
            title="当前 sa-control 暂不支持 LLM 网关"
            description={`升级 truebot 控制面后即可配置上游与 Repo Key（${loadErr}）。`}
            action={<Button variant="outline" size="sm" onClick={() => { void load() }}>重试</Button>}
          />
        </div>
      ) : !gw ? (
        <div className="tb-card"><p className="dt-hint">正在加载 LLM 网关配置…</p></div>
      ) : (
        <GatewayPane gw={gw} repos={repos} secrets={secrets} focusRepo={focus} onReload={load} />
      )}
    </div>
  )
}

function GatewayPane({ gw, repos, secrets, focusRepo, onReload }: {
  gw: GatewayView
  repos: readonly string[]
  secrets: readonly { name: string }[]
  focusRepo?: { repo: string; seq: number }
  onReload: () => Promise<void>
}) {
  const [copied, copy] = useCopy()
  const [upstreamModal, setUpstreamModal] = useState<{ entry?: LlmUpstream } | null>(null)
  const [keyModal, setKeyModal] = useState<{ entry?: LlmKey } | null>(null)
  const [confirm, setConfirm] = useState<{ title: string; text: string; run: () => Promise<void> } | null>(null)
  const [repoFilter, setRepoFilter] = useState(focusRepo?.repo ?? '')
  const [rowErr, setRowErr] = useState('')
  const [toggling, setToggling] = useState<string | null>(null)
  useEffect(() => { if (focusRepo?.repo) setRepoFilter(focusRepo.repo) }, [focusRepo?.repo, focusRepo?.seq])

  const baseUrl = gw.gatewayBaseUrl || DEFAULT_BASE_URL
  const upstreams = gw.upstreams ?? []
  const keys = gw.keys ?? []
  const shownKeys = repoFilter ? keys.filter(k => k.repo === repoFilter) : keys

  const toggleKey = async (k: LlmKey, enabled: boolean) => {
    setToggling(k.id)
    setRowErr('')
    try {
      await api('PATCH', `llm-gateway/keys/${encodeURIComponent(k.id)}`, { enabled })
      await onReload()
    } catch (e) {
      setRowErr(`${k.name}：${errText(e)}`)
    } finally {
      setToggling(null)
    }
  }

  return (
    <>
      <div className="tb-llm-banner" data-truebot-llm-banner="">
        <span className="tb-llm-banner-text">
          模型路由同步自 DSH，签发 Repo Key 即可供沙盒调用；密钥与上游凭据注入权限最高。
        </span>
        <span className="tb-llm-url">
          <span className="dt-hint">LLM 网关 Base URL</span>
          <code className="tb-mono" data-truebot-llm-base="">{baseUrl}</code>
          <CopyButton id="base" text={baseUrl} copied={copied} onCopy={copy} />
        </span>
      </div>

      <div className="tb-card tb-card-flush" data-truebot-llm-upstreams="">
        <div className="tb-card-bar">
          <h3 className="tb-sec-title"><span>LLM 上游网关</span><span className="tb-count">{upstreams.length}</span></h3>
          <Button variant="outline" size="sm" onClick={() => setUpstreamModal({})} data-truebot-llm-new-upstream="">＋ 新增上游</Button>
        </div>
        {upstreams.length === 0 ? (
          <EmptyState title="暂无上游" description="新增上游后，VM 内程序可通过网关 Base URL 访问模型，真实上游 Key 只保存在网关侧。" />
        ) : (
          <div className="tb-table-wrap">
            <table className="tb-table tb-table-fixed">
              <colgroup>
                <col style={{ width: '18%' }} />
                <col style={{ width: '22%' }} />
                <col style={{ width: '14%' }} />
                <col />
                <col style={{ width: 72 }} />
                <col style={{ width: 108 }} />
              </colgroup>
              <thead><tr><th>名称</th><th>上游地址</th><th>鉴权 / 密钥</th><th>可用模型</th><th>状态</th><th className="tb-actions-cell">操作</th></tr></thead>
              <tbody>
                {upstreams.map(u => {
                  const models = u.models ?? []
                  return (
                    <tr key={u.id} data-llm-upstream={u.id}>
                      <td>
                        <div className="tb-ellipsis" title={u.label ?? u.id}><strong>{u.label ?? u.id}</strong></div>
                        <div className="tb-sub-meta tb-nowrap">
                          <span className="tb-mono">{u.id}</span>
                          <Tag tone={u.source === 'synced' ? 'info' : 'quiet'}>{u.source === 'synced' ? 'DSH 同步' : '自定义'}</Tag>
                        </div>
                      </td>
                      <td className="tb-mono tb-ellipsis" title={`${u.upstream}${u.pathPrefix ?? ''}`}>
                        {u.upstream}<span className="tb-muted">{u.pathPrefix ?? ''}</span>
                      </td>
                      <td>
                        <div className="tb-mono tb-ellipsis">{u.header ?? 'authorization'}</div>
                        <div className="tb-sub-meta tb-nowrap">{u.secret ? <>密钥 <span className="tb-mono">{u.secret}</span></> : '未关联密钥'}</div>
                      </td>
                      <td data-llm-upstream-models={models.length}>
                        {models.length
                          ? <><ModelChips models={models} defaultModel={u.defaultModel} max={1} /><div className="tb-sub-meta tb-nowrap">共 {models.length} 个模型</div></>
                          : <span className="tb-muted">未预设（不限模型）</span>}
                      </td>
                      <td>{u.enabled === false ? <Tag tone="quiet">已停用</Tag> : <Tag tone="success">启用</Tag>}</td>
                      <td className="tb-actions-cell">
                        <span className="tb-btn-group">
                          <button type="button" onClick={() => setUpstreamModal({ entry: u })} data-llm-upstream-edit={u.id}>编辑</button>
                          <button
                            type="button"
                            className="tb-btn-danger"
                            disabled={u.source === 'synced'}
                            title={u.source === 'synced' ? '由 DSH 模型路由同步，需在「网络规则」中管理' : undefined}
                            onClick={() => setConfirm({
                              title: '删除上游',
                              text: `确定删除上游 ${u.label ?? u.id}？仍有启用中的 Repo Key 时会被拒绝。`,
                              run: async () => { await api('DELETE', `llm-gateway/upstreams/${encodeURIComponent(u.id)}`); await onReload() },
                            })}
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
      </div>

      <div className="tb-card tb-card-flush" data-truebot-llm-keys="">
        <div className="tb-card-bar">
          <h3 className="tb-sec-title"><span>Repo 级 API Key</span><span className="tb-count">{shownKeys.length}</span></h3>
          <div className="tb-inline">
            <Select style={{ width: 220 }} className="tb-mono" aria-label="按仓库筛选 Key" value={repoFilter} onChange={e => setRepoFilter(e.target.value)} data-truebot-llm-key-repo="">
              <option value="">全部仓库</option>
              {repos.map(r => <option key={r} value={r}>{r}</option>)}
            </Select>
            <Button variant="primary" size="sm" disabled={!upstreams.some(u => u.enabled !== false)} onClick={() => setKeyModal({})} data-truebot-llm-new-key="">＋ 生成 Repo Key</Button>
          </div>
        </div>
        {rowErr && <p className="tb-err tb-llm-row-err" role="alert">{rowErr}</p>}
        {shownKeys.length === 0 ? (
          <EmptyState
            title={keys.length ? '该仓库暂无 Repo Key' : '暂无 Repo Key'}
            description="为仓库生成专属网关 Key，可限定可用模型，并一键写入该仓库的环境变量。"
          />
        ) : (
          <div className="tb-table-wrap">
            <table className="tb-table tb-table-fixed">
              <colgroup>
                <col style={{ width: '15%' }} />
                <col style={{ width: '18%' }} />
                <col style={{ width: '14%' }} />
                <col />
                <col style={{ width: 116 }} />
                <col style={{ width: 56 }} />
                <col style={{ width: 108 }} />
              </colgroup>
              <thead><tr><th>名称</th><th>绑定仓库</th><th>目标上游</th><th>允许模型</th><th>Key 前缀</th><th>启用</th><th className="tb-actions-cell">操作</th></tr></thead>
              <tbody>
                {shownKeys.map(k => {
                  const allowed = k.allowedModels ?? []
                  const up = upstreams.find(u => u.id === k.upstreamId)
                  const available = up?.models ?? []
                  return (
                    <tr key={k.id} data-llm-key={k.id}>
                      <td className="tb-ellipsis" title={k.name}>
                        <strong>{k.name}</strong>
                        <div className="tb-sub-meta tb-nowrap">{fmtTime(k.createdAt)}</div>
                      </td>
                      <td className="tb-mono tb-ellipsis" title={k.repo}>{k.repo}</td>
                      <td className="tb-ellipsis" title={k.upstreamId}>{up?.label ?? k.upstreamId}</td>
                      <td data-llm-key-models={allowed.length ? 'list' : 'all'}>
                        {allowed.length
                          ? <ModelChips models={allowed} max={1} />
                          : <span title={available.join('\n') || undefined}>全部模型{available.length ? <span className="tb-muted">（共 {available.length} 个可用）</span> : null}</span>}
                      </td>
                      <td className="tb-mono tb-nowrap">{k.keyPrefix ? `${k.keyPrefix}…` : '—'}</td>
                      <td>
                        <Switch
                          checked={k.enabled !== false}
                          disabled={toggling === k.id}
                          onChange={next => { void toggleKey(k, next) }}
                          label={`启用 ${k.name}`}
                        />
                      </td>
                      <td className="tb-actions-cell">
                        <span className="tb-btn-group">
                          <button type="button" onClick={() => setKeyModal({ entry: k })} data-llm-key-edit={k.id}>编辑</button>
                          <button
                            type="button"
                            className="tb-btn-danger"
                            onClick={() => setConfirm({
                              title: '吊销 Repo Key',
                              text: `确定永久吊销 ${k.name}（${k.repo}）？使用此 Key 的程序将立即无法访问网关。`,
                              run: async () => { await api('DELETE', `llm-gateway/keys/${encodeURIComponent(k.id)}`); await onReload() },
                            })}
                            data-llm-key-revoke={k.id}
                          >
                            吊销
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
      </div>

      {upstreamModal && (
        <UpstreamModal
          entry={upstreamModal.entry}
          existing={upstreams.map(u => u.id)}
          secrets={secrets}
          onClose={() => setUpstreamModal(null)}
          onSaved={async () => { setUpstreamModal(null); await onReload() }}
        />
      )}
      {keyModal && (
        <KeyModal
          entry={keyModal.entry}
          repos={repos}
          initialRepo={repoFilter}
          upstreams={upstreams.filter(u => u.enabled !== false || u.id === keyModal.entry?.upstreamId)}
          onClose={() => setKeyModal(null)}
          onSaved={onReload}
        />
      )}
      {confirm && <ConfirmModal title={confirm.title} text={confirm.text} onClose={() => setConfirm(null)} onConfirm={confirm.run} />}
    </>
  )
}

function UpstreamModal({ entry, existing, secrets, onClose, onSaved }: {
  entry?: LlmUpstream
  existing: readonly string[]
  secrets: readonly { name: string }[]
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const synced = entry?.source === 'synced'
  const [id, setId] = useState(entry?.id ?? '')
  const [label, setLabel] = useState(entry?.label ?? '')
  const [upstream, setUpstream] = useState(entry?.upstream ?? '')
  const [pathPrefix, setPathPrefix] = useState(entry?.pathPrefix ?? '/v1')
  const [header, setHeader] = useState(entry?.header ?? 'authorization')
  const [prefix, setPrefix] = useState(entry ? (entry.prefix ?? '') : 'Bearer ')
  const [secret, setSecret] = useState(entry?.secret ?? '')
  const [apiKey, setApiKey] = useState('')
  const [models, setModels] = useState((entry?.models ?? []).join(', '))
  const [defaultModel, setDefaultModel] = useState(entry?.defaultModel ?? '')
  const [enabled, setEnabled] = useState(entry?.enabled !== false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const secretNames = useMemo(() => [...new Set([...(entry?.secret ? [entry.secret] : []), ...secrets.map(s => s.name)])], [entry?.secret, secrets])
  const list = synced ? entry?.models ?? [] : parseList(models)
  const defaultChoices = list.includes(defaultModel) || !defaultModel ? list : [defaultModel, ...list]

  const save = async () => {
    const uid = id.trim()
    if (!entry) {
      if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(uid) || uid === 'llm') { setErr('ID 须为小写字母、数字或连字符（1–31 位），且不能为 llm'); return }
      if (existing.includes(uid)) { setErr(`ID ${uid} 已存在`); return }
    }
    let url: URL
    try { url = new URL(upstream.trim()) } catch { setErr('请输入完整的上游 URL，例如 https://api.openai.com'); return }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) { setErr('上游 URL 仅支持 http(s)，且不能含账号、查询串或锚点'); return }
    const pp = pathPrefix.trim()
    if (pp && !/^\/(?:[A-Za-z0-9_~-]+\/)*[A-Za-z0-9_~-]+$/.test(pp)) { setErr('Path Prefix 形如 /v1 或 /api/v1'); return }
    const h = header.trim().toLowerCase()
    if (!/^[a-z0-9-]+$/.test(h)) { setErr('鉴权头仅含小写字母、数字或连字符'); return }
    const dm = defaultModel.trim()
    // DSH-synced model lists are merged live from the DSH catalog; only custom upstreams persist their own list.
    const body: Record<string, unknown> = { upstream: upstream.trim(), pathPrefix: pp, header: h, prefix, enabled }
    if (!synced) body.models = list
    if (label.trim()) body.label = label.trim()
    if (secret) body.secret = secret
    if (apiKey) body.apiKey = apiKey
    if (dm) body.defaultModel = dm
    else if (entry) body.defaultModel = null
    setBusy(true)
    setErr('')
    try {
      await api('PUT', `llm-gateway/upstreams/${encodeURIComponent(entry?.id ?? uid)}`, body)
      await onSaved()
    } catch (e) {
      setErr(errText(e))
      setBusy(false)
    }
  }

  const effectiveSecret = secret || `llm-${entry?.id ?? (id.trim() || '<id>')}`
  return (
    <Modal
      open
      className="tb-modal tb-modal-wide"
      onClose={busy ? () => {} : onClose}
      title={entry ? `编辑上游 · ${entry.label ?? entry.id}` : '新增上游'}
      closeLabel="关闭"
      footer={<><Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button><Button variant="primary" disabled={busy} onClick={() => { void save() }} data-truebot-llm-upstream-save="">{busy ? '保存中…' : '保存上游'}</Button></>}
    >
      <div className="tb-form" data-truebot-llm-upstream-modal="">
        <div className="tb-form-grid">
          <label className="tb-field">
            <span>ID{entry ? '（锁定）' : ''}</span>
            <Input className="tb-mono" value={id} disabled={Boolean(entry)} readOnly={Boolean(entry)} onChange={e => setId(e.target.value.toLowerCase())} placeholder="openai" />
          </label>
          <label className="tb-field">
            <span>名称</span>
            <Input value={label} maxLength={120} onChange={e => setLabel(e.target.value)} placeholder="OpenAI 官方" />
          </label>
        </div>
        <div className="tb-form-grid tb-form-grid-wide">
          <label className="tb-field">
            <span>Upstream URL</span>
            <Input className="tb-mono" value={upstream} onChange={e => setUpstream(e.target.value)} placeholder="https://api.openai.com" data-truebot-llm-upstream-url="" />
          </label>
          <label className="tb-field">
            <span>Path Prefix</span>
            <Input className="tb-mono" value={pathPrefix} onChange={e => setPathPrefix(e.target.value)} placeholder="/v1" />
          </label>
        </div>
        <div className="tb-form-grid">
          <label className="tb-field">
            <span>鉴权头</span>
            <Input className="tb-mono" value={header} onChange={e => setHeader(e.target.value)} placeholder="authorization / x-api-key" />
          </label>
          <label className="tb-field">
            <span>值前缀</span>
            <Input className="tb-mono" value={prefix} onChange={e => setPrefix(e.target.value)} placeholder="Bearer （x-api-key 留空）" />
          </label>
        </div>
        <div className="tb-form-grid">
          <label className="tb-field">
            <span>关联密钥</span>
            <Select className="tb-mono" value={secret} onChange={e => setSecret(e.target.value)} aria-label="关联密钥">
              {entry?.secret
                ? <option value={entry.secret}>{entry.secret}</option>
                : <option value="">{`自动创建 llm-${id.trim() || '<id>'}`}</option>}
              {secretNames.filter(n => n !== entry?.secret).map(n => <option key={n} value={n}>{n}</option>)}
            </Select>
          </label>
          <label className="tb-field">
            <span>上游 API Key（只写，可选）</span>
            <Input type="password" autoComplete="off" value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder={`留空保持 ${effectiveSecret} 原值`} data-truebot-llm-upstream-key="" />
          </label>
        </div>
        {synced ? (
          <div className="tb-field" data-truebot-llm-synced-models={list.length}>
            <span>DSH 同步模型（{list.length} 个，随 DSH 配置自动更新）</span>
            {list.length
              ? <div className="tb-chips">{list.map(m => <span key={m} className="tb-model-chip tb-mono">{m}</span>)}</div>
              : <p className="dt-hint">DSH 中该 Provider 暂未配置模型。</p>}
          </div>
        ) : (
          <label className="tb-field">
            <span>允许模型（逗号分隔，留空不限）</span>
            <Input className="tb-mono" value={models} onChange={e => setModels(e.target.value)} placeholder="gpt-5.2, gpt-5-mini" />
          </label>
        )}
        <label className="tb-field">
          <span>默认模型</span>
          {defaultChoices.length ? (
            <Select className="tb-mono" value={defaultModel} aria-label="默认模型" onChange={e => setDefaultModel(e.target.value)} data-truebot-llm-default-model="">
              <option value="">不指定</option>
              {defaultChoices.map(m => <option key={m} value={m}>{m}</option>)}
            </Select>
          ) : (
            <Input className="tb-mono" value={defaultModel} onChange={e => setDefaultModel(e.target.value)} placeholder="可选" />
          )}
        </label>
        <div className="tb-switch-line">
          <span>启用此上游</span>
          <Switch checked={enabled} onChange={setEnabled} label="启用此上游" />
        </div>
        {err && <p className="tb-err" role="alert">{err}</p>}
      </div>
    </Modal>
  )
}

function KeyModal({ entry, repos, initialRepo, upstreams, onClose, onSaved }: {
  entry?: LlmKey
  repos: readonly string[]
  initialRepo: string
  upstreams: readonly LlmUpstream[]
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const startUpstream = entry?.upstreamId ?? upstreams[0]?.id ?? ''
  const startSplit = splitAllowed(entry?.allowedModels ?? [], upstreams.find(u => u.id === startUpstream)?.models ?? [])
  const [name, setName] = useState(entry?.name ?? '')
  const [repo, setRepo] = useState(entry?.repo ?? (initialRepo || repos[0] || ''))
  const [customRepo, setCustomRepo] = useState(!entry && !repos.length)
  const [upstreamId, setUpstreamId] = useState(startUpstream)
  const [scope, setScope] = useState<ModelScope>(entry?.allowedModels?.length ? 'pick' : 'all')
  const [checked, setChecked] = useState<string[]>(startSplit.checked)
  const [extra, setExtra] = useState(startSplit.extra.join(', '))
  const [inject, setInject] = useState(true)
  const [baseKey, setBaseKey] = useState('LLM_BASE_URL')
  const [apiKeyKey, setApiKeyKey] = useState('LLM_API_KEY')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [created, setCreated] = useState<CreatedKey | null>(null)
  const [copied, copy] = useCopy()

  const target = upstreams.find(u => u.id === upstreamId)
  const available = target?.models ?? []
  const allowed = scope === 'all' ? [] : [...new Set([...available.filter(m => checked.includes(m)), ...parseList(extra)])]

  const changeUpstream = (next: string) => {
    setUpstreamId(next)
    const models = upstreams.find(u => u.id === next)?.models ?? []
    setChecked(prev => prev.filter(m => models.includes(m)))
  }

  const submit = async () => {
    const r = repo.trim()
    if (!name.trim()) { setErr('请填写 Key 名称'); return }
    if (!entry && !isRepoSlug(r)) { setErr('请输入 owner/repo 格式的仓库名'); return }
    if (!upstreamId) { setErr('请选择目标上游'); return }
    if (scope === 'pick' && !allowed.length) { setErr('请至少勾选或填写一个允许模型'); return }
    const body: Record<string, unknown> = { name: name.trim(), upstreamId, allowedModels: allowed }
    if (!entry) {
      body.repo = r
      if (inject) {
        const b = baseKey.trim(), k = apiKeyKey.trim()
        const bad = (b && repoEnvKeyError(b)) || (k && repoEnvKeyError(k))
        if (bad) { setErr(bad); return }
        if (b && b === k) { setErr('两个环境变量名不能相同'); return }
        body.injectToRepoEnv = { ...(b ? { baseUrlKey: b } : {}), ...(k ? { apiKeyKey: k } : {}) }
      }
    }
    setBusy(true)
    setErr('')
    try {
      if (entry) {
        await api('PATCH', `llm-gateway/keys/${encodeURIComponent(entry.id)}`, body)
        await onSaved()
        onClose()
        return
      }
      const res = (await api('POST', 'llm-gateway/keys', body)) as CreatedKey
      setCreated(res)
      await onSaved()
    } catch (e) {
      setErr(errText(e))
    } finally {
      setBusy(false)
    }
  }

  if (created) {
    const model = exampleModel(allowed, target)
    const curl = `curl ${created.endpoint}/chat/completions \\\n  -H "Authorization: Bearer ${created.plaintextKey}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${model}","messages":[{"role":"user","content":"hi"}]}'`
    const sdk = `from openai import OpenAI\nclient = OpenAI(base_url="${created.endpoint}", api_key="${created.plaintextKey}")\nclient.chat.completions.create(model="${model}", messages=[{"role": "user", "content": "hi"}])`
    const synced = created.syncedBoxes?.length ?? 0
    const failed = created.failedBoxes?.length ?? 0
    const injectNotice = (created.injected || synced > 0 || failed > 0)
      ? syncText({ syncedBoxes: created.syncedBoxes, failedBoxes: created.failedBoxes }, `已写入 ${repo} 环境变量`)
      : null
    return (
      <Modal
        open
        className="tb-modal tb-modal-wide"
        onClose={onClose}
        title="Repo Key 已生成"
        closeLabel="关闭"
        footer={<Button variant="primary" onClick={onClose} data-truebot-llm-key-done="">我已保存，关闭</Button>}
      >
        <div className="tb-form" data-truebot-llm-key-once="">
          <p className="tb-once-warn" role="alert">明文 Key 仅展示本次，关闭后无法再次查看。</p>
          <div className="tb-field">
            <span>API Key</span>
            <div className="tb-once-row"><code className="tb-mono tb-once-code" data-truebot-llm-plaintext="">{created.plaintextKey}</code><CopyButton id="key" text={created.plaintextKey} copied={copied} onCopy={copy} /></div>
          </div>
          <div className="tb-field">
            <span>LLM_BASE_URL</span>
            <div className="tb-once-row"><code className="tb-mono tb-once-code">{created.endpoint}</code><CopyButton id="endpoint" text={created.endpoint} copied={copied} onCopy={copy} /></div>
          </div>
          {injectNotice && (
            <p className={injectNotice.kind === 'err' ? 'tb-err' : 'tb-ok'}>{injectNotice.text}</p>
          )}
          <div className="tb-field">
            <span className="tb-once-label">curl<CopyButton id="curl" text={curl} copied={copied} onCopy={copy} /></span>
            <pre className="tb-code-pre">{curl}</pre>
          </div>
          <div className="tb-field">
            <span className="tb-once-label">OpenAI SDK (Python)<CopyButton id="sdk" text={sdk} copied={copied} onCopy={copy} /></span>
            <pre className="tb-code-pre">{sdk}</pre>
          </div>
        </div>
      </Modal>
    )
  }

  return (
    <Modal
      open
      className="tb-modal tb-modal-wide"
      onClose={busy ? () => {} : onClose}
      title={entry ? `编辑 Repo Key · ${entry.name}` : '生成 Repo Key'}
      closeLabel="关闭"
      footer={<><Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button><Button variant="primary" disabled={busy} onClick={() => { void submit() }} data-truebot-llm-key-create="">{busy ? '保存中…' : entry ? '保存修改' : '生成 Key'}</Button></>}
    >
      <div className="tb-form" data-truebot-llm-key-modal="">
        <label className="tb-field">
          <span>Key 名称</span>
          <Input value={name} maxLength={120} onChange={e => setName(e.target.value)} placeholder="例如 ci-bot" data-truebot-llm-key-name="" />
        </label>
        <div className="tb-form-grid">
          <label className="tb-field">
            <span>绑定仓库{entry ? '（锁定）' : ''}</span>
            {entry ? (
              <Input className="tb-mono" value={repo} disabled readOnly />
            ) : customRepo ? (
              <Input className="tb-mono" value={repo} onChange={e => setRepo(e.target.value)} placeholder="owner/repo" data-truebot-llm-key-repo-input="" />
            ) : (
              <Select className="tb-mono" value={repo} aria-label="绑定仓库" onChange={e => { if (e.target.value === '__other__') { setCustomRepo(true); setRepo('') } else setRepo(e.target.value) }}>
                {repos.map(r => <option key={r} value={r}>{r}</option>)}
                <option value="__other__">＋ 手动输入…</option>
              </Select>
            )}
          </label>
          <label className="tb-field">
            <span>目标上游</span>
            <Select value={upstreamId} aria-label="目标上游" onChange={e => changeUpstream(e.target.value)} data-truebot-llm-key-upstream="">
              {upstreams.map(u => <option key={u.id} value={u.id}>{u.label ?? u.id}{u.models?.length ? `（${u.models.length} 个模型）` : ''}</option>)}
            </Select>
          </label>
        </div>
        <div className="tb-field" data-truebot-llm-key-models={available.length}>
          <span>模型权限</span>
          <SegmentedControl label="模型权限" options={MODEL_SCOPES} value={scope} onChange={setScope} />
          {scope === 'all' ? (
            <p className="dt-hint" title={available.join('\n') || undefined}>
              {available.length ? `可调用该上游全部 ${available.length} 个模型：${modelPreview(available, 3).shown.join('、')}${available.length > 3 ? ' 等' : ''}` : '该上游未预设模型，可调用上游支持的任意模型。'}
            </p>
          ) : available.length ? (
            <>
              <div className="tb-model-tools">
                <span className="dt-hint">已选 {allowed.length} 个</span>
                <span className="tb-btn-group">
                  <button type="button" onClick={() => setChecked([...available])} data-truebot-llm-models-all="">全选</button>
                  <button type="button" onClick={() => setChecked([])} data-truebot-llm-models-none="">清空</button>
                </span>
              </div>
              <div className="tb-check-grid tb-model-check-grid">
                {available.map(m => (
                  <label key={m} className="tb-check-item">
                    <input
                      type="checkbox"
                      checked={checked.includes(m)}
                      onChange={e => setChecked(prev => e.target.checked ? [...prev, m] : prev.filter(x => x !== m))}
                    />
                    <span className="tb-mono tb-ellipsis" title={m}>{m}</span>
                  </label>
                ))}
              </div>
              <Input className="tb-mono" value={extra} onChange={e => setExtra(e.target.value)} placeholder="补充其他模型 ID（逗号分隔，可选）" aria-label="补充模型 ID" />
            </>
          ) : (
            <Input className="tb-mono" value={extra} onChange={e => setExtra(e.target.value)} placeholder="gpt-5-mini, deepseek-chat" aria-label="允许模型 ID" />
          )}
        </div>
        {!entry && (
          <>
            <div className="tb-autostart-field">
              <div className="tb-autostart-field-copy">
                <span className="tb-autostart-field-title">同步写入该仓库环境变量</span>
                <span className="tb-autostart-field-desc">Base URL 写为普通配置，Key 写为高危变量，绑定此仓库的 VM 自动生效。</span>
              </div>
              <Switch checked={inject} onChange={setInject} label="同步写入该仓库环境变量" />
            </div>
            <div className="tb-form-grid">
              <label className="tb-field">
                <span>Base URL 变量名</span>
                <Input className="tb-mono" value={baseKey} disabled={!inject} onChange={e => setBaseKey(e.target.value.toUpperCase())} />
              </label>
              <label className="tb-field">
                <span>API Key 变量名（高危）</span>
                <Input className="tb-mono" value={apiKeyKey} disabled={!inject} onChange={e => setApiKeyKey(e.target.value.toUpperCase())} />
              </label>
            </div>
          </>
        )}
        {err && <p className="tb-err" role="alert">{err}</p>}
      </div>
    </Modal>
  )
}

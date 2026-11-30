import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Icon, Input, Modal, Pill, Switch, Tag } from '../../dsh-superagent/src/client/controls.tsx'
import { api, ConfirmModal, EmptyState, errText, fmtTime, Select } from './ui-shared.tsx'

/** `GET repo-envs` entry: sensitive values never carry `value`, only `preview`. */
export interface RepoEnvPublicEntry {
  key: string
  value?: string
  sensitive: boolean
  hasValue: boolean
  preview: string
  valueLength: number
  redactable: boolean
  note?: string
  updatedAt: string
}
interface RepoEnvWrite { entry?: RepoEnvPublicEntry; syncedBoxes?: string[]; failedBoxes?: string[] }

export type EnvFilter = 'all' | 'plain' | 'sensitive'

export const REPO_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const RESERVED_ENV_KEYS = new Set('PATH HOME USER SHELL TERM HTTP_PROXY HTTPS_PROXY NO_PROXY SSL_CERT_FILE REQUESTS_CA_BUNDLE NODE_EXTRA_CA_CERTS GIT_SSL_CAINFO DSH_PERMISSION_MODE NODE_PATH LLM_KEY GH_TOKEN GITHUB_TOKEN GH_PROMPT_DISABLED'.split(' '))

export function isRepoSlug(value: string): boolean {
  return value.length <= 120 && REPO_SLUG.test(value) && !value.split('/').some(part => part === '.' || part === '..')
}

/** Mirrors the proxy's `repoEnvKey` check; `''` when valid. */
export function repoEnvKeyError(key: string): string {
  if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(key)) return '变量名须以大写字母或下划线开头，仅含大写字母、数字、下划线（≤ 64 位）'
  if (RESERVED_ENV_KEYS.has(key)) return `${key} 为系统保留变量，不可覆盖`
  return ''
}

/** Distinct, sorted repo slugs from every source the page knows. */
export function repoOptions(...lists: readonly (readonly (string | null | undefined)[])[]): string[] {
  const set = new Set<string>()
  for (const list of lists) for (const repo of list) if (repo && isRepoSlug(repo)) set.add(repo)
  return [...set].sort((a, b) => a.localeCompare(b))
}

export function filterEnvEntries(entries: readonly RepoEnvPublicEntry[], filter: EnvFilter, q: string): RepoEnvPublicEntry[] {
  const query = q.trim().toLowerCase()
  return entries.filter(e => {
    if (filter === 'plain' && e.sensitive) return false
    if (filter === 'sensitive' && !e.sensitive) return false
    return !query || e.key.toLowerCase().includes(query) || (e.note ?? '').toLowerCase().includes(query)
  })
}

export function syncText(res: RepoEnvWrite, verb: string): { kind: 'ok' | 'err'; text: string } {
  const synced = res.syncedBoxes?.length ?? 0
  const failed = res.failedBoxes ?? []
  if (failed.length) return { kind: 'err', text: `${verb}，但同步失败：${failed.join(', ')}（VM 重启后会重新加载）` }
  return { kind: 'ok', text: synced ? `${verb}并同步至 ${synced} 台运行中 VM` : `${verb}（当前无运行中的绑定 VM）` }
}

const envPath = (repo: string, key: string) => {
  const [owner, name] = repo.split('/')
  return `repo-envs/${encodeURIComponent(owner!)}/${encodeURIComponent(name!)}/${encodeURIComponent(key)}`
}

const OTHER_REPO = '__other__'

export function RepoEnvsTab({ knownRepos, focus }: { knownRepos: readonly string[]; focus?: { repo: string; seq: number } }) {
  const [repos, setRepos] = useState<Record<string, RepoEnvPublicEntry[]> | undefined>()
  const [loadErr, setLoadErr] = useState('')
  const [extra, setExtra] = useState<string[]>(() => (focus?.repo ? [focus.repo] : []))
  const [repo, setRepo] = useState(focus?.repo ?? '')
  const [filter, setFilter] = useState<EnvFilter>('all')
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState<{ entry?: RepoEnvPublicEntry } | null>(null)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [askRepo, setAskRepo] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const seq = useRef(0)

  const load = useCallback(async () => {
    const mine = ++seq.current
    try {
      const res = (await api('GET', 'repo-envs')) as { repos?: Record<string, RepoEnvPublicEntry[]> }
      if (mine !== seq.current) return
      setRepos(res && typeof res.repos === 'object' && res.repos ? res.repos : {})
      setLoadErr('')
    } catch (e) {
      if (mine === seq.current) setLoadErr(errText(e))
    }
  }, [])
  useEffect(() => { void load() }, [load])

  useEffect(() => {
    if (!focus?.repo) return
    setExtra(prev => (prev.includes(focus.repo) ? prev : [...prev, focus.repo]))
    setRepo(focus.repo)
  }, [focus?.repo, focus?.seq])

  const options = useMemo(() => repoOptions(knownRepos, Object.keys(repos ?? {}), extra), [knownRepos, repos, extra])
  // Default: the first repo that already has variables, else the first known repo.
  const current = repo && options.includes(repo) ? repo : (options.find(r => (repos?.[r]?.length ?? 0) > 0) ?? options[0] ?? '')
  const entries = useMemo(() => (current ? repos?.[current] ?? [] : []), [repos, current])
  const rows = useMemo(() => filterEnvEntries(entries, filter, query), [entries, filter, query])
  const sensitiveCount = entries.filter(e => e.sensitive).length

  const unsupported = !repos && loadErr
  return (
    <div className="tb-card tb-card-flush" data-truebot-envs="">
      <div className="tb-card-bar tb-env-bar">
        <div className="tb-env-tools">
          <Select
            className="tb-mono"
            style={{ width: 240 }}
            aria-label="选择仓库"
            value={current}
            disabled={!repos}
            onChange={e => {
              if (e.target.value === OTHER_REPO) setAskRepo(true)
              else setRepo(e.target.value)
            }}
            data-truebot-env-repo=""
          >
            {options.length === 0 && <option value="">暂无仓库</option>}
            {options.map(r => <option key={r} value={r}>{r}</option>)}
            <option value={OTHER_REPO}>＋ 指定其他仓库…</option>
          </Select>
          <div className="tb-pills" role="group" aria-label="安全级别筛选" data-truebot-env-filter={filter}>
            <Pill active={filter === 'all'} onClick={() => setFilter('all')}>全部 {entries.length}</Pill>
            <Pill active={filter === 'plain'} onClick={() => setFilter('plain')}>普通配置 {entries.length - sensitiveCount}</Pill>
            <Pill active={filter === 'sensitive'} onClick={() => setFilter('sensitive')}>高危防护 {sensitiveCount}</Pill>
          </div>
          <Input
            className="tb-env-search"
            icon={<Icon name="search" size={14} />}
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="搜索变量名 / 备注…"
            aria-label="搜索环境变量"
            blurOnEscape
          />
        </div>
        <Button variant="primary" size="sm" disabled={!current || !repos} onClick={() => setEditing({})} data-truebot-env-new="">
          ＋ 新增环境变量
        </Button>
      </div>

      <p className="tb-hint-bar" data-truebot-env-hint="">
        <Icon name="shield" size={14} />
        <span>
          非敏感变量自动同步至该仓库 VM；请勿存放生产高危凭据，确需使用请选最小权限并开启「高危外泄防护」——网络出站、Git 推送及 Hub 回复均自动防护，且「密钥」页权限最高。
        </span>
      </p>

      {unsupported ? (
        <EmptyState
          title="当前 sa-control 暂不支持仓库环境变量"
          description={`升级 truebot 控制面后即可使用（${loadErr}）。`}
          action={<Button variant="outline" size="sm" onClick={() => { void load() }}>重试</Button>}
        />
      ) : !repos ? (
        <p className="tb-pv-empty">正在加载环境变量…</p>
      ) : !current ? (
        <EmptyState
          title="还没有可配置的仓库"
          description="在 Superagent 来源中添加 GitHub 仓库，或手动指定 owner/repo 后为它配置环境变量。"
          action={<Button variant="outline" size="sm" onClick={() => setAskRepo(true)}>＋ 指定仓库</Button>}
        />
      ) : rows.length === 0 ? (
        <EmptyState
          title={entries.length ? '没有匹配当前筛选的变量' : `${current} 还没有环境变量`}
          description={entries.length ? '可清除搜索词或切换回「全部」。' : '新增后同步至该仓库 VM 的 ~/.truebot-repo.env，新终端即生效。'}
          action={entries.length
            ? <Button variant="outline" size="sm" onClick={() => { setFilter('all'); setQuery('') }}>重置筛选</Button>
            : <Button variant="outline" size="sm" onClick={() => setEditing({})}>＋ 新增环境变量</Button>}
        />
      ) : (
        <div className="tb-table-wrap">
          <table className="tb-table tb-table-fixed" data-truebot-env-table="">
            <colgroup>
              <col style={{ width: '24%' }} />
              <col style={{ width: '22%' }} />
              <col style={{ width: 150 }} />
              <col />
              <col style={{ width: 150 }} />
              <col style={{ width: 112 }} />
            </colgroup>
            <thead>
              <tr><th>变量名 (Key)</th><th>值预览</th><th>安全级别</th><th>备注</th><th>更新时间</th><th className="tb-actions-cell">操作</th></tr>
            </thead>
            <tbody>
              {rows.map(e => (
                <tr key={e.key} data-env-row={e.key} data-env-sensitive={e.sensitive ? 'true' : 'false'}>
                  <td className="tb-mono tb-ellipsis" title={e.key}><strong>{e.key}</strong></td>
                  <td className="tb-mono tb-ellipsis" title={e.sensitive ? `已隐藏 · ${e.valueLength} 字符` : e.value}>
                    {e.sensitive
                      ? <span className="tb-env-masked"><Icon name="shield" size={12} /> {e.preview || '••••••'} <span className="tb-muted">{e.valueLength} 字符</span></span>
                      : (e.value ?? e.preview) || <span className="tb-muted">（空）</span>}
                  </td>
                  <td>
                    {e.sensitive ? <Tag tone="warning">高危 · 外发脱敏</Tag> : <Tag tone="quiet">普通配置</Tag>}
                    {e.sensitive && !e.redactable && <div className="tb-sub-meta tb-nowrap">&lt; 6 字符不触发外发替换</div>}
                  </td>
                  <td className="tb-ellipsis" title={e.note}>{e.note || <span className="tb-muted">—</span>}</td>
                  <td className="tb-mono tb-num">{fmtTime(e.updatedAt)}</td>
                  <td className="tb-actions-cell">
                    <span className="tb-btn-group">
                      <button type="button" onClick={() => setEditing({ entry: e })} data-env-edit={e.key}>编辑</button>
                      <button type="button" className="tb-btn-danger" onClick={() => setDeleting(e.key)} data-env-delete={e.key}>删除</button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="tb-traffic-foot tb-env-foot">
        <span className="dt-hint">{current ? `${current} · 共 ${entries.length} 项 · 高危 ${sensitiveCount} 项` : '—'}</span>
        <span className={notice?.kind === 'err' ? 'tb-env-notice tb-deny-num' : 'tb-env-notice tb-ok'} role="status" data-truebot-env-notice="">
          {notice?.text ?? ''}
        </span>
      </div>

      {editing && current && (
        <RepoEnvModal
          repo={current}
          entry={editing.entry}
          existing={entries.map(e => e.key)}
          onClose={() => setEditing(null)}
          onSaved={async res => {
            setNotice(syncText(res, '已保存'))
            setEditing(null)
            await load()
          }}
        />
      )}

      {deleting && current && (
        <ConfirmModal
          title="删除环境变量"
          text={`确定从 ${current} 删除 ${deleting}？运行中的绑定 VM 会同步移除此变量。`}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            const res = (await api('DELETE', envPath(current, deleting))) as RepoEnvWrite
            setNotice(syncText(res, `已删除 ${deleting}`))
            await load()
          }}
        />
      )}

      {askRepo && (
        <RepoPromptModal
          onClose={() => setAskRepo(false)}
          onPick={slug => {
            setExtra(prev => (prev.includes(slug) ? prev : [...prev, slug]))
            setRepo(slug)
            setAskRepo(false)
          }}
        />
      )}
    </div>
  )
}

export function RepoPromptModal({ onClose, onPick }: { onClose: () => void; onPick: (repo: string) => void }) {
  const [slug, setSlug] = useState('')
  const [err, setErr] = useState('')
  const submit = () => {
    const value = slug.trim()
    if (!isRepoSlug(value)) { setErr('请输入 owner/repo 格式的仓库名'); return }
    onPick(value)
  }
  return (
    <Modal
      open
      className="tb-modal"
      onClose={onClose}
      title="指定其他仓库"
      closeLabel="关闭"
      footer={<><Button variant="ghost" onClick={onClose}>取消</Button><Button variant="primary" onClick={submit} data-truebot-repo-pick="">确定</Button></>}
    >
      <div className="tb-form">
        <label className="tb-field">
          <span>GitHub 仓库</span>
          <Input
            className="tb-mono"
            value={slug}
            autoFocus
            onChange={e => setSlug(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') submit() }}
            placeholder="owner/repo"
            data-truebot-repo-input=""
          />
        </label>
        {err && <p className="tb-err" role="alert">{err}</p>}
      </div>
    </Modal>
  )
}

function RepoEnvModal({ repo, entry, existing, onClose, onSaved }: {
  repo: string
  entry?: RepoEnvPublicEntry
  existing: readonly string[]
  onClose: () => void
  onSaved: (res: RepoEnvWrite) => Promise<void>
}) {
  const [key, setKey] = useState(entry?.key ?? '')
  const [value, setValue] = useState(entry && !entry.sensitive ? entry.value ?? '' : '')
  const [sensitive, setSensitive] = useState(entry?.sensitive ?? false)
  const [reveal, setReveal] = useState(false)
  const [note, setNote] = useState(entry?.note ?? '')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const keepsSecret = Boolean(entry?.sensitive)

  const save = async () => {
    const k = key.trim()
    const keyErr = repoEnvKeyError(k)
    if (keyErr) { setErr(keyErr); return }
    if (!entry && existing.includes(k)) { setErr(`${k} 已存在，请在列表中编辑`); return }
    if (value.includes('\0')) { setErr('变量值不能包含 NUL 字符'); return }
    // Un-marking a stored secret would print it in the list: require a fresh value.
    if (keepsSecret && !sensitive && !value) { setErr('取消高危标记前请重新填写变量值（原值不会以明文回显）'); return }
    const body: { value?: string; sensitive: boolean; note: string } = { sensitive, note: note.trim() }
    if (!(keepsSecret && !value)) body.value = value
    setBusy(true)
    setErr('')
    try {
      await onSaved((await api('PUT', envPath(repo, k), body)) as RepoEnvWrite)
    } catch (e) {
      setErr(errText(e))
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      className="tb-modal tb-modal-wide"
      onClose={busy ? () => {} : onClose}
      title={entry ? `编辑环境变量 · ${entry.key}` : '新增环境变量'}
      description={repo}
      closeLabel="关闭"
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={busy} onClick={() => { void save() }} data-truebot-env-save="">{busy ? '保存中…' : '保存'}</Button>
        </>
      }
    >
      <div className="tb-form" data-truebot-env-modal="">
        <label className="tb-field">
          <span>变量名{entry ? '（锁定）' : ''}</span>
          <Input
            className="tb-mono"
            value={key}
            disabled={Boolean(entry)}
            readOnly={Boolean(entry)}
            maxLength={64}
            onChange={e => setKey(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))}
            placeholder="例如 DATABASE_URL"
            data-truebot-env-key=""
          />
        </label>
        <label className="tb-field">
          <span>变量值{keepsSecret ? '（留空表示保持原值不变）' : ''}</span>
          <div className="tb-env-value-row">
            <Input
              className="tb-mono"
              style={{ flex: 1 }}
              type={sensitive && !reveal ? 'password' : 'text'}
              autoComplete="off"
              value={value}
              maxLength={8192}
              onChange={e => setValue(e.target.value)}
              placeholder={keepsSecret ? '•••••• 已保存，不可回看' : '变量值'}
              data-truebot-env-value=""
            />
            <Button variant="ghost" size="sm" className="tb-env-reveal" disabled={!sensitive} onClick={() => setReveal(v => !v)}>{reveal ? '隐藏' : '显示'}</Button>
          </div>
        </label>
        <div className="tb-autostart-field" data-truebot-env-sensitive={sensitive ? 'on' : 'off'}>
          <div className="tb-autostart-field-copy">
            <span className="tb-autostart-field-title">标记为高危环境变量（外发自动脱敏）</span>
            <span className="tb-autostart-field-desc">
              开启后：列表仅脱敏预览、不可回看明文；VM 任何出站请求的 Header / Query / Body 含此值时自动替换为 [REDACTED]；若同值已配置在「密钥」，密钥注入优先级更高。
            </span>
          </div>
          <Switch checked={sensitive} onChange={next => { setSensitive(next); if (!next) setReveal(false) }} label="标记为高危环境变量" />
        </div>
        {sensitive && value.length > 0 && value.length < 6 && <p className="dt-hint">值少于 6 个字符，不会触发外发替换（避免误伤普通文本）。</p>}
        <label className="tb-field">
          <span>备注（可选）</span>
          <Input value={note} maxLength={160} onChange={e => setNote(e.target.value)} placeholder="用途说明，≤ 160 字" data-truebot-env-note="" />
        </label>
        {err && <p className="tb-err" role="alert">{err}</p>}
      </div>
    </Modal>
  )
}

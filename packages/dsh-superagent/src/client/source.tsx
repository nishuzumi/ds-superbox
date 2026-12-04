/** Top-bar Sources workspace: list joining live status with configuration, and per-Source detail (settings card, diagnostics). */
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'
import type { GithubRepositoryOption, GithubWebhookStatusView, RepoVmPolicy as RepoPolicyRow, TelegramCredentialView, VmTemplateSummary,
  XCredentialView } from '../app/api.ts'
import type { FieldSpec, Localized } from '../sources/kind.ts'
import { usePoll, type DroppedReply, type SourceStatusRow, type SourceView } from './api.ts'
import { Button, DisclosureRow, Dot, Icon, InfoTip, Input, Modal, Pill, SegmentedControl, Switch, Tag, type DotState, type TagTone } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { sourceMark } from './marks.ts'
import { usePanel, usePanelData, type VmOpenIntent } from './provider.tsx'
import { settingsRoute, setupPage, sourceRoute, type Route, type SourceTab } from './route.ts'
import { ConfigHistory, Fields, RowsField, SourceField, useBlockDraft, useSettings } from './settings-kit.tsx'
import { actorName, errorText, healthText, isLocalizedPollError, localized, pollErrorText, readableMarkers, reasonLabel, valueLabel, when, type T } from './text.ts'
import { CheckSetupButton, Hint, LabelValue, LoadState, Section, SetupMessage, StatusHead, When } from './widgets.tsx'
import { XAccountBar } from './x-account.tsx'
import { XDraftList } from './x-drafts.tsx'

type CredentialKind = 'telegram' | 'github'
type CredentialView = TelegramCredentialView
const REPOSITORY_INPUT_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const BASE_TEMPLATE = 'sa-repo:0'
const EPHEMERAL_MAX_DEFAULT = 2

/** `sa-tpl-node24:v1` → `node24`; other images stay whole. */
export function shortTemplate(image: string): string {
  return image.startsWith('sa-tpl-') ? image.slice('sa-tpl-'.length).split(':')[0] ?? image : image
}

function readGithubRepoRows(config: Record<string, unknown>): RepoPolicyRow[] {
  return (Array.isArray(config.repositories) ? config.repositories : []).map(raw => {
    const row = (raw ?? {}) as Record<string, unknown>
    return {
      repository: String(row.repository ?? ''),
      ...(row.vmMode === 'per-ticket' || row.vmMode === 'shared' ? { vmMode: row.vmMode } : {}),
      ...(typeof row.template === 'string' && row.template ? { template: row.template } : {}),
      ...(typeof row.ephemeralMax === 'number' ? { ephemeralMax: row.ephemeralMax } : {}),
      ...(row.autoPreview === 'off' || row.autoPreview === 'private' || row.autoPreview === 'all' ? { autoPreview: row.autoPreview } : {}),
    } satisfies RepoPolicyRow
  })
}

/** Drops default-valued fields so a plain shared row stays `{ repository }`. */
function compactRepoRow(row: RepoPolicyRow): RepoPolicyRow {
  const preview = row.autoPreview ? { autoPreview: row.autoPreview } : {}
  if (row.vmMode !== 'per-ticket') {
    return { repository: row.repository, ...(row.template && row.template !== BASE_TEMPLATE ? { template: row.template } : {}), ...preview }
  }
  return {
    repository: row.repository,
    vmMode: 'per-ticket',
    template: row.template || BASE_TEMPLATE,
    ...(row.ephemeralMax !== undefined && row.ephemeralMax !== EPHEMERAL_MAX_DEFAULT ? { ephemeralMax: row.ephemeralMax } : {}),
    ...preview,
  }
}

function CredentialTokenField({
  kind,
  token: { credential, activeRef, fallback },
  note,
  value,
  show,
  disabled,
  onChange,
  onToggleShow,
  onClear,
}: {
  kind: CredentialKind
  token: TokenSource
  note?: string | undefined
  value: string
  show: boolean
  disabled: boolean
  onChange: (next: string) => void
  onToggleShow: () => void
  onClear: () => void
}) {
  const { t } = usePanel()
  const id = useId()
  const isGithub = kind === 'github'
  const configured = Boolean(credential?.configured && credential.ref === activeRef)
  const credSource = configured ? credential?.source : undefined
  const canClear = configured && credSource === 'file' && credential?.writable !== false
  const placeholder = configured
    ? t(credSource === 'file'
      ? (isGithub ? 'githubTokenPlaceholderStored' : 'telegramTokenPlaceholderStored')
      : (isGithub ? 'githubTokenPlaceholderEnv' : 'telegramTokenPlaceholderEnv'))
    : t(isGithub ? 'githubTokenPlaceholderUnset' : 'telegramTokenPlaceholderUnset')
  const badge = configured
    ? credSource === 'file'
      ? <Tag tone="success">{t(isGithub ? 'githubTokenStored' : 'telegramTokenStored')}</Tag>
      : <Tag tone="success">{t(isGithub ? 'githubTokenFromEnv' : 'telegramTokenFromEnv', { ref: credential!.ref })}</Tag>
    : fallback
      ? <Tag tone="neutral">{t('githubTokenCustomCli')}</Tag>
      : <Tag tone="outline">{t(isGithub ? 'githubTokenNotSet' : 'telegramTokenNotSet')}</Tag>
  const suffix = value.length > 0
    ? <button type="button" className="dt-input-btn" disabled={disabled} onClick={onToggleShow}>
        {t(show ? (isGithub ? 'githubTokenHide' : 'telegramTokenHide') : (isGithub ? 'githubTokenShow' : 'telegramTokenShow'))}
      </button>
    : canClear
      ? <button type="button" className="dt-input-btn" disabled={disabled} onClick={onClear}>
          {t(isGithub ? 'githubTokenClear' : 'telegramTokenClear')}
        </button>
      : undefined
  return <div className="dt-field">
    <div className="dt-subhead">
      <span className="dt-field-head">
        <label htmlFor={id}>{t(isGithub ? 'githubTokenLabel' : 'telegramTokenLabel')}</label>
        <InfoTip text={t(isGithub ? 'githubTokenHint' : 'telegramTokenHint')} />
      </span>
      {badge}
    </div>
    <Input
      id={id}
      type={show ? 'text' : 'password'}
      autoComplete="new-password"
      spellCheck={false}
      placeholder={placeholder}
      value={value}
      onChange={event => onChange(event.target.value)}
      suffix={suffix}
    />
    {note && <small>{note}</small>}
  </div>
}

const REPOSITORY_PATTERN_ATTR = '[A-Za-z0-9_.\\-]+/[A-Za-z0-9_.\\-]+'

function matchRepoRank(fullNameLower: string, q: string): number {
  if (fullNameLower.startsWith(q)) return 0
  const slash = fullNameLower.indexOf('/')
  if (slash >= 0 && fullNameLower.slice(slash + 1).startsWith(q)) return 1
  if (fullNameLower.includes(q)) return 2
  return -1
}

function filterAndSortRepos(items: readonly GithubRepositoryOption[], rawQuery: string): GithubRepositoryOption[] {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return [...items]
  const ranked: { item: GithubRepositoryOption; rank: number; index: number }[] = []
  items.forEach((item, index) => {
    const rank = matchRepoRank(item.fullName.toLowerCase(), q)
    if (rank >= 0) ranked.push({ item, rank, index })
  })
  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index)
  return ranked.map(entry => entry.item)
}

/** The token a Source reads: its credential view, the env reference it is under, and the CLI it falls back to. */
interface TokenSource { credential: CredentialView | undefined; activeRef: string; fallback: string }

/** Whether the repository list can be read, and the key that says which token it was read with. */
function repoCredential({ credential, activeRef, fallback }: TokenSource, draft: string): { canLoad: boolean; key: string } {
  const saved = Boolean((credential?.configured && credential.ref === activeRef) || fallback)
  return { canLoad: draft.length > 0 || saved,
    key: draft ? `draft:${draft}` : saved ? `saved:${activeRef}:${credential?.source ?? ''}:${fallback}` : 'none' }
}

/** The accessible-repository list under one row's input, filtered by what the row says. */
function RepoDropdown({ row, current, filtered, taken, active, canLoad, ready, loading, error, total, onHover, onSelect, onRefresh,
  scrollRef }: {
  row: number; current: string; filtered: GithubRepositoryOption[]; taken: ReadonlySet<string>; active: number; canLoad: boolean
  ready: boolean; loading: boolean; error: string | undefined; total: number; onHover: (option: number) => void
  onSelect: (fullName: string) => void; onRefresh: () => void; scrollRef: RefObject<HTMLDivElement>
}) {
  const { t } = usePanel()
  const note = !canLoad ? t('githubRepoNeedToken') : loading && total === 0 ? t('githubRepoLoading') : error
    ?? (filtered.length === 0 ? t(total === 0 ? 'githubRepoNoneAccessible' : 'githubRepoNoMatch') : undefined)
  return <div className="dt-repo-dropdown" data-repo-dropdown={row}>
    <div className="dt-repo-dropdown-head">
      <span>{ready ? t('githubRepoAccessibleCount', { shown: filtered.length, total }) : t('githubRepoAccessibleTitle')}</span>
      {canLoad && <button type="button" className="dt-repo-refresh" disabled={loading} onMouseDown={event => event.preventDefault()}
        onClick={onRefresh}><Icon name="refresh" size={12} />{t('githubRepoRefresh')}</button>}
    </div>
    <div ref={scrollRef} className="dt-repo-scroll">
      {note !== undefined ? <div className="dt-repo-note" data-error={canLoad && !loading && !!error || undefined}>{note}</div>
        : <ul role="listbox" aria-label={t('githubRepoAccessibleTitle')} className="dt-repo-options">
          {filtered.map((item, option) => {
            const added = taken.has(item.fullName.toLowerCase())
            const highlighted = option === active && !added
            return <li key={item.fullName} role="option" className="dt-repo-option" data-repo-option={option}
              data-active={highlighted || undefined} aria-selected={current === item.fullName.toLowerCase() || highlighted}
              aria-disabled={added || undefined} onMouseEnter={() => { if (!added) onHover(option) }}
              onMouseDown={event => { event.preventDefault(); if (!added) onSelect(item.fullName) }}>
              <span className="dt-mono dt-repo-option-name">{item.fullName}</span>
              <span className="dt-repo-option-tags">
                {item.private && <span className="dt-tag" data-tone="neutral" data-repo-badge="private">{t('githubRepoPrivate')}</span>}
                {!item.push && <span className="dt-tag" data-tone="warning" data-repo-badge="readonly">{t('githubRepoReadOnly')}</span>}
                {added && <span className="dt-tag" data-tone="outline" data-repo-badge="added">{t('githubRepoAlreadyAdded')}</span>}
              </span>
            </li>
          })}
        </ul>}
    </div>
  </div>
}

/** A valid row's VM policy in a fixed-width slot; clicking it opens the policy dialog. */
function RepoVmPolicyButton({ row, count, ephemeralCount, disabled, onOpen }: {
  row: RepoPolicyRow; count: number; ephemeralCount: number; disabled: boolean; onOpen: () => void
}) {
  const { t } = usePanel()
  const perTicket = row.vmMode === 'per-ticket'
  const template = row.template || (perTicket ? BASE_TEMPLATE : '')
  const [tone, label] = perTicket ? ['info', t('repoVmPolicyPerTicket', { template: shortTemplate(template) })]
    : count > 0 ? ['success', t('repoVmPolicyShared', { count })]
    : template ? ['outline', t('repoVmPolicySharedTemplate', { template: shortTemplate(template) })]
    : ['outline', t('repoVmPolicyUnbound')]
  const base = perTicket ? t('repoVmPolicyTitlePerTicket', { template, count: ephemeralCount })
    : t('repoVmPolicyTitleShared', { count, template: template || BASE_TEMPLATE })
  const title = row.autoPreview ? `${base} · ${t('repoAutoPreviewTitle', { mode: t(`autoPreview_${row.autoPreview}`) })}` : base
  return <span className="dt-repo-vm">
    <button type="button" className="dt-tag" data-tone={tone} data-repo-policy={row.repository} title={title} disabled={disabled}
      onClick={onOpen}>{label}</button>
  </span>
}

/**
 * Second-level dialog editing one repository row's VM mode, default template and per-ticket limits.
 * A saved row (`savedRow`) is written straight through `PUT repos/policy`; a row not yet saved applies to the card's draft.
 */
function RepoVmPolicyModal({ row, savedRow, count, onApply, onSavedPolicy, onClose, onFilter, onOpenWithCardSave }: {
  row: RepoPolicyRow; savedRow: RepoPolicyRow | undefined; count: number; onApply: (next: RepoPolicyRow) => void
  onSavedPolicy: (savedPolicy: RepoPolicyRow) => Promise<void>; onClose: () => void
  onFilter?: ((repository: string) => void) | undefined
  onOpenWithCardSave?: ((next: RepoPolicyRow, intent: VmOpenIntent) => void) | undefined
}) {
  const { t, call, openVm } = usePanel()
  const [mode, setMode] = useState<'shared' | 'per-ticket'>(row.vmMode ?? 'shared')
  const [template, setTemplate] = useState(row.template ?? '')
  const [max, setMax] = useState(row.ephemeralMax ?? EPHEMERAL_MAX_DEFAULT)
  const [preview, setPreview] = useState<'' | 'off' | 'private' | 'all'>(row.autoPreview ?? '')
  const [templates, setTemplates] = useState<VmTemplateSummary[]>([{ image: BASE_TEMPLATE, builtin: true }])
  const [busy, setBusy] = useState(false)
  const savingRef = useRef(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    call('GET vms', {}).then(page => {
      if (live && page.templates.length) {
        setTemplates(page.templates.some(item => item.image === BASE_TEMPLATE) ? page.templates : [{ image: BASE_TEMPLATE, builtin: true }, ...page.templates])
      }
    }).catch(() => {})
    return () => { live = false }
  }, [call])
  // Shared mode treats `sa-repo:0` as "none", so the select offers it once, as the empty choice.
  const effective = mode === 'per-ticket' ? template || BASE_TEMPLATE : template === BASE_TEMPLATE ? '' : template
  const allow = templates.find(item => item.image === (effective || BASE_TEMPLATE))?.allow ?? []
  const listed = mode === 'shared' ? templates.filter(item => item.image !== BASE_TEMPLATE) : templates
  const choices = effective && !listed.some(item => item.image === effective) ? [...listed, { image: effective }] : listed
  const next: RepoPolicyRow = { repository: row.repository, vmMode: mode, ...(effective ? { template: effective } : {}),
    ...(mode === 'per-ticket' ? { ephemeralMax: max } : {}), ...(preview ? { autoPreview: preview } : {}) }
  const savedNext = savedRow && compactRepoRow({ ...next, repository: savedRow.repository })
  const policyChanged = Boolean(savedRow && savedNext && JSON.stringify(savedNext) !== JSON.stringify(compactRepoRow(savedRow)))
  /** Writes the dialog's policy for a saved row; on failure keeps the dialog open with the reason. */
  const savePolicy = async (body: RepoPolicyRow): Promise<boolean> => {
    if (savingRef.current) return false
    savingRef.current = true
    setBusy(true)
    setError('')
    try {
      const { policy } = await call('PUT repos/policy', { body })
      await onSavedPolicy(policy)
      return true
    } catch (failure) {
      setError(errorText(failure))
      return false
    } finally {
      savingRef.current = false
      setBusy(false)
    }
  }
  const openWithPolicy = async (intent: VmOpenIntent) => {
    if (!openVm || savingRef.current) return
    if (savedNext) {
      if (policyChanged && !(await savePolicy(savedNext))) return
      onClose()
      openVm(undefined, undefined, intent)
      return
    }
    onClose()
    if (onOpenWithCardSave) onOpenWithCardSave(next, intent)
    else {
      onApply(next)
      openVm(undefined, undefined, intent)
    }
  }
  const createTemplate = () => openWithPolicy({
    tab: 'templates',
    createTemplate: true,
    bindGithub: savedRow?.repository ?? row.repository,
    initialImage: effective || BASE_TEMPLATE,
  })
  const createSharedVm = () => openWithPolicy({
    bindGithub: savedRow?.repository ?? row.repository,
    ...(effective ? { initialImage: effective } : {}),
  })
  return <Modal open className="dt-repo-policy-modal" onClose={busy ? () => {} : onClose} title={t('repoVmPolicyModalTitle')} closeLabel={t('close')}
    footer={<>
      <Button variant="ghost" disabled={busy} onClick={onClose}>{t('cancel')}</Button>
      {savedNext
        ? <Button variant="primary" data-repo-policy-save="" disabled={busy}
          onClick={() => { void savePolicy(savedNext).then(ok => { if (ok) onClose() }) }}>{t('repoVmSave')}</Button>
        : <Button variant="primary" data-repo-policy-apply="" onClick={() => onApply(next)}>{t('repoVmApply')}</Button>}
    </>}>
    <div className="dt-repo-policy">
      <div className="dt-field">
        <span className="dt-mono dt-repo-policy-name">{row.repository}</span>
        {!savedRow && <small data-repo-policy-draft-hint="">{t('repoVmDraftHint')}</small>}
      </div>
      <div className="dt-field">
        <span className="dt-field-head">{t('repoVmModeLabel')}</span>
        <SegmentedControl className="dt-repo-policy-mode" label={t('repoVmModeLabel')} value={mode} disabled={busy} onChange={setMode} options={[
          { value: 'shared', label: t('repoVmModeShared'), title: t('repoVmModeSharedHint') },
          { value: 'per-ticket', label: t('repoVmModePerTicket'), title: t('repoVmModePerTicketHint') },
        ]} />
        <small>{t(mode === 'per-ticket' ? 'repoVmModePerTicketHint' : 'repoVmModeSharedHint')}</small>
      </div>
      <div className="dt-field">
        <span className="dt-subhead">
          <label htmlFor="dt-repo-policy-template" className="dt-field-head">{t('repoVmTemplateLabel')}</label>
          {openVm && <button type="button" className="dt-repo-policy-link" data-repo-policy-create-template="" disabled={busy}
            onClick={() => { void createTemplate() }}>
            {t(policyChanged && mode === 'per-ticket' ? 'repoVmTemplateCreateSave' : 'repoVmTemplateCreate')}</button>}
        </span>
        <select id="dt-repo-policy-template" className="dt-select dt-mono" value={effective} disabled={busy} data-repo-policy-template=""
          onChange={event => setTemplate(event.target.value)}>
          {mode === 'shared' && <option value="">{t('repoVmTemplateNone')}</option>}
          {choices.map(item => <option key={item.image} value={item.image}>{item.image}</option>)}
        </select>
      </div>
      <div className="dt-field">
        <span className="dt-subhead">
          <span className="dt-field-head">{t('repoVmTemplateAllow')}</span>
          {openVm && <button type="button" className="dt-repo-policy-link" disabled={busy}
            onClick={() => { onClose(); openVm(undefined, undefined, { tab: 'templates' }) }}>{t('repoVmTemplateEdit')}</button>}
        </span>
        <span className="dt-repo-policy-tags">
          {allow.length ? allow.map(rule => <Tag key={rule} tone="quiet">{rule}</Tag>) : <span className="dt-hint">{t('repoVmTemplateAllowEmpty')}</span>}
        </span>
      </div>
      {mode === 'per-ticket' ? <label className="dt-field">
        <span className="dt-field-head">{t('repoVmEphemeralMax')}</span>
        <Input type="number" min={1} max={8} step={1} required value={max} disabled={busy} data-repo-policy-max=""
          onChange={event => setMax(Math.min(8, Math.max(1, Math.round(Number(event.target.value)) || 1)))} />
        <small>{t('repoVmEphemeralMaxHint')}</small>
      </label> : (onFilter || openVm) && <div className="dt-row-buttons">
        {count > 0 && onFilter && <Button variant="outline" size="sm" disabled={busy} onClick={() => { onClose(); onFilter(row.repository) }}>
          {t('repoVmViewShared', { count })}</Button>}
        {openVm && <Button variant="outline" size="sm" disabled={busy} onClick={() => { void createSharedVm() }}>
          {t('repoVmCreateShared')}</Button>}
      </div>}
      <div className="dt-field">
        <span className="dt-field-head">{t('autoPreview')}</span>
        <SegmentedControl className="dt-repo-policy-mode" label={t('autoPreview')} value={preview} disabled={busy} onChange={setPreview} options={[
          { value: '', label: t('repoAutoPreview_inherit'), title: t('repoAutoPreviewHint_inherit') },
          ...(['off', 'private', 'all'] as const).map(mode => ({ value: mode, label: t(`autoPreview_${mode}`), title: t(`autoPreviewTitle_${mode}`) })),
        ]} />
        <small>{preview ? t(`autoPreviewTitle_${preview}`) : t('repoAutoPreviewHint_inherit')}</small>
      </div>
      {error && <p className="dt-error" role="alert" data-repo-policy-error="">{error}</p>}
    </div>
  </Modal>
}

function GithubRepositoriesField({ config, savedConfig, vmCounts, ephemeralCounts, disabled, tokenDraft, token, onChangeRows, onSavedPolicy,
  onOpenWithCardSave, onFilterRepo }: {
  config: Record<string, unknown>
  /** Last saved config: rows found here are policy-saved directly instead of through the card draft. */
  savedConfig: Record<string, unknown>
  vmCounts: Readonly<Record<string, number>>
  ephemeralCounts: Readonly<Record<string, number>>
  disabled: boolean
  tokenDraft: string
  token: TokenSource
  onChangeRows: (nextRows: RepoPolicyRow[]) => void
  onSavedPolicy: (index: number, savedPolicy: RepoPolicyRow) => Promise<void>
  onOpenWithCardSave?: ((rows: RepoPolicyRow[], intent: VmOpenIntent) => void) | undefined
  onFilterRepo?: ((repository: string) => void) | undefined
}) {
  const { t, call } = usePanel()
  const policies = readGithubRepoRows(config)
  const rows = policies.map(row => row.repository)
  /** Renames one row and keeps its VM policy fields. */
  const rename = (index: number, repository: string) =>
    onChangeRows(policies.map((row, pos) => pos === index ? { ...row, repository } : row))
  const [policyIndex, setPolicyIndex] = useState<number | null>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const scrollBoxRef = useRef<HTMLDivElement>(null)
  const pendingFocusRef = useRef<number | null>(null)
  const reqSeqRef = useRef(0)
  const [openIndex, setOpenIndex] = useState<number | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const [accessibleRepos, setAccessibleRepos] = useState<GithubRepositoryOption[]>([])
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  const [reposLoading, setReposLoading] = useState(false)
  const [reposError, setReposError] = useState<string>()

  const trimmedDraft = tokenDraft.trim()
  const { canLoad, key: credKey } = repoCredential(token, trimmedDraft)

  const loadRepos = useCallback(async (force = false) => {
    if (!canLoad) {
      setAccessibleRepos([])
      setLoadedKey(null)
      setReposError(undefined)
      setReposLoading(false)
      return
    }
    const seq = ++reqSeqRef.current
    const targetKey = credKey
    setReposLoading(true)
    setReposError(undefined)
    try {
      const res = trimmedDraft
        ? await call('POST github/repositories', { body: { token: trimmedDraft, ...(force ? { refresh: true } : {}) } })
        : await call('GET github/repositories', force ? { query: { refresh: '1' } } : undefined)
      if (reqSeqRef.current !== seq) return
      setAccessibleRepos(res.repositories ?? [])
      setLoadedKey(targetKey)
    } catch (failure) {
      if (reqSeqRef.current !== seq) return
      setAccessibleRepos([])
      setLoadedKey(targetKey)
      setReposError(errorText(failure))
    } finally {
      if (reqSeqRef.current === seq) setReposLoading(false)
    }
  }, [call, canLoad, credKey, trimmedDraft])

  useEffect(() => {
    if (openIndex === null) return
    if (!canLoad) {
      setAccessibleRepos([])
      setLoadedKey(null)
      setReposError(undefined)
      return
    }
    if (loadedKey !== credKey) void loadRepos(false)
  }, [openIndex, canLoad, credKey, loadedKey, loadRepos])

  useEffect(() => {
    if (openIndex === null) return
    const onMouseDown = (event: globalThis.MouseEvent) => {
      const box = listRef.current?.querySelector<HTMLElement>(`[data-repo-combobox="${openIndex}"]`)
      if (box && !box.contains(event.target as Node | null)) setOpenIndex(null)
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => { document.removeEventListener('mousedown', onMouseDown) }
  }, [openIndex])

  useEffect(() => {
    const idx = pendingFocusRef.current
    if (idx === null) return
    pendingFocusRef.current = null
    listRef.current?.querySelectorAll<HTMLInputElement>('input')[idx]?.focus()
  }, [rows.length])

  const scrollOptionIntoView = (optionIdx: number) => {
    requestAnimationFrame(() => {
      const box = scrollBoxRef.current
      const el = box?.querySelector<HTMLElement>(`[data-repo-option="${optionIdx}"]`)
      if (!box || !el) return
      if (el.offsetTop < box.scrollTop) box.scrollTop = el.offsetTop
      else if (el.offsetTop + el.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = el.offsetTop + el.offsetHeight - box.clientHeight
    })
  }

  const selectRepo = (rowIndex: number, fullName: string) => {
    rename(rowIndex, fullName)
    setOpenIndex(null)
  }
  const openRow = (index: number) => { setOpenIndex(index); setActiveIndex(0) }

  const validCount = rows.filter(r => REPOSITORY_INPUT_PATTERN.test(r.trim())).length
  const handleAdd = () => {
    pendingFocusRef.current = rows.length
    openRow(rows.length)
    onChangeRows([...policies, { repository: '' }])
  }

  return <div className="dt-field">
    <div className="dt-subhead">
      <span className="dt-field-head">
        <span>{t('githubWatchedReposLabel')}</span>
        <InfoTip text={t('githubWatchedReposHint')} />
        <span className="dt-count">{validCount || ''}</span>
      </span>
      <span className="dt-subhead-actions">
        <Button variant="ghost" size="sm" icon={<Icon name="plus" />} disabled={disabled} onClick={handleAdd}>
          {t('githubAddRepo')}
        </Button>
      </span>
    </div>
    {rows.length > 0
      ? <ul ref={listRef} className="dt-rows dt-repo-rows">
          {rows.map((repo, index) => {
            const trimmed = repo.trim()
            const isValid = REPOSITORY_INPUT_PATTERN.test(trimmed)
            const isOpen = openIndex === index && !disabled
            const taken = new Set(isOpen ? rows.flatMap((r, pos) => pos !== index && r.trim() ? [r.trim().toLowerCase()] : []) : [])
            const filtered = isOpen ? filterAndSortRepos(accessibleRepos, repo) : []
            const selectable = filtered.flatMap((item, idx) => taken.has(item.fullName.toLowerCase()) ? [] : [idx])
            const resolvedActive = !isOpen ? -1 : selectable.includes(activeIndex) ? activeIndex : selectable[0] ?? -1

            const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault()
                if (!isOpen) { openRow(index); return }
                if (selectable.length === 0) return
                const curPos = selectable.indexOf(resolvedActive)
                const nextPos = event.key === 'ArrowDown' ? (curPos + 1) % selectable.length
                  : (curPos - 1 + selectable.length) % selectable.length
                const targetIdx = selectable[nextPos]!
                setActiveIndex(targetIdx)
                scrollOptionIntoView(targetIdx)
              } else if (event.key === 'Enter' && isOpen) {
                event.preventDefault()
                if (resolvedActive >= 0) selectRepo(index, filtered[resolvedActive]!.fullName)
                else setOpenIndex(null)
              } else if (event.key === 'Escape' && isOpen) {
                event.preventDefault()
                event.stopPropagation()
                setOpenIndex(null)
              }
            }

            return <li key={index} className="dt-rows-item">
              <div className="dt-repo-combo" data-repo-combobox={index}>
                <Input
                  className="dt-mono"
                  aria-label={t('githubWatchedReposLabel')}
                  aria-expanded={isOpen}
                  aria-autocomplete="list"
                  autoComplete="off"
                  placeholder="owner/name"
                  required
                  pattern={REPOSITORY_PATTERN_ATTR}
                  spellCheck={false}
                  value={repo}
                  onFocus={() => openRow(index)}
                  onBlur={event => {
                    const wrap = event.currentTarget.closest('[data-repo-combobox]')
                    if (!wrap?.contains(event.relatedTarget as Node | null)) setOpenIndex(prev => prev === index ? null : prev)
                  }}
                  onKeyDown={handleKeyDown}
                  onChange={event => {
                    openRow(index)
                    rename(index, event.target.value)
                  }}
                />
                {isOpen && <RepoDropdown row={index} current={trimmed.toLowerCase()} filtered={filtered} taken={taken}
                  active={resolvedActive} canLoad={canLoad} ready={canLoad && loadedKey === credKey && !reposLoading && !reposError}
                  loading={reposLoading} error={reposError} total={accessibleRepos.length} onHover={setActiveIndex}
                  onSelect={fullName => selectRepo(index, fullName)} onRefresh={() => { void loadRepos(true) }} scrollRef={scrollBoxRef} />}
              </div>
              <span className="dt-subhead-actions">
                {isValid ? <RepoVmPolicyButton row={policies[index]!} count={vmCounts[trimmed.toLowerCase()] ?? 0}
                  ephemeralCount={ephemeralCounts[trimmed.toLowerCase()] ?? 0} disabled={disabled}
                  onOpen={() => { setOpenIndex(null); setPolicyIndex(index) }} /> : <span className="dt-repo-vm" />}
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<Icon name="trash" />}
                  disabled={disabled}
                  aria-label={t('removeRow', { name: trimmed || t('githubWatchedReposLabel') })}
                  onClick={() => {
                    if (openIndex === index) setOpenIndex(null)
                    else if (openIndex !== null && openIndex > index) setOpenIndex(openIndex - 1)
                    onChangeRows(policies.filter((_, pos) => pos !== index))
                  }}
                />
              </span>
            </li>
          })}
        </ul>
      : <span className="dt-hint">{t('githubWatchedReposEmpty')}</span>}
    {policyIndex !== null && policies[policyIndex] && <RepoVmPolicyModal row={policies[policyIndex]}
      savedRow={readGithubRepoRows(savedConfig).find(saved =>
        saved.repository.trim().toLowerCase() === policies[policyIndex]!.repository.trim().toLowerCase())}
      count={vmCounts[policies[policyIndex].repository.trim().toLowerCase()] ?? 0}
      onClose={() => setPolicyIndex(null)} onFilter={onFilterRepo}
      onSavedPolicy={savedPolicy => onSavedPolicy(policyIndex, savedPolicy)}
      onOpenWithCardSave={onOpenWithCardSave && ((next, intent) =>
        onOpenWithCardSave(policies.map((row, pos) => pos === policyIndex ? next : row), intent))}
      onApply={next => { onChangeRows(policies.map((row, pos) => pos === policyIndex ? next : row)); setPolicyIndex(null) }} />}
  </div>
}

type WebhookMode = GithubWebhookStatusView['mode']
const WEBHOOK_MODES: readonly WebhookMode[] = ['off', 'manual', 'cloudflare']
const HOOK_TONES: Record<GithubWebhookStatusView['repoHooks'][number]['status'], TagTone> = {
  synced: 'success', verified: 'success', manual_required: 'warning', error: 'danger', pending: 'outline',
}

function webhookModeOf(config: Record<string, unknown>): WebhookMode {
  return WEBHOOK_MODES.find(mode => mode === config.webhookMode) ?? 'off'
}

/** Copies on http:// LAN origins too, where `navigator.clipboard` is missing or refuses; throws when no way of copying worked. */
export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return } catch (failure) { void failure /* Fall back to execCommand below. */ }
  }
  const area = document.createElement('textarea')
  area.value = text
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.append(area)
  area.select()
  let copied = false
  try { copied = typeof document.execCommand === 'function' && document.execCommand('copy') } finally { area.remove() }
  if (!copied) throw new Error('copy refused')
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const { t, notify } = usePanel()
  return <Button variant="outline" size="sm" className="dt-webhook-copy"
    onClick={() => { copyText(text).then(() => notify(t('githubWebhookCopied')), () => notify(t('githubWebhookCopyFailed'))) }}>{label}</Button>
}

const GITHUB_EVENT_LABELS: Record<string, string> = {
  issues: 'Issues', issue_comment: 'Issue comments', pull_request: 'Pull requests', pull_request_review: 'Pull request reviews',
  pull_request_review_comment: 'Pull request review comments', check_suite: 'Check suites', check_run: 'Check runs',
}
type RepoHook = GithubWebhookStatusView['repoHooks'][number]
const isHookConnected = (status: RepoHook['status']) => status === 'synced' || status === 'verified'

/** Hook status tag, paired with a validated "Add webhook" link whenever the repository still needs setup. */
function RepoHookStatus({ hook }: { hook: RepoHook }) {
  const { t } = usePanel()
  return <span className="dt-webhook-hook-state">
    {!isHookConnected(hook.status) && REPOSITORY_INPUT_PATTERN.test(hook.repository) && <a className="dt-webhook-link"
      href={`https://github.com/${hook.repository}/settings/hooks/new`} target="_blank" rel="noopener noreferrer">
      {t('githubWebhookOpenSettings')}</a>}
    <Tag tone={HOOK_TONES[hook.status]} {...hook.error ? { title: hook.error } : {}}>{t(`githubWebhookHook_${hook.status}`)}</Tag>
  </span>
}

/** GitHub's own form field names for the listened events; unknown names are echoed verbatim. */
function GithubWebhookEvents({ events }: { events: readonly string[] }) {
  return <span className="dt-webhook-events">{events.map(event => <Tag key={event} tone="outline">
    {GITHUB_EVENT_LABELS[event] ?? event}</Tag>)}</span>
}

/** Shared webhook parameter reference used in the collapsed guide (with notes) and the sync dialog (with Payload URL). */
function WebhookGuideList({ events, callbackUrl, withNotes }: {
  events: readonly string[]; callbackUrl?: string | null; withNotes?: boolean
}) {
  const { t } = usePanel()
  return <dl className="dt-webhook-guide" {...withNotes ? { 'data-webhook-guide': '' } : {}}>
    {callbackUrl !== undefined && <div>
      <dt>Payload URL</dt>
      <dd className="dt-webhook-payload">
        <span className="dt-mono dt-line" title={callbackUrl ?? undefined}>{callbackUrl}</span>
        {callbackUrl && <CopyButton text={callbackUrl} label={t('githubWebhookCopy')} />}
      </dd>
    </div>}
    <div>
      <dt>Content type</dt>
      <dd><code>application/json</code>{withNotes && <small>{t('githubWebhookGuideContentType')}</small>}</dd>
    </div>
    <div>
      <dt>SSL verification</dt>
      <dd><code>Enable SSL verification</code>{withNotes && <small>{t('githubWebhookGuideSsl')}</small>}</dd>
    </div>
    <div>
      <dt>Which events</dt>
      <dd>
        {withNotes && <code>Let me select individual events</code>}
        <GithubWebhookEvents events={events} />
        {withNotes && <small>{t('githubWebhookGuideEvents')}</small>}
      </dd>
    </div>
    {withNotes && <div>
      <dt>Active</dt>
      <dd><code>Active ✓</code><small>{t('githubWebhookGuideActive')}</small></dd>
    </div>}
  </dl>
}

function GithubWebhookGuide({ events }: { events: readonly string[] }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  return <DisclosureRow icon={<Icon name="question" />} title={t('githubWebhookGuide')} open={open} onToggle={() => setOpen(!open)}>
    <WebhookGuideList events={events} withNotes />
  </DisclosureRow>
}

/** Second-level dialog: pick watched repositories and let the Hub create/update their hooks through the GitHub API. */
function GithubWebhookSyncDialog({ status, onClose, onSynced }: {
  status: GithubWebhookStatusView; onClose: () => void; onSynced: () => Promise<unknown>
}) {
  const { t, call } = usePanel()
  const hooks = status.repoHooks
  const allRepos = hooks.map(hook => hook.repository)
  const unsyncedRepos = hooks.filter(hook => !isHookConnected(hook.status)).map(hook => hook.repository)
  const [selected, setSelected] = useState<string[]>(unsyncedRepos.length > 0 ? unsyncedRepos : allRepos)
  const byLower = new Map(allRepos.map(repo => [repo.toLowerCase(), repo]))
  const activeSelected = [...new Set(selected.flatMap(repo => {
    const canonical = byLower.get(repo.toLowerCase())
    return canonical ? [canonical] : []
  }))]
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ synced: number; problems: RepoHook[] } | { error: string }>()
  const submit = async () => {
    if (activeSelected.length === 0) return
    setBusy(true)
    setResult(undefined)
    try {
      const next = await call('POST github/webhook/sync', { body: { repositories: activeSelected } })
      const chosen = new Set(activeSelected.map(item => item.toLowerCase()))
      const touched = next.repoHooks.filter(hook => chosen.has(hook.repository.toLowerCase()))
      setResult({ synced: touched.filter(hook => isHookConnected(hook.status)).length,
        problems: touched.filter(hook => !isHookConnected(hook.status)) })
      await onSynced()
    } catch (failure) { setResult({ error: errorText(failure) }) } finally { setBusy(false) }
  }
  return <Modal open onClose={onClose} title={t('githubWebhookSyncTitle')} closeLabel={t('close')} className="dt-webhook-sync-modal"
    description={t('githubWebhookSyncDescription')}
    footer={<>
      <Button variant="ghost" onClick={onClose}>{t('close')}</Button>
      <Button variant="primary" disabled={busy || activeSelected.length === 0} data-webhook-sync-submit="" onClick={() => { void submit() }}>
        {t('githubWebhookSyncSubmit', { count: activeSelected.length })}</Button>
    </>}>
    <div className="dt-webhook-sync">
      <div className="dt-webhook-sync-head">
        <span className="dt-field-head">{t('githubWebhookSyncRepos')} <span className="dt-count">{activeSelected.length}/{hooks.length}</span></span>
        <Button variant="ghost" size="sm" disabled={busy} data-webhook-select="all" onClick={() => setSelected(allRepos)}>
          {t('githubWebhookSelectAll')}</Button>
        <Button variant="ghost" size="sm" disabled={busy} data-webhook-select="unsynced" onClick={() => setSelected(unsyncedRepos)}>
          {t('githubWebhookSelectUnsynced')}</Button>
      </div>
      <ul className="dt-webhook-sync-list">{hooks.map(hook => <li key={hook.repository} data-webhook-sync-repo={hook.repository}>
        <label>
          <input type="checkbox" disabled={busy} checked={activeSelected.includes(hook.repository)} onChange={() => setSelected(
            activeSelected.includes(hook.repository) ? activeSelected.filter(item => item !== hook.repository)
              : allRepos.filter(item => item === hook.repository || activeSelected.includes(item)))} />
          <span className="dt-mono dt-line" title={hook.repository}>{hook.repository}</span>
        </label>
        <RepoHookStatus hook={hook} />
      </li>)}</ul>
      <WebhookGuideList events={status.events} callbackUrl={status.callbackUrl} />
      {result && <div className="dt-webhook-sync-result" role="status" data-webhook-sync-result="">
        {'error' in result ? <p className="dt-error">{result.error}</p> : <>
          <p>{t('githubWebhookSyncDone', { count: result.synced })}</p>
          {result.problems.length > 0 && <>
            <ul>{result.problems.map(hook => <li key={hook.repository}><span className="dt-mono">{hook.repository}</span>
              {' · '}{hook.status === 'error' && hook.error ? hook.error : t(`githubWebhookHook_${hook.status}`)}</li>)}</ul>
            {result.problems.some(hook => hook.status !== 'pending') && <small className="dt-webhook-pending">
              {t('githubWebhookSyncPermission')}</small>}
          </>}
        </>}
      </div>}
    </div>
  </Modal>
}

/** GitHub webhook delivery: mode and URL edit the card's draft; status, hook sync and secret rotation act on the saved setup. */
function GithubWebhookField({ config, saved, revision, disabled, onChange }: {
  config: Record<string, unknown>; saved: Record<string, unknown>; revision: number; disabled: boolean
  onChange: (patch: { webhookMode?: WebhookMode; webhookUrl?: string }) => void
}) {
  const { t, call, notify } = usePanel()
  const id = useId()
  const mode = webhookModeOf(config)
  const savedMode = webhookModeOf(saved)
  const url = String(config.webhookUrl ?? '')
  const pending = mode !== savedMode || (mode === 'manual' && url.trim() !== String(saved.webhookUrl ?? '').trim())
  const poll = usePoll(() => savedMode === 'off' ? Promise.resolve(null) : call('GET github/webhook'),
    [call, savedMode, saved.webhookUrl, revision], 5000, savedMode === 'off' ? undefined : 'github:webhook')
  const status = savedMode === 'off' ? undefined : poll.data ?? undefined
  const [secret, setSecret] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [syncOpen, setSyncOpen] = useState(false)
  useEffect(() => { if (savedMode === 'off') setSecret(undefined) }, [savedMode])
  const rotate = async () => {
    setBusy(true)
    try {
      setSecret((await call('POST github/webhook/rotate-secret')).secret)
      await poll.reload()
    } catch (failure) { notify(errorText(failure)) } finally { setBusy(false) }
  }
  const live = !pending && !poll.error && status && status.mode === mode ? status : undefined
  const ready = live?.status === 'ready' && !!live.callbackUrl
  const canSync = Boolean(ready && live && live.repoHooks.length > 0)
  useEffect(() => { if (!canSync) setSyncOpen(false) }, [canSync])
  return <div className="dt-field dt-webhook" data-webhook-mode={mode}>
    <span className="dt-field-head">{t('githubWebhookLabel')}<InfoTip text={t('githubWebhookHint')} /></span>
    <SegmentedControl className="dt-webhook-mode" label={t('githubWebhookLabel')} value={mode} disabled={disabled}
      onChange={next => onChange({ webhookMode: next })}
      options={WEBHOOK_MODES.map(value => ({ value, label: t(`githubWebhookMode_${value}`) }))} />
    {mode === 'manual' && <div className="dt-field">
      <label className="dt-field-head" htmlFor={id}>{t('githubWebhookUrlLabel')}</label>
      <Input id={id} type="url" spellCheck={false} placeholder="https://hub.example.com" value={url}
        onChange={event => onChange({ webhookUrl: event.target.value })} />
      <small>{t('githubWebhookUrlHint')}</small>
    </div>}
    {mode === 'cloudflare' && <small>{t('githubWebhookTunnelNote')}</small>}
    {mode !== 'off' && pending && <small className="dt-webhook-pending">{t('githubWebhookUnsaved')}</small>}
    {savedMode !== 'off' && !pending && poll.error && <div className="dt-webhook-box" role="alert">
      <div className="dt-webhook-line">
        <Dot state="error" /><span className="dt-error dt-webhook-value">{errorText(poll.error)}</span>
        <Button variant="outline" size="sm" onClick={() => { void poll.reload() }}>{t('retry')}</Button>
      </div>
    </div>}
    {live && <div className="dt-webhook-box">
      <div className="dt-webhook-line">
        {live.status === 'starting' ? <><Dot state="ongoing" /><span>{t('githubWebhookStarting')}</span></>
          : live.status === 'error' ? <><Dot state="error" /><span className="dt-error dt-line">{live.error ?? t('sourceState.error')}</span></>
          : ready ? <><Dot state="done" /><span>{t(mode === 'cloudflare' ? 'githubWebhookOnline' : 'githubWebhookManualReady')}</span></>
          : <><Dot state="idle" /><span className="dt-hint">{t('githubWebhookUnsaved')}</span></>}
        {mode === 'cloudflare' && !live.cloudflaredAvailable && <Tag tone="warning">{t('githubWebhookNoCloudflared')}</Tag>}
        <span className="dt-webhook-meta">{live.lastDeliveryAt
          ? t('githubWebhookDeliveries', { time: when(live.lastDeliveryAt, t('lang')), count: live.deliveryCount })
          : t('githubWebhookNoDeliveries')}</span>
      </div>
      {live.callbackUrl && <div className="dt-webhook-line">
        <span className="dt-webhook-key">{t('githubWebhookCallback')}</span>
        <span className="dt-mono dt-line dt-webhook-value" title={live.callbackUrl} data-webhook-callback="">{live.callbackUrl}</span>
        <CopyButton text={live.callbackUrl} label={t('githubWebhookCopy')} />
      </div>}
      <div className="dt-webhook-line">
        <span className="dt-webhook-key">{t('githubWebhookSecret')}</span>
        <span className="dt-webhook-value"><Tag tone={live.secretConfigured ? 'success' : 'outline'}>
          {t(live.secretConfigured ? 'githubWebhookSecretSet' : 'githubWebhookSecretUnset')}</Tag></span>
        <Button variant="outline" size="sm" disabled={busy} data-webhook-rotate="" onClick={() => { void rotate() }}>
          {t('githubWebhookRotate')}</Button>
      </div>
      {secret && <div className="dt-webhook-secret" role="status">
        <span className="dt-mono dt-line dt-webhook-value" data-webhook-secret="">{secret}</span>
        <CopyButton text={secret} label={t('githubWebhookCopySecret')} />
        <Button variant="ghost" size="sm" onClick={() => setSecret(undefined)}>{t('close')}</Button>
        <small>{t('githubWebhookSecretOnce')}</small>
      </div>}
      {ready && <div className="dt-webhook-hooks">
        <div className="dt-webhook-line">
          <span className="dt-webhook-key">{t('githubWebhookHooks')}</span>
          <span className="dt-webhook-value" />
          <Button variant="outline" size="sm" disabled={live.repoHooks.length === 0} data-webhook-sync=""
            onClick={() => setSyncOpen(true)}>{t('githubWebhookSync')}</Button>
        </div>
        {live.repoHooks.length > 0 && <ul className="dt-webhook-hook-list">{live.repoHooks.map(hook => <li key={hook.repository}
          data-webhook-hook={hook.repository}>
          <span className="dt-mono dt-line" title={hook.repository}>{hook.repository}</span>
          <RepoHookStatus hook={hook} />
        </li>)}</ul>}
        {live.repoHooks.some(hook => hook.status === 'manual_required') && <small>{t('githubWebhookManualRequired')}</small>}
        {live.repoHooks.filter(hook => hook.status === 'error' && hook.error).map(hook =>
          <small key={hook.repository} className="dt-error">{hook.repository}: {hook.error}</small>)}
      </div>}
      <GithubWebhookGuide events={live.events} />
    </div>}
    {syncOpen && canSync && live && <GithubWebhookSyncDialog status={live} onClose={() => setSyncOpen(false)} onSynced={poll.reload} />}
  </div>
}

type XProvider = 'cookie' | 'newsliquid'
type XReadCap = 'mentions' | 'search' | 'thread'
type XRouting = Record<XReadCap, XProvider>
const X_READ_CAPS: readonly XReadCap[] = ['mentions', 'search', 'thread']
const X_CAP_KEYS = { mentions: 'mentionsProvider', search: 'searchProvider', thread: 'threadProvider' } as const satisfies Record<XReadCap, string>
const X_ROUTING_KEYS = new Set<string>(['readProvider', ...Object.values(X_CAP_KEYS)])
const X_PRESETS = {
  minCookie: { mentions: 'newsliquid', search: 'newsliquid', thread: 'newsliquid' },
  hybrid: { mentions: 'newsliquid', search: 'cookie', thread: 'newsliquid' },
  allCookie: { mentions: 'cookie', search: 'cookie', thread: 'cookie' },
} as const satisfies Record<string, XRouting>
const X_PROVIDER_OPTIONS = [{ value: 'newsliquid', label: 'NewsLiquid' }, { value: 'cookie', label: 'Cookie' }] as const
const xProviderOf = (value: unknown): XProvider | undefined => value === 'cookie' || value === 'newsliquid' ? value : undefined
/** Each read capability's provider as the server resolves it: its own key, else `readProvider`, else cookies. */
function xRouting(config: Record<string, unknown>): XRouting {
  const base = xProviderOf(config.readProvider) ?? 'cookie'
  return { mentions: xProviderOf(config.mentionsProvider) ?? base, search: xProviderOf(config.searchProvider) ?? base,
    thread: xProviderOf(config.threadProvider) ?? base }
}

/** X › the provider of each capability in one compact list (mentions, search, thread; replies fixed to cookies) with three presets.
 * Writes all three keys together, and `readProvider` too when they agree. */
function XCapabilityRouting({ config, onChange }: { config: Record<string, unknown>; onChange: (next: Record<string, unknown>) => void }) {
  const { t } = usePanel()
  const current = xRouting(config)
  const set = (next: XRouting) => {
    const same = next.mentions === next.search && next.search === next.thread
    onChange({ ...config, readProvider: same ? next.mentions : xProviderOf(config.readProvider) ?? 'cookie',
      [X_CAP_KEYS.mentions]: next.mentions, [X_CAP_KEYS.search]: next.search, [X_CAP_KEYS.thread]: next.thread })
  }
  return <div className="dt-field" data-x-cap-routing="">
    <div className="dt-x-cap-head">
      <span className="dt-field-head">{t('xCaps.title')}</span>
      <div className="dt-x-presets" role="group" aria-label={t('xCaps.presets')}>
        {(Object.keys(X_PRESETS) as (keyof typeof X_PRESETS)[]).map(name => {
          const preset = X_PRESETS[name]
          return <button key={name} type="button" className="dt-x-preset" data-x-preset={name}
            aria-pressed={X_READ_CAPS.every(cap => preset[cap] === current[cap])} onClick={() => set(preset)}>{t(`xCaps.preset_${name}`)}</button>
        })}
      </div>
    </div>
    <ul className="dt-list dt-x-cap-list">
      {X_READ_CAPS.map(cap => <li key={cap} className="dt-x-cap-row" data-x-cap={cap}>
        <div className="dt-x-cap-info"><span className="dt-x-cap-name">{t(`xCaps.${cap}`)}</span>
          <span className="dt-x-cap-hint">{t(`xCaps.${cap}Hint`)}</span></div>
        <SegmentedControl className="dt-x-cap-seg" label={t(`xCaps.${cap}`)} options={X_PROVIDER_OPTIONS} value={current[cap]}
          onChange={next => set({ ...current, [cap]: next })} />
      </li>)}
      <li className="dt-x-cap-row" data-x-cap="reply">
        <div className="dt-x-cap-info"><span className="dt-x-cap-name">{t('xCaps.reply')}</span>
          <span className="dt-x-cap-hint">{t('xCaps.replyHint')}</span></div>
        <Tag tone="quiet">{t('xCaps.replyFixed')}</Tag>
      </li>
    </ul>
  </div>
}

const X_MENTION_HANDLES_MAX = 16
const X_DEFAULT_POLL_SECONDS = 60

/** X › the handles whose mentions are read, under the mentions switch: a mode badge, the handle table, and how an empty list resolves.
 * `credentials` comes from the account bar's poll; until it loads, an empty list shows no fallback note. */
function XMentionHandles({ spec, config, saved, credentials, repositories, onChange }: {
  spec: Extract<FieldSpec, { type: 'rows' }>; config: Record<string, unknown>; saved: unknown; credentials: XCredentialView | undefined
  repositories: readonly string[] | undefined; onChange: (next: unknown) => void
}) {
  const { t } = usePanel()
  const rows = Array.isArray(config.mentionHandles) ? config.mentionHandles : []
  const legacy = typeof config.accountHandle === 'string' ? config.accountHandle.trim().replace(/^@/, '') : ''
  const cookieHandle = credentials?.account?.handle.replace(/^@/, '')
  const fallback = rows.length ? undefined : legacy ? 'legacy' : credentials?.configured ? 'cookie' : credentials ? 'missing' : undefined
  const effective = rows.length || (fallback === 'legacy' || fallback === 'cookie' ? 1 : 0)
  const newsliquid = xRouting(config).mentions === 'newsliquid'
  const seconds = typeof config.pollSeconds === 'number' ? config.pollSeconds : X_DEFAULT_POLL_SECONDS
  const count = rows.length ? <Tag tone="neutral">{t('xMention.count', { count: rows.length })}</Tag>
    : fallback === 'legacy' ? <Tag tone="neutral">{t('xMention.legacyBadge')}</Tag>
    : fallback === 'cookie' ? <Tag tone="neutral">{t('xMention.cookieBadge')}</Tag>
    : fallback === 'missing' ? <Tag tone="warning">{t('xMention.missingBadge')}</Tag> : null
  return <div className="dt-mention-box" data-x-mention-handles="">
    <RowsField field={spec} value={rows} saved={saved} labels={{}} refreshLabels={undefined} repositories={repositories} max={X_MENTION_HANDLES_MAX}
      onChange={onChange} badges={<span className="dt-mention-badges">
        {count && <span data-x-mention-count={fallback ?? 'list'}>{count}</span>}
        <span data-x-mention-mode={newsliquid ? 'newsliquid' : 'cookie'}>
          <Tag tone={newsliquid ? 'info' : 'neutral'}>{t(newsliquid ? 'xMention.modeNewsLiquid' : 'xMention.modeCookie')}</Tag></span>
      </span>} />
    {fallback && <p className="dt-mention-note" data-x-mention-fallback={fallback} data-tone={fallback === 'missing' ? 'warning' : undefined}>
      {fallback === 'legacy' ? t('xMention.legacyNote', { handle: legacy })
        : fallback === 'cookie' ? cookieHandle ? t('xMention.cookieNoteHandle', { handle: cookieHandle }) : t('xMention.cookieNote')
        : t('xMention.missingNote')}
    </p>}
    {effective > 0 && <small className="dt-mention-foot" data-x-mention-cadence="">{t('xMention.cadence', { seconds })}</small>}
  </div>
}

/** Whether X's saved Policy admits anything for the enabled streams: a listed sender, or an active row's `unlistedAddressed` cell set to other than `ignore`. */
function xPolicyAdmits(part: unknown, config: Record<string, unknown>): boolean {
  if (!part || typeof part !== 'object') return false
  if ('allowed' in part && Array.isArray(part.allowed) && part.allowed.length > 0) return true
  const admission = 'admission' in part && part.admission && typeof part.admission === 'object'
    ? part.admission as Record<string, unknown> : undefined
  if (!admission) return false
  const mentionsOn = config.mentions === true
  const queriesOn = Array.isArray(config.queries) && config.queries.length > 0
  const rows: ('mentions' | 'queries')[] = mentionsOn || queriesOn
    ? [...(mentionsOn ? ['mentions' as const] : []), ...(queriesOn ? ['queries' as const] : [])]
    : ['mentions', 'queries']
  return rows.some(name => {
    const row = admission[name]
    if (!row || typeof row !== 'object') return false
    const value = (row as Record<string, unknown>).unlistedAddressed
    return value !== undefined && value !== 'ignore'
  })
}

function SourceCard({ source, xCredentials, onSaved }: { source: SourceView; xCredentials?: XCredentialView | undefined; onSaved?: () => Promise<void> }) {
  const { t, call, notify, restart, openVm, navigate } = usePanel()
  const { running, reload: reloadPanel } = usePanelData()
  const { settings, reload } = useSettings()
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const isTelegram = source.id === 'telegram' && source.installed
  const isGithub = source.id === 'github' && source.installed
  const credentialKind: CredentialKind | undefined = isTelegram ? 'telegram' : isGithub ? 'github' : undefined
  const [tokenDraft, setTokenDraft] = useState('')
  const [showToken, setShowToken] = useState(false)
  const [tokenBusy, setTokenBusy] = useState(false)
  const [tokenError, setTokenError] = useState<string>()
  const credPoll = usePoll(
    () => credentialKind === 'telegram'
      ? call('GET credentials/telegram')
      : credentialKind === 'github'
        ? call('GET credentials/github')
        : Promise.resolve<CredentialView | null>(null),
    [call, credentialKind, source.revision],
    5000,
    credentialKind ? `credentials:${credentialKind}` : undefined,
  )
  const githubSource = settings.sources.find(item => item.id === 'github')
  const needsRepoChoices = source.installed && !isGithub
    && source.fields.some(spec => spec.type === 'rows' && spec.columns.some(column => column.key === 'repository'))
  const repoChoicesPoll = usePoll(
    () => needsRepoChoices
      ? call('GET github/repositories').then(res => (res.repositories ?? []).map(item => item.fullName)).catch(() => [])
      : Promise.resolve<string[]>([]),
    [call, needsRepoChoices, githubSource?.revision],
    60_000,
    needsRepoChoices ? 'github:repo-choices' : undefined,
  )
  const repoChoices = (() => {
    if (!needsRepoChoices) return undefined
    const watched = readGithubRepoRows(githubSource?.value.config ?? {}).map(row => row.repository).filter(Boolean)
    const seen = new Set<string>()
    const merged: string[] = []
    for (const repo of [...watched, ...(repoChoicesPoll.data ?? [])]) {
      const lower = repo.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      merged.push(repo)
    }
    return merged
  })()
  const refreshLabels = async () => { const { added } = await call('POST sources/:id/labels',
    { id: source.id }); await reload(); return added }
  const draft = useBlockDraft(`source:${source.id}`, source.value, source.revision)
  const value = draft.value
  const { value: saved } = source
  const changed = (key: string) => JSON.stringify(value.config[key] ?? '') !== JSON.stringify(saved.config[key] ?? '')
  const hasTokenDraft = Boolean(credentialKind) && tokenDraft.trim().length > 0
  const cardDirty = draft.dirty || hasTokenDraft
  const cardBusy = draft.busy || tokenBusy
  // Saving a modified custom CLI field restarts dsh-superagent, interrupting running Assignments; managed tokens and watched repositories hot-reload in place.
  const restarts = draft.dirty && source.restarts.some(changed)
  const description = localized(t, source.description)
  // Hide derived facts for unsaved field edits until the new value is saved.
  const field = (spec: FieldSpec) => <SourceField key={spec.key} field={spec} value={value.config[spec.key]} saved={saved.config[spec.key]}
    labels={source.labels} repositories={repoChoices}
    refreshLabels={refreshLabels} fact={spec.type === 'fact' || !changed(spec.key) ? source.facts[spec.key] : undefined}
    onChange={next => draft.edit({ ...value, config: { ...value.config, [spec.key]: next } })} />
  const advanced = source.fields.filter(spec => spec.advanced)

  const saveToken = async (): Promise<{ ok: false } | { ok: true; restarting: boolean }> => {
    setTokenBusy(true)
    setTokenError(undefined)
    try {
      const res = credentialKind === 'github'
        ? await call('PUT credentials/github', { body: { token: tokenDraft.trim() } })
        : await call('PUT credentials/telegram', { body: { token: tokenDraft.trim() } })
      const restarting = Boolean((res as { restarting?: boolean } | undefined)?.restarting)
      setTokenDraft('')
      setShowToken(false)
      await credPoll.reload()
      return { ok: true, restarting }
    } catch (failure) {
      setTokenError(errorText(failure))
      return { ok: false }
    } finally {
      setTokenBusy(false)
    }
  }

  const syncAfterSave = (credentialOnly: boolean) => Promise.all([
    ...(credentialOnly ? [reload().catch(() => {}), onSaved?.().catch(() => {})] : []),
    reloadPanel().catch(() => {}),
  ])

  const handleClearToken = async () => {
    if (cardBusy || !credentialKind) return
    setTokenBusy(true)
    setTokenError(undefined)
    try {
      if (credentialKind === 'github') {
        const res = await call('DELETE credentials/github')
        await credPoll.reload()
        if (res?.restarting) restart()
        else await syncAfterSave(true)
        notify(t(res?.restarting ? 'githubTokenClearedRestarting' : 'githubTokenCleared'))
      } else {
        await call('DELETE credentials/telegram')
        await Promise.all([credPoll.reload(), onSaved?.().catch(() => {})])
        notify(t('telegramTokenCleared'))
      }
    } catch (failure) {
      setTokenError(errorText(failure))
    } finally {
      setTokenBusy(false)
    }
  }

  const performSave = async (): Promise<boolean> => {
    if (cardBusy) return false
    if (!cardDirty) return true
    setTokenError(undefined)
    if (!hasTokenDraft) {
      const refEdited = Boolean(credentialKind) && changed('tokenRef')
      const ok = await draft.submit()
      if (!ok) return false
      if (refEdited) await credPoll.reload()
      if (!restarts) await syncAfterSave(false)
      return true
    }
    if (!draft.dirty) {
      const savedToken = await saveToken()
      if (!savedToken.ok) return false
      if (savedToken.restarting) restart()
      else await syncAfterSave(true)
      notify(t(savedToken.restarting ? 'savedRestarting' : 'saved'))
      return true
    }
    if (changed('tokenRef')) {
      const ok = await draft.submit()
      if (!ok) return false
      const savedToken = await saveToken()
      if (!savedToken.ok) return false
      if (savedToken.restarting) restart()
      else await syncAfterSave(true)
      if (savedToken.restarting) notify(t('savedRestarting'))
      return true
    }
    const savedToken = await saveToken()
    if (!savedToken.ok) return false
    const ok = await draft.submit()
    if (!ok) return false
    if (savedToken.restarting) {
      restart()
      notify(t('savedRestarting'))
    } else {
      await syncAfterSave(false)
    }
    return true
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    await performSave()
  }

  // Unsaved-row jumps write the dialog's row into the draft first; the save runs after the re-render so it submits that snapshot.
  const [pendingVmOpen, setPendingVmOpen] = useState<VmOpenIntent | null>(null)
  const handleOpenVmAfterSave = (rows: RepoPolicyRow[], intent: VmOpenIntent) => {
    if (!openVm || cardBusy) return
    draft.edit({ ...value, config: { ...value.config, repositories: rows.map(compactRepoRow) } })
    setPendingVmOpen(intent)
  }
  useEffect(() => {
    if (!pendingVmOpen || !openVm) return
    setPendingVmOpen(null)
    void (async () => {
      if (cardDirty && !(await performSave())) return
      openVm(undefined, undefined, pendingVmOpen)
    })()
  }, [pendingVmOpen]) // eslint-disable-line react-hooks/exhaustive-deps

  const handleDiscard = () => {
    setTokenDraft('')
    setShowToken(false)
    setTokenError(undefined)
    draft.discard()
  }

  const defaultRef = isGithub ? 'GITHUB_TOKEN' : 'TELEGRAM_BOT_TOKEN'
  const activeRef = String(value.config.tokenRef ?? saved.config.tokenRef ?? defaultRef).trim() || defaultRef
  const fallback = isGithub ? String(value.config.cli ?? '').trim() : ''
  const accountFact = isGithub ? localized(t, (source.facts as Record<string, Localized | string | undefined>).account) : ''
  const accountNote = isGithub && accountFact && tokenDraft.length === 0 && !changed('cli') && !changed('tokenRef')
    ? t('githubCurrentAccount', { account: accountFact })
    : undefined
  const githubExtras = isGithub ? source : undefined
  const isX = source.id === 'x' && source.installed
  // X's four provider keys render as one routing list in `readProvider`'s place.
  const topFields = source.fields.filter(spec => !spec.advanced && !(isGithub && spec.key === 'repositories')
    && !(isX && X_ROUTING_KEYS.has(spec.key) && spec.key !== 'readProvider'))

  return <form id={`dt-source-${source.id}`} className="dt-card" onSubmit={event => { void handleSubmit(event) }}>
    <Fields disabled={cardBusy}>
      <div className="dt-card-head">
        <div className="dt-row-main">
          <div className="dt-row-title">
            <span className="dt-card-title">{localized(t, source.title)}</span>{description && <InfoTip text={description} />}
            {!source.installed && <Tag tone="warning">{t('sourceNotInstalled')}</Tag>}
          </div>
        </div>
        {source.installed && <Switch checked={value.enabled} onChange={enabled => draft.edit({ ...value, enabled })}
          label={t('sourceEnable', { name: localized(t, source.title) })} />}
      </div>
      {isX && value.enabled && !xPolicyAdmits(settings.blocks.policy.value.sources['x'], value.config)
        && <p className="dt-mention-note dt-source-policy-note" data-tone="warning" data-x-policy-empty="">
          <span>{t('xPolicyEmptyNote')}</span>
          <button type="button" className="dt-textlink" onClick={() => navigate(settingsRoute('eval', { source: 'x' }))}>{t('xPolicyEmptyLink')}</button>
        </p>}
      {!source.installed && <Hint>{t('sourceNotInstalledHint')}</Hint>}
      {credentialKind && <CredentialTokenField
        kind={credentialKind}
        token={{ credential: credPoll.data ?? undefined, activeRef, fallback }}
        note={accountNote}
        value={tokenDraft}
        show={showToken}
        disabled={cardBusy}
        onChange={next => { setTokenDraft(next); if (tokenError) setTokenError(undefined) }}
        onToggleShow={() => setShowToken(prev => !prev)}
        onClear={() => { void handleClearToken() }}
      />}
      {isGithub && <GithubRepositoriesField
        config={value.config}
        savedConfig={saved.config}
        vmCounts={githubExtras?.vmCounts ?? {}}
        ephemeralCounts={githubExtras?.ephemeralCounts ?? {}}
        disabled={cardBusy}
        tokenDraft={tokenDraft}
        token={{ credential: credPoll.data ?? undefined, activeRef, fallback }}
        onChangeRows={nextRows => draft.edit({
          ...value,
          config: { ...value.config, repositories: nextRows.map(compactRepoRow) },
        })}
        onSavedPolicy={async (index, savedPolicy) => {
          if (draft.dirty) {
            const rows = readGithubRepoRows(value.config)
            if (rows[index]) {
              draft.edit({ ...value, config: { ...value.config, repositories: rows.map((item, pos) => pos === index ? savedPolicy : compactRepoRow(item)) } })
            }
          }
          await Promise.all([reload().catch(() => {}), reloadPanel().catch(() => {})])
          notify(t('saved'))
        }}
        {...(openVm ? {
          onOpenWithCardSave: handleOpenVmAfterSave,
          onFilterRepo: repo => { openVm(undefined, undefined, { filterRepo: repo }) },
        } : {})}
      />}
      {isGithub && <GithubWebhookField config={value.config} saved={saved.config} revision={source.revision} disabled={cardBusy}
        onChange={patch => draft.edit({ ...value, config: { ...value.config, ...patch } })} />}
      {source.installed && topFields.map(spec => isX && spec.key === 'readProvider'
        ? <XCapabilityRouting key={spec.key} config={value.config} onChange={config => draft.edit({ ...value, config })} />
        : isX && spec.key === 'mentionHandles' && spec.type === 'rows'
          ? value.config.mentions === true && <XMentionHandles key={spec.key} spec={spec} config={value.config} saved={saved.config[spec.key]}
            credentials={xCredentials} repositories={repoChoices}
            onChange={next => draft.edit({ ...value, config: { ...value.config, [spec.key]: next } })} />
          : field(spec))}
      {source.installed && advanced.length > 0 && <DisclosureRow icon={<Icon name="settings" />} title={t('advanced')} open={advancedOpen}
        onToggle={() => setAdvancedOpen(!advancedOpen)}>
        <div className="dt-disclosure-body">{advanced.map(field)}</div>
      </DisclosureRow>}
    </Fields>
    <SaveBar
      state={draft.state}
      dirty={cardDirty}
      busy={cardBusy}
      error={tokenError}
      status={restarts && running > 0 ? t('restartInterrupts', { count: running }) : hasTokenDraft && !draft.dirty ? t('unsaved') : undefined}
      onDiscard={handleDiscard}
    />
  </form>
}

type SourceFilter = 'all' | 'enabled' | 'disabled'
const SOURCE_FILTERS: readonly SourceFilter[] = ['all', 'enabled', 'disabled']
const SOURCE_BADGES: Readonly<Record<string, string>> = { github: 'GH', feishu: 'FS', telegram: 'TG', x: 'X' }
const DOT_TONES: Readonly<Record<DotState, TagTone>> = { done: 'success', ongoing: 'neutral', warning: 'warning', error: 'danger', idle: 'neutral' }
const HEALTH_DOTS: Readonly<Record<SourceStatusRow['health'][number]['state'], DotState>> = { starting: 'ongoing', ready: 'done', paused: 'warning',
  error: 'error' }

/** Live runtime state when the status poll has it, else the saved configuration's state. */
function sourceListState(t: T, source: SourceView, status: SourceStatusRow | undefined): { dot: DotState; tone: TagTone; label: string } {
  if (!source.installed) return { dot: 'warning', tone: 'warning', label: t('sourceNotInstalled') }
  if (!source.value.enabled) return { ...sourceMark(t, 'off'), tone: 'neutral' }
  if (source.problem) return { ...sourceMark(t, 'error'), tone: 'danger' }
  if (status) { const mark = sourceMark(t, status.state); return { ...mark, tone: DOT_TONES[mark.dot] } }
  return { ...sourceMark(t, 'ready'), tone: 'success' }
}

/** One-line summary under a list row: configuration summary, then non-zero last-24 h counts. */
function sourceSummary(t: T, source: SourceView, status: SourceStatusRow | undefined): string {
  const base = source.id === 'github' ? `${t('sourceSummaryRepos', { count: readGithubRepoRows(source.value.config).length })} · ${
    t(`githubWebhookMode_${webhookModeOf(source.value.config)}`)}` : localized(t, source.description)
  const received = status?.stats.received ?? 0
  const filtered = status?.stats.filtered ?? 0
  const dropped = status?.dropped.length ?? 0
  return [
    base,
    ...received ? [t('sourceSummaryReceived', { count: received })] : [],
    ...filtered ? [t('sourceSummaryFiltered', { count: filtered })] : [],
    ...dropped ? [`${t('sourceDroppedLabel')} ${dropped}`] : [],
  ].join(' · ')
}

/** First-level read-only row; the whole row opens the Source's detail page, where editing and diagnostics live. */
function SourceListRow({ source, status }: { source: SourceView; status: SourceStatusRow | undefined }) {
  const { t, navigate } = usePanel()
  const pendingDrafts = usePanelData().state?.pendingXDraftCount ?? 0
  const state = sourceListState(t, source, status)
  const problem = source.problem ?? status?.problem
  const open = () => navigate(sourceRoute(source.id))
  return <li className="dt-source-row" data-source-row={source.id} onClick={open}>
    <span className="dt-source-badge" aria-hidden="true">{SOURCE_BADGES[source.id] ?? source.id.slice(0, 2).toUpperCase()}</span>
    <div className="dt-source-row-main">
      <div className="dt-source-row-title">
        <span className="dt-row-name">{localized(t, source.title)}</span>
        <Dot state={state.dot} label={state.label} />
        <Tag tone={state.tone}>{state.label}</Tag>
        {source.id === 'x' && pendingDrafts > 0 && <span className="dt-x-pending-badge" data-x-pending={pendingDrafts}>
          {t('xDrafts.pendingBadge', { count: pendingDrafts })}</span>}
      </div>
      {problem ? <span className="dt-source-row-meta" data-problem=""><SetupMessage problem={problem} /></span>
        : <span className="dt-source-row-meta">{sourceSummary(t, source, status)}</span>}
    </div>
    <Button variant="outline" size="sm" className="dt-source-open" onClick={event => { event.stopPropagation(); open() }}>
      {t('sourceManage')}
    </Button>
  </li>
}

function SourceList({ sources, statuses }: { sources: SourceView[]; statuses: ReadonlyMap<string, SourceStatusRow> }) {
  const { t } = usePanel()
  const [filter, setFilter] = useState<SourceFilter>('all')
  const enabled = sources.filter(source => source.installed && source.value.enabled).length
  const shown = sources.filter(source => filter === 'all' || (filter === 'enabled') === (source.installed && source.value.enabled))
  return <>
    <div className="dt-source-head">
      <span className="dt-count">{t('sourceListCount', { enabled, total: sources.length })}</span>
      <div className="dt-source-filters" role="group" aria-label={t('sourceFilterLabel')}>
        {SOURCE_FILTERS.map(value => <Pill key={value} active={filter === value} onClick={() => setFilter(value)}>
          {t(`sourceFilter_${value}`)}</Pill>)}
      </div>
    </div>
    {shown.length ? <ul className="dt-source-list">{shown.map(source => <SourceListRow key={source.id} source={source}
      status={statuses.get(source.id)} />)}</ul> : <Hint>{t('sourceListEmpty')}</Hint>}
    <ConfigHistory blocks={['source:']} />
  </>
}

/** Compact live status under the detail breadcrumb, plus setup errors or erroring/paused part notes. */
function SourceHealthStrip({ source, status }: { source: SourceView; status: SourceStatusRow | undefined }) {
  const { t } = usePanel()
  const { setup } = usePanelData()
  const problem = source.problem ?? status?.problem
  const { dot, label } = status ? sourceMark(t, status.state) : sourceListState(t, source, undefined)
  const received = status?.stats.received ?? 0
  const filtered = status?.stats.filtered ?? 0
  const lastAt = status?.stats.lastAt
  // A setup problem already explains why the Source is stopped, so per-part notes are suppressed then.
  const notes = status && status.enabled && !problem && !setup?.problem ? status.health.filter(item => item.state === 'error'
    || item.state === 'paused') : []
  return <>
    <div className="dt-source-health-strip">
      <span className="dt-source-health-state"><Dot state={dot} label={label} /><span className="dt-status-text" data-state={dot}>{label}</span></span>
      {status && <>
        <LabelValue label={t('sourceReceivedLabel')} value={received} />
        <LabelValue label={t('sourceFilteredLabel')} value={filtered} />
        <LabelValue label={t('sourceDroppedLabel')} value={status.dropped.length} />
        {lastAt && <LabelValue label={t('sourceLatestLabel')} value={when(lastAt, t('lang'))} />}
      </>}
      {problem && <span className="dt-source-health-action"><CheckSetupButton /></span>}
    </div>
    {problem && <p className="dt-error" role="status"><SetupMessage problem={problem} lead /></p>}
    {notes.map(item => <p key={item.name} className={item.state === 'error' ? 'dt-error dt-clamp' : 'dt-hint dt-clamp'}>
      {valueLabel(t, 'health', item.name)}{t('labelSeparator')}<span className={item.code || isLocalizedPollError(item.detail) ? undefined : 'dt-mono'}>{healthText(t, item)}</span>
    </p>)}
  </>
}

function FilteredTriggers({ items }: { items: SourceStatusRow['filtered'] }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  return <DisclosureRow icon={<Icon name="filter" />} title={<>{t('sourceFilteredTitle')} <span className="dt-count">{items.length}</span></>}
    open={open} onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body">
      <ul className="dt-list">{items.map(item => <li key={item.id} className="dt-row"><Dot state="idle" /><div className="dt-row-main">
        <div className="dt-row-title">{actorName(t, item.actor)}{t('labelSeparator')}{readableMarkers(t, item.preview) || t('empty')}</div>
        <div className="dt-row-meta"><Tag tone="neutral">{reasonLabel(t, item.reason)}</Tag><When at={item.at} /></div>
      </div></li>)}</ul>
    </div>
  </DisclosureRow>
}

function DroppedReplies({ items }: { items: DroppedReply[] }) {
  const { t, navigate } = usePanel()
  const [open, setOpen] = useState(false)
  // Link to the message's Ticket, or fall back to its Thread for messages queued before receipts recorded `ticketId`.
  const target = (item: DroppedReply): { route: Route; name: string } | undefined => item.ticket
    ? { route: { page: 'execution', id: item.ticket.id }, name: item.ticket.title }
    : item.thread ? { route: { page: 'trigger', id: item.thread }, name: t('term.thread') } : undefined
  return <DisclosureRow icon={<Icon name="dismiss" />} title={<>{t('sourceDroppedTitle')} <span
    className="dt-count">{items.length}</span></>} open={open}
    onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body">
      <Hint>{t('sourceDroppedHint')}</Hint>
      <ul className="dt-list">{items.map(item => {
        const link = target(item)
        return <li key={item.id} className="dt-row"><Dot state="idle" /><div className="dt-row-main">
          <div className="dt-row-title dt-line">{readableMarkers(t, item.preview) || t('empty')}</div>
          <div className="dt-row-meta">
            <Tag tone="neutral">{reasonLabel(t, item.dropped.reason)}</Tag><When at={item.dropped.at} />
            {link && <button type="button" className="dt-textlink" onClick={() => navigate(link.route)}>{link.name}</button>}
          </div>
        </div></li>
      })}</ul>
    </div>
  </DisclosureRow>
}

type PollRun = SourceStatusRow['activity'][number]
type RecentTrigger = SourceStatusRow['recent'][number]
const POLL_PAGE = 5
const POLL_DOTS: Record<PollRun['status'], DotState> = { ok: 'done', partial: 'warning', error: 'error' }
// Successful polls stay quiet; only partial and failed ones get a tinted tag.
const POLL_TONES: Record<PollRun['status'], TagTone> = { ok: 'quiet', partial: 'warning', error: 'danger' }
const POLL_PROVIDERS: Record<NonNullable<PollRun['provider']>, string> = { cookie: 'Cookie', newsliquid: 'NewsLiquid' }
const POLL_EXCLUDED = ['seen', 'self', 'blocked', 'filtered'] as const
const excludedTotal = (run: Pick<PollRun, 'excluded'>) => POLL_EXCLUDED.reduce((sum, key) => sum + run.excluded[key], 0)
const pollDuration = (ms: number) => ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`
/** Returns `value` only when it parses as an http(s) URL, so a stored link can never run script (`javascript:` and the like). */
function httpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined
  } catch { return undefined }
}
function streamKind(t: T, stream: string): string {
  return stream === 'mentions' || stream === 'queries' ? t(`sourcePollStream_${stream}`) : stream
}

function pollSummary(t: T, runs: PollRun[]): string {
  const count = (status: PollRun['status']) => runs.filter(run => run.status === status).length
  const sum = (read: (run: PollRun) => number) => runs.reduce((total, run) => total + read(run), 0)
  const partial = count('partial')
  return [t('sourcePollCount_ok', { count: count('ok') }), ...partial ? [t('sourcePollCount_partial', { count: partial })] : [],
    t('sourcePollCount_error', { count: count('error') }), t('sourcePollFetched', { count: sum(run => run.fetched) }),
    t('sourcePollAccepted', { count: sum(run => run.accepted) }), t('sourcePollExcluded', { count: sum(excludedTotal) })].join(' · ')
}
function pollCounts(t: T, run: Pick<PollRun, 'fetched' | 'accepted' | 'excluded'>): string {
  const excluded = excludedTotal(run)
  const detail = POLL_EXCLUDED.filter(key => run.excluded[key] > 0).map(key => t(`sourcePollExcluded_${key}`, { count: run.excluded[key] }))
  return [t('sourcePollFetched', { count: run.fetched }), t('sourcePollAccepted', { count: run.accepted }),
    excluded ? t('sourcePollExcludedDetail', { count: excluded, detail: detail.join(' · ') }) : t('sourcePollExcluded', { count: 0 })].join(' · ')
}

function PollRunRow({ run }: { run: PollRun }) {
  const { t } = usePanel()
  const status = t(`sourcePollStatus_${run.status}`)
  return <li className="dt-row" data-poll-run={run.id} data-status={run.status}>
    <Dot state={POLL_DOTS[run.status]} />
    <div className="dt-row-main">
      <div className="dt-row-title dt-poll-line">
        <Tag tone={POLL_TONES[run.status]}>{status}</Tag>
        {run.provider && <Tag tone="outline">{POLL_PROVIDERS[run.provider]}</Tag>}
        <span className="dt-poll-counts" data-poll-counts="">{pollCounts(t, run)}</span>
        <span className="dt-poll-when"><span data-poll-duration="">{pollDuration(run.durationMs)}</span><When at={run.at} /></span>
      </div>
      {run.streams.length > 0 && <div className="dt-row-meta dt-poll-streams">{run.streams.map((stream, index) =>
        <span key={index} data-poll-stream={stream.stream} data-ok={stream.ok} className={stream.ok ? undefined : 'dt-error-text'}
          {...stream.error ? { title: pollErrorText(t, stream.error) } : {}}>
          {t(stream.ok ? 'sourcePollStreamCount' : 'sourcePollStreamFailed', { stream: streamKind(t, stream.stream), label: stream.label,
            count: stream.fetched })}
        </span>)}</div>}
      {run.error && <p className="dt-error dt-clamp dt-poll-error" data-poll-error="">{pollErrorText(t, run.error)}</p>}
    </div>
  </li>
}

/** The latest polls, newest first: five by default, all of them on request, with a one-line total over every poll listed. */
function PollActivity({ runs }: { runs: PollRun[] }) {
  const { t } = usePanel()
  const [all, setAll] = useState(false)
  const shown = all ? runs : runs.slice(0, POLL_PAGE)
  return <Section title={t('sourcePollTitle')} count={runs.length} icon="history"
    action={<span className="dt-poll-summary" data-poll-summary="">{pollSummary(t, runs)}</span>}>
    <ul className="dt-list" data-poll-activity="">{shown.map(run => <PollRunRow key={run.id} run={run} />)}</ul>
    {runs.length > POLL_PAGE && <button type="button" className="dt-local-history-toggle" aria-expanded={all} data-poll-toggle=""
      onClick={() => setAll(!all)}>{all ? t('sourcePollCollapse') : t('sourcePollShowAll', { count: runs.length })}</button>}
  </Section>
}

const DECISION_TONES: Record<NonNullable<RecentTrigger['decision']>['kind'], TagTone> = {
  accept: 'success', stop: 'neutral', ignore: 'quiet', unavailable: 'warning' }

function RecentTriggers({ items, onRequeued }: { items: RecentTrigger[]; onRequeued?: (() => Promise<unknown>) | undefined }) {
  const { t, call, notify } = usePanel()
  const [open, setOpen] = useState(false)
  const [busyId, setBusyId] = useState<string>()
  const busyRef = useRef(false)
  const requeue = async (id: string) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusyId(id)
    try {
      const { queued } = await call('POST triggers/:id/requeue', { id })
      notify(t(queued ? 'sourceRecentRequeued' : 'requeueAlready'))
      if (queued) await onRequeued?.()
    } catch (failure) { notify(errorText(failure)) }
    finally {
      busyRef.current = false
      setBusyId(undefined)
    }
  }
  return <DisclosureRow icon={<Icon name="inbox" />} title={<>{t('sourceRecentTitle')} <span className="dt-count">{items.length}</span></>}
    open={open} onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body">
      <ul className="dt-list">{items.map(item => {
        const href = httpUrl(item.url)
        const stream = item.stream && (item.stream === 'queries' && item.query ? t('sourceRecentQuery', { query: item.query })
          : item.stream === 'mentions' && item.mentionHandle ? t('sourceRecentMention', { handle: item.mentionHandle.replace(/^@/, '') })
          : streamKind(t, item.stream))
        const { decision, evalState } = item
        const reason = decision?.reason ? reasonLabel(t, decision.reason) : ''
        const decisionText = decision
          ? `${valueLabel(t, 'decision', decision.kind)}${reason && decision.kind !== 'accept' ? `${t('labelSeparator')}${reason}` : ''}`
          : ''
        return <li key={item.id} className="dt-row" data-recent-trigger={item.id}><Dot state="done" /><div className="dt-row-main">
          <div className="dt-row-title">{actorName(t, item.actor)}{t('labelSeparator')}{readableMarkers(t, item.preview) || t('empty')}</div>
          <div className="dt-row-meta">
            {stream && <Tag tone="neutral">{stream}</Tag>}
            {evalState
              ? <span className="dt-recent-decision" data-recent-eval={evalState}><Tag tone="info">
                {t(evalState === 'evaluating' ? 'dispositionEvaluating' : 'dispositionQueued')}</Tag></span>
              : decision && <span className="dt-recent-decision" data-recent-decision={decision.kind} title={reason || undefined}>
                <Tag tone={DECISION_TONES[decision.kind]}>{decisionText}</Tag></span>}
            <When at={item.at} />
            {href && <a className="dt-inline-link" href={href} target="_blank" rel="noopener noreferrer">{t('sourceRecentOpen')}</a>}
            {!evalState && (decision?.kind === 'ignore' || decision?.kind === 'unavailable') && <button type="button" className="dt-textlink"
              data-recent-requeue={item.id} disabled={busyId !== undefined} aria-busy={busyId === item.id}
              onClick={() => { void requeue(item.id) }}>{t('requeue')}</button>}
          </div>
        </div></li>
      })}</ul>
    </div>
  </DisclosureRow>
}

type RequestLog = SourceStatusRow['requests'][number]
type LogFilter = { failed: boolean; provider?: RequestLog['provider']; capability?: RequestLog['capability'] }
const LOG_CAPS: readonly RequestLog['capability'][] = ['mentions', 'search', 'thread', 'reply', 'identity']
const pad = (value: number, width = 2) => String(value).padStart(width, '0')
/** Local `HH:MM:SS.mmm`. */
function logClock(at: string): string {
  const date = new Date(at)
  return Number.isNaN(date.getTime()) ? at
    : `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}
/** Short code for the list (`200`, `CLI 0`, `EXIT 1`) and the full one for the detail (`HTTP 200`, `CLI exit 1`). */
function logStatus(log: RequestLog): { short: string; full: string } {
  if (log.transport === 'http') {
    const code = log.statusCode === undefined ? log.ok ? 'OK' : 'ERR' : String(log.statusCode)
    return { short: code, full: `HTTP ${code}` }
  }
  const code = log.exitCode ?? (log.ok ? 0 : 1)
  return { short: code === 0 ? 'CLI 0' : `EXIT ${code}`, full: `CLI exit ${code}` }
}
function logResult(t: T, log: RequestLog): string {
  const { fetched, accepted } = log.outcome ?? {}
  const result = !log.ok ? t('reqlog.failed') : log.capability === 'reply' ? t('reqlog.sent')
    : fetched !== undefined && accepted !== undefined ? `${accepted}/${fetched}`
      : fetched !== undefined ? t('reqlog.items', { count: fetched }) : t('reqlog.ok')
  const ms = log.durationMs
  return `${result} · ${ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`}`
}
function LogOutcome({ log }: { log: RequestLog }) {
  const { t } = usePanel()
  const outcome = log.outcome ?? {}
  if (!log.ok) return <span className="dt-error-text">{log.error ? pollErrorText(t, log.error) : t('reqlog.failed')}</span>
  if (log.capability === 'reply') {
    const href = httpUrl(outcome.sentUrl)
    return href ? <a className="dt-inline-link" href={href} target="_blank" rel="noopener noreferrer">{t('reqlog.openSent')}</a> : <>{t('reqlog.sent')}</>
  }
  if (outcome.fetched === undefined) return <>{t('reqlog.ok')}</>
  return <>{(log.capability === 'mentions' || log.capability === 'search') && outcome.accepted !== undefined && outcome.excluded !== undefined
    ? pollCounts(t, { fetched: outcome.fetched, accepted: outcome.accepted, excluded: outcome.excluded })
    : t('reqlog.items', { count: outcome.fetched })}</>
}

function RequestLogDetail({ log, status, onClose }: { log: RequestLog; status: { short: string; full: string }; onClose: () => void }) {
  const { t, notify } = usePanel()
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  const copy = () => { copyText(JSON.stringify(log, null, 2)).then(() => setCopied(true), () => notify(t('reqlog.copyFailed'))) }
  return <div className="dt-reqlog-detail" data-level={log.ok ? 'ok' : 'error'} data-request-detail={log.id}>
    <div className="dt-reqlog-detail-bar">
      <div className="dt-reqlog-detail-meta">
        <span className="dt-reqlog-code" data-tone={log.ok ? 'ok' : 'err'}>{status.full}</span>
        <span className="dt-mono">{log.id}</span>
        <span>{when(log.at, t('lang'))}</span>
      </div>
      <div className="dt-reqlog-detail-actions">
        <span className="dt-reqlog-copy" data-request-copy=""><Button size="sm" onClick={copy}>{t(copied ? 'reqlog.copied' : 'reqlog.copy')}</Button></span>
        <Button variant="ghost" size="sm" onClick={onClose}>{t('reqlog.collapse')}</Button>
      </div>
    </div>
    <div className="dt-reqlog-detail-grid">
      <div className="dt-reqlog-kv"><span className="dt-reqlog-k">{t('reqlog.provider')}</span><span className="dt-reqlog-v">{POLL_PROVIDERS[log.provider]}</span></div>
      <div className="dt-reqlog-kv"><span className="dt-reqlog-k">{t('reqlog.capability')}</span>
        <span className="dt-reqlog-v">{t(`xCap.${log.capability}`)} ({log.capability})</span></div>
      <div className="dt-reqlog-kv"><span className="dt-reqlog-k">{t('reqlog.outcome')}</span>
        <span className="dt-reqlog-v" data-request-outcome=""><LogOutcome log={log} /></span></div>
      <div className="dt-reqlog-kv"><span className="dt-reqlog-k">{t('reqlog.duration')}</span><span className="dt-reqlog-v dt-mono">{Math.round(log.durationMs)}</span></div>
    </div>
    <div className="dt-reqlog-panes">
      <div className="dt-reqlog-pane">
        <div className="dt-reqlog-pane-head"><span>{t('reqlog.request')}</span><Tag tone="quiet">{t('reqlog.redacted')}</Tag></div>
        <pre className="dt-reqlog-pre" data-request-json="request">{JSON.stringify(log.request, null, 2)}</pre>
      </div>
      <div className="dt-reqlog-pane">
        <div className="dt-reqlog-pane-head"><span>{t('reqlog.response')}</span><Tag tone={log.ok ? 'success' : 'danger'}>{status.short}</Tag></div>
        <pre className="dt-reqlog-pre" data-request-json="response">{log.response === undefined ? t('reqlog.noResponse') : JSON.stringify(log.response, null, 2)}</pre>
      </div>
    </div>
  </div>
}

/** Vercel-style log of the latest outbound requests (newest first, at most 30): filter pills, a sticky header, and one row at a time
 * expanding in place into its redacted request and response. */
function RequestLogs({ logs }: { logs: RequestLog[] }) {
  const { t } = usePanel()
  const [filter, setFilter] = useState<LogFilter>({ failed: false })
  const [open, setOpen] = useState<string>()
  const failed = logs.filter(log => !log.ok).length
  const shown = logs.filter(log => (!filter.failed || !log.ok) && (!filter.provider || log.provider === filter.provider)
    && (!filter.capability || log.capability === filter.capability))
  const caps = LOG_CAPS.filter(cap => cap !== 'identity' || logs.some(log => log.capability === cap))
  const pill = (key: string, label: string, pressed: boolean, onClick: () => void) =>
    <button key={key} type="button" className="dt-reqlog-pill" data-request-filter={key} aria-pressed={pressed} onClick={onClick}>{label}</button>
  return <section data-request-logs="">
    <div className="dt-reqlog-toolbar">
      <div className="dt-reqlog-heading">
        <h3 className="dt-reqlog-title">{t('reqlog.title')} <span className="dt-count" data-request-count="">{shown.length} / {logs.length}</span>
          <span className="dt-poll-summary" data-request-summary="">{t('reqlog.summary', { ok: logs.length - failed, failed })}</span></h3>
        <p className="dt-hint dt-reqlog-hint">{t('reqlog.hint')}</p>
      </div>
      <div className="dt-reqlog-filters" role="group" aria-label={t('reqlog.filters')}>
        {pill('all', t('reqlog.all'), !filter.failed && !filter.provider && !filter.capability, () => setFilter({ failed: false }))}
        {pill('failed', t('reqlog.failedOnly', { count: failed }), filter.failed, () => setFilter({ ...filter, failed: !filter.failed }))}
        {(['newsliquid', 'cookie'] as const).map(provider => pill(provider, POLL_PROVIDERS[provider], filter.provider === provider,
          () => setFilter({ ...filter, provider: filter.provider === provider ? undefined : provider })))}
        {caps.map(cap => pill(cap, t(`xCap.${cap}`), filter.capability === cap,
          () => setFilter({ ...filter, capability: filter.capability === cap ? undefined : cap })))}
      </div>
    </div>
    <div className="dt-reqlog-shell">
      <div className="dt-reqlog-scroll">
        <div className="dt-reqlog-head" aria-hidden="true">
          <span>{t('reqlog.colTime')}</span><span>{t('reqlog.colStatus')}</span><span>{t('reqlog.colRoute')}</span>
          <span>{t('reqlog.colTarget')}</span><span className="dt-reqlog-head-right">{t('reqlog.colResult')}</span>
        </div>
        {shown.length ? <ul className="dt-reqlog-list">{shown.map(log => {
          const status = logStatus(log)
          const expanded = open === log.id
          const toggle = () => setOpen(expanded ? undefined : log.id)
          return <li key={log.id} className="dt-reqlog-item" data-request-log={log.id}>
            <button type="button" className="dt-reqlog-row" data-level={log.ok ? 'ok' : 'error'} aria-expanded={expanded} onClick={toggle}>
              <span className="dt-reqlog-time">{logClock(log.at)}</span>
              <span><span className="dt-reqlog-code" data-tone={log.ok ? 'ok' : 'err'} data-request-status="">{status.short}</span></span>
              <span className="dt-reqlog-route"><Tag tone={log.provider === 'newsliquid' ? 'info' : 'neutral'}>{POLL_PROVIDERS[log.provider]}</Tag>
                <Tag tone="quiet">{t(`xCap.${log.capability}`)}</Tag></span>
              <span className="dt-reqlog-target" title={[log.method, log.target, log.argSummary].filter(Boolean).join(' ')}>
                <span className="dt-reqlog-method">{log.method}</span>{log.target}
                {log.argSummary && <span className="dt-reqlog-arg">{log.argSummary}</span>}</span>
              <span className="dt-reqlog-metrics" data-request-result="">{logResult(t, log)}</span>
            </button>
            {expanded && <RequestLogDetail log={log} status={status} onClose={toggle} />}
          </li>
        })}</ul> : <p className="dt-reqlog-empty">{t('reqlog.empty')}</p>}
      </div>
    </div>
  </section>
}

/** Detail › Activity & diagnostics: every part's health, recent requests (or polls) and accepted Triggers, filtered Triggers, unsent
 * replies, and this Source's settings history. */
function SourceRuntime({ id, status, onSaved }: { id: string; status: SourceStatusRow | undefined; onSaved: () => Promise<void> }) {
  const { t } = usePanel()
  // X (and any Source logging its requests) shows the request log in place of the poll list; the two would repeat each other.
  const requests = status?.requests ?? []
  const logged = id === 'x' || requests.length > 0
  const traced = logged ? requests.length : status?.activity.length ?? 0
  return <div className="dt-form" data-source-runtime={id}>
    {status && status.health.length > 0 && <ul className="dt-list" aria-label={t('sourceHealthTitle')}>
      {status.health.map(item => <li key={item.name} className="dt-row"><Dot state={HEALTH_DOTS[item.state]} /><div className="dt-row-main">
        <div className="dt-row-title">{valueLabel(t, 'health', item.name)}</div>
        <div className="dt-row-meta"><span className={item.code || isLocalizedPollError(item.detail) ? undefined : 'dt-mono'}>{healthText(t, item)}</span></div>
      </div></li>)}
    </ul>}
    {logged ? requests.length > 0 && <RequestLogs logs={requests} />
      : status && status.activity.length > 0 && <PollActivity runs={status.activity} />}
    {status && status.recent.length > 0 && <RecentTriggers items={status.recent} onRequeued={onSaved} />}
    {status && status.filtered.length > 0 && <FilteredTriggers items={status.filtered} />}
    {status && status.dropped.length > 0 && <DroppedReplies items={status.dropped} />}
    {status && !traced && !status.recent.length && !status.filtered.length && !status.dropped.length
      && <Hint>{t(id === 'x' ? 'sourceRuntimeEmptyX' : 'sourceRuntimeEmpty')}</Hint>}
    <ConfigHistory blocks={[`source:${id}`]} />
  </div>
}

function SourceDetail({ source, status, tab, onSaved }: {
  source: SourceView; status: SourceStatusRow | undefined; tab: SourceTab; onSaved: () => Promise<void>
}) {
  const { t, call, navigate } = usePanel()
  const isX = source.id === 'x' && source.installed
  const xCreds = usePoll(() => isX ? call('GET credentials/x') : Promise.resolve(null), [call, isX, source.revision], 15000, isX ? 'credentials:x' : undefined)
  const xCredentials = xCreds.data ?? undefined
  const rootRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const page = rootRef.current?.closest<HTMLElement>('.dt-page')
    if (page) page.scrollTop = 0
  }, [source.id])
  const records = status ? status.filtered.length + status.dropped.length : 0
  const tabs = [{ value: 'config' as const, label: t('sourceTab_config') },
    { value: 'runtime' as const, label: records ? t('sourceTab_runtimeCount', { count: records }) : t('sourceTab_runtime') }]
  return <div ref={rootRef} className="dt-form" data-source-detail={source.id}>
    <nav className="dt-source-crumbs" aria-label={t('tab.source')}>
      <button type="button" className="dt-textlink" onClick={() => navigate(sourceRoute(), true)}>{t('sourceBack')}</button>
      <span className="dt-source-crumb-sep">/</span>
      <span className="dt-source-crumb-current">{localized(t, source.title)}</span>
    </nav>
    <SourceHealthStrip source={source} status={status} />
    <SegmentedControl className="dt-source-tabs" label={localized(t, source.title)} options={tabs} value={tab}
      onChange={next => navigate(sourceRoute(source.id, next), true)} />
    <div hidden={tab !== 'config'}>{isX && <XAccountBar data={xCredentials} error={xCreds.error} reload={xCreds.reload} />}
      <SourceCard source={source} xCredentials={xCredentials} onSaved={onSaved} />
      {source.id === 'x' && <section className="dt-x-pending" data-x-pending-drafts="">
        <XDraftList filter={{ status: 'pending' }} empty={t('xDrafts.pendingEmpty')} batch
          title={<h3 className="dt-x-pending-title">{t('xDrafts.pendingTitle')}</h3>} />
      </section>}</div>
    {tab === 'runtime' && <SourceRuntime id={source.id} status={status} onSaved={onSaved} />}
  </div>
}

/** Top-bar Sources: a compact list joining live status with configuration, or with `id`, that Source's detail page. */
export function SourcesPage({ id, tab = 'config' }: { id?: string | undefined; tab?: SourceTab | undefined }) {
  const { t, call, navigate } = usePanel()
  const { setup, restarts } = usePanelData()
  const { settings: { sources }, error: settingsError } = useSettings()
  const sourceRevisions = sources.map(source => `${source.id}:${source.revision}`).join(',')
  const { data, error, reload: reloadSources } = usePoll(() => call('GET sources'), [call, restarts, sourceRevisions], 5000, 'sources')
  const statuses = new Map((data ?? []).map(row => [row.id, row]))
  const active = id ? sources.find(source => source.id === id) : undefined
  useEffect(() => { if (id && !active) navigate(sourceRoute(), true) }, [id, active === undefined]) // eslint-disable-line react-hooks/exhaustive-deps
  if (active) return <SourceDetail key={active.id} source={active} status={statuses.get(active.id)} tab={tab} onSaved={reloadSources} />
  // Global deployment setup problems halt all Sources and show at the top; Source-specific problems show on that Source's row.
  const elsewhere = setup?.problem?.place === 'deployment' ? setup.problem : undefined
  return <div className="dt-form">
    <StatusHead hint={t('sourceStatusIntro')} />
    {elsewhere && <p className="dt-error">
      <SetupMessage problem={elsewhere} lead /> <button type="button" className="dt-textlink"
        onClick={() => navigate(setupPage(elsewhere.place))}>{t('setupFixLink')}</button>
    </p>}
    {!settingsError && error && <LoadState error={error} loading={false} />}
    <SourceList sources={sources} statuses={statuses} />
  </div>
}

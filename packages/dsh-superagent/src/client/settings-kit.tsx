/** Shared settings context, block draft hook, form controls, Source schema field renderer, and configuration history. */
import { cloneElement, createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactElement,
  type ReactNode } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { FieldSpec, Localized } from '../sources/kind.ts'
import { usePoll, type HistoryView, type Settings, type SettingsView, type SourceView } from './api.ts'
import { Button, DisclosureRow, Icon, InfoTip, Input, SegmentedControl, Switch } from './controls.tsx'
import { useDraft } from './draft.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { settingsRoute } from './route.ts'
import { errorText, localized, valueLabel, when, type T } from './text.ts'
import { Hint, LoadState } from './widgets.tsx'

/** Parse a numeric input string, returning `null` when empty so the server rejects blank required numbers instead of coercing to 0. */
export const numberOf = (text: string): number | null => text.trim() ? Number(text) : null
interface SettingsData { settings: SettingsView; error?: Error; reload: () => Promise<void> }
const SettingsContext = createContext<SettingsData | undefined>(undefined)
export function useSettings(): SettingsData {
  const value = useContext(SettingsContext)
  if (!value) throw new Error('A settings block rendered outside the settings')
  return value
}
export function SettingsProvider({ children }: { children: ReactNode }) {
  const { call } = usePanel()
  const { restarts } = usePanelData()
  const { data, error, reload } = usePoll(() => call('GET settings'), [call, restarts], 5000, 'settings')
  if (!data) return <LoadState error={error} loading />
  return <SettingsContext.Provider value={{ settings: data, ...(error ? { error } : {}), reload }}>
    {error && <LoadState error={error} loading={false} />}
    {children}
  </SettingsContext.Provider>
}
export function useBlockDraft<V>(block: string, saved: V, revision: number, toValue: (draft: V) => unknown = draft => draft) {
  const { t, call, notify } = usePanel()
  const { state } = usePanelData()
  const { reload } = useSettings()
  return useDraft({ key: `dsh-superagent/draft/${state?.masterId ?? ''}/${block}`, saved, revision, reload, save: async (value, from) => {
    const result = await call('PUT settings/:block', { block, body: { value: toValue(value), revision: from } })
    notify(t(result.restarting ? 'savedRestarting' : 'saved'))
    return result
  } })
}

/** Fieldset wrapper that restores focus to the previously active input after a save completes and re-enables the form. */
export function Fields({ disabled, children }: { disabled: boolean; children: ReactNode }) {
  const set = useRef<HTMLFieldSetElement>(null)
  const focused = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    const active = document.activeElement
    if (disabled) focused.current = active instanceof HTMLElement && set.current?.contains(active) ? active : null
    else if (focused.current && (!active
      || active === document.body)) { focused.current.focus({ preventScroll: true }); focused.current = null }
  }, [disabled])
  return <fieldset ref={set} className="dt-fieldset" disabled={disabled}>{children}</fieldset>
}
export function Field({ label, hint, note,
  children }: { label: string; hint?: string | undefined; note?: ReactNode; children: ReactElement<{ id?: string }> }) {
  const id = useId()
  return <div className="dt-field">
    <span className="dt-field-head"><label htmlFor={id}>{label}</label>{hint && <InfoTip text={hint} />}</span>{cloneElement(children,
      { id })}{note && <small>{note}</small>}
  </div>
}
export function SwitchRow({ label, hint, checked,
  onChange }: { label: string; hint?: string | undefined; checked: boolean; onChange: (next: boolean) => void }) {
  return <div className="dt-switch-row">
    <div className="dt-field-head">{label}{hint && <InfoTip text={hint} />}</div><Switch checked={checked} onChange={onChange}
      label={label} />
  </div>
}
type RoleModel = Settings['eval']['model']
type CatalogModel = ApiResponse<'GET models'>['groups'][number]['models'][number]
const CUSTOM_MODEL = '__custom__'
const EFFORT_PRESETS = ['off', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const reconcileEffort = (model: CatalogModel | undefined, effort: string) =>
  effort && model?.reasoning?.efforts.some(item => item.id === effort) ? effort : ''
export function ModelField({ id, value, onChange }: { id: string; value: RoleModel; onChange: (next: RoleModel) => void }) {
  const { t, call } = usePanel()
  const [catalog, setCatalog] = useState<ApiResponse<'GET models'>>()
  const [error, setError] = useState<string>()
  const [manualCustom, setManualCustom] = useState(false)
  useEffect(() => { call('GET models').then(setCatalog, failure => setError(errorText(failure))) }, [call])
  const current = { provider: value?.provider ?? '', model: value?.model ?? '', effort: value?.reasoningEffort ?? '' }
  const provider = current.provider.trim(), model = current.model.trim(), effort = current.effort.trim()
  const emit = (nextProvider: string, nextModel: string, nextEffort: string) => {
    onChange(nextProvider.trim() || nextModel.trim() || nextEffort.trim()
      ? { provider: nextProvider, model: nextModel, ...nextEffort ? { reasoningEffort: nextEffort } : {} } : null)
  }
  const set = (next: Partial<typeof current>) => {
    const merged = { ...current, ...next }
    emit(merged.provider, merged.model, merged.effort)
  }
  const groups = catalog?.groups ?? []
  const hasCatalog = groups.length > 0
  const selectedGroup = groups.find(group => group.id === provider)
  const selectedModel = selectedGroup?.models.find(item => item.id === model)
  const inCatalog = (!provider && !model) || (!!selectedGroup && !!selectedModel)
  const isCustom = manualCustom || !!error || (catalog !== undefined && (!hasCatalog || !inCatalog))
  const fallback = catalog?.default
  const modelLabel = (item: CatalogModel) =>
    `${item.name && item.name !== item.id ? `${item.name} (${item.id})` : item.id}${item.reasoning?.efforts.length ? t('modelReasoningTag') : ''}`
  const onProviderSelect = (next: string) => {
    if (next === CUSTOM_MODEL) { setManualCustom(true); return }
    if (!next) { onChange(null); return }
    const group = groups.find(item => item.id === next)
    const chosen = group?.models.find(item => item.id === model) ?? group?.models[0]
    if (!chosen) { setManualCustom(true); set({ provider: next }); return }
    emit(next, chosen.id, reconcileEffort(chosen, effort))
  }
  const onModelSelect = (next: string) => {
    if (next === CUSTOM_MODEL) { setManualCustom(true); return }
    if (!next) { onChange(null); return }
    const tabAt = next.indexOf('\t')
    const groupId = tabAt >= 0 ? next.slice(0, tabAt) : provider
    const modelId = tabAt >= 0 ? next.slice(tabAt + 1) : next
    const chosen = groups.find(item => item.id === groupId)?.models.find(item => item.id === modelId)
    emit(groupId, modelId, reconcileEffort(chosen, effort))
  }
  const efforts = selectedModel?.reasoning?.efforts ?? []
  const effortUnsupported = !!catalog && (!!provider || !!model) && efforts.length === 0
  const effortDisabled = (!provider && !model) || !catalog || (efforts.length === 0 && !effort)
  const input = (name: keyof typeof current, label: string, placeholder: string) => <Field label={label}>
    <Input list={`${id}-${name}s`} spellCheck={false} placeholder={placeholder} value={current[name]}
      onChange={event => set({ [name]: event.target.value })} />
  </Field>
  return <div className="dt-model">
    <div className="dt-subhead">
      <Hint>{fallback ? t('defaultModel', { model: `${fallback.provider} / ${fallback.model}${fallback.reasoningEffort
        ? ` · ${fallback.reasoningEffort}` : ''}` }) : t('defaultModelUnavailable')}</Hint>
      {hasCatalog && isCustom && <button type="button" className="dt-textlink"
        onClick={() => { setManualCustom(false); if (!inCatalog) onChange(null) }}>{t('modelUseCatalog')}</button>}
    </div>
    {error && <p className="dt-error">{t('modelCatalogError', { error })}</p>}
    {isCustom ? <>
      <div className="dt-grid3">
        {input('provider', t('modelProvider'), t('modelInherit'))}{input('model', t('modelName'), t('modelInherit'))}{input('effort',
          t('modelEffort'), t('modelEffortDefault'))}
      </div>
      <datalist id={`${id}-providers`}>{groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}</datalist>
      <datalist id={`${id}-models`}>{(selectedGroup?.models ?? []).map(item => <option key={item.id}
        value={item.id}>{item.name}</option>)}</datalist>
      <datalist id={`${id}-efforts`}>{(efforts.length ? efforts.map(item => item.id) : EFFORT_PRESETS).map(level => <option key={level}
        value={level} />)}</datalist>
    </> : <div className="dt-grid3">
      <Field label={t('modelProvider')}>
        <select className="dt-select" value={provider} onChange={event => onProviderSelect(event.target.value)}>
          <option value="">{t('modelInherit')}</option>
          {!catalog && provider ? <option value={provider}>{provider}</option> : null}
          {groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
          <option value={CUSTOM_MODEL}>{t('modelCustomOption')}</option>
        </select>
      </Field>
      <Field label={t('modelName')}>
        <select className="dt-select" value={selectedGroup || !catalog ? model : ''} onChange={event => onModelSelect(event.target.value)}>
          <option value="">{t('modelInherit')}</option>
          {!catalog && model ? <option value={model}>{model}</option> : null}
          {selectedGroup
            ? selectedGroup.models.map(item => <option key={item.id} value={item.id}>{modelLabel(item)}</option>)
            : groups.map(group => <optgroup key={group.id} label={group.name}>
              {group.models.map(item => <option key={`${group.id}\t${item.id}`}
                value={`${group.id}\t${item.id}`}>{modelLabel(item)}</option>)}
            </optgroup>)}
          <option value={CUSTOM_MODEL}>{t('modelCustomOption')}</option>
        </select>
      </Field>
      <Field label={t('modelEffort')}>
        <select className="dt-select" disabled={effortDisabled} value={effortDisabled && !effort ? '' : effort}
          title={effortUnsupported ? t('modelEffortUnsupportedHint') : undefined}
          onChange={event => set({ effort: event.target.value })}>
          {!provider && !model
            ? <option value="">{t('modelInherit')}</option>
            : !catalog
              ? <option value={effort}>{effort || t('modelEffortDefault')}</option>
              : efforts.length > 0
                ? <>
                  <option value="">{t('modelEffortDefault')}</option>
                  {efforts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                  {effort && !efforts.some(item => item.id === effort) ? <option value={effort}>{effort}</option> : null}
                </>
                : <>
                  <option value="">{t('modelEffortUnsupported')}</option>
                  {effort ? <option value={effort}>{effort}</option> : null}
                </>}
        </select>
      </Field>
    </div>}
  </div>
}

type HistoryChange = NonNullable<HistoryView['items'][number]['changes']>[number]
function changeText(t: T, change: HistoryChange, sources: SourceView[]): string {
  const source = sources.find(item => item.id === change.source)
  const field = (change.part ? source?.policy?.fields : source?.fields)?.find(item => item.key === change.field)
  const shown = (value: unknown) => value === undefined || value === null || value === '' ? t('unsetValue') : typeof value === 'boolean'
    ? t(value ? 'yes' : 'no')
    : change.code === 'mode' ? valueLabel(t, 'mode', String(value))
      : change.code === 'watchdogMode' ? t(`watchdogMode_${String(value)}` as never)
      : change.code === 'autoPreview' ? t(`autoPreview_${String(value)}` as never)
      : change.code === 'speculative' && change.field === 'triggerMode' ? t(`speculativeTrigger_${String(value)}` as never)
      : change.code === 'sourceField' && change.field === 'webhookMode' ? t(`githubWebhookMode_${String(value)}` as never)
      : String(value)
  return t(`change.${change.code}`,
    { items: (change.items ?? []).map(item => source?.labels[item] ?? item).join(t('listSeparator')),
    from: shown(change.from), to: shown(change.to), name: change.name ?? '', source: source ? localized(t, source.title)
      : change.source ?? '',
    field: field ? localized(t, field.label)
      : change.code === 'speculative' ? t(`speculativeField_${change.field}` as never)
      : change.code === 'sourceField' && change.field === 'webhookMode' ? t('githubWebhookLabel')
      : change.code === 'sourceField' && change.field === 'webhookUrl' ? t('githubWebhookUrlLabel')
      : change.field ?? '' })
}
/** Collapsible revision history for the specified settings blocks, optionally including all Policy-changing saves. */
export function ConfigHistory({ blocks, versions, focus }: { blocks: string[]; versions?: boolean; focus?: string }) {
  const { t, call } = usePanel()
  const { settings } = useSettings()
  const { sources } = settings
  const [open, setOpen] = useState(!!focus)
  const [data, setData] = useState<HistoryView>()
  const [error, setError] = useState<string>()
  const revisions = JSON.stringify([Object.values(settings.blocks).map(block => block.revision), sources.map(source => source.revision)])
  useEffect(() => { if (open) call('GET policy/history').then(setData, failure => setError(errorText(failure))) }, [open, call, revisions])
  const listed = (block: string | undefined) => !!block && blocks.some(item => item === block || (item.endsWith(':') && block.startsWith(item)))
  const items = data?.items.filter(item => (versions && item.policyChanged) || listed(item.block)) ?? []
  // Match the oldest save that produced the focused Policy version (where that version originated).
  const target = focus ? items.filter(item => item.policyChanged && item.policyVersion.startsWith(focus)).at(-1) : undefined
  const scroll = (element: HTMLLIElement | null) => { if (element
    && !element.dataset.scrolled) { element.dataset.scrolled = '1'; element.scrollIntoView?.({ block: 'center' }) } }
  return <DisclosureRow icon={<Icon name="history" />} title={t('configHistory')} open={open} onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body">
      {error && <p className="dt-error">{error}</p>}
      {data && <>
        <Hint>{t('historyIntro')}</Hint>
        {focus && !target && <Hint>{t('policyVersionUnrecorded', { version: focus.slice(0, 8) })}</Hint>}
        {items.length ? <ul className="dt-timeline">{items.map(item => <li key={item.revision} className={item === target
          ? 'dt-event dt-highlight' : 'dt-event'}
          ref={item === target ? scroll : undefined}>
          <div className="dt-row-title">{t('historyItem', { revision: item.revision, source: valueLabel(t, 'historySource',
            item.source) })}</div>
          <div className="dt-event-foot">{when(item.savedAt, t('lang'))}{item.policyChanged && <> · {t('historyPolicyChanged',
            { version: item.policyVersion.slice(0, 8) })}</>}</div>
          {item.changes === null ? <Hint>{t('historyNoBaseline')}</Hint> : item.changes.length
            ? <ul className="dt-changes">{item.changes.map((change, index) => <li key={index}>{changeText(t, change, sources)}</li>)}</ul>
              : <Hint>{t('historyNoChanges')}</Hint>}
          {item.notified.length > 0 && <Hint>{t('historyNotified', { count: item.notified.length,
            titles: item.notified.map(ticket => ticket.title).join(t('listSeparator')) })}</Hint>}
        </li>)}</ul> : <Hint>{t('historyEmpty')}</Hint>}
      </>}
    </div>
  </DisclosureRow>
}

type Row = Record<string, string>
type Column = Extract<FieldSpec, { type: 'rows' }>['columns'][number]
const ROWS_SHOWN = 6
const byName = ([, a]: [string, string], [, b]: [string, string]) => a.localeCompare(b)
/** Compact table editor for a `rows` field; `badges` replaces the row count in the head, `max` disables adding past that many rows. */
export function RowsField({ field, value, saved, onChange, labels, refreshLabels, repositories, badges, max }: {
  field: Extract<FieldSpec, { type: 'rows' }>; value: unknown; saved: unknown; onChange: (next: unknown) => void; labels: Record<string,
    string>
  refreshLabels: (() => Promise<string[]>) | undefined
  repositories?: readonly string[] | undefined
  badges?: ReactNode
  max?: number
}) {
  const { t, notify } = usePanel()
  const [open, setOpen] = useState(false)
  const refresh = useAction(async () => {
    try {
      const added = await refreshLabels!()
      notify(added.length ? t('labelsAdded', { names: added.join(t('listSeparator')) }) : t('labelsCurrent'))
    } catch (failure) { notify(t('labelsFailed', { error: errorText(failure) })) }
  })
  const label = localized(t, field.label), hint = localized(t, field.hint)
  const rows = Array.isArray(value) ? value as Row[] : []
  const set = (index: number, row: Row) => onChange(rows.map((item, position) => position === index ? row : item))
  const key = field.columns[0]!
  const savedKeys = new Set((Array.isArray(saved) ? saved as Row[] : []).map(row => row[key.key]))
  const choose = key.type === 'text' && key.choose && Object.keys(labels).length ? localized(t, key.choose) : ''
  // Exclude options already selected in another row.
  const choices = (id: string) => Object.entries(labels).filter(([option]) => option === id
    || !rows.some(other => other[key.key] === option)).sort(byName)
  const blank = Object.fromEntries(field.columns.map(column => [column.key, column.type === 'select' ? column.options[0]!.value : '']))
  // Summarize a row by its second column only when that column is free text (e.g., a display name), not a select option.
  const named = field.columns[1]?.type === 'text' ? field.columns[1] : undefined
  const rowName = (row: Row) => (named && row[named.key]) || labels[row[key.key] ?? ''] || row[key.key] || ''
  const cell = (row: Row, index: number, column: Column) => {
    const id = row[key.key] ?? '', change = (next: string) => set(index, { ...row, [column.key]: next })
    if (column === key && (savedKeys.has(id) || (!choose && labels[id]))) {
      return <span key={column.key} className={labels[id] ? 'dt-row-label' : 'dt-row-label dt-mono'} title={id}>{labels[id] ?? id}</span>
    }
    if (column === key && choose) {
      return <select key={column.key} className="dt-select" aria-label={choose} required value={id}
        onChange={event => change(event.target.value)}>
        <option value="" disabled>{choose}</option>
        {choices(id).map(([option, name]) => <option key={option} value={option}>{name}</option>)}
      </select>
    }
    if (column.type === 'select') {
      return <select key={column.key} className="dt-select" aria-label={localized(t, column.label)} value={row[column.key] ?? ''}
        onChange={event => change(event.target.value)}>
        {column.options.map(option => <option key={option.value} value={option.value}>{localized(t, option.label)}</option>)}
      </select>
    }
    if (column.key === 'repository' && repositories && repositories.length > 0) {
      const current = row[column.key] ?? ''
      const hasCurrent = !current || repositories.some(repo => repo.toLowerCase() === current.toLowerCase())
      return <select key={column.key} className="dt-select dt-mono" aria-label={localized(t, column.label)} value={current}
        required={!column.optional} onChange={event => change(event.target.value)}>
        {column.optional && <option value="">{localized(t, column.label)}</option>}
        {!hasCurrent && <option value={current}>{current}</option>}
        {repositories.map(repo => <option key={repo} value={repo}>{repo}</option>)}
      </select>
    }
    return <Input key={column.key} className={column.optional ? undefined : 'dt-mono'} aria-label={localized(t, column.label)}
      placeholder={localized(t, column.label)}
      required={!column.optional} pattern={column.pattern} spellCheck={false} value={row[column.key] ?? ''}
        onChange={event => change(event.target.value)} />
  }
  return <div className="dt-field">
    <div className="dt-subhead">
      <span className="dt-field-head">{label}{hint && <InfoTip text={hint} />}{badges ?? <span className="dt-count">{rows.length || ''}</span>}</span>
      <span className="dt-subhead-actions">
        {key.type === 'text' && key.refresh && refreshLabels && <Button variant="ghost" size="sm" className={refresh.busy ? 'dt-btn-busy'
          : undefined} icon={<Icon name="refresh" />}
          disabled={refresh.busy} aria-busy={refresh.busy} onClick={() => { void refresh.run() }}>{localized(t, key.refresh)}</Button>}
        <Button variant="ghost" size="sm" icon={<Icon name="plus" />} disabled={max !== undefined && rows.length >= max}
          onClick={() => { setOpen(true); onChange([...rows,
          blank]) }}>{t('addRow')}</Button>
      </span>
    </div>
    {rows.length > ROWS_SHOWN && <button type="button" className="dt-textlink dt-rows-summary" aria-expanded={open}
      onClick={() => setOpen(!open)}>
      {open ? t('collapse') : rows.map(rowName).join(t('listSeparator'))}
    </button>}
    {(rows.length <= ROWS_SHOWN || open) && <ul className="dt-rows"
      style={{ ['--dt-columns' as string]: field.columns.length }}>{rows.map((row, index) => <li key={index} className="dt-rows-item">
      {field.columns.map(column => cell(row, index, column))}
      <Button variant="ghost" size="sm" icon={<Icon name="trash" />} aria-label={t('removeRow', { name: labels[row[key.key] ?? '']
        || row[key.key] || label })}
        onClick={() => onChange(rows.filter((_, position) => position !== index))} />
    </li>)}</ul>}
  </div>
}
export function SourceField({ field, value, saved, fact, onChange, labels, refreshLabels, repositories }: {
  field: FieldSpec; value: unknown; saved: unknown; fact: Localized | string | undefined; onChange: (next: unknown) => void
  labels: Record<string, string>
  refreshLabels?: () => Promise<string[]>
  repositories?: readonly string[] | undefined
}) {
  const { t, navigate } = usePanel()
  const label = localized(t, field.label), hint = localized(t, field.hint)
  switch (field.type) {
    case 'switch': return <SwitchRow label={label} hint={hint} checked={value === true} onChange={onChange} />
    case 'select': return <Field label={label} hint={hint}>
      <SegmentedControl className="dt-segmented dt-field-segmented" label={label} value={String(value ?? field.options[0]!.value)}
        options={field.options.map(option => ({ value: option.value, label: localized(t, option.label) }))} onChange={onChange} />
    </Field>
    case 'number': return <Field label={label} hint={hint}>
      <Input type="number" min={field.min} max={field.max} required value={String(value ?? '')}
        onChange={event => onChange(event.target.value === '' ? '' : Number(event.target.value))} />
    </Field>
    case 'text': return <Field label={label} hint={hint} note={localized(t, fact)}>
      {field.choose && Object.keys(labels).length
        ? <select className="dt-select" value={String(value ?? '')} onChange={event => onChange(event.target.value)}>
          <option value="">{localized(t, field.choose)}</option>
          {value && !labels[String(value)] ? <option value={String(value)}>{String(value)}</option> : null}
          {Object.entries(labels).sort(byName).map(([option, name]) => <option key={option} value={option}>{name}</option>)}
        </select>
        : <Input value={String(value ?? '')} readOnly={field.readonly} pattern={field.pattern} spellCheck={false}
          onChange={event => onChange(event.target.value)} />}
    </Field>
    case 'fact': return <div className="dt-field">
      <span className="dt-field-head">{label}{hint && <InfoTip text={hint} />}</span>
      <span className="dt-mono">{localized(t, fact) || t('empty')}</span>
      {field.settings && <small>
        <button type="button" className="dt-textlink"
          onClick={() => navigate(settingsRoute(field.settings!))}>{t(`openSettingsOf.${field.settings}`)}</button>
      </small>}
    </div>
    case 'rows': return <RowsField field={field} value={value} saved={saved} onChange={onChange} labels={labels}
      refreshLabels={refreshLabels} repositories={repositories} />
  }
}

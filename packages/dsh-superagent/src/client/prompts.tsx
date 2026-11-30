/** Shared prompt editors of the Agent center: the draft, the section/skill editor, built-in part editor, and revision history. */
import { Fragment, useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react'
import type { PromptConfig, PromptsView } from './api.ts'
import { SaveBar, useDraft, type DraftWords } from './draft.tsx'
import { changedSections, isPart, isSkill, lineDiff, partKey, partText, sectionLabel, sectionText, skillNameFree, withOverride,
  withOverrides, withSection, withoutSkill, type BuiltInPart, type DiffLine } from './prompt-config.ts'
import { useAction, usePanel } from './provider.tsx'
import { errorText, valueLabel, when, type T } from './text.ts'
import { Hint } from './widgets.tsx'
import { Button, Icon, Input, TextArea } from './controls.tsx'

type Origin = { revision: number } | 'defaults' | { reset: string }
export interface PromptNote { from?: Origin; selection?: string }
/** A group of the section list: the team sections, the built-in parts, or the skills. */
export type SectionGroup = 'team' | 'parts' | 'skills'
const originText = (t: T, view: PromptsView, from: Origin | undefined): string | undefined => from === undefined ? undefined
  : from === 'defaults' ? t('promptDraftFromDefaults') : 'revision' in from ? t('promptDraftFromHistory', { revision: from.revision })
  : t('promptDraftSectionReset', { part: sectionLabel(t, view, from.reset) })

/** Reads the Prompts view, again on every mount, so the Agent center shows the version saved last. */
export function usePromptsView() {
  const { call } = usePanel()
  const [view, setView] = useState<PromptsView>()
  const [error, setError] = useState<Error>()
  const reload = useCallback(async () => { setView(await call('GET prompts')) }, [call])
  useEffect(() => { reload().catch(setError) }, [reload])
  return { view, error, reload }
}

/**
 * The one draft of the prompt configuration: every Agent center entry edits it under the same key, so an unsaved change shows
 * in each, and a save is one revision of the versioned configuration (a stale base is refused with 409 and the draft rebased).
 */
export function usePromptDraft(view: PromptsView, reload: () => Promise<void>, fallback = 'communication') {
  const { t, call, notify } = usePanel()
  const saved = withOverrides(view.current.config)
  const draft = useDraft<PromptConfig, PromptNote>({ key: `dsh-superagent/prompts/${view.masterId}`, saved, revision: view.revision,
    reload,
    save: async (config, baseRevision) => {
      const result = await call('PUT prompts', { body: { config, baseRevision } })
      notify(t(result.context_delivery === 'pending' ? 'promptSavedPending' : 'saved'))
      return result
    } })
  const config = draft.value
  const [selection, select] = useState(draft.meta?.selection ?? fallback)
  // Fall back to the first section when the selected section (e.g., a skill removed by discard) is no longer in the draft.
  const exists = isPart(selection) ? view.parts.some(part => part.key === partKey(selection)) : sectionText(config, selection) !== undefined
  const selected = exists ? selection : fallback
  const changed = changedSections(config, saved)
  const edit = (next: PromptConfig, note: PromptNote = {}) => draft.edit(next, { from: note.from ?? draft.meta?.from,
    selection: note.selection ?? selected })
  const words: DraftWords = { merged: revision => t('promptConflict', { revision }),
    conflict: (revision, paths) => t('promptConflictParts', { revision, parts: paths.map(([name, item]) => sectionLabel(t, view,
      item === undefined ? name! : name === 'skills' ? `skill/${item}` : name === 'overrides' ? `part/${item}`
        : name === 'workers' ? `worker/${item}` : name!)).join(t('listSeparator')) }),
    editing: [t('promptsDraftVersion', { revision: draft.revision }), t('promptChanges', { count: changed.length }),
      originText(t, view, draft.meta?.from)].filter(Boolean).join(' · ') }
  /** The save bar of this draft; the Agent center keeps it in sight and asks before a save that reaches every worker. */
  const renderBar = ({ persistent, discardLabel, cancelable, onDiscarded, onSave }: { persistent?: boolean; discardLabel?: string
    cancelable?: boolean; onDiscarded?: (() => void) | undefined; onSave?: () => void } = {}) =>
    <SaveBar {...draft} words={words} persistent={persistent} discardLabel={discardLabel} cancelable={cancelable}
      onSave={onSave ?? (() => { void draft.submit() })}
      onDiscard={() => { draft.discard(); onDiscarded?.(); reload().catch(failure => notify(errorText(failure))) }} />
  return { draft, config, saved, changed, selected, select, edit, bar: renderBar(), renderBar }
}
export type PromptDraft = ReturnType<typeof usePromptDraft>

/** The section list and the editor of the selected one; `groups` and `parts` narrow the list. */
export function PromptSections({ config, view, changed, selected, onSelect, onEdit, groups, parts = () => true }: {
  config: PromptConfig; view: PromptsView; changed: string[]; selected: string; onSelect: (name: string) => void
  onEdit: (next: PromptConfig, note?: PromptNote) => void; groups: readonly SectionGroup[]; parts?: (key: string) => boolean
}) {
  const { t } = usePanel()
  const [name, setName] = useState('')
  const [invalid, setInvalid] = useState(false)
  const item = (section: string, children: ReactNode) => <button key={section} type="button" className="dt-nav-item"
    aria-current={section === selected ? 'true' : undefined} onClick={() => onSelect(section)}>{children}</button>
  const unsaved = (section: string) => changed.includes(section) && <span className="dt-changed-dot" aria-label={t('unsaved')} />
  const add = (event: FormEvent) => {
    event.preventDefault()
    if (!skillNameFree(name.trim(), config, view)) { setInvalid(true); return }
    const section = `skill/${name.trim()}`
    setName('')
    onEdit(withSection(config, section, ''), { selection: section }); onSelect(section)
  }
  const part = isPart(selected) ? view.parts.find(item => item.key === partKey(selected)) : undefined
  const shownParts = view.parts.filter(entry => parts(entry.key))
  return <div className="dt-prompt">
    <nav className="dt-prompt-nav" aria-label={t('promptSections')}>
      {groups.includes('team') && <><div className="dt-nav-group">{t('promptTeamGroup')}</div>
        {view.sections.map(section => item(section, <>
          <span>{sectionLabel(t, view, section)}{config[section] !== view.defaults[section] && <span
            className="dt-changed-tag">{t('promptChanged')}</span>}{unsaved(section)}</span><small>{t(`promptPartHint.${section}`)}</small>
        </>))}</>}
      {groups.includes('parts') && shownParts.length > 0 && <><div className="dt-nav-group">{t('promptBuiltInGroup')}</div>
        {shownParts.map(entry => item(`part/${entry.key}`, <span>{sectionLabel(t, view, `part/${entry.key}`)}
          {config.overrides?.[entry.key] && <span className="dt-changed-tag">{t('promptChanged')}</span>}
          {updated(config, entry) && <span className="dt-changed-tag dt-updated-tag">{t('promptDefaultUpdated')}</span>}
          {unsaved(`part/${entry.key}`)}</span>))}</>}
      {groups.includes('skills') && <><div className="dt-nav-group">{t('promptSkillsGroup')}</div>
        {Object.keys(config.skills).map(skill => item(`skill/${skill}`, <span>{sectionLabel(t, view, `skill/${skill}`)}{unsaved(
          `skill/${skill}`)}</span>))}
        <form className="dt-add-skill" onSubmit={add}>
          <Input value={name} placeholder={t('promptSkillName')} aria-label={t('promptAddSkill')} spellCheck={false}
            onChange={event => { setName(event.target.value); setInvalid(false) }} />
          {invalid && <p className="dt-error" role="alert">{t('promptSkillNameInvalid')}</p>}
          <Button variant="ghost" size="sm" type="submit" icon={<Icon name="plus" />}>{t('promptAddSkillAction')}</Button>
        </form></>}
    </nav>
    {part ? <BuiltInEditor config={config} view={view} part={part} onEdit={onEdit} />
      : <TeamEditor config={config} view={view} selected={selected} onSelect={onSelect} onEdit={onEdit} />}
  </div>
}
/** Whether an override was edited from a built-in text that has changed since. */
const updated = (config: PromptConfig, part: BuiltInPart): boolean => {
  const override = config.overrides?.[part.key]
  return !!override?.base && override.base !== part.base
}
function TeamEditor({ config, view, selected, onSelect, onEdit }: {
  config: PromptConfig; view: PromptsView; selected: string; onSelect: (name: string) => void; onEdit: (next: PromptConfig, note?: PromptNote) => void
}) {
  const { t } = usePanel()
  const text = sectionText(config, selected) ?? ''
  const fallback = sectionText(view.defaults, selected)
  return <div className="dt-prompt-main">
    <div className="dt-subhead"><h3 className="dt-section-title">{sectionLabel(t, view, selected)}</h3>
      <span className="dt-actions">{isSkill(selected)
        ? <Button variant="outline" size="sm" icon={<Icon name="trash" />} onClick={() => { onEdit(withoutSkill(config, selected),
          { selection: 'communication' }); onSelect('communication') }}>{t('remove')}</Button>
        : <Button variant="outline" size="sm" icon={<Icon name="refresh" />} disabled={fallback === text}
          onClick={() => onEdit(withSection(config, selected, fallback ?? ''), { from: { reset: selected } })}>
          {t('promptResetSection')}
        </Button>}
    </span></div>
    <Hint>{t(isSkill(selected) ? 'promptReadBy.skill' : 'promptReadBy.both')}</Hint>
    <TextArea className="dt-editor" aria-label={t('promptBody')} value={text}
      onChange={event => onEdit(withSection(config, selected, event.target.value))} />
  </div>
}
/**
 * A built-in part: its text, the team's override or the built-in one, with a reset; a template says which placeholders it
 * keeps; an override whose built-in text changed since shows the change and offers to keep the team's text or take the new one.
 */
export function BuiltInEditor({ config, view, part, onEdit }: {
  config: PromptConfig; view: PromptsView; part: BuiltInPart; onEdit: (next: PromptConfig, note?: PromptNote) => void
}) {
  const { t } = usePanel()
  const name = `part/${part.key}`
  const reset = () => onEdit(withOverride(config, part, undefined), { from: { reset: name } })
  // The built-in text the override was edited from, when this installation kept that one.
  const base = config.overrides?.[part.key]?.base
  const previous = view.defaultChanged.find(item => item.part === part.key && item.base === base)?.previous
  const readBy = part.key.startsWith('memory/') ? 'promptReadBy.memory' : part.key.startsWith('skill/') ? 'promptReadBy.skill'
    : part.roles.length > 1 ? 'promptReadBy.both' : part.roles[0] ? `promptReadBy.${part.roles[0]}` as const : 'promptReadBy.auditGate'
  return <div className="dt-prompt-main">
    <div className="dt-subhead"><h3 className="dt-section-title">{sectionLabel(t, view, name)}</h3>
      <span className="dt-actions"><Button variant="outline" size="sm" icon={<Icon name="refresh" />} disabled={!config.overrides?.[part.key]}
        onClick={reset}>{t('promptResetSection')}</Button></span></div>
    <Hint>{t(readBy)}</Hint>
    {part.placeholders && <Hint>{t('promptTemplateHint', { placeholders: part.placeholders.join(t('listSeparator')) })}</Hint>}
    {updated(config, part) && <section className="dt-default-updated" aria-label={t('promptDefaultUpdated')}>
      <b>{t('promptDefaultUpdated')}</b>
      <Hint>{t('promptDefaultUpdatedHint')}</Hint>
      {previous !== undefined ? <><Hint>{t('promptDefaultUpdatedKnown')}</Hint><Diff lines={lineDiff(previous, part.text)} /></>
        : <><Hint>{t('promptDefaultUpdatedUnknown')}</Hint><Diff lines={lineDiff(partText(config, part), part.text)} /></>}
      <span className="dt-actions">
        <Button variant="outline" size="sm" onClick={() => onEdit(withOverride(config, part, partText(config, part), true))}>
          {t('promptKeepMine')}</Button>
        <Button variant="outline" size="sm" onClick={reset}>{t('promptTakeDefault')}</Button>
      </span>
    </section>}
    <TextArea className="dt-editor" aria-label={t('promptBody')} value={partText(config, part)}
      onChange={event => onEdit(withOverride(config, part, event.target.value))} />
  </div>
}
function Diff({ lines }: { lines: DiffLine[] }) {
  const { t } = usePanel()
  return <pre className="dt-pre">{lines.map((line, index) => <Fragment key={index}>{line.kind === 'fold'
    ? <><span className="dt-diff-fold">{t('promptSameLines', { count: line.count })}</span>{'\n'}</>
    : line.kind === 'ins' ? <ins>{`${line.text}\n`}</ins> : line.kind === 'del' ? <del>{`${line.text}\n`}</del>
    : `${line.text}\n`}</Fragment>)}</pre>
}

export function PromptHistory({ view, from, onLoad }: {
  view: PromptsView; from: Origin | undefined; onLoad: (config: PromptConfig, from: Origin) => void
}) {
  const { t, call } = usePanel()
  const [older, setOlder] = useState<Pick<PromptsView, 'revisions' | 'next_offset'>>()
  const next = older ? older.next_offset : view.next_offset
  const more = useAction(async (offset: number) => {
    const page = await call('GET prompts', { query: { offset } })
    setOlder({ revisions: [...older?.revisions ?? [], ...page.revisions], next_offset: page.next_offset })
  })
  const load = useAction(async (revision: number) => {
    onLoad((await call('GET prompts', { query: { revision } })).current.config, { revision })
  })
  return <div className="dt-form">
    <Hint>{t('promptHistoryHint')}</Hint>
    <ul className="dt-list">{[...view.revisions, ...older?.revisions ?? []].map(version => <li key={version.revision} className="dt-row">
      <div className="dt-row-main">
        <div className="dt-row-title">{t('promptHistoryItem', { revision: version.revision, time: version.savedAt
          ? when(version.savedAt, t('lang')) : t('promptHistoryInitial'), source: valueLabel(t, 'historySource', version.source) })}</div>
        <div className="dt-row-meta">{version.changed.length ? t('promptHistoryChanged', { parts: version.changed.map(name =>
          sectionLabel(t, view, name)).join(t('listSeparator')) }) : t('promptHistoryNone')}</div>
      </div>
      <div className="dt-row-actions"><Button variant="outline" size="sm" icon={<Icon name="history" />}
        disabled={load.busy || (typeof from === 'object' && 'revision' in from && from.revision === version.revision)}
        onClick={() => { void load.run(version.revision) }}>{t('promptRestore')}</Button></div>
    </li>)}</ul>
    <div className="dt-actions">
      {next !== null && <Button variant="outline" size="sm" icon={<Icon name="chevron-down" />} disabled={more.busy}
        onClick={() => { void more.run(next) }}>{t('promptOlder')}</Button>}
      <Button variant="outline" size="sm" icon={<Icon name="refresh" />}
        onClick={() => onLoad(view.defaults, 'defaults')}>{t('promptDefaults')}</Button>
    </div>
    <div className="dt-field"><span>{t('promptSessions')}</span>
      {view.sessions.length ? <ul className="dt-changes dt-mono">{view.sessions.map(item => <li
        key={item.sessionId}>{t('promptSessionItem', { session: item.sessionId, revision: item.revision })}</li>)}</ul>
        : <Hint>{t('promptNoSessions')}</Hint>}
    </div>
  </div>
}

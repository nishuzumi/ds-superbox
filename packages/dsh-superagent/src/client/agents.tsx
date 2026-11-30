/**
 * Top-level Agents page: left roster (the team agreements shared by all, then the static identities `orchestrator`, derived
 * `worker:<repo>` and built-in/custom `role:<roleId>`) + right detail. An identity's detail has three tabs: its auto-evolved
 * experience memory, its instructions (the versioned Prompts parts it reads, a repository worker's supplementary instructions, or
 * a role's persona) with its built-in protocol templates folded at the bottom, and the full prompt it receives. The prompt
 * instructions are the same versioned configuration Settings › Prompts edits, through the same draft.
 */
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { AgentIdentityView, AgentMemoryEntryView, AgentMemoryJournalView, AgentMemoryObservationView } from '../app/api.ts'
import { usePoll, type PromptsView } from './api.ts'
import { Button, DisclosureRow, Icon, Input, Modal, Switch, Tag, TextArea, type TagTone } from './controls.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { partText, sectionLabel, withOverrides, withWorker, type BuiltInPart } from './prompt-config.ts'
import { SaveBar } from './draft.tsx'
import { BuiltInEditor, PromptHistory, PromptSections, usePromptDraft, usePromptsView, type PromptDraft } from './prompts.tsx'
import { useAction, usePanel } from './provider.tsx'
import { errorText } from './text.ts'
import { ConfirmButton, Hint, LoadState, When } from './widgets.tsx'

const ROLE_ID_RE = /^[a-z][a-z0-9-]{0,31}$/
const RESERVED_IDS = new Set(['orchestrator', 'default', 'worker', 'lead'])
/** The roster entry of the team agreements and shared skills, which every identity reads. */
export const TEAM_ID = 'team'
/** Built-in protocol templates related to each identity, folded at the bottom of its instructions. */
const TEMPLATES = {
  team: ['runtime/shared', 'runtime/subscriptions', 'runtime/replies', 'memory/distill', 'memory/reflect/repo', 'memory/reflect/global'],
  orchestrator: ['runtime/dispatch', 'runtime/admission', 'runtime/handoff/orchestrator'],
  worker: ['runtime/work', 'runtime/handoff/worker', 'runtime/audit-gate'],
} as const

function CreateAgentModal({ open, repos, fixedRepo, onClose, onCreated }: {
  open: boolean
  /** The known repositories a role can be scoped to; none means a global role. */
  repos: readonly string[]
  /** The repository the role is locked to, when opened from a repository worker's team. */
  fixedRepo?: string | undefined
  onClose: () => void
  onCreated: (agentId: string) => Promise<void>
}) {
  const { t, call } = usePanel()
  const [roleId, setRoleId] = useState('')
  const [name, setName] = useState('')
  const [duty, setDuty] = useState('')
  const [write, setWrite] = useState(true)
  const [persona, setPersona] = useState('')
  const [repo, setRepo] = useState('')
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState<string>()

  useEffect(() => {
    if (!open) return
    setRoleId('')
    setName('')
    setDuty('')
    setWrite(true)
    setPersona('')
    setRepo('')
    setSubmitError(undefined)
    const frame = requestAnimationFrame(() => {
      document.querySelector<HTMLInputElement>('.dt-agent-create-modal input')?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [open])

  const cleanId = roleId.trim()
  const selectedRepo = fixedRepo ?? (repos.includes(repo) ? repo : '')
  const idValid = ROLE_ID_RE.test(cleanId) && !RESERVED_IDS.has(cleanId)
  const canSubmit = idValid && Boolean(name.trim()) && Boolean(duty.trim()) && Boolean(persona.trim()) && !busy

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!canSubmit) return
    setBusy(true)
    setSubmitError(undefined)
    try {
      const res = await call('POST agents', {
        body: {
          id: cleanId,
          name: name.trim(),
          duty: duty.trim(),
          write,
          persona: persona.trim(),
          ...(selectedRepo ? { repo: selectedRepo } : {}),
        },
      })
      setRoleId('')
      setName('')
      setDuty('')
      setWrite(true)
      setPersona('')
      setRepo('')
      await onCreated(res.agent.id)
      onClose()
    } catch (err) {
      setSubmitError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return <Modal open={open} title={fixedRepo ? t('agentsCreateRepoModalTitle', { repo: fixedRepo }) : t('agentsCreateModalTitle')}
    description={t('agentsCreateModalDesc')}
    closeLabel={t('close')} className="dt-agent-create-modal" onClose={() => { if (!busy) onClose() }}
    footer={<>
      <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>{t('cancel')}</Button>
      <Button variant="primary" size="sm" disabled={!canSubmit} onClick={() => { void submit() }}>{t('agentsCreateSubmit')}</Button>
    </>}>
    <form className="dt-local-modal-stack" onSubmit={event => { void submit(event) }}>
      <label className="dt-field">
        <span className="dt-field-head">{t('agentsCreateIdLabel')}</span>
        <Input className="dt-mono" value={roleId} maxLength={32} spellCheck={false}
          pattern={'[a-z][a-z0-9\\-]{0,31}'} placeholder={t('agentsCreateIdPlaceholder')}
          onChange={event => setRoleId(event.target.value.toLowerCase())} />
      </label>
      <label className="dt-field">
        <span className="dt-field-head">{t('agentsNameField')}</span>
        <Input value={name} maxLength={40} placeholder={t('agentsCreateNamePlaceholder')}
          onChange={event => setName(event.target.value)} />
      </label>
      <label className="dt-field">
        <span className="dt-field-head">{t('agentsDutyField')}</span>
        <Input value={duty} maxLength={200} placeholder={t('agentsCreateDutyPlaceholder')}
          onChange={event => setDuty(event.target.value)} />
      </label>
      <label className="dt-field">
        <span className="dt-field-head">{t('agentsPermField')}</span>
        <select className="dt-select" value={write ? 'write' : 'audit'}
          onChange={event => setWrite(event.target.value === 'write')}>
          <option value="write">{t('agentsPermWriteOption')}</option>
          <option value="audit">{t('agentsPermAuditOption')}</option>
        </select>
      </label>
      <label className="dt-field">
        <span className="dt-field-head">{t('agentsCreateRepoLabel')}</span>
        <select className="dt-select" value={selectedRepo} data-agent-create-repo disabled={Boolean(fixedRepo)}
          onChange={event => setRepo(event.target.value)}>
          {!fixedRepo && <option value="">{t('agentsCreateRepoAll')}</option>}
          {(fixedRepo ? [fixedRepo] : repos).map(item => <option key={item} value={item}>{t('agentsCreateRepoOption', { repo: item })}</option>)}
        </select>
        <small className="dt-hint">{t('agentsCreateRepoHint')}</small>
      </label>
      <label className="dt-field">
        <span className="dt-field-head">{t('agentsPersonaField')}</span>
        <TextArea rows={5} maxLength={8000} value={persona} spellCheck={undefined}
          placeholder={t('agentsCreatePersonaPlaceholder')}
          onChange={event => setPersona(event.target.value)} />
      </label>
      {submitError && <p className="dt-error" role="alert">{submitError}</p>}
    </form>
  </Modal>
}

function RosterItem({ item, selected, onSelect }: {
  item: AgentIdentityView
  selected: boolean
  onSelect: () => void
}) {
  const { t } = usePanel()
  const shortId = item.kind === 'role' ? item.roleId ?? item.id : item.kind === 'worker' ? (item.repo ?? item.id) : 'orchestrator'
  const roleRepo = item.kind === 'role' ? item.repo : undefined
  return <button type="button" className="dt-agent-item" aria-current={selected ? 'true' : undefined}
    data-agent-id={item.id} onClick={onSelect}>
    <div className="dt-agent-item-top">
      <span className="dt-agent-item-title">{item.name}</span>
      <span className="dt-agent-item-count">{t('agentsMemoryCount', { count: item.memoryCount })}</span>
    </div>
    <div className="dt-agent-item-meta">
      <span className="dt-mono">{shortId}</span>
      {item.kind === 'role' && <>
        <span>·</span>
        <span>{t(item.write ? 'agentsPermWriteShort' : 'agentsPermAuditShort')}</span>
        <span>·</span>
        <span>{t(item.builtin ? (item.overridden ? 'agentsOverriddenTag' : 'agentsBuiltinTag') : 'agentsCustomTag')}</span>
        {roleRepo && <span className="dt-agent-item-repo dt-mono" data-role-repo={roleRepo} title={roleRepo}>{roleRepo.split('/').pop()}</span>}
      </>}
    </div>
  </button>
}

/**
 * The identity's name, permission and responsibility, as tall as its content: the responsibility keeps two lines whatever its
 * length, so the card, and the tabs under it, stay the same height across identities.
 */
function IdentityHeaderCard({ agent }: { agent: AgentIdentityView }) {
  const { t } = usePanel()
  const isRole = agent.kind === 'role'
  return <section className="dt-card dt-agent-head-card">
    <div className="dt-agent-card-titles">
      <div className="dt-agent-name-row">
        <h2 className="dt-block-title">{agent.name}</h2>
        <Tag tone="neutral"><span className="dt-mono">{agent.roleId ?? agent.id}</span></Tag>
        {agent.kind === 'orchestrator'
          ? <Tag tone="quiet">{t('agentsPermCoord')}</Tag>
          : <Tag tone={agent.write ? 'info' : 'warning'}>{t(agent.write ? 'agentsPermWrite' : 'agentsPermAudit')}</Tag>}
        <Tag tone="outline">{t('agentsStaticBadge')}</Tag>
        {isRole && <Tag tone={agent.builtin ? 'quiet' : 'success'}>
          {t(agent.builtin ? (agent.overridden ? 'agentsOverriddenTag' : 'agentsBuiltinTag') : 'agentsCustomTag')}
        </Tag>}
        {isRole && agent.repo && <Tag tone="outline"><span data-role-scope={agent.repo}>{t('agentsRepoRoleTag', { repo: agent.repo })}</span></Tag>}
      </div>
      <p className="dt-agent-duty" title={agent.duty}>
        <span className="dt-agent-duty-label">{t('agentsDutyLabel')}{t('labelSeparator')}</span>
        {agent.duty}
      </p>
    </div>
  </section>
}

/** A role's instructions: its name, responsibility, permission and persona, saved to the Agent registry. */
function RoleInstructions({ agent, onChanged, onDeleted }: {
  agent: AgentIdentityView
  onChanged: () => Promise<void>
  onDeleted: () => Promise<void>
}) {
  const { t, call, notify } = usePanel()
  const [name, setName] = useState(agent.name)
  const [duty, setDuty] = useState(agent.duty)
  const [write, setWrite] = useState(agent.write)
  const [persona, setPersona] = useState(agent.persona)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string>()

  useEffect(() => {
    setName(agent.name)
    setDuty(agent.duty)
    setWrite(agent.write)
    setPersona(agent.persona)
    setErr(undefined)
  }, [agent.id, agent.name, agent.duty, agent.write, agent.persona])

  const dirty = name.trim() !== agent.name || duty.trim() !== agent.duty || (!agent.builtin && write !== agent.write)
    || persona.trim() !== agent.persona
  const cancel = () => {
    setName(agent.name)
    setDuty(agent.duty)
    setWrite(agent.write)
    setPersona(agent.persona)
    setErr(undefined)
  }
  const run = async (action: () => Promise<unknown>, done: DshSuperagentKey, after: () => Promise<void>) => {
    setBusy(true)
    setErr(undefined)
    try {
      await action()
      notify(t(done))
      await after()
    } catch (failure) {
      setErr(errorText(failure))
    } finally {
      setBusy(false)
    }
  }
  const saveRole = () => run(() => call('PUT agents/:id', { id: agent.id, body: { name: name.trim(), duty: duty.trim(),
    ...(!agent.builtin ? { write } : {}), persona: persona.trim() } }), 'agentsRoleSaved', onChanged)

  return <section className="dt-card dt-agent-persona-box">
    <div className="dt-agent-form-grid">
      <label className="dt-field">
        <span className="dt-field-head">{t('agentsNameField')}</span>
        <Input value={name} maxLength={40} disabled={busy} blurOnEscape onChange={e => setName(e.target.value)} />
      </label>
      <label className="dt-field">
        <span className="dt-field-head">{t('agentsDutyField')}</span>
        <Input value={duty} maxLength={200} disabled={busy} blurOnEscape onChange={e => setDuty(e.target.value)} />
      </label>
    </div>
    {!agent.builtin && <label className="dt-field">
      <span className="dt-field-head">{t('agentsPermField')}</span>
      <select className="dt-select" value={write ? 'write' : 'audit'} disabled={busy}
        onChange={e => setWrite(e.target.value === 'write')}>
        <option value="write">{t('agentsPermWriteOption')}</option>
        <option value="audit">{t('agentsPermAuditOption')}</option>
      </select>
    </label>}
    <label className="dt-field">
      <span className="dt-field-head">{t('agentsPersonaField')}</span>
      <TextArea rows={6} maxLength={8000} disabled={busy} value={persona} spellCheck={undefined}
        onChange={e => setPersona(e.target.value)} />
    </label>
    {(agent.builtin && agent.overridden || !agent.builtin) && <div className="dt-agent-persona-actions">
      {agent.builtin && agent.overridden && <ConfirmButton variant="outline" icon="refresh"
        label={t('agentsResetRoleBtn')} title={t('agentsResetRoleBtn')}
        message={t('agentsResetRoleConfirm', { name: agent.name })}
        onConfirm={() => run(() => call('PUT agents/:id', { id: agent.id, body: { reset: true } }), 'agentsRoleSaved', onChanged)} />}
      {!agent.builtin && <ConfirmButton variant="outline" icon="trash"
        label={t('agentsDeleteRoleBtn')} title={t('agentsDeleteRoleBtn')}
        message={agent.repo ? t('agentsDeleteRepoRoleConfirm', { name: agent.name, id: agent.roleId ?? agent.id, repo: agent.repo })
          : t('agentsDeleteRoleConfirm', { name: agent.name, id: agent.roleId ?? agent.id })}
        onConfirm={() => run(() => call('DELETE agents/:id', { id: agent.id }), 'agentsRoleDeleted', onDeleted)} />}
    </div>}
    {/* The same save bar as the prompt instructions: always there, Save and Cancel enabled once something changed. */}
    <SaveBar state={{ phase: dirty ? 'editing' : 'clean' }} dirty={dirty} busy={busy} persistent error={err}
      status={t(dirty ? 'agentsUnsavedChanges' : 'saved')} discardLabel={t('cancel')}
      onDiscard={cancel} onSave={() => { if (name.trim() && duty.trim() && persona.trim()) void saveRole()
        else setErr(t('agentsRoleIncomplete')) }} />
  </section>
}

/** The Prompts view, read on mount, and the shared prompt draft over it. */
function WithPrompts({ children }: { children: (view: PromptsView, prompts: PromptDraft) => ReactNode }) {
  const { view, error, reload } = usePromptsView()
  return view ? <PromptsDraft view={view} reload={reload}>{children}</PromptsDraft> : <LoadState loading error={error} />
}
function PromptsDraft({ view, reload, children }: { view: PromptsView; reload: () => Promise<void>
  children: (view: PromptsView, prompts: PromptDraft) => ReactNode }) {
  const prompts = usePromptDraft(view, reload)
  return <>{children(view, prompts)}</>
}

/**
 * The built-in protocol templates related to an identity, folded by default at the bottom of its instructions; each opens its editor,
 * which overrides the built-in text in the same versioned configuration.
 */
function AdvancedTemplates({ keys, view, prompts, shared, initialOpen }: {
  keys: readonly string[]; view?: PromptsView; prompts?: PromptDraft; shared?: boolean
  /** Opens unfolded, for a shortcut that leads straight to these templates. */
  initialOpen?: boolean
}) {
  const { t } = usePanel()
  const [open, setOpen] = useState(initialOpen === true)
  const [part, setPart] = useState<string>()
  const parts = view ? keys.flatMap(key => view.parts.filter(item => item.key === key)) : []
  return <div className="dt-agent-advanced" data-agent-advanced={shared ? 'shared' : 'identity'}>
    {/* The label stays the same open or closed, and the arrow keeps one width, so the toggle does not change size. */}
    <button type="button" className="dt-local-history-toggle" aria-expanded={open} onClick={() => setOpen(prev => !prev)}>
      <span className="dt-agent-advanced-arrow" aria-hidden="true">{open ? '▾' : '▸'}</span>{t('agentsAdvancedTitle', { count: parts.length })}
    </button>
    {open && <div className="dt-agent-advanced-box">
      <Hint>{t(!parts.length ? 'agentsAdvancedNone' : shared ? 'agentsAdvancedSharedHint' : 'agentsAdvancedHint')}</Hint>
      {view && prompts && parts.map(entry => <DisclosureRow key={entry.key} icon={<Icon name="settings" />}
        title={<>{sectionLabel(t, view, `part/${entry.key}`)} <span className="dt-mono dt-agent-part-key">{entry.key}</span>
          {prompts.config.overrides?.[entry.key] && <span className="dt-changed-tag">{t('promptChanged')}</span>}</>}
        open={part === entry.key} onToggle={() => setPart(prev => prev === entry.key ? undefined : entry.key)}>
        <div className="dt-disclosure-body">
          <BuiltInEditor config={prompts.config} view={view} part={entry} onEdit={prompts.edit} />
        </div>
      </DisclosureRow>)}
    </div>}
  </div>
}

/**
 * Saves the shared prompt draft from the Agent center: Save and Cancel always there, and a save that changes the shared worker
 * instructions asks first, as it applies to every repository worker.
 */
function AgentSaveBar({ prompts, workers, onCancel }: { prompts: PromptDraft; workers: number
  /** An open edit to leave on Cancel: Cancel then works with nothing changed too, and leaves the edit after discarding. */
  onCancel?: (() => void) | undefined }) {
  const { t } = usePanel()
  const [asking, setAsking] = useState(false)
  const shared = prompts.changed.includes('part/runtime/worker')
  return <>
    {prompts.renderBar({ persistent: true, discardLabel: t('cancel'), cancelable: !!onCancel, onDiscarded: onCancel,
      onSave: () => { if (shared) setAsking(true); else void prompts.draft.submit() } })}
    <Modal open={asking} title={t('agentsWorkerConfirmTitle')} description={t('agentsWorkerConfirmText', { count: workers })}
      closeLabel={t('close')} className="dt-agent-confirm-modal" onClose={() => setAsking(false)}
      footer={<>
        <Button variant="ghost" size="sm" onClick={() => setAsking(false)}>{t('cancel')}</Button>
        <Button variant="primary" size="sm" data-agent-confirm-save="" onClick={() => {
          setAsking(false)
          void prompts.draft.submit()
        }}>{t('agentsWorkerConfirmOk')}</Button>
      </>} />
  </>
}

type InheritMode = 'folded' | 'view' | 'edit'
/**
 * The shared worker instructions a repository worker inherits: folded and read-only until "Edit", which says the change applies
 * to every repository worker. Escape leaves an edit that changed nothing, as Cancel in the save bar does.
 */
function InheritedWorker({ view, prompts, part, workers, mode, setMode }: { view: PromptsView; prompts: PromptDraft
  part: BuiltInPart; workers: number; mode: InheritMode; setMode: (update: (prev: InheritMode) => InheritMode) => void }) {
  const { t } = usePanel()
  const unsaved = prompts.changed.includes('part/runtime/worker')
  return <div className="dt-agent-inherit" data-agent-inherit={mode}
    onKeyDown={event => { if (event.key === 'Escape' && mode === 'edit' && !unsaved) setMode(() => 'folded') }}>
    <div className="dt-agent-inherit-head">
      <Tag tone="quiet">{t('agentsSupplementInherit')}</Tag>
      {prompts.config.overrides?.[part.key] && <span className="dt-changed-tag">{t('promptChanged')}</span>}
      {unsaved && <span className="dt-changed-dot" aria-label={t('unsaved')} />}
      <span className="dt-actions dt-agent-inherit-actions">
        <Button variant="ghost" size="sm" aria-expanded={mode !== 'folded'} disabled={mode === 'edit'}
          onClick={() => setMode(prev => prev === 'view' ? 'folded' : 'view')}>
          {t(mode === 'folded' ? 'agentsInheritView' : 'agentsInheritHide')}
        </Button>
        <Button variant="outline" size="sm" data-agent-inherit-edit="" aria-pressed={mode === 'edit'}
          onClick={() => setMode(prev => prev === 'edit' ? 'view' : 'edit')}>
          {t(mode === 'edit' ? 'agentsInheritDone' : 'agentsInheritEdit')}
        </Button>
      </span>
    </div>
    <Hint>{t('agentsInheritHint', { count: workers })}</Hint>
    <Hint>{t('agentsSameConfigHint')}</Hint>
    {mode === 'view' && <pre className="dt-pre dt-pre-text dt-agent-inherit-pre">{partText(prompts.config, part)}</pre>}
    {mode === 'edit' && <>
      <p className="dt-agent-inherit-warn" role="note">{t('agentsInheritWarn', { count: workers })}</p>
      <BuiltInEditor config={prompts.config} view={view} part={part} onEdit={prompts.edit} />
    </>}
  </div>
}

/**
 * The orchestrator's or a repository worker's instructions. The orchestrator edits its role part of the versioned Prompts; a
 * repository worker shows the shared worker part it inherits folded on top, and edits its own supplementary instructions under
 * it. Their built-in templates are folded at the bottom, and the save bar closes the card.
 */
function PromptInstructions({ agent, view, prompts, workers }: { agent: AgentIdentityView; view: PromptsView; prompts: PromptDraft
  workers: number }) {
  const { t } = usePanel()
  const worker = agent.kind === 'worker'
  const repo = agent.repo ?? 'default'
  const main = view.parts.find(item => item.key === (worker ? 'runtime/worker' : 'runtime/orchestrator'))
  const supplement = prompts.config.workers?.[repo] ?? ''
  const [inherit, setInherit] = useState<InheritMode>(prompts.changed.includes('part/runtime/worker') ? 'edit' : 'folded')
  return <section className="dt-card dt-agent-instructions" data-agent-instructions={agent.id}>
    {worker ? <>
      {main && <InheritedWorker view={view} prompts={prompts} part={main} workers={workers} mode={inherit} setMode={setInherit} />}
      <div className="dt-agent-supplement" data-agent-supplement={repo}>
        <div className="dt-subhead">
          <h3 className="dt-section-title">{t('agentsSupplementTitle')}</h3>
          <span className="dt-actions"><Button variant="outline" size="sm" icon={<Icon name="trash" />} disabled={!supplement}
            onClick={() => prompts.edit(withWorker(prompts.config, repo, ''))}>{t('agentsSupplementClear')}</Button></span>
        </div>
        <Hint>{t('agentsSupplementHint', { repo })}</Hint>
        <TextArea rows={6} className="dt-agent-supplement-editor" aria-label={t('agentsSupplementTitle')} value={supplement}
          placeholder={t('agentsSupplementPlaceholder')}
          onChange={event => prompts.edit(withWorker(prompts.config, repo, event.target.value))} />
      </div>
    </> : <>
      <div className="dt-agent-mem-head">
        <h3 className="dt-section-title">{t('agentsMainInstruction')}</h3>
        <Hint>{t('agentsMainHintOrchestrator')}</Hint>
        <Hint>{t('agentsSameConfigHint')}</Hint>
      </div>
      {main && <BuiltInEditor config={prompts.config} view={view} part={main} onEdit={prompts.edit} />}
    </>}
    <AdvancedTemplates keys={worker ? TEMPLATES.worker : TEMPLATES.orchestrator} view={view} prompts={prompts} />
    <AgentSaveBar prompts={prompts} workers={workers} onCancel={worker && inherit === 'edit' ? () => setInherit('folded') : undefined} />
  </section>
}

type PartGroup = 'agentsPartCharter' | 'agentsPartIdentity' | 'agentsPartTemplate' | 'agentsPartGenerated' | 'agentsPartMemory'
const CHARTER = new Set<string>(['runtime/shared', 'runtime/subscriptions', 'runtime/replies'])
const groupOf = (part: { name: string; kind: string; key?: string }): PartGroup => part.kind === 'generated' ? 'agentsPartGenerated'
  : part.kind === 'team' ? (part.name.startsWith('worker/') ? 'agentsPartIdentity' : 'agentsPartCharter')
  : CHARTER.has(part.key ?? '') ? 'agentsPartCharter'
  : part.key === 'runtime/orchestrator' || part.key === 'runtime/worker' ? 'agentsPartIdentity' : 'agentsPartTemplate'
const FROZEN = 'agent/experience'

/**
 * Keeps a clicked control where it was on screen when what it opens or folds changes the page's height: the browser's own scroll
 * adjustment may otherwise move it away (measured: expanding the whole effective prompt scrolled its toolbar 232px up).
 */
function useKeepInPlace(change: unknown) {
  const kept = useRef<{ element: HTMLElement; top: number }>()
  useLayoutEffect(() => {
    const keep = kept.current
    kept.current = undefined
    if (!keep?.element.isConnected) return
    const delta = keep.element.getBoundingClientRect().top - keep.top
    if (!delta) return
    let scroller = keep.element.parentElement
    while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /(auto|scroll)/.test(getComputedStyle(scroller).overflowY))) {
      scroller = scroller.parentElement
    }
    if (scroller) scroller.scrollTop += delta
  }, [change])
  return (element: HTMLElement) => { kept.current = { element, top: element.getBoundingClientRect().top } }
}

/**
 * The full prompt an identity receives, in the order it is injected, each part tagged by what it is, and its frozen experience
 * last. The parts are folded to their titles, with a jump to each kind and one toggle for all, so the page stays short.
 */
function IdentityPreview({ agent, view, prompts }: { agent: AgentIdentityView; view: PromptsView; prompts: PromptDraft }) {
  const { t, call } = usePanel()
  const config = prompts.config
  const [preview, setPreview] = useState<{ parts: { name: string; kind: string; key?: string; text: string }[] }>()
  const [frozen, setFrozen] = useState<string>()
  const [error, setError] = useState<Error>()
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  // Once a kind is jumped to, a screen of room after the last part lets any part scroll up to the bar; it stays, so leaving it
  // never pulls the page back.
  const [room, setRoom] = useState(false)
  const keep = useKeepInPlace(open)
  const repo = agent.repo ?? 'default'
  useEffect(() => {
    let active = true
    call('POST prompts/preview', { body: withOverrides(config, view.parts) }).then(value => {
      if (!active) return
      setPreview({ parts: agent.kind === 'orchestrator' ? value.parts.orchestrator : value.repositories[repo] ?? value.parts.worker })
      setError(undefined)
    }, (failure: Error) => { if (active) setError(failure) })
    return () => { active = false }
  }, [call, config, agent.kind, repo, view.parts])
  useEffect(() => {
    let active = true
    call('GET agents/:id/memory', { id: agent.id, query: {} }).then(value => { if (active) setFrozen(value.frozen ?? '') },
      () => { if (active) setFrozen('') })
    return () => { active = false }
  }, [call, agent.id])
  if (!preview || error) return <LoadState loading error={error} />
  const memory = frozen === undefined ? t('loading') : frozen || t('agentsPreviewFrozenEmpty')
  const rows = [...preview.parts.map(part => ({ name: part.name, group: groupOf(part), text: part.text,
    label: sectionLabel(t, view, part.key && part.kind !== 'team' ? `part/${part.key}` : part.name) })),
    { name: FROZEN, group: 'agentsPartMemory' as const, text: memory, label: t('agentsPartMemory') }]
  const groups = [...new Set(rows.map(row => row.group))]
  const allOpen = rows.every(row => open.has(row.name))
  const toggle = (name: string) => setOpen(prev => {
    const next = new Set(prev)
    if (!next.delete(name)) next.add(name)
    return next
  })
  const jump = (group: PartGroup) => {
    const names = rows.filter(row => row.group === group).map(row => row.name)
    setOpen(prev => new Set([...prev, ...names]))
    setRoom(true)
    requestAnimationFrame(() => [...document.querySelectorAll<HTMLElement>('[data-preview-part]')]
      .find(element => element.dataset.previewPart === names[0])?.scrollIntoView({ block: 'start' }))
  }
  return <section className="dt-card dt-agent-preview" data-agent-preview={agent.id}>
    <Hint>{t('agentsPreviewHint')}</Hint>
    <div className="dt-agent-preview-bar" role="toolbar" aria-label={t('agentsPreviewJump')}>
      <span className="dt-agent-preview-chips">{groups.map(group => <Button key={group} variant="outline" size="sm"
        data-preview-jump={group} onClick={() => jump(group)}>
        {t(group === 'agentsPartMemory' ? 'agentsPartMemoryShort' : group)} · {rows.filter(row => row.group === group).length}
      </Button>)}</span>
      <Button variant="ghost" size="sm" className="dt-agent-preview-all" aria-pressed={allOpen}
        onClick={event => {
          keep(event.currentTarget)
          setOpen(allOpen ? new Set() : new Set(rows.map(row => row.name)))
        }}>
        {t(allOpen ? 'agentsPreviewCollapseAll' : 'agentsPreviewExpandAll')}
      </Button>
    </div>
    {rows.map(row => {
      const shown = open.has(row.name)
      return <section key={row.name} className="dt-preview-part dt-agent-preview-part" data-preview-part={row.name}
        data-open={shown || undefined} {...row.name === FROZEN ? { 'data-agent-frozen': '' } : {}}>
        <button type="button" className="dt-preview-head dt-agent-preview-toggle" aria-expanded={shown} onClick={event => {
          keep(event.currentTarget)
          toggle(row.name)
        }}>
          <span className="dt-agent-advanced-arrow" aria-hidden="true">{shown ? '▾' : '▸'}</span>
          <b>{row.label}</b>
          <Tag tone="quiet">{t(row.group)}</Tag>
          <span className="dt-agent-preview-size">{t('agentsPreviewChars', { chars: row.text.length })}</span>
        </button>
        {shown && <pre className="dt-pre dt-pre-text">{row.text}</pre>}
      </section>
    })}
    {room && <div className="dt-agent-preview-room" aria-hidden="true" />}
  </section>
}

type IdentityTab = 'memory' | 'team' | 'instructions' | 'preview'
const IDENTITY_TABS: readonly IdentityTab[] = ['memory', 'team', 'instructions', 'preview']
function IdentityDetail({ agent, tab, onTab, workers, roles, repoDisabledRoles, onSelectAgent, onAddRepoRole, onChanged, onDeleted,
  onOpenRules }: {
  agent: AgentIdentityView; tab: IdentityTab; onTab: (tab: IdentityTab) => void; workers: number
  roles: readonly AgentIdentityView[]; repoDisabledRoles: Record<string, string[]>
  onSelectAgent: (id: string) => void; onAddRepoRole: (repo: string) => void
  onChanged: () => Promise<void>; onDeleted: () => Promise<void>; onOpenRules: () => void
}) {
  const { t } = usePanel()
  // Only a repository worker has a team to manage.
  const repo = agent.kind === 'worker' && agent.repo && agent.repo !== 'default' ? agent.repo : undefined
  const tabs: [IdentityTab, DshSuperagentKey][] = [['memory', 'agentsTabMemory'], ...repo ? [['team', 'agentsTabTeam'] as [IdentityTab, DshSuperagentKey]] : [],
    ['instructions', 'agentsTabInstructions'], ['preview', 'agentsTabPreview']]
  const shown = tab === 'team' && !repo ? 'memory' : tab
  return <>
    <IdentityHeaderCard agent={agent} />
    <div className="dt-subtabs dt-agent-tabs" role="tablist" aria-label={t('agentsTabsLabel')}>{tabs.map(([value, label]) => <button
      key={value} type="button" role="tab" className="dt-subtab" data-agent-tab={value} aria-selected={shown === value}
      onClick={() => onTab(value)}>{t(label)}</button>)}</div>
    {shown === 'memory' && <AgentMemorySection agentId={agent.id} agentKind={agent.kind} repo={agent.kind === 'role' ? agent.repo : undefined}
      onRosterReload={onChanged} onOpenRules={onOpenRules} />}
    {shown === 'team' && repo && <WorkerTeamSection agentId={agent.id} repo={repo} roles={roles} repoDisabledRoles={repoDisabledRoles}
      onSelectAgent={onSelectAgent} onAdd={() => onAddRepoRole(repo)} onChanged={onChanged} />}
    {shown === 'instructions' && (agent.kind === 'role'
      ? <RoleInstructions agent={agent} onChanged={onChanged} onDeleted={onDeleted} />
      : <WithPrompts>{(view, prompts) => <PromptInstructions agent={agent} view={view} prompts={prompts} workers={workers} />}</WithPrompts>)}
    {shown === 'preview' && (agent.kind === 'role'
      ? <section className="dt-card dt-agent-preview"><Hint>{t('agentsPreviewRoleHint')}</Hint><pre className="dt-pre dt-pre-text">{agent.persona}</pre></section>
      : <WithPrompts>{(view, prompts) => <IdentityPreview agent={agent} view={view} prompts={prompts} />}</WithPrompts>)}
  </>
}

function TeamRoleRow({ role, tags, children }: { role: AgentIdentityView; tags?: ReactNode; children: ReactNode }) {
  const { t } = usePanel()
  return <li className="dt-agent-mem-item" data-team-role={role.id}>
    <div className="dt-agent-mem-body">
      <div className="dt-agent-name-row">
        <span className="dt-agent-item-title">{role.name}</span>
        <span className="dt-mono dt-hint">{role.roleId ?? role.id}</span>
        <Tag tone={role.write ? 'info' : 'warning'}>{t(role.write ? 'agentsPermWrite' : 'agentsPermAudit')}</Tag>
        {tags}
      </div>
      <p className="dt-agent-team-duty" title={role.duty}>{role.duty}</p>
    </div>
    <div className="dt-agent-mem-actions">{children}</div>
  </li>
}

/**
 * The Team members a repository worker may summon: its repository's own roles, each managed on its page, and the global roles,
 * each switched off or on for this repository unless a repository role with the same ID overrides it.
 */
function WorkerTeamSection({ agentId, repo, roles, repoDisabledRoles, onSelectAgent, onAdd, onChanged }: {
  agentId: string; repo: string; roles: readonly AgentIdentityView[]; repoDisabledRoles: Record<string, string[]>
  onSelectAgent: (id: string) => void; onAdd: () => void; onChanged: () => Promise<void>
}) {
  const { t, call } = usePanel()
  const lower = repo.toLowerCase()
  const toggle = useAction((roleId: string, enabled: boolean) => call('PUT agents/:id/team', { id: agentId, body: { roleId, enabled } }),
    { reload: onChanged })
  const disabled = new Set(Object.entries(repoDisabledRoles).find(([key]) => key.toLowerCase() === lower)?.[1] ?? [])
  const globals = roles.filter(role => !role.repo)
  const local = roles.filter(role => role.repo?.toLowerCase() === lower)
  const localById = new Map(local.map(role => [role.roleId, role]))
  const globalIds = new Set(globals.map(role => role.roleId))
  return <section className="dt-card dt-agent-team" data-worker-team={repo}>
    <div className="dt-agent-mem-top">
      <div className="dt-agent-mem-head">
        <h3 className="dt-block-title">{t('agentsTeamTitle')}</h3>
        <p className="dt-hint">{t('agentsTeamDesc')}</p>
      </div>
      <Button variant="outline" size="sm" icon={<Icon name="plus" size={14} />} onClick={onAdd}>{t('agentsTeamAddRepoRole')}</Button>
    </div>
    {local.length > 0 && <>
      <h4 className="dt-agents-group-title">{t('agentsTeamRepoGroup')}</h4>
      <ul className="dt-agent-mem-list">{local.map(role => <TeamRoleRow key={role.id} role={role}
        tags={globalIds.has(role.roleId) ? <Tag tone="warning">{t('agentsTeamOverridesGlobal')}</Tag>
          : <Tag tone="success">{t('agentsTeamRepoOnly')}</Tag>}>
        <Button variant="ghost" size="sm" onClick={() => onSelectAgent(role.id)}>{t('agentsTeamManage')}</Button>
      </TeamRoleRow>)}</ul>
    </>}
    <h4 className="dt-agents-group-title">{t('agentsTeamGlobalGroup')}</h4>
    <ul className="dt-agent-mem-list">{globals.map(role => {
      const roleId = role.roleId ?? role.id
      const override = localById.get(roleId)
      return <TeamRoleRow key={role.id} role={role}
        tags={override && <Tag tone="quiet">{t('agentsTeamOverridden')}</Tag>}>
        {override
          ? <Button variant="ghost" size="sm" onClick={() => onSelectAgent(override.id)}>{t('agentsTeamGoRepoVersion')}</Button>
          : <Switch checked={!disabled.has(roleId)} disabled={toggle.busy} label={t('agentsTeamToggle', { role: role.name, repo })}
            onChange={next => { void toggle.run(roleId, next) }} />}
        <Button variant="ghost" size="sm" onClick={() => onSelectAgent(role.id)}>{t('agentsTeamView')}</Button>
      </TeamRoleRow>
    })}</ul>
  </section>
}

type TeamTab = 'charter' | 'skills' | 'history'
const TEAM_TABS: readonly TeamTab[] = ['charter', 'skills', 'history']
/** The team agreements and shared skills every identity reads, with the prompt history and the shared templates folded at the bottom. */
function TeamCharter({ view, prompts, tab, onTab, workers, rulesOpen }: { view: PromptsView; prompts: PromptDraft; tab: TeamTab
  onTab: (tab: TeamTab) => void; workers: number
  /** Reached from an experience section's rules shortcut: the templates open unfolded. */
  rulesOpen: boolean }) {
  const { t } = usePanel()
  const tabs: [TeamTab, DshSuperagentKey][] = [['charter', 'agentsTeamTabCharter'], ['skills', 'agentsTeamTabSkills'],
    ['history', 'agentsTeamTabHistory']]
  const skill = prompts.selected.startsWith('skill/') || prompts.selected.startsWith('part/skill/')
  const charter = (view.sections as readonly string[]).includes(prompts.selected) ? prompts.selected : 'communication'
  const selected = tab === 'skills' ? (skill ? prompts.selected : 'part/skill/github') : charter
  const removed = view.defaultChanged.filter(item => item.removed).map(item => item.part)
  return <>
    <section className="dt-card dt-agent-head-card">
      <div className="dt-agent-card-titles">
        <div className="dt-agent-name-row"><h2 className="dt-block-title">{t('agentsTeamItem')}</h2>
          <Tag tone="outline">{t('agentsGroupShared')}</Tag></div>
        <p className="dt-agent-duty">{t('agentsTeamHint')}</p>
      </div>
    </section>
    <div className="dt-subtabs dt-agent-tabs" role="tablist" aria-label={t('agentsTeamItem')}>{tabs.map(([value, label]) => <button
      key={value} type="button" role="tab" className="dt-subtab" data-agent-tab={value} aria-selected={tab === value}
      onClick={() => onTab(value)}>{t(label)}</button>)}</div>
    <section className="dt-card dt-agent-instructions" data-agent-instructions={TEAM_ID}>
      {removed.length > 0 && <Hint>{t('promptRemovedParts', { parts: removed.join(t('listSeparator')) })}</Hint>}
      {tab === 'charter' && <PromptSections config={prompts.config} view={view} changed={prompts.changed} selected={selected}
        onSelect={prompts.select} onEdit={prompts.edit} groups={['team']} />}
      {tab === 'skills' && <PromptSections config={prompts.config} view={view} changed={prompts.changed} selected={selected}
        onSelect={prompts.select} onEdit={prompts.edit} groups={['parts', 'skills']} parts={key => key.startsWith('skill/')} />}
      {tab === 'history' && <PromptHistory key={view.revision} view={view} from={prompts.draft.meta?.from}
        onLoad={(next, from) => prompts.edit(withOverrides(next, view.parts), { from })} />}
      <AdvancedTemplates key={rulesOpen ? 'rules' : 'folded'} keys={TEMPLATES.team} view={view} prompts={prompts} shared
        initialOpen={rulesOpen} />
      <AgentSaveBar prompts={prompts} workers={workers} />
    </section>
  </>
}

function MemoryEntryRow({ entry, activeTopic, onToggleTopic, onRemove }: {
  entry: AgentMemoryEntryView
  activeTopic: string | undefined
  onToggleTopic: (slug: string) => void
  onRemove: (entryId: string) => Promise<void>
}) {
  const { t } = usePanel()
  return <li className="dt-agent-mem-item">
    <div className="dt-agent-mem-body">
      <p className="dt-agent-mem-text">{entry.text}</p>
      <div className="dt-row-meta">
        <span>{t('agentsMemorySources', { sources: entry.sources.join(', ') || 'auto' })}</span>
        <span>·</span>
        <span>{t('agentsMemoryUpdated', { date: entry.updated })}</span>
      </div>
    </div>
    <div className="dt-agent-mem-actions">
      {entry.topics.map(slug => <Button key={slug} variant="ghost" size="sm"
        aria-expanded={activeTopic === slug}
        onClick={() => onToggleTopic(slug)}>
        {t(activeTopic === slug ? 'agentsCollapseTopic' : 'agentsExpandTopic', { slug })}
      </Button>)}
      <ConfirmButton variant="ghost" label={t('agentsRemoveEntry')} title={t('agentsRemoveEntry')}
        message={t('agentsRemoveEntryConfirm')}
        onConfirm={() => onRemove(entry.id)} />
    </div>
  </li>
}

function JournalRow({ item, onUndo }: {
  item: AgentMemoryJournalView
  onUndo: (journalId: string) => Promise<void>
}) {
  const { t, navigate } = usePanel()
  const actionKey = `agentsJournalAction_${item.action}` as DshSuperagentKey
  const canUndo = item.action !== 'undo' && !item.undone
  const [busy, setBusy] = useState(false)
  return <li className="dt-agent-journal-item">
    <div className="dt-agent-mem-body">
      <div className="dt-row-meta">
        <Tag tone={item.action === 'revise' ? 'warning' : item.action === 'add' ? 'success' : 'quiet'}>{t(actionKey)}</Tag>
        <When at={item.at} />
        {item.ticketId && <button type="button" className="dt-textlink dt-mono"
          onClick={() => navigate({ page: 'execution', id: item.ticketId! })}>
          #{item.ticketId.slice(0, 6)}
        </button>}
        <span>{item.reason}</span>
      </div>
      {item.afterText && <p className="dt-agent-journal-text">{item.afterText}</p>}
      {(item.action === 'revise' || item.action === 'remove') && item.beforeText && <p className="dt-agent-journal-prev">← {item.beforeText}</p>}
    </div>
    {item.action !== 'undo' && <div className="dt-agent-mem-actions">
      <Button variant={item.undone ? 'ghost' : 'outline'} size="sm" disabled={!canUndo || busy}
        onClick={() => {
          setBusy(true)
          void onUndo(item.journalId).finally(() => setBusy(false))
        }}>
        {t(item.undone ? 'agentsUndoneBtn' : 'agentsUndoBtn')}
      </Button>
    </div>}
  </li>
}

const OBSERVATION_TONES: Record<AgentMemoryObservationView['kind'], TagTone> = {
  one_off_fix: 'quiet', rework: 'warning', rejection: 'danger', preference: 'info', convention: 'neutral',
}

function ObservationRow({ item, onRemove }: {
  item: AgentMemoryObservationView
  onRemove: (observationId: string) => Promise<void>
}) {
  const { t, navigate } = usePanel()
  return <li className="dt-agent-mem-item" data-observation-id={item.id}>
    <div className="dt-agent-mem-body">
      <div className="dt-row-meta">
        <Tag tone={OBSERVATION_TONES[item.kind]}>{t(`agentsObservationKind_${item.kind}`)}</Tag>
        {item.reflectedAt && <Tag tone="quiet">{t('agentsObservationReflected')}</Tag>}
      </div>
      <p className="dt-agent-mem-text">{item.text}</p>
      <div className="dt-row-meta">
        <span>{item.reason}</span>
        {item.ticketId && <button type="button" className="dt-textlink dt-mono"
          onClick={() => navigate({ page: 'execution', id: item.ticketId! })}>
          #{item.ticketId.slice(0, 6)}
        </button>}
        <span>{t('agentsObservationExpires', { date: item.expiresAt.slice(0, 10) })}</span>
      </div>
    </div>
    <div className="dt-agent-mem-actions">
      <ConfirmButton variant="ghost" label={t('agentsRemoveObservation')} title={t('agentsRemoveObservation')}
        message={t('agentsRemoveObservationConfirm')} onConfirm={() => onRemove(item.id)} />
    </div>
  </li>
}

const REFLECT_SKIP_KEYS: Record<string, DshSuperagentKey> = {
  'insufficient-repos': 'agentsReflectSkip_insufficient',
  'no-signals': 'agentsReflectSkip_noSignals',
  'no-llm-stream': 'agentsReflectSkip_noModel',
}
const SCOPE_KEYS = { worker: 'agentsMemoryScopeWorker', orchestrator: 'agentsMemoryScopeOrchestrator', role: 'agentsMemoryScopeRole' } as const

function AgentMemorySection({ agentId, agentKind, repo, onRosterReload, onOpenRules }: {
  agentId: string
  agentKind: AgentIdentityView['kind']
  /** A repository-scoped role's repository. */
  repo: string | undefined
  onRosterReload: () => Promise<void>
  /** Opens the team's distillation and reflection rule templates. */
  onOpenRules: () => void
}) {
  const { t, call, notify } = usePanel()
  const [query, setQuery] = useState('')
  const [activeTopic, setActiveTopic] = useState<string>()
  const [journalOpen, setJournalOpen] = useState(false)
  const [poolOpen, setPoolOpen] = useState(false)

  useEffect(() => {
    setQuery('')
    setActiveTopic(undefined)
    setJournalOpen(false)
    setPoolOpen(false)
  }, [agentId])

  const trimmedQuery = query.trim()
  const { data, error, reload } = usePoll(
    () => call('GET agents/:id/memory', {
      id: agentId,
      query: {
        ...(trimmedQuery ? { q: trimmedQuery } : {}),
        ...(activeTopic ? { topic: activeTopic } : {}),
      },
    }),
    [agentId, trimmedQuery, activeTopic],
    5000,
    `agent-mem:${agentId}:${trimmedQuery}:${activeTopic ?? ''}`,
  )

  const toggleTopic = (slug: string) => {
    setActiveTopic(prev => prev === slug ? undefined : slug)
  }

  const handleRemoveEntry = async (entryId: string) => {
    try {
      await call('DELETE agents/:id/memory/entries/:entryId', { id: agentId, entryId })
      await Promise.all([reload(), onRosterReload()])
    } catch (failure) {
      notify(errorText(failure))
    }
  }

  const handleUndo = async (journalId: string) => {
    try {
      await call('POST agents/:id/memory/undo', { id: agentId, body: { journalId } })
      await Promise.all([reload(), onRosterReload()])
    } catch (failure) {
      notify(errorText(failure))
    }
  }

  const handleRemoveObservation = async (observationId: string) => {
    await call('DELETE agents/:id/memory/observations/:observationId', { id: agentId, observationId })
    await Promise.all([reload(), onRosterReload()])
  }

  const reflect = useAction(async () => {
    const result = await call('POST agents/:id/memory/reflect', { id: agentId })
    await Promise.all([reload(), onRosterReload()])
    const skipKey = result.skipped ? REFLECT_SKIP_KEYS[result.skipped] : undefined
    notify(result.skipped
      ? skipKey ? t(skipKey) : t('agentsReflectSkipOther', { reason: result.skipped })
      : t(result.applied > 0 ? 'agentsReflectApplied' : 'agentsReflectUnchanged', { applied: result.applied, consumed: result.consumed }))
  })

  const usedPct = data ? Math.min(100, Math.round((data.inlineChars / Math.max(1, data.inlineLimit)) * 100)) : 0

  const kind = data?.agent.kind ?? agentKind
  const canReflect = kind === 'worker' || kind === 'orchestrator'
  const pending = data?.observations.filter(item => !item.reflectedAt).length ?? 0

  return <section className="dt-card">
    <div className="dt-agent-mem-top">
      <div className="dt-agent-mem-head">
        <h3 className="dt-section-title">{t('agentsMemoryTitle')}</h3>
        <p className="dt-hint">{t('agentsMemorySubtitle')}</p>
        <p className="dt-hint" data-memory-scope={kind}>
          {kind === 'orchestrator' && <Tag tone="outline">{t('agentsMemoryWeakBadge')}</Tag>} {kind === 'role' && repo
            ? t('agentsMemoryScopeRepoRole', { repo }) : t(SCOPE_KEYS[kind])}
        </p>
      </div>
      <div className="dt-agent-mem-actions">
        <Button variant="ghost" size="sm" data-memory-rules onClick={onOpenRules}>{t('agentsMemoryRulesBtn')}</Button>
        {canReflect && <>
          {data?.lastReflectedAt && <span className="dt-agent-budget">{t('agentsLastReflected')}<When at={data.lastReflectedAt} /></span>}
          <Button variant="outline" size="sm" className="dt-agent-reflect-btn" disabled={!data || reflect.busy}
            onClick={() => { void reflect.run() }}>{t(reflect.busy ? 'agentsReflectBusy' : 'agentsReflectBtn')}</Button>
        </>}
      </div>
    </div>

    <div className="dt-agent-mem-toolbar">
      <div className="dt-agent-mem-search">
        <Input type="search" icon={<Icon name="search" />} value={query}
          placeholder={t('agentsMemorySearchPlaceholder')}
          aria-label={t('agentsMemorySearchPlaceholder')}
          onChange={e => setQuery(e.target.value)} />
      </div>
      {data && <div className="dt-agent-budget">
        <span className="dt-agent-budget-text">{t('agentsMemoryBudget', { used: data.inlineChars, limit: data.inlineLimit })}</span>
        <span className="dt-agent-meter" aria-hidden="true">
          <span className="dt-agent-meter-fill" style={{ width: `${usedPct}%` }} />
        </span>
      </div>}
    </div>

    {!data ? <LoadState error={error} loading /> : <>
      {data.entries.length > 0 ? <ul className="dt-agent-mem-list">
        {data.entries.map(entry => <MemoryEntryRow key={entry.id} entry={entry} activeTopic={activeTopic}
          onToggleTopic={toggleTopic} onRemove={handleRemoveEntry} />)}
      </ul> : <Hint>{t(trimmedQuery && data.topicHits.length === 0 ? 'agentsMemoryNoMatch' : 'agentsMemoryEmpty')}</Hint>}

      {data.topics.some(tp => tp.slug === 'earlier') && !trimmedQuery && <div className="dt-agent-earlier-row">
        <Button variant="ghost" size="sm" aria-expanded={activeTopic === 'earlier'} onClick={() => toggleTopic('earlier')}>
          {t(activeTopic === 'earlier' ? 'agentsCollapseTopic' : 'agentsExpandTopic', { slug: 'earlier' })}
        </Button>
      </div>}

      {data.topicHits.length > 0 && <div className="dt-agent-topic-hits">
        <span className="dt-local-summary-label">{t('agentsTopicHitsTitle')}</span>
        <ul className="dt-agent-mem-list">
          {data.topicHits.map(hit => <li key={hit.slug} className="dt-agent-mem-item">
            <div className="dt-agent-mem-body">
              <div className="dt-row-meta"><span className="dt-mono">[[{hit.slug}]]</span><span>{hit.chars} chars</span></div>
              <p className="dt-agent-mem-text">{hit.snippet}</p>
            </div>
            <div className="dt-agent-mem-actions">
              <Button variant="ghost" size="sm" aria-expanded={activeTopic === hit.slug} onClick={() => toggleTopic(hit.slug)}>
                {t(activeTopic === hit.slug ? 'agentsCollapseTopic' : 'agentsExpandTopic', { slug: hit.slug })}
              </Button>
            </div>
          </li>)}
        </ul>
      </div>}

      {data.selectedTopic && <div className="dt-agent-spill-preview">
        <div className="dt-agent-spill-head">
          <span className="dt-local-summary-label">
            {t('agentsTopicPreviewTitle', { slug: data.selectedTopic.slug, chars: data.selectedTopic.chars })}
          </span>
          <Button variant="ghost" size="sm" onClick={() => setActiveTopic(undefined)}>{t('close')}</Button>
        </div>
        <pre className="dt-pre">{data.selectedTopic.content}</pre>
      </div>}

      {(kind === 'worker' || data.observations.length > 0) && <div className="dt-agent-journal-wrap">
        <button type="button" className="dt-local-history-toggle" aria-expanded={poolOpen}
          onClick={() => setPoolOpen(prev => !prev)}>
          <span className="dt-agent-advanced-arrow" aria-hidden="true">{poolOpen ? '▾' : '▸'}</span>
          {t('agentsObservationsToggle', { count: data.observations.length, pending })}
        </button>
        {poolOpen && <div className="dt-agent-journal-box" data-observation-pool>
          <Hint>{t('agentsObservationsHint')}</Hint>
          {data.observations.length > 0
            ? <ul className="dt-agent-mem-list">{data.observations.map(o => <ObservationRow key={o.id} item={o} onRemove={handleRemoveObservation} />)}</ul>
            : <Hint>{t('agentsObservationsEmpty')}</Hint>}
        </div>}
      </div>}

      <div className="dt-agent-journal-wrap">
        <button type="button" className="dt-local-history-toggle" aria-expanded={journalOpen}
          onClick={() => setJournalOpen(prev => !prev)}>
          {t(journalOpen ? 'agentsJournalHide' : 'agentsJournalShow', { count: data.journal.length })}
        </button>
        {journalOpen && <div className="dt-agent-journal-box">
          {data.journal.length > 0
            ? <ul className="dt-agent-mem-list">{data.journal.map(j => <JournalRow key={j.journalId} item={j} onUndo={handleUndo} />)}</ul>
            : <Hint>{t('agentsJournalEmpty')}</Hint>}
        </div>}
      </div>
    </>}
  </section>
}

/** Where the Agent page was left: the identity, its tab, and the team's tab; a new visit, even in a new window, opens there. */
const LAST_KEY = 'dsh-superagent/agents/last'
interface LastPlace { id?: string; tab?: IdentityTab; teamTab?: TeamTab }
const pickTab = <V extends string>(values: readonly V[], value: unknown): V | undefined => values.find(item => item === value)
function readLast(): LastPlace {
  try {
    const stored = JSON.parse(localStorage.getItem(LAST_KEY) ?? 'null') as Record<string, unknown> | null
    return { ...typeof stored?.id === 'string' ? { id: stored.id } : {}, ...stored ? { tab: pickTab(IDENTITY_TABS, stored.tab),
      teamTab: pickTab(TEAM_TABS, stored.teamTab) } : {} }
  } catch (failure) { void failure /* The last place is a convenience; an unreadable one opens the default. */; return {} }
}
function writeLast(place: LastPlace): void {
  try { localStorage.setItem(LAST_KEY, JSON.stringify(place)) } catch (failure) { void failure /* A convenience, as above. */ }
}

/**
 * The Agent page: the roster and the selected identity's tab, both in the route, and kept as the last place. Without one in the
 * route it opens where it was left, else at the orchestrator's experience.
 */
export function AgentsPage({ initialAgentId, initialTab }: { initialAgentId?: string; initialTab?: string }) {
  const { t, call, navigate } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET agents'), [call], 5000, 'agents')
  const [createOpen, setCreateOpen] = useState(false)
  const [createRepo, setCreateRepo] = useState<string>()
  const [rulesOpen, setRulesOpen] = useState(false)
  const lastRef = useRef<LastPlace>()
  lastRef.current ??= readLast()
  const last = lastRef.current

  const items = data?.items ?? []
  const wanted = initialAgentId ?? last.id
  const team = wanted === TEAM_ID
  const selectedAgent = team ? undefined : items.find(item => item.id === wanted)
    ?? items.find(item => item.kind === 'orchestrator')
    ?? items[0]
  const tab = pickTab(IDENTITY_TABS, initialTab) ?? last.tab ?? 'memory'
  const teamTab = pickTab(TEAM_TABS, initialTab) ?? last.teamTab ?? 'charter'
  const place = team ? TEAM_ID : selectedAgent?.id

  useEffect(() => {
    if (!place) return
    // Keep the other kind's tab too, so going back to it opens the tab it was left on.
    if (team) last.teamTab = teamTab
    else last.tab = tab
    last.id = place
    writeLast(last)
  }, [place, team, tab, teamTab, last])

  const go = (id: string, nextTab: string) => navigate({ page: 'agents', id, query: { tab: nextTab } }, true)
  const selectAgent = (id: string) => { setRulesOpen(false); go(id, id === TEAM_ID ? teamTab : tab) }
  const openRules = () => { setRulesOpen(true); go(TEAM_ID, 'charter') }

  const orchestrators = items.filter(item => item.kind === 'orchestrator')
  const workers = items.filter(item => item.kind === 'worker')
  const roles = items.filter(item => item.kind === 'role')
  const repos = [...new Set(workers.flatMap(item => item.repo && item.repo !== 'default' ? [item.repo] : []))]

  return <>
    {!data ? <LoadState error={error} loading /> : <div className="dt-agents-layout">
      <aside className="dt-agents-roster" aria-label={t('tab.agents')}>
        <div className="dt-agents-roster-head">
          <p className="dt-hint">{t('agentsRosterHint')}</p>
          <Button variant="primary" size="sm" icon={<Icon name="plus" size={14} />} onClick={() => { setCreateRepo(undefined); setCreateOpen(true) }}>
            {t('agentsCreateBtn')}
          </Button>
        </div>

        <div className="dt-agents-group">
          <h3 className="dt-agents-group-title">{t('agentsGroupShared')}</h3>
          <div className="dt-agents-group-list">
            <button type="button" className="dt-agent-item" aria-current={team ? 'true' : undefined} data-agent-id={TEAM_ID}
              onClick={() => selectAgent(TEAM_ID)}>
              <div className="dt-agent-item-top"><span className="dt-agent-item-title">{t('agentsTeamItem')}</span></div>
              <div className="dt-agent-item-meta"><span>{t('agentsTeamItemMeta')}</span></div>
            </button>
          </div>
        </div>

        <div className="dt-agents-group">
          <h3 className="dt-agents-group-title">{t('agentsGroupOrchestrator')}</h3>
          <div className="dt-agents-group-list">
            {orchestrators.map(item => <RosterItem key={item.id} item={item}
              selected={selectedAgent?.id === item.id} onSelect={() => selectAgent(item.id)} />)}
          </div>
        </div>

        <div className="dt-agents-group">
          <h3 className="dt-agents-group-title">{t('agentsGroupWorkers')}</h3>
          <div className="dt-agents-group-list">
            {workers.map(item => <RosterItem key={item.id} item={item}
              selected={selectedAgent?.id === item.id} onSelect={() => selectAgent(item.id)} />)}
          </div>
        </div>

        <div className="dt-agents-group">
          <h3 className="dt-agents-group-title">{t('agentsGroupRoles')}</h3>
          <div className="dt-agents-group-list">
            {roles.map(item => <RosterItem key={item.id} item={item}
              selected={selectedAgent?.id === item.id} onSelect={() => selectAgent(item.id)} />)}
          </div>
        </div>
      </aside>

      {team && <div className="dt-agents-detail">
        <WithPrompts>{(view, prompts) => <TeamCharter view={view} prompts={prompts} tab={teamTab} workers={workers.length}
          rulesOpen={rulesOpen}
          onTab={next => go(TEAM_ID, next)} />}</WithPrompts>
      </div>}
      {selectedAgent && <div className="dt-agents-detail">
        <IdentityDetail key={selectedAgent.id} agent={selectedAgent} tab={tab} onTab={next => go(selectedAgent.id, next)}
          workers={workers.length} roles={roles} repoDisabledRoles={data.repoDisabledRoles} onSelectAgent={selectAgent}
          onAddRepoRole={repo => { setCreateRepo(repo); setCreateOpen(true) }} onChanged={reload} onOpenRules={openRules}
          onDeleted={async () => {
            await reload()
            navigate({ page: 'agents' }, true)
          }} />
      </div>}
    </div>}

    <CreateAgentModal open={createOpen} repos={repos} fixedRepo={createRepo} onClose={() => setCreateOpen(false)}
      onCreated={async createdId => {
        await reload()
        selectAgent(createdId)
      }} />
  </>
}

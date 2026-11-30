/** Execution status view (active Tickets and pause control) and Execution settings group (Executor capacity and workspace environment). */
import { useRef, useState } from 'react'
import { TICKET_FILTERS, type TicketFilter } from '../app/api.ts'
import { LIMITS } from '../limits.ts'
import { usePoll, type SettingsView, type SourceView, type StateView } from './api.ts'
import { DisclosureRow, Icon, InfoTip, Input, Pill, SegmentedControl } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { usePanel } from './provider.tsx'
import { TicketLine } from './rows.tsx'
import { ConfigHistory, Field, Fields, ModelField, SwitchRow, numberOf, useBlockDraft, useSettings } from './settings-kit.tsx'
import { localized } from './text.ts'
import { ConfirmButton, Hint, LabelValue, LoadMore, LoadState, Section, StatusHead } from './widgets.tsx'

const WATCHDOG_MODES = ['off', 'observe', 'auto'] as const
const AUTO_PREVIEW_MODES = ['off', 'private', 'all'] as const
const MEMORY_LIMITS = ['memoryReflectThreshold', 'memoryOneOffTtlDays', 'memorySignalTtlDays'] as const

export function ExecutionStatus({ filter: current, state, reload }: {
  filter: TicketFilter; state: StateView; reload: () => Promise<void>
}) {
  const { t, call, navigate } = usePanel()
  const [limit, setLimit] = useState(20)
  const { data, error } = usePoll(() => call('GET tickets', { query: { state: current, limit } }), [current, limit], 5000, `tickets:${current}:${limit}`)
  const { paused, load: { maxWorkers } } = state
  // Pausing uses its own block revision so toggling pause does not invalidate an open Execution settings draft.
  const pause = async () => { await call('POST executor/pause', { body: { paused: !paused } }); await reload() }
  const status = state.setup.problem ? { tone: 'warning', label: t('executorWaitingSetup') } : paused ? { tone: 'warning',
    label: t('processingPaused') }
    : { tone: 'ongoing', label: t('executorRunning') }
  const action = paused ? 'resumeProcessing' : 'pauseProcessing'
  return <>
    <StatusHead hint={t('executionStatusIntro')} settings="execution" />
    <div className="dt-row-meta dt-status-line">
      <span className="dt-status-text" data-state={status.tone}>{status.label}</span>
      {!state.setup.problem && <>
        <LabelValue label={t('executingLabel')}
          value={`${state.load.running} / ${maxWorkers}`} /><LabelValue label={t('queuedLabel')} value={state.load.queued} />
        {state.load.vms.map(vm => <LabelValue key={vm.id} label={t('vmLoadLabel', { vm: vm.id })} value={`${vm.running} / ${vm.maxWorkers}`} />)}
      </>}
      <ConfirmButton variant="outline" icon={paused ? 'play' : 'pause'} label={t(action)} title={t(action)} message={t(paused
        ? 'resumeProcessingConfirm' : 'pauseProcessingConfirm')}
        onConfirm={pause} />
    </div>
    <div className="dt-filters">
      {TICKET_FILTERS.map(value => <Pill key={value} active={current === value}
        onClick={() => { setLimit(20); navigate({ page: 'execution', query: value === 'open' ? {} : { filter: value } },
          true) }}>{t(`ticketFilter.${value}`)}</Pill>)}
    </div>
    {current === 'idle' && <Hint>{t('idleHint')}</Hint>}
    <LoadState error={error} loading={!data} />
    {data && (data.items.length ? <ul className="dt-list">{data.items.map(ticket => <TicketLine key={ticket.id} ticket={ticket}
      question={ticket.stage === 'person'} />)}</ul> : <Hint>{t('none')}</Hint>)}
    {data?.next_offset != null && <LoadMore onMore={() => setLimit(limit + 20)} />}
  </>
}

const firstSentence = (text: string): string => /^[^。；;.]*(?:[。；;]|\.(?=\s|$))?/.exec(text)?.[0] ?? text
function EnvironmentVariables({ groups, sources,
  onPick }: { groups: SettingsView['environment']['variables']; sources: SourceView[]; onPick?: (key: string) => void }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  const owner = (id: string) => id === 'executor' ? t('term.executor') : localized(t, sources.find(source => source.id === id)?.title ?? id)
  const count = groups.reduce((sum, group) => sum + group.variables.length, 0)
  return <DisclosureRow icon={<Icon name="hash" />} title={<>{t('environmentVariables')} <span className="dt-count">{count}</span></>}
    open={open} onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body">
      {onPick && <Hint>{t('environmentPick')}</Hint>}
      <table className="dt-table">
        <thead><tr><th>{t('environmentKey')}</th><th>{t('environmentDescription')}</th><th>{t('environmentOwner')}</th></tr></thead>
        <tbody>{groups.flatMap(group => group.variables.map(variable => <tr key={variable.key}>
          <td>{onPick ? <button type="button" className="dt-textlink dt-mono" onClick={() => onPick(variable.key)}>{variable.key}</button>
            : <span className="dt-mono">{variable.key}</span>}</td>
          <td title={localized(t, variable.description)}>{firstSentence(localized(t, variable.description))}</td>
          <td>{owner(group.owner)}{!group.enabled && <span className="dt-hint"> · {t('sourceOff')}</span>}</td>
        </tr>))}</tbody>
      </table>
    </div>
  </DisclosureRow>
}
export function ExecutionSettings() {
  const { t, openVm } = usePanel()
  const { blocks, environment, sources } = useSettings().settings
  // Hub / VM mode: tickets run in each VM's own root, so the host directory and prepare command take no effect here.
  const vmMode = environment.mode === 'vm'
  const vmRoots = environment.vmRoots ?? [environment.root]
  // Keep raw user text (such as separators between blocked commands) in the draft and parse only on save.
  const executor = blocks.executor.value
  const saved = { ...executor, maxWorkers: String(executor.maxWorkers), blockedCommands: executor.blockedCommands.join(' '),
    memoryReflectThreshold: String(executor.memoryReflectThreshold), memoryOneOffTtlDays: String(executor.memoryOneOffTtlDays),
    memorySignalTtlDays: String(executor.memorySignalTtlDays) }
  const draft = useBlockDraft('executor', saved, blocks.executor.revision,
    value => ({ ...value, dispatch: true, maxWorkers: numberOf(value.maxWorkers), blockedCommands: value.blockedCommands.split(/[\s,]+/).filter(Boolean),
      memoryReflectThreshold: numberOf(value.memoryReflectThreshold), memoryOneOffTtlDays: numberOf(value.memoryOneOffTtlDays),
      memorySignalTtlDays: numberOf(value.memorySignalTtlDays) }))
  const value = draft.value
  const edit = (next: Partial<typeof value>) => draft.edit({ ...value, ...next })
  const prepare = useRef<HTMLTextAreaElement>(null)
  const insert = (key: string) => {
    const field = prepare.current
    const at = field?.selectionStart ?? value.prepare.length, to = field?.selectionEnd ?? at
    edit({ prepare: `${value.prepare.slice(0, at)}"$${key}"${value.prepare.slice(to)}` })
    requestAnimationFrame(() => { field?.focus(); const caret = at + key.length + 3; field?.setSelectionRange(caret, caret) })
  }
  return <div className="dt-form">
    <form className="dt-form" onSubmit={event => { void draft.submit(event) }}>
      <Fields disabled={draft.busy}>
        <div className="dt-form dt-block">
          <h2 className="dt-block-title">{t('term.executor')}<InfoTip text={t('executorIntro')} /></h2>
          <Section title={t('executorModel')} hint={t('executorModelHint')}><ModelField id="dt-worker-model" value={value.model}
            onChange={model => edit({ model })} /></Section>
          <Field label={t('maxWorkers')} hint={t('maxWorkersHint')}>
            <Input type="number" min={LIMITS.maxWorkers.min} max={LIMITS.maxWorkers.max} required value={value.maxWorkers}
              onChange={event => edit({ maxWorkers: event.target.value })} />
          </Field>
          <SwitchRow label={t('executorAcceptance')} hint={t('executorAcceptanceHint')} checked={value.acceptance}
            onChange={acceptance => edit({ acceptance })} />
          <SwitchRow label={t('executorMemoryDistill')} hint={t('executorMemoryDistillHint')} checked={value.memoryDistill !== false}
            onChange={memoryDistill => edit({ memoryDistill })} />
          <div className="dt-grid3">
            {MEMORY_LIMITS.map(key => <Field key={key} label={t(key)} hint={t(`${key}Hint`)}>
              <Input type="number" min={LIMITS[key].min} max={LIMITS[key].max} required disabled={value.memoryDistill === false}
                value={value[key]} onChange={event => edit({ [key]: event.target.value })} />
            </Field>)}
          </div>
          <Field label={t('watchdogMode')} hint={t('watchdogModeHint')}>
            <SegmentedControl className="dt-segmented dt-field-segmented" label={t('watchdogMode')} value={value.watchdogMode}
              options={WATCHDOG_MODES.map(mode => ({ value: mode, label: t(`watchdogMode_${mode}`), title: t(`watchdogModeTitle_${mode}`) }))}
              onChange={watchdogMode => edit({ watchdogMode })} />
          </Field>
          <Field label={t('autoPreview')} hint={t('autoPreviewHint')}>
            <SegmentedControl className="dt-segmented dt-field-segmented" label={t('autoPreview')} value={value.autoPreview ?? 'off'}
              options={AUTO_PREVIEW_MODES.map(mode => ({ value: mode, label: t(`autoPreview_${mode}`), title: t(`autoPreviewTitle_${mode}`) }))}
              onChange={autoPreview => edit({ autoPreview })} />
          </Field>
        </div>
        <div className="dt-form dt-block">
          <h2 className="dt-block-title">{t('term.environment')}<InfoTip text={t('environmentIntro')} /></h2>
          {vmMode ? <Field label={t('vmExecutionRoot')} hint={t('vmExecutionRootHint')}
            note={openVm ? <button type="button" className="dt-textlink" onClick={() => openVm()}>{t('vmExecutionManage')}</button> : undefined}>
            <output className="dt-mono">{vmRoots.join('  ')}</output>
          </Field> : <>
            <Field label={t('executionDirectory')} hint={t('executionDirectoryHint')} note={value.directory ? undefined
              : t('executionDirectoryDefault', { root: environment.root })}>
              <Input className="dt-mono" value={value.directory} placeholder={t('executionDirectoryEmpty')} spellCheck={false} pattern="/.*"
                onChange={event => edit({ directory: event.target.value })} />
            </Field>
            <Field label={t('prepareCommand')} hint={t('prepareCommandHint')}>
              <textarea ref={prepare} className="dt-textarea dt-mono" rows={3} maxLength={LIMITS.prepareCommand} spellCheck={false}
                placeholder={t('prepareCommandEmpty')} value={value.prepare}
                onChange={event => edit({ prepare: event.target.value })} />
            </Field>
          </>}
          <EnvironmentVariables groups={environment.variables} sources={sources} onPick={vmMode ? undefined : insert} />
          <Field label={t('blockedCommands')} hint={t(vmMode ? 'blockedCommandsVmHint' : 'blockedCommandsHint')}>
            <Input className="dt-mono" value={value.blockedCommands} placeholder={t('blockedCommandsNone')} spellCheck={false}
              onChange={event => edit({ blockedCommands: event.target.value })} />
          </Field>
        </div>
      </Fields>
      <SaveBar {...draft} onDiscard={draft.discard} />
    </form>
    <ConfigHistory blocks={['executor', 'pause']} />
  </div>
}

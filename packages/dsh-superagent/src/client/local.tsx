/** Task overview page: all-channel Trello-style 4-column execution kanban with progressive disclosure modals. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { TaskOverviewSummary, TicketTeamActivitySummary } from '../app/api.ts'
import type { LocalKanbanColumn, LocalStageKind } from '../sources/local-store.ts'
import { usePoll } from './api.ts'
import { Button, Icon, Modal, Pill, Tag } from './controls.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { usePanel, usePanelData } from './provider.tsx'
import { channelLabel, cleanTitle, errorText } from './text.ts'
import { ActionLink, ClampText, Hint, LoadState, SessionButton, When } from './widgets.tsx'
import { WatchdogAlert, WatchdogKanbanTag, WatchdogRecords } from './watchdog.tsx'
import { TicketXDrafts } from './x-drafts.tsx'

const COLUMNS: readonly LocalKanbanColumn[] = ['queued', 'working', 'confirm', 'done']
const DONE_PREVIEW_LIMIT = 6
const TARGET_STORAGE_KEY = 'dsh-superagent:local-target'

const colKey = (col: LocalKanbanColumn): DshSuperagentKey => `localCol_${col}`
const stageKey = (kind: LocalStageKind): DshSuperagentKey => `localStage_${kind}`

function KanbanColumn({ col, title, items, emptyLabel, children }: {
  col: LocalKanbanColumn; title: string; items: readonly TaskOverviewSummary[]; emptyLabel: string; children: ReactNode
}) {
  return <section className="dt-kanban-col" data-testid={`col-${col}`} aria-label={title}>
    <div className="dt-kanban-col-head">
      <h3 className="dt-kanban-col-title">{title}</h3>
      <span className="dt-kanban-col-count">{items.length}</span>
    </div>
    <div className="dt-kanban-items">
      {items.length ? children : <div className="dt-kanban-empty">{emptyLabel}</div>}
    </div>
  </section>
}

function KanbanCard({ item, showRepo, onOpen }: { item: TaskOverviewSummary; showRepo: boolean; onOpen: () => void }) {
  const { t } = usePanel()
  const title = cleanTitle(item.title)
  const repoShort = item.repository ? item.repository.split('/').pop() : undefined
  return <button type="button" className="dt-kanban-card" data-task-key={item.key}
    data-thread-id={item.localThreadId ?? item.ticketId ?? item.id} aria-label={title} onClick={onOpen}>
    <span className="dt-kanban-card-title">{title}</span>
    <span className="dt-kanban-card-meta">
      <span className="dt-kanban-tag dt-kanban-tag-source" data-source={item.source}>{channelLabel(t, item.source)}</span>
      <span className="dt-kanban-tag">{t(stageKey(item.stageKind))}</span>
      {showRepo && repoShort && <span className="dt-kanban-tag dt-mono">{repoShort}</span>}
      {item.vm && <span className="dt-kanban-tag dt-mono">{item.vm}</span>}
      {item.pull && <span className="dt-kanban-tag dt-mono">{t('pullLink', { number: item.pull.number, state: t(`pullState_${item.pull.state}` as DshSuperagentKey) })}</span>}
      {item.watchdog && <WatchdogKanbanTag badge={item.watchdog} />}
      {(item.speculative?.state === 'running' || item.speculative?.state === 'draft_ready') && <span className="dt-kanban-tag"
        data-speculative={item.speculative.state}>{t(`speculativeState_${item.speculative.state}`)}</span>}
      <span className="dt-kanban-time"><When at={item.updatedAt} /></span>
    </span>
  </button>
}

function readStoredTarget(): string | undefined {
  try { return globalThis.localStorage?.getItem(TARGET_STORAGE_KEY) ?? undefined } catch { return undefined }
}
function writeStoredTarget(value: string): void {
  try { globalThis.localStorage?.setItem(TARGET_STORAGE_KEY, value) } catch { /* ignore */ }
}

function CreateTaskModal({ open, onClose, onCreated }: {
  open: boolean; onClose: () => void; onCreated: () => Promise<void>
}) {
  const { t, call } = usePanel()
  const { state } = usePanelData()
  const [text, setText] = useState('')
  const [target, setTarget] = useState<string | undefined>(() => readStoredTarget())
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState<string>()
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const vms = state?.load.vms ?? []
  const repoMap = new Map<string, { repo: string; count: number; firstVm: string }>()
  for (const vm of vms) {
    const entry = repoMap.get(vm.repository)
    if (entry) entry.count++
    else repoMap.set(vm.repository, { repo: vm.repository, count: 1, firstVm: vm.id })
  }
  const repoGroups = [...repoMap.values()]
  const showSelector = vms.length > 1
  const defaultTarget = repoGroups[0] ? `repo:${repoGroups[0].repo}` : ''
  const validTargets = new Set(['', ...repoGroups.map(g => `repo:${g.repo}`), ...vms.map(v => `env:${v.id}`)])
  const effectiveTarget = target !== undefined && validTargets.has(target) ? target : defaultTarget

  useEffect(() => {
    if (!open) return
    const id = requestAnimationFrame(() => textareaRef.current?.focus())
    return () => cancelAnimationFrame(id)
  }, [open])

  const submit = async () => {
    const trimmed = text.trim()
    if (!trimmed || busy) return
    setBusy(true)
    setSubmitError(undefined)
    const selectedRepo = showSelector && effectiveTarget.startsWith('repo:') ? effectiveTarget.slice(5) : undefined
    const selectedEnv = showSelector && effectiveTarget.startsWith('env:') ? effectiveTarget.slice(4) : undefined
    try {
      await call('POST local/threads', {
        body: {
          text: trimmed,
          ...(selectedRepo ? { repository: selectedRepo } : {}),
          ...(selectedEnv ? { environment: selectedEnv } : {}),
        },
      })
      setText('')
      await onCreated()
      onClose()
    } catch (err) {
      setSubmitError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return <Modal open={open} title={t('localNewBtn')} description={t('localNewDesc')} closeLabel={t('localClose')}
    className="dt-local-new-modal" onClose={() => { if (!busy) onClose() }}
    footer={<>
      <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>{t('localCancel')}</Button>
      <Button variant="primary" size="sm" disabled={busy || !text.trim()} onClick={() => { void submit() }}>{t('localSubmit')}</Button>
    </>}>
    <div className="dt-local-modal-stack">
      {showSelector && <div className="dt-local-target-row">
        <label className="dt-local-summary-label" htmlFor="dt-local-target">{t('localTargetLabel')}</label>
        <select id="dt-local-target" className="dt-select" value={effectiveTarget}
          onChange={event => {
            const next = event.target.value
            setTarget(next)
            writeStoredTarget(next)
          }}>
          {repoGroups.map(group => <option key={`repo:${group.repo}`} value={`repo:${group.repo}`}>
            {group.count > 1
              ? t('localTargetPool', { repo: group.repo, count: group.count })
              : t('localTargetRepoSingle', { repo: group.repo, vm: group.firstVm })}
          </option>)}
          <option value="">{t('localTargetAuto')}</option>
          <optgroup label={t('localTargetVmGroup')}>
            {vms.map(vm => <option key={`env:${vm.id}`} value={`env:${vm.id}`}>
              {t('localTargetVmItem', { vm: vm.id, repo: vm.repository, running: vm.running, max: vm.maxWorkers })}
            </option>)}
          </optgroup>
        </select>
      </div>}
      <textarea ref={textareaRef} className="dt-local-textarea" rows={5} autoFocus value={text} placeholder={t('localPlaceholder')}
        aria-label={t('localNewBtn')}
        onChange={event => setText(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault()
            void submit()
          }
        }} />
      {submitError && <p className="dt-error" role="alert">{submitError}</p>}
    </div>
  </Modal>
}

function TaskCardModal({ taskKey, initialTitle, onClose, onBoardReload }: {
  taskKey: string; initialTitle: string; onClose: () => void; onBoardReload: () => Promise<void>
}) {
  const { t, call, navigate, openVm } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET tasks/overview/:key', { key: taskKey }), [call, taskKey], 3000)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [teamOpen, setTeamOpen] = useState(false)
  const [replyText, setReplyText] = useState('')
  const [replyBusy, setReplyBusy] = useState(false)
  const [watchdogOpen, setWatchdogOpen] = useState(false)
  const [acceptBusy, setAcceptBusy] = useState(false)
  const [actionError, setActionError] = useState<string>()

  const tk = data?.latestTicket
  const lastAgentReply = data ? [...data.entries].reverse().find(entry => entry.role === 'agent') : undefined
  const summaryText = tk?.summary?.trim() || lastAgentReply?.text?.trim() || ''

  const sendFollowUp = async () => {
    const trimmed = replyText.trim()
    if (!trimmed || replyBusy || !data) return
    setReplyBusy(true)
    setActionError(undefined)
    try {
      if (data.localThreadId) {
        await call('POST local/threads/:id/messages', { id: data.localThreadId, body: { text: trimmed } })
      } else if (tk) {
        await call('POST tickets/:id/messages', { id: tk.id, body: { text: trimmed, by: 'owner' } })
      }
      setReplyText('')
      await Promise.all([reload(), onBoardReload()])
    } catch (err) {
      setActionError(errorText(err))
    } finally {
      setReplyBusy(false)
    }
  }

  const acceptTicket = async () => {
    if (!tk || acceptBusy) return
    setAcceptBusy(true)
    setActionError(undefined)
    try {
      await call('POST tickets/:id/accept', { id: tk.id, body: { by: 'owner' } })
      await Promise.all([reload(), onBoardReload()])
    } catch (err) {
      setActionError(errorText(err))
    } finally {
      setAcceptBusy(false)
    }
  }

  const settleSpeculative = async (action: 'promote' | 'discard') => {
    if (!tk || acceptBusy) return
    setAcceptBusy(true)
    setActionError(undefined)
    try {
      await call(`POST tickets/:id/${action}`, { id: tk.id, body: { by: 'owner' } })
      await Promise.all([reload(), onBoardReload()])
    } catch (err) {
      setActionError(errorText(err))
    } finally {
      setAcceptBusy(false)
    }
  }
  const speculative = tk?.speculative
  const drafting = speculative?.state === 'running' || speculative?.state === 'draft_ready'

  const colLabel = data ? t(colKey(data.column)) : ''
  const stageLabel = data ? t(stageKey(data.stageKind)) : ''
  const statusLabel = colLabel === stageLabel ? colLabel : `${colLabel} · ${stageLabel}`
  const canFollowUp = Boolean(data?.localThreadId || (tk && !drafting && speculative?.state !== 'discarded' && tk.ended !== 'stopped'))

  return <Modal open title={cleanTitle(data?.title ?? initialTitle)} closeLabel={t('localClose')}
    className="dt-local-card-modal" onClose={onClose}
    footer={<>
      <Button variant="ghost" size="sm" onClick={onClose}>{t('localClose')}</Button>
      {canFollowUp && <Button variant="primary" size="sm" disabled={replyBusy || !replyText.trim()}
        onClick={() => { void sendFollowUp() }}>{t('localSend')}</Button>}
    </>}>
    {!data ? <LoadState error={error} loading /> : <div className="dt-local-modal-stack">
      <div className="dt-local-status-bar">
        <Tag tone={data.column === 'confirm' ? 'warning' : data.column === 'done' ? 'success' : 'quiet'}>
          {statusLabel}
        </Tag>
        <Tag tone="neutral">{channelLabel(t, data.source)}</Tag>
        {tk?.vm && (openVm ? <Button variant="outline" size="sm" onClick={() => { onClose(); openVm(tk.vm, 'overview') }}>
          {t('localOpenVm', { vm: tk.vm })}
        </Button> : <Tag tone="quiet">{t('localOpenVm', { vm: tk.vm })}</Tag>)}
        {tk?.pull && <ActionLink href={tk.pull.url} icon="pull">
          {t('pullLink', { number: tk.pull.number, state: t(`pullState_${tk.pull.state}` as DshSuperagentKey) })}
        </ActionLink>}
        <div className="dt-local-status-actions">
          {/* Reclaimed or pending per-ticket VMs have no host session; an active VM opens its Hub mirror session. */}
          {tk?.sessionId && (tk.vm
            ? <SessionButton variant="outline" sessionId={`vm-${tk.vm}-${tk.sessionId}`} />
            : !tk.vmEphemeral && <SessionButton variant="outline" sessionId={tk.sessionId} />)}
          {tk && <Button variant="outline" size="sm" onClick={() => { onClose(); navigate({ page: 'execution', id: tk.id }) }}>
            {t('openTicket')}
          </Button>}
          {tk?.canAccept && <Button variant="primary" size="sm" icon={<Icon name="review" size={14} />} disabled={acceptBusy}
            onClick={() => { void acceptTicket() }}>{t('localAcceptBtn')}</Button>}
          {drafting && tk?.canDiscard && <Button variant="ghost" size="sm" disabled={acceptBusy}
            onClick={() => { void settleSpeculative('discard') }}>{t('speculativeDiscard')}</Button>}
          {drafting && tk?.canPromote && <Button variant="primary" size="sm" icon={<Icon name="review" size={14} />} disabled={acceptBusy}
            onClick={() => { void settleSpeculative('promote') }}>{t('speculativePromote')}</Button>}
        </div>
      </div>

      {data.source === 'x' && tk && <TicketXDrafts ticketId={tk.id} />}
      {tk?.question && <div className="dt-local-summary-card">
        <span className="dt-local-summary-label">{t('localQuestionTitle')}</span>
        <ClampText text={tk.question} />
      </div>}

      {drafting && <p className="dt-banner" data-speculative={speculative.state}>
        <span className="dt-banner-label">{t(`speculativeState_${speculative.state}`)}</span>
        {t('speculativeStrip', { used: String(speculative.stepsUsed ?? 0), max: String(speculative.maxSteps) })}
      </p>}
      {speculative?.state === 'discarded' && speculative.archiveFile && <Hint>
        {t('speculativeArchived', { file: speculative.archiveFile })}</Hint>}
      <div className="dt-local-summary-card">
        <span className="dt-local-summary-label">{t('localResultTitle')}</span>
        {summaryText ? <ClampText text={summaryText} /> : <Hint>{t('localResultWaiting')}</Hint>}
      </div>
      {(tk?.watchdog?.active?.action === 'observed' || tk?.watchdog?.active?.action === 'nudged') && <WatchdogAlert badge={tk.watchdog.active} />}

      <div>
        <button type="button" className="dt-local-history-toggle" aria-expanded={historyOpen}
          onClick={() => setHistoryOpen(prev => !prev)}>
          {t(historyOpen ? 'localHideHistory' : 'localShowHistory', { count: data.entries.length })}
        </button>
        {historyOpen && <div className="dt-local-history-box">
          {data.entries.length ? <ol className="dt-timeline">{data.entries.map(entry => <li key={entry.id}
            className={`dt-event${entry.role === 'agent' ? '' : ' dt-event-quiet'}`}>
            <div className="dt-event-foot">
              <strong className="dt-event-actor">{entry.actor || t(entry.role === 'user' ? 'localYou' : 'localAgent')}</strong>
              <When at={entry.at} />
            </div>
            <ClampText text={entry.text} />
          </li>)}</ol> : <Hint>{t('localWaiting')}</Hint>}
        </div>}
      </div>

      {tk?.teamActivity && <TaskTeamActivitySection activity={tk.teamActivity} open={teamOpen}
        onToggle={() => setTeamOpen(prev => !prev)}
        onJumpAgent={agentId => { onClose(); navigate({ page: 'agents', id: agentId }) }} />}

      {tk?.watchdog?.events.length ? <div>
        <button type="button" className="dt-local-history-toggle" aria-expanded={watchdogOpen}
          onClick={() => setWatchdogOpen(prev => !prev)}>
          {t('watchdogRecords', { count: tk.watchdog.events.length })}
        </button>
        {watchdogOpen && <div className="dt-local-history-box"><WatchdogRecords events={tk.watchdog.events} /></div>}
      </div> : null}

      {canFollowUp && <div className="dt-compose">
        <label className="dt-local-summary-label" htmlFor="dt-local-followup">{t('localFollowUp')}</label>
        <textarea id="dt-local-followup" className="dt-local-textarea" rows={3} value={replyText}
          placeholder={t('localFollowUpPlaceholder')}
          onChange={event => setReplyText(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault()
              void sendFollowUp()
            }
          }} />
      </div>}

      {actionError && <p className="dt-error" role="alert">{actionError}</p>}
    </div>}
  </Modal>
}

function TaskTeamActivitySection({ activity, open, onToggle, onJumpAgent }: {
  activity: TicketTeamActivitySummary
  open: boolean
  onToggle: () => void
  onJumpAgent: (agentId: string) => void
}) {
  const { t } = usePanel()
  const summary = t('ticketTeamSummaryParts', {
    roles: activity.roles.length,
    distilled: activity.distilled.length,
  })
  return <div>
    <button type="button" className="dt-local-history-toggle" aria-expanded={open} onClick={onToggle}>
      {t(open ? 'ticketTeamHide' : 'ticketTeamShow', { summary })}
    </button>
    {open && <div className="dt-team-activity-box">
      <div className="dt-team-activity-group">
        <span className="dt-local-summary-label">{t('ticketTeamRolesHeading')}</span>
        <ul className="dt-team-activity-list">
          <li className="dt-team-activity-row">
            <div className="dt-team-activity-main">
              <span>{t('ticketTeamLeadLabel', { name: activity.workerName })}</span>
              <span className="dt-mono">{activity.workerAgentId}</span>
            </div>
            <Button variant="ghost" size="sm" onClick={() => onJumpAgent(activity.workerAgentId)}>{t('ticketTeamJumpAgent')}</Button>
          </li>
          {activity.roles.map(role => <li key={role.agentId} className="dt-team-activity-row">
            <div className="dt-team-activity-main">
              <span>{role.name}</span>
              <span className="dt-mono">{role.roleId}</span>
              {!role.spawned && <Tag tone="quiet">{t('ticketTeamPendingSpawn')}</Tag>}
              {!role.write && role.auditPassed != null && <Tag tone={role.auditPassed ? 'success' : 'warning'}>
                {t(role.auditPassed ? 'ticketTeamAuditPassed' : 'ticketTeamAuditFailed')}
              </Tag>}
            </div>
            <Button variant="ghost" size="sm" onClick={() => onJumpAgent(role.agentId)}>{t('ticketTeamJumpAgent')}</Button>
          </li>)}
        </ul>
      </div>
      {activity.distilled.length > 0 && <div className="dt-team-activity-group">
        <span className="dt-local-summary-label">{t('ticketTeamDistilledHeading')}</span>
        <ul className="dt-team-activity-list">
          {activity.distilled.map(item => <li key={item.journalId} className="dt-team-activity-row">
            <div className="dt-team-activity-main">
              <Tag tone={item.action === 'revise' ? 'warning' : 'success'}>
                {t(`agentsJournalAction_${item.action}` as DshSuperagentKey)}
              </Tag>
              <span>{item.agentName}</span>
              <p className="dt-team-activity-text">{item.text}</p>
            </div>
            <Button variant="ghost" size="sm" onClick={() => onJumpAgent(item.agentId)}>{t('ticketTeamJumpAgent')}</Button>
          </li>)}
        </ul>
      </div>}
    </div>}
  </div>
}

export function LocalPage() {
  const { t, call } = usePanel()
  const { state } = usePanelData()
  const { data, error, reload } = usePoll(() => call('GET tasks/overview'), [call], 5000, 'tasks/overview')
  const [createOpen, setCreateOpen] = useState(false)
  const [selected, setSelected] = useState<{ key: string; title: string }>()
  const [channelFilter, setChannelFilter] = useState<string>('all')
  const [showAllDone, setShowAllDone] = useState(false)

  const allItems = data?.items ?? []
  const sources = data?.sources ?? []
  const activeFilter = channelFilter === 'all' || sources.includes(channelFilter) ? channelFilter : 'all'
  const items = activeFilter === 'all' ? allItems : allItems.filter(item => item.source === activeFilter)

  const counts = new Map<string, number>()
  for (const item of allItems) counts.set(item.source, (counts.get(item.source) ?? 0) + 1)

  const distinctRepos = new Set([
    ...(state?.load.vms ?? []).map(v => v.repository),
    ...allItems.flatMap(item => item.repository ? [item.repository] : []),
  ])
  const showRepo = distinctRepos.size > 1

  const handleCreated = async () => {
    if (activeFilter !== 'all' && activeFilter !== 'local') setChannelFilter('all')
    await reload()
  }

  return <>
    <div className="dt-local-head">
      <div className="dt-local-head-left">
        <h2>{t('tab.local')}</h2>
        {sources.length > 0 && <div className="dt-local-filters" role="group" aria-label={t('tab.source')}>
          <Pill active={activeFilter === 'all'} onClick={() => setChannelFilter('all')}>
            {`${t('channel.all')} (${allItems.length})`}
          </Pill>
          {sources.map(src => <Pill key={src} active={activeFilter === src} onClick={() => setChannelFilter(src)}>
            {`${channelLabel(t, src)} (${counts.get(src) ?? 0})`}
          </Pill>)}
        </div>}
      </div>
      <Button variant="primary" size="sm" icon={<Icon name="plus" size={14} />} onClick={() => setCreateOpen(true)}>
        {t('localNewBtn')}
      </Button>
    </div>

    {!data && error ? <LoadState error={error} loading={false} /> : <div className="dt-kanban">
      {COLUMNS.map(col => {
        const colItems = items.filter(item => item.column === col)
        const folded = col === 'done' && colItems.length > DONE_PREVIEW_LIMIT
        const visibleItems = folded && !showAllDone ? colItems.slice(0, DONE_PREVIEW_LIMIT) : colItems
        return <KanbanColumn key={col} col={col} title={t(colKey(col))} items={colItems} emptyLabel={t('localColEmpty')}>
          {visibleItems.map(item => <KanbanCard key={item.key} item={item} showRepo={showRepo}
            onOpen={() => setSelected({ key: item.key, title: item.title })} />)}
          {folded && <button type="button" className="dt-kanban-more" aria-expanded={showAllDone}
            onClick={() => setShowAllDone(prev => !prev)}>
            {showAllDone ? t('localCollapseDone') : t('localExpandDone', { count: colItems.length - DONE_PREVIEW_LIMIT })}
          </button>}
        </KanbanColumn>
      })}
    </div>}

    <CreateTaskModal open={createOpen} onClose={() => setCreateOpen(false)} onCreated={handleCreated} />
    {selected && <TaskCardModal taskKey={selected.key} initialTitle={selected.title}
      onClose={() => setSelected(undefined)} onBoardReload={reload} />}
  </>
}

/** Ticket detail page: stage and actions, Mandate details, undelivered/delivered Inputs, subscribed Threads, and Assignments. */
import { useState, type ReactNode } from 'react'
import type { TicketTeamActivitySummary } from '../app/api.ts'
import { ApiError, usePoll, type TicketPageView } from './api.ts'
import { Button, DisclosureRow, Dot, Icon, Tag, type IconName } from './controls.tsx'
import { WatchdogAlert, WatchdogRecords } from './watchdog.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { decisionMark, reportDot, ticketMark } from './marks.ts'
import { usePanel } from './provider.tsx'
import { settingsRoute } from './route.ts'
import { Earlier, ThreadLine, automatedRuns } from './rows.tsx'
import { shortTemplate } from './source.tsx'
import { TicketTimeline } from './ticket-timeline.tsx'
import { VmMirrorLink } from './vm-session.tsx'
import { XDraftList } from './x-drafts.tsx'
import { actorName, cleanTitle, localized, readableMarkers, reasonLabel, valueLabel, when } from './text.ts'
import { ActionLink, ConfirmButton, ExternalLink, Hint, KeyValues, LabelValue, LoadState, MarkdownLite, PageHead, Section, SessionButton,
  StageMark, When } from './widgets.tsx'

type Input = TicketPageView['inputs'][number]
function InputLine({ input, earlier = [] }: { input: Input; earlier?: { id: string; at: string; preview: string }[] }) {
  const { t, navigate } = usePanel()
  const trigger = input.kind === 'trigger' ? input.trigger : undefined
  return <li className="dt-row">
    <Dot state={input.delivered ? 'idle' : 'warning'} label={input.delivered ? t('inputDelivered') : t('inputUndelivered')} />
    <div className="dt-row-main">
      {trigger ? <div className="dt-row-title"><button type="button" className="dt-open" onClick={() => navigate({ page: 'trigger',
        id: trigger.thread, query: { trigger: trigger.id } })}>
        {actorName(t, trigger.actor)}{t('labelSeparator')}{readableMarkers(t, trigger.preview) || t('empty')}
      </button></div> : <div className="dt-row-title">{valueLabel(t, 'input', input.kind)}</div>}
      <div className="dt-row-meta">{input.kind === 'trigger' && <span>{valueLabel(t, 'input', input.kind)}</span>}<When
        at={input.at} /></div>
      {(input.kind === 'text' || input.kind === 'note') && input.text && <div className="dt-row-quote"><MarkdownLite text={input.text} /></div>}
      {trigger?.handback && <Hint>{t('inputHandedBack', { reason: trigger.handback.reason })}</Hint>}
      <Earlier items={earlier} />
    </div>
  </li>
}
function InputList({ inputs }: { inputs: Input[] }) {
  const sender = (input: Input) => input.kind === 'trigger' && input.trigger && !input.trigger.human
    ? `${input.trigger.actor.source}:${input.trigger.actor.id}` : undefined
  const shown = (input: Input) => ({ id: input.id, at: input.at, preview: input.kind === 'trigger' ? input.trigger?.preview ?? '' : '' })
  return <ul className="dt-list">{automatedRuns(inputs, sender).map(run => <InputLine key={run.item.id} input={run.item}
    earlier={run.earlier.map(shown)} />)}</ul>
}

function Details({ icon, title, open = false, children }: { icon: IconName; title: ReactNode; open?: boolean; children: ReactNode }) {
  const [shown, setShown] = useState(open)
  return <DisclosureRow icon={<Icon name={icon} />} title={title} open={shown} onToggle={() => setShown(!shown)}>
    <div className="dt-disclosure-body">{children}</div>
  </DisclosureRow>
}
function Assignments({ ticket }: { ticket: TicketPageView }) {
  const { t } = usePanel()
  const report = (state: string) => t('assignmentReportShort', { state: valueLabel(t, 'report', state) })
  return <ul className="dt-list">{ticket.assignments.slice().reverse().map((item, index) => <li key={item.id} className="dt-row">
    <Dot state={item.state === 'running' ? reportDot(item.report?.state) : 'idle'} label={valueLabel(t, 'assignment', item.state)} />
    <div className="dt-row-main">
      <div className="dt-row-title">{t('assignmentNumber', { number: ticket.assignments.length - index })}</div>
      <div className="dt-row-meta">
        {/* A running Assignment whose worker reported a non-progress state has ended its turn; show that report as its tag and end its span there. */}
        {item.turnEndedAt && item.report ? <Tag tone="neutral">{report(item.report.state)}</Tag> : <Tag tone={item.state === 'running'
          ? 'info'
          : 'neutral'}>{valueLabel(t, 'assignment', item.state)}</Tag>}
        {item.state !== 'running' && item.report && <span>{report(item.report.state)}</span>}
        <span>{t('assignmentSpan', { from: when(item.startedAt ?? item.createdAt, t('lang')), to: when(item.endedAt ?? item.turnEndedAt,
          t('lang')) || t('now') })}</span>
        {item.endedReason && <span>{reasonLabel(t, item.endedReason)}</span>}
      </div>
    </div>
    {item.ref && item.ref !== ticket.sessionId && !ticket.vm && !ticket.vmEphemeral && <div className="dt-row-actions"><SessionButton variant="outline"
      sessionId={item.ref} /></div>}
  </li>)}</ul>
}
function MandateDetails({ ticket, actor }: { ticket: TicketPageView; actor: string }) {
  const { t, navigate } = usePanel()
  const { mandate, decision } = ticket
  const fact = (item: TicketPageView['basis']['facts'][number]): string => {
    if (item.name === 'mode' || item.name === 'addressed') return valueLabel(t, item.name, item.value)
    if (item.name === 'admission') return valueLabel(t, 'admissionCell', item.value)
    if (item.name === 'rules') return item.value.map(rule => rule.name).join(t('listSeparator'))
    return item.name === 'sender' ? item.value : t('yes')
  }
  // Omit `sender` when it matches `actor`, which is already shown on the status line.
  const facts = ticket.basis.facts.filter(item => !(item.name === 'sender' && item.value === actor))
  const direction = decision?.direction
  const rows: [string, ReactNode][] = decision ? [
    [t('term.trigger'), <button type="button" className="dt-trigger-link" onClick={() => navigate({ page: 'trigger', id: decision.thread,
      query: { trigger: decision.triggerIds[0] ?? '' } })}>
      <span className="dt-trigger-text">{readableMarkers(t, decision.preview) || t('empty')}</span>
      <span className="dt-row-meta"><span>{valueLabel(t, 'source', mandate.actor.source)} · {actor}</span><When at={decision.at} /></span>
    </button>],
    [t('term.decision'), <div className="dt-kv-stack">
      <span>{decisionMark(t, decision.outcome).label}</span>
      <Hint>{reasonLabel(t, decision.reason)}</Hint>
      {decision.rules.map(rule => <Hint key={rule.id}>{t(rule.matched ? 'ruleMatched' : 'ruleUnmatched', { rule: rule.name,
        reason: rule.reason })}</Hint>)}
      {direction && <Hint>{t('directionLine', { intent: t(direction.implementation_requested ? 'intentYes' : 'intentNo'),
        basis: valueLabel(t, 'targetBasis', direction.target_basis),
        design: t(direction.requires_design_decision ? 'designNeeded' : 'designNotNeeded') })} {t('directionEvidence',
          { evidence: direction.evidence })}</Hint>}
    </div>],
  ] : []
  const version = <button type="button" className="dt-textlink dt-mono" onClick={() => navigate(settingsRoute('eval',
    { version: mandate.policyVersion }))}>{mandate.policyVersion.slice(0, 8)}</button>
  return <Section title={t('mandateDetails')} icon="shield">
    <KeyValues rows={[...rows, [t('term.scope'), mandate.scope || t('empty')],
      ...facts.map((item): [string, string] => [valueLabel(t, 'basis', item.name), fact(item)]),
      [t('policyVersion'), version]]} />
  </Section>
}

function TicketTeamDetails({ activity }: { activity: TicketTeamActivitySummary }) {
  const { t, navigate } = usePanel()
  const summary = t('ticketTeamSummaryParts', {
    roles: activity.roles.length,
    distilled: activity.distilled.length,
  })
  return <Details icon="user" title={`${t('ticketTeamSectionTitle')} · ${summary}`}>
    <div className="dt-team-activity-box">
      <div className="dt-team-activity-group">
        <span className="dt-local-summary-label">{t('ticketTeamRolesHeading')}</span>
        <ul className="dt-team-activity-list">
          <li className="dt-team-activity-row">
            <div className="dt-team-activity-main">
              <span>{t('ticketTeamLeadLabel', { name: activity.workerName })}</span>
              <span className="dt-mono">{activity.workerAgentId}</span>
            </div>
            <Button variant="ghost" size="sm" onClick={() => navigate({ page: 'agents', id: activity.workerAgentId })}>
              {t('ticketTeamJumpAgent')}
            </Button>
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
            <Button variant="ghost" size="sm" onClick={() => navigate({ page: 'agents', id: role.agentId })}>
              {t('ticketTeamJumpAgent')}
            </Button>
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
            <Button variant="ghost" size="sm" onClick={() => navigate({ page: 'agents', id: item.agentId })}>
              {t('ticketTeamJumpAgent')}
            </Button>
          </li>)}
        </ul>
      </div>}
    </div>
  </Details>
}

export function TicketPage({ id }: { id: string }) {
  const { t, call, openVm } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET tickets/:id', { id }), [id])
  const after = async (request: Promise<unknown>) => { await request; await reload() }
  if (!data) return <><PageHead
    title={t('term.ticket')} />{error instanceof ApiError && error.missing ? <Hint>{t('ticketNotFound')}</Hint> : <LoadState
      error={error} loading />}</>
  const clean = cleanTitle(data.title)
  const status = ticketMark(t, data)
  const actor = actorName(t, data.mandate.actor)
  const undelivered = data.inputs.filter(input => !input.delivered)
  const failedText = /^(?:\w+Error|Error)\b[:：]/.test(data.summary)
  const failed = data.stage === 'person' && data.action === 'failed'
  const opening = data.threads.find(thread => thread.url)
  const ended = data.ended && (() => {
    const outcome = valueLabel(t, 'outcome', data.ended.outcome), reason = reasonLabel(t, data.ended.reason), time = when(data.ended.at,
      t('lang'))
    return reason ? t('endedAt', { time, outcome, reason }) : t('endedAtShort', { time, outcome })
  })()
  const channel = data.channels.find(item => item.url)
  const ephemeral = data.vmEphemeral
  const xThread = data.threads.find(thread => thread.source === 'x')
  return <>
    <PageHead title={clean}>
      {opening?.url && <ActionLink href={opening.url}>{t('openThread', { source: valueLabel(t, 'source', opening.source) })}</ActionLink>}
      {data.actions.retry && <ConfirmButton variant="outline" icon="refresh" label={t('retry')} title={t('retryTitle')}
        message={t('retryConfirm', { title: clean })}
        onConfirm={() => after(call('POST tickets/:id/retry', { id }))} />}
      {data.sessionId && !data.vm && !data.vmEphemeral && <SessionButton variant="outline" sessionId={data.sessionId} />}
      {data.actions.accept && <ConfirmButton variant="outline" icon="review" label={t('acceptTicket')} title={t('acceptTicketTitle')}
        message={t('acceptTicketConfirm', { title: clean })}
        onConfirm={() => after(call('POST tickets/:id/accept', { id, body: { by: 'owner' } }))} />}
      {data.actions.promote && <ConfirmButton variant="outline" icon="review" label={t('speculativePromote')} title={t('speculativePromoteTitle')}
        message={t('speculativePromoteConfirm', { title: clean })}
        onConfirm={() => after(call('POST tickets/:id/promote', { id, body: { by: 'owner' } }))} />}
      {data.actions.discard && <ConfirmButton variant="outline" icon="trash" label={t('speculativeDiscard')} title={t('speculativeDiscardTitle')}
        message={t('speculativeDiscardConfirm', { title: clean })}
        onConfirm={() => after(call('POST tickets/:id/discard', { id, body: { by: 'owner' } }))} />}
      {data.actions.remove && <ConfirmButton variant="outline" icon="trash" label={t('removeTicket')} title={t('removeTicketTitle')}
        message={t('removeTicketConfirm', { title: clean })}
        onConfirm={() => after(call('POST tickets/:id/delete', { id, body: { by: 'owner' } }))} />}
      {data.actions.stop && <ConfirmButton variant="outline" icon="stop" label={t('stop')} title={t('stopConfirmTitle')}
        message={t('stopConfirm', { title: clean })}
        onConfirm={() => after(call('POST tickets/:id/stop', { id }))} />}
      {data.pull && <ActionLink href={data.pull.url}>{t('pullLink', { number: data.pull.number, state: t(`pullState_${data.pull.state}` as never) })}</ActionLink>}
    </PageHead>
    {error && <LoadState error={error} loading={false} />}
    <div className="dt-row-meta dt-status-line">
      <StageMark state={status.dot} icon={status.icon} label={status.label} />
      {data.vm && (openVm
        ? <button type="button" className="dt-vm-chip dt-mono"
          title={ephemeral ? t('ticketVmEphemeralTitle', { vm: data.vm, template: ephemeral.template }) : t('vmTagTitle', { vm: data.vm })}
          onClick={() => openVm(data.vm, 'overview')}>{t('localOpenVm', { vm: data.vm })}
          {ephemeral && <Tag tone="info">{t('ticketVmEphemeralTag')}</Tag>}</button>
        : <Tag tone="quiet" title={t('vmTagTitle', { vm: data.vm })}>{data.vm}{ephemeral ? ` · ${t('ticketVmEphemeralTag')}` : ''}</Tag>)}
      {!data.vm && ephemeral && (ephemeral.reclaimedAt
        ? <Tag tone="quiet" title={t('ticketVmReclaimedTitle', { template: ephemeral.template, time: when(ephemeral.reclaimedAt, t('lang')) })}>
          {t('ticketVmReclaimed', { template: shortTemplate(ephemeral.template) })}</Tag>
        : <Tag tone="neutral" title={ephemeral.template}>{t('ticketVmPending', { template: shortTemplate(ephemeral.template) })}</Tag>)}
      {data.speculative && <Tag tone="quiet">{t('speculativeTag', {
        state: t(`speculativeState_${data.speculative.state}`), used: String(data.speculative.stepsUsed ?? 0), max: String(data.speculative.maxSteps) })}</Tag>}
      <LabelValue label={t('ticketMandateLabel')} value={valueLabel(t, 'strength', data.mandate.strength)} />
      <LabelValue label={t('ticketActorLabel')} value={`${valueLabel(t, 'source', data.mandate.actor.source)} · ${actor}`} />
      <LabelValue label={t('ticketUpdatedLabel')} value={when(data.updatedAt, t('lang'))} />
    </div>
    {ended && <Hint>{ended}</Hint>}
    {(data.speculative?.state === 'running' || data.speculative?.state === 'draft_ready') && <p className="dt-banner" data-speculative={data.speculative.state}>
      <span className="dt-banner-label">{t(`speculativeState_${data.speculative.state}`)}</span>{t('speculativeBanner')}
    </p>}
    {data.speculative?.state === 'discarded' && data.speculative.archiveFile && <Hint>
      {t('speculativeArchived', { file: data.speculative.archiveFile })}</Hint>}
    {/* A stopped worker is already explained by the blocked banner below; only an observed one needs its own alert. */}
    {(data.watchdog?.active?.action === 'observed' || data.watchdog?.active?.action === 'nudged') && <WatchdogAlert badge={data.watchdog.active} />}
    {/* A VM ticket's worker Session comes first (stage 4): it is where the work is seen, live. */}
    {data.vm && data.sessionId && <Section title={t('vmSessionSection', { vm: data.vm })} icon="message">
      <VmMirrorLink vm={data.vm} session={data.sessionId} /></Section>}
    {data.attention && <div className="dt-banner"><span className="dt-banner-label">{t('attentionPrefix')}</span><MarkdownLite
      text={data.attention.question} />
      {channel && <div className="dt-banner-actions">
        <ActionLink href={channel.url} icon="message">{t('answerIn', { source: valueLabel(t, 'source', channel.source) })}</ActionLink>
      </div>}</div>}
    {/* Ordinary progress stays in the Session/Channels; only a report that halted work (blocked/failed) is shown here. */}
    {data.actions.retry && data.summary && <p className={`dt-banner${failed ? ' dt-danger' : ''}${failedText ? ' dt-mono' : ''}`}>
      <span className="dt-banner-label">{t(failed ? 'failedPrefix' : 'blockedPrefix')}</span>{data.summary}
    </p>}
    {data.deliveryError && <p className="dt-banner dt-danger dt-mono">
      <span className="dt-banner-label">{t('deliveryFailedPrefix')}</span>{data.deliveryError}
    </p>}
    <MandateDetails ticket={data} actor={actor} />
    {(xThread || data.mandate.actor.source === 'x') && <Section title={t('xDrafts.title')} icon="message">
      <div data-ticket-x-drafts={data.id}><XDraftList filter={{ ticketId: data.id }} fallback={xThread ? { threadKey: xThread.key } : undefined}
        empty={t('xDrafts.empty')} /></div></Section>}
    {undelivered.length > 0 && <Section title={t('undeliveredInputs')} count={undelivered.length}>
      <Hint>{data.deliveryError ? t('inputRetryHint') : data.paused ? t('inputPausedHint') : t('inputWaitingHint')}</Hint>
      <InputList inputs={undelivered} />
    </Section>}
    {data.threads.length > 0 && <Section title={t('subscribedThreads')} count={data.threads.length}>
      <ul className="dt-list">{data.threads.map(thread => <ThreadLine key={thread.key} thread={thread} ticketId={data.id}
        context={thread.context} />)}</ul>
    </Section>}
    <div className="dt-details">
      <TicketTimeline ticketId={data.id} sessions={!data.vm && !data.vmEphemeral} />
      {data.teamActivity && <TicketTeamDetails activity={data.teamActivity} />}
      {data.watchdog?.events.length ? <Details icon="alert" title={t('watchdogRecords', { count: data.watchdog.events.length })}>
        <WatchdogRecords events={data.watchdog.events} /></Details> : null}
      {/* A single Assignment adds nothing beyond the status line; list Assignments only once work has been resumed or handed over. */}
      {data.assignments.length > 1 && <Details icon="queue" title={`${t('term.assignment')} · ${data.assignments.length}`} open><Assignments
        ticket={data} /></Details>}
      {data.environment.length > 0 && <Details icon="settings" title={t('term.environment')}>
        <table className="dt-table"><tbody>{data.environment.map(variable => <tr key={variable.key} title={localized(t,
          variable.description)}>
          <td className="dt-mono">{variable.key}</td><td className="dt-mono">{variable.value || <span
            className="dt-hint">{t('empty')}</span>}</td>
        </tr>)}</tbody></table>
      </Details>}
      <Details icon="message" title={t('term.channel')}>
        <ul className="dt-plain-list">{data.channels.map((item, index) => <li key={index}>
          <ExternalLink href={item.url} icon={item.source === 'github' ? 'pull' : 'message'}>{localized(t, item.label)}</ExternalLink>
        </li>)}</ul>
      </Details>
      {data.inputs.length > undelivered.length && <Details icon="inbox" title={t('deliveredInputs',
        { count: data.inputs.length - undelivered.length })}>
        <InputList inputs={data.inputs.filter(input => input.delivered)} />
      </Details>}
      <Details icon="hash" title={t('identifiers')}>
        <KeyValues rows={[[t('ticketId'), <span className="dt-mono">{data.id}</span>], [t('executionDirectory'), <span
          className="dt-mono">{data.directory ?? t('empty')}</span>]]} />
      </Details>
    </div>
    {data.actions.stop && <div className="dt-danger-zone">
      <span className="dt-hint">{t('stopHint')}</span>
      <ConfirmButton variant="outline" label={t('stop')} title={t('stopConfirmTitle')} message={t('stopConfirm', { title: clean })}
        onConfirm={() => after(call('POST tickets/:id/stop', { id }))} />
    </div>}
  </>
}

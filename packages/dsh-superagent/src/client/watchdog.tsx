/** Watchdog marks: shown only when a Ticket has watchdog records; a healthy Ticket renders nothing. */
import type { WatchdogAction, WatchdogBadge, WatchdogEvent } from '../app/api.ts'
import { usePanel } from './provider.tsx'
import type { T } from './text.ts'
import { When } from './widgets.tsx'

const tone = (action: WatchdogAction) => action === 'circuit_broken' ? 'danger' : action === 'on_track' ? 'success' : 'warning'

/** One compact board badge: the action, with its signal and reason as the tooltip. */
export function WatchdogKanbanTag({ badge }: { badge: WatchdogBadge }) {
  const { t } = usePanel()
  return <span className="dt-kanban-tag dt-kanban-tag-watchdog" data-tone={tone(badge.action)}
    title={`${t(`watchdogSignal_${badge.signal}`)} · ${badge.reason}`}>{t(`watchdogAction_${badge.action}`)}</span>
}

/** The one-line alert of an observed (not stopped) worker: signal and reason. */
export function WatchdogAlert({ badge }: { badge: WatchdogBadge }) {
  const { t } = usePanel()
  return <p className="dt-banner dt-watchdog-alert">
    <span className="dt-banner-label">{t('watchdogAlertPrefix')}</span>{t(`watchdogSignal_${badge.signal}`)} · {badge.reason}
  </p>
}

function evidence(t: T, { evidence: e }: WatchdogEvent): string[] {
  return [
    e.steps !== undefined && t('watchdogEvidence_steps', { count: String(e.steps) }),
    e.silentSeconds !== undefined && t('watchdogEvidence_silent', { seconds: String(e.silentSeconds) }),
    e.tool && t('watchdogEvidence_tool', { tool: e.tool }),
    e.repeatCount !== undefined && t('watchdogEvidence_repeat', { count: String(e.repeatCount) }),
    e.stopConfirmed !== undefined && t(e.stopConfirmed ? 'watchdogEvidence_stopConfirmed' : 'watchdogEvidence_stopUnconfirmed'),
    e.semantic && t('watchdogEvidence_semantic'),
    e.fallback && t('watchdogEvidence_fallback'),
  ].filter((item): item is string => Boolean(item))
}

/** Newest-first list of watchdog records. */
export function WatchdogRecords({ events }: { events: readonly WatchdogEvent[] }) {
  const { t } = usePanel()
  return <ul className="dt-watchdog-list">{events.slice().reverse().map(event => {
    const facts = evidence(t, event)
    return <li key={event.id} className="dt-watchdog-row">
      <div className="dt-row-meta">
        <span className="dt-tag" data-tone={tone(event.action)}>{t(`watchdogAction_${event.action}`)}</span>
        <span>{t(`watchdogSignal_${event.signal}`)}</span>
        <When at={event.at} />
      </div>
      <div className="dt-watchdog-reason">{event.reason}</div>
      {event.evidence.guidance && <div className="dt-watchdog-guidance">{t('watchdogEvidence_guidance', { text: event.evidence.guidance })}</div>}
      {facts.length > 0 && <div className="dt-row-meta">{facts.map(item => <span key={item}>{item}</span>)}</div>}
    </li>
  })}</ul>
}

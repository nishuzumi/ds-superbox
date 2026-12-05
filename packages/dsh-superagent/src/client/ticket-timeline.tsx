/** Ticket detail: collapsed "Trace & usage" disclosure; fetches `GET tickets/:id/timeline` only once opened. */
import { useEffect, useState, type ReactNode } from 'react'
import type { TicketTimelineEvent, TicketTimelineView } from '../app/api.ts'
import { Button, DisclosureRow, Icon, Tag } from './controls.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { usePanel } from './provider.tsx'
import { errorText, when } from './text.ts'
import { ExternalLink, Hint, SessionButton } from './widgets.tsx'

type Usage = NonNullable<TicketTimelineEvent['usage']>
type Role = TicketTimelineView['roles'][number]

export function formatTokens(value: number): string {
  if (value < 1000) return String(value)
  return value < 1_000_000 ? `${(value / 1000).toFixed(1)}k` : `${(value / 1_000_000).toFixed(2)}M`
}
export function formatDuration(ms: number | undefined): string {
  if (ms === undefined) return '—'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

export function formatPct(pct: number): string {
  return `${Number(pct.toFixed(1))}%`
}

function ContextBar({ pct }: { pct?: number }) {
  return <span className="dt-tl-bar" aria-hidden><span className="dt-tl-bar-fill" data-high={(pct ?? 0) >= 80 || undefined}
    style={{ width: `${Math.min(100, Math.max(0, pct ?? 0))}%` }} /></span>
}
function contextText(tokens?: number, window?: number, pct?: number) {
  if (tokens === undefined) return '—'
  return `${formatTokens(tokens)}${window ? ` / ${formatTokens(window)}` : ''}${pct !== undefined ? ` (${formatPct(pct)})` : ''}`
}

function Kpi({ label, value, sub, children }: { label: string; value: string; sub?: string; children?: ReactNode }) {
  return <div className="dt-tl-kpi"><span className="dt-tl-kpi-label">{label}</span><span className="dt-tl-kpi-value">{value}</span>
    {children}{sub && <span className="dt-tl-kpi-sub">{sub}</span>}</div>
}

function RoleRow({ role }: { role: Role }) {
  const { t } = usePanel()
  const na = !role.usageAvailable
  return <tr data-tl-role={role.roleId} data-usage={na ? 'unavailable' : undefined}>
    <td><span className="dt-tl-role">{role.label}<Tag tone={role.kind === 'orchestrator' ? 'info' : role.kind === 'lead' ? 'neutral' : 'quiet'}>
      {t(`timelineKind_${role.kind}` as DshSuperagentKey)}</Tag></span></td>
    <td className="dt-mono">{role.model ?? '—'}</td>
    {na ? <td colSpan={3} className="dt-hint" title={t('timelineUsageUnavailableHint')}>— · {t('timelineUsageUnavailable')}</td> : <>
      <td>{role.turns} / {role.toolCalls}</td>
      <td><span className="dt-tl-ctx"><ContextBar pct={role.peakContextPct} />{contextText(role.peakContextTokens, role.contextWindow,
        role.peakContextPct)}{role.compactions > 0 && <span className="dt-hint">{t('timelineCompactions', { count: role.compactions })}</span>}</span></td>
      <td>{formatTokens(role.inputTokens)} / {formatTokens(role.outputTokens)}{role.cacheHitPct !== undefined
        && <span className="dt-hint"> · {formatPct(role.cacheHitPct)}</span>}</td>
    </>}
    <td>{role.sessionId ? <SessionButton sessionId={role.sessionId} label={t('timelineOpen')} /> : null}</td>
  </tr>
}

function UsageDetail({ usage }: { usage: Usage }) {
  const { t } = usePanel()
  const rows: [string, number][] = [['inputTokens', usage.inputTokens], ['cacheReadTokens', usage.cacheReadTokens],
    ['cacheWriteTokens', usage.cacheWriteTokens], ['outputTokens', usage.outputTokens], ['reasoningTokens', usage.reasoningTokens],
    ['compactions', usage.compactions]]
  return <div className="dt-tl-usage-detail" data-tl-usage-detail>
    <dl className="dt-tl-usage-grid">{rows.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value.toLocaleString()}</dd></div>)}</dl>
    {usage.topTools.length > 0 && <div className="dt-tl-tools">{t('timelineTopTools')}{usage.topTools.map(tool => <Tag key={tool.name} tone="quiet">
      {tool.name} ×{tool.count}</Tag>)}</div>}
  </div>
}

function EventRow({ event, roles }: { event: TicketTimelineEvent; roles: Map<string, string> }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  const usage = event.usage
  return <li className="dt-tl-event" data-tl-event={event.id}>
    <span className="dt-tl-dot" data-tone={event.tone} />
    <div className="dt-tl-event-main">
      <div className="dt-tl-event-head">
        <span className="dt-tl-event-title">{event.title}</span>
        {event.roleId && <Tag tone="quiet">{roles.get(event.roleId) ?? event.roleId}</Tag>}
        {event.model && <Tag tone="outline">{event.model}</Tag>}
        {usage && <Tag tone="quiet">{t('timelineUsageBadge', { tokens: formatTokens(usage.totalTokens),
          context: contextText(usage.peakContextTokens, usage.contextWindow, usage.peakContextPct) })}</Tag>}
      </div>
      {event.detail && <div className="dt-tl-event-detail">{event.detail}</div>}
      <div className="dt-row-meta">
        <span>{when(event.at, t('lang'))}</span>
        {event.durationMs !== undefined && <span>{formatDuration(event.durationMs)}</span>}
        {event.url && /^https?:\/\//i.test(event.url) && <ExternalLink href={event.url}>{t('timelineLink')}</ExternalLink>}
        {event.sessionId && <SessionButton sessionId={event.sessionId} label={t('timelineOpen')} />}
        {usage && <button type="button" className="dt-textlink dt-tl-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          {t(open ? 'timelineHideDetail' : 'timelineShowDetail')}</button>}
      </div>
      {open && usage && <UsageDetail usage={usage} />}
    </div>
  </li>
}

function TimelineBody({ data }: { data: TicketTimelineView }) {
  const { t } = usePanel()
  const roles = new Map(data.roles.map(role => [role.roleId, role.label]))
  const peakRole = data.peakContextRole ? roles.get(data.peakContextRole) ?? data.peakContextRole : undefined
  return <div className="dt-tl" data-tl-loaded={data.ticketId}>
    <div className="dt-tl-kpis">
      <Kpi label={t('timelineTokens')} value={formatTokens(data.totalTokens)} sub={t('timelineTokensSub', { input: formatTokens(data.inputTokens),
        output: formatTokens(data.outputTokens), reasoning: formatTokens(data.reasoningTokens),
        cache: data.cacheHitPct === undefined ? '—' : formatPct(data.cacheHitPct) })} />
      <Kpi label={t('timelineContext')} value={contextText(data.peakContextTokens, data.peakContextWindow, data.peakContextPct)}
        sub={[t('timelineCompactions', { count: data.totalCompactions }), peakRole].filter(Boolean).join(' · ')}>
        <ContextBar pct={data.peakContextPct} /></Kpi>
      <Kpi label={t('timelineTeam')} value={t('timelineTeamValue', { sessions: data.sessionCount, turns: data.totalTurns, tools: data.totalToolCalls })}
        sub={data.teamRoleCount > 0 ? `Team ×${data.teamRoleCount}` : undefined} />
      <Kpi label={t('timelineDuration')} value={formatDuration(data.totalDurationMs)} sub={t('timelineEvents', { count: data.events.length })} />
    </div>
    {data.phases.length > 0 && <div className="dt-tl-phases" data-tl-phases>{data.phases.map((phase, index) => <span key={index}
      className="dt-tl-phase" data-kind={phase.kind} style={{ flexGrow: Math.max(phase.pct, 1) }}
      title={`${t(`timelinePhase_${phase.kind}` as DshSuperagentKey)} · ${formatDuration(phase.durationMs)} (${formatPct(phase.pct)})`} />)}</div>}
    {data.roles.length > 0 && <div className="dt-scroll-x"><table className="dt-table dt-tl-roles">
      <thead><tr><th>{t('timelineRole')}</th><th>{t('timelineModel')}</th><th>{t('timelineTurns')}</th><th>{t('timelineContext')}</th>
        <th>{t('timelineTokenCols')}</th><th /></tr></thead>
      <tbody>{data.roles.map(role => <RoleRow key={role.roleId} role={role} />)}</tbody>
    </table></div>}
    {data.events.length ? <ol className="dt-tl-events">{data.events.map(event => <EventRow key={event.id} event={event} roles={roles} />)}</ol>
      : <Hint>{t('timelineEmpty')}</Hint>}
  </div>
}

/** Lazy-loaded ticket trace and usage disclosure; VM mirror session IDs are resolved server-side so any non-empty sessionId opens directly. */
export function TicketTimeline({ ticketId }: { ticketId: string }) {
  const { t, call } = usePanel()
  const [open, setOpen] = useState(false)
  const [nonce, setNonce] = useState(0)
  const [state, setState] = useState<{ data?: TicketTimelineView; error?: string; loading: boolean }>({ loading: false })
  useEffect(() => {
    if (!open) return
    let live = true
    setState(previous => ({ ...previous, loading: true, error: undefined }))
    call('GET tickets/:id/timeline', { id: ticketId }).then(data => { if (live) setState({ data, loading: false }) },
      (error: unknown) => { if (live) setState(previous => ({ ...previous, error: errorText(error), loading: false })) })
    return () => { live = false }
  }, [open, nonce, ticketId, call])
  const data = state.data?.ticketId === ticketId ? state.data : undefined
  return <DisclosureRow icon={<Icon name="queue" />} title={t('timelineTitle')} open={open} onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body" data-ticket-timeline={ticketId}>
      <div className="dt-tl-toolbar">
        <span className="dt-hint" role="status">{state.loading ? t('loading') : ''}</span>
        <Button variant="ghost" size="sm" icon={<Icon name="refresh" size={14} />} disabled={state.loading}
          onClick={() => setNonce(nonce + 1)}>{t('timelineRefresh')}</Button>
      </div>
      {state.error && <p className="dt-error" role="alert">{state.error}</p>}
      {data && <TimelineBody data={data} />}
    </div>
  </DisclosureRow>
}

// @vitest-environment jsdom
// Watchdog marks: the Executor setting, the board badge, the card dialog and the Ticket page; a healthy Ticket shows none.
import { expect, it } from 'vitest'
import type { WatchdogEvent, WatchdogTicketView } from '../src/app/api.ts'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, all, find, click, text, at } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

const event = (action: WatchdogEvent['action'], fields: Partial<WatchdogEvent> = {}): WatchdogEvent => ({ id: `w-${action}`,
  ticketId: 't1', assignmentId: 'a1', action, signal: 'repeat_loop', at: '2026-09-23T03:00:00Z',
  reason: 'The same tool and arguments keep repeating.', evidence: { tool: 'bash', repeatCount: 5 }, ...fields })
const view = (latest: WatchdogEvent, earlier: WatchdogEvent[] = []): WatchdogTicketView => {
  const { action, signal, at: when, reason } = latest
  return { events: [...earlier, latest], active: { action, signal, at: when, reason } }
}

it('saves the watchdog mode with the Executor settings', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  await click(zh.watchdogMode_auto)
  await click(zh.save)
  expect(server.settings.executor.watchdogMode).toBe('auto')
  await click(zh.watchdogMode_off)
  await click(zh.save)
  expect(server.settings.executor.watchdogMode).toBe('off')
})

it('shows a badge only on the watched card, and the alert and records only in its dialog', async () => {
  const observed = view(event('observed'))
  server.overviewTasks = [
    { key: 'ticket:t1', id: 'ticket:t1', ticketId: 't1', source: 'telegram', title: '卡住的任务', at: '2026-09-23T02:00:00Z',
      updatedAt: '2026-09-23T03:00:00Z', column: 'working', stageKind: 'working', watchdog: observed.active },
    { key: 'ticket:t2', id: 'ticket:t2', ticketId: 't2', source: 'telegram', title: '健康任务', at: '2026-09-23T01:00:00Z',
      updatedAt: '2026-09-23T02:00:00Z', column: 'working', stageKind: 'working' },
  ]
  const page = (id: string, title: string, watchdog?: WatchdogTicketView) => ({ key: `ticket:${id}`, source: 'telegram', title,
    at: '2026-09-23T02:00:00Z', updatedAt: '2026-09-23T03:00:00Z', column: 'working' as const, stageKind: 'working' as const, entries: [],
    latestTicket: { id, ended: null, column: 'working' as const, stageKind: 'working' as const, summary: '', canAccept: false, canPromote: false, canDiscard: false,
      ...watchdog ? { watchdog } : {} } })
  server.overviewPages = { 'ticket:t1': page('t1', '卡住的任务', observed), 'ticket:t2': page('t2', '健康任务') }
  await mount()
  await click(zh['tab.local'])
  expect(all('[data-task-key="ticket:t2"] .dt-kanban-tag-watchdog')).toHaveLength(0)
  expect(all('[data-task-key="ticket:t1"] .dt-kanban-tag-watchdog').map(tag => tag.textContent)).toEqual([zh.watchdogAction_observed])

  await click(document.querySelector<HTMLButtonElement>('[data-task-key="ticket:t2"]')!)
  expect(text()).not.toContain(zh.watchdogAlertPrefix)
  expect(text()).not.toContain('看门狗记录')
  await click(zh.localClose)

  await click(document.querySelector<HTMLButtonElement>('[data-task-key="ticket:t1"]')!)
  const modal = document.querySelector('[role="dialog"]')!
  expect(modal.querySelector('.dt-watchdog-alert')?.textContent).toBe(`${zh.watchdogAlertPrefix}${zh.watchdogSignal_repeat_loop} · The same tool and arguments keep repeating.`)
  expect(modal.querySelector('.dt-watchdog-list')).toBeNull()
  await click('看门狗记录 · 1')
  expect(modal.querySelector('.dt-watchdog-row')?.textContent).toContain('工具 bash')
  expect(modal.querySelector('.dt-watchdog-row')?.textContent).toContain('重复 5 次')
})

it('keeps a healthy Ticket page free of watchdog marks', async () => {
  at({ page: 'execution', id: 't1' })
  await mount()
  expect(document.querySelector('.dt-watchdog-alert')).toBeNull()
  expect(text()).not.toContain('看门狗')
})

it('alerts on an observed Ticket and lists its records under the details', async () => {
  server.ticketDetails.t1 = { ...server.ticketDetails.t1!, watchdog: view(event('observed', { signal: 'stalled',
    reason: 'Worker activity timed out.', evidence: { silentSeconds: 612 } })) }
  at({ page: 'execution', id: 't1' })
  await mount()
  expect(all('.dt-watchdog-alert').map(alert => alert.textContent)).toEqual([`${zh.watchdogAlertPrefix}${zh.watchdogSignal_stalled} · Worker activity timed out.`])
  await click('看门狗记录 · 1')
  expect(document.querySelector('.dt-watchdog-row')?.textContent).toContain('静默 612 秒')
})

it('leaves a circuit-broken Ticket to its blocked banner alone and still lists the records, newest first', async () => {
  const t1 = server.ticketDetails.t1!
  const broken = event('circuit_broken', { id: 'w2', at: '2026-09-23T04:00:00Z', signal: 'step_limit', reason: 'Worker reached 80 steps.',
    evidence: { steps: 80, stopConfirmed: true } })
  server.ticketDetails.t1 = { ...t1, stage: 'person', action: 'blocked', summary: 'Watchdog: Worker reached 80 steps.',
    actions: { ...t1.actions, retry: true }, watchdog: view(broken, [event('observed')]) }
  at({ page: 'execution', id: 't1' })
  await mount()
  expect(document.querySelector('.dt-watchdog-alert')).toBeNull()
  expect(all('.dt-banner').filter(banner => banner.textContent?.includes('Worker reached 80 steps.'))).toHaveLength(1)
  await click('看门狗记录 · 2')
  const rows = all('.dt-watchdog-row')
  expect(rows.map(row => row.querySelector('.dt-tag')?.textContent)).toEqual([zh.watchdogAction_circuit_broken, zh.watchdogAction_observed])
  expect(rows[0]?.textContent).toContain('80 步')
  expect(rows[0]?.textContent).toContain('已确认停机')
})

it('keeps an on-track Ticket free of the board badge and the alert, with the record only in the collapsed list', async () => {
  const onTrack = event('on_track', { signal: 'progress_check', reason: 'Steady progress on the plan.', evidence: { semantic: true } })
  const healthy = { events: [onTrack] }
  server.overviewTasks = [{ key: 'ticket:t1', id: 'ticket:t1', ticketId: 't1', source: 'telegram', title: '推进中', at: '2026-09-23T02:00:00Z',
    updatedAt: '2026-09-23T03:00:00Z', column: 'working', stageKind: 'working' }]
  server.overviewPages = { 'ticket:t1': { key: 'ticket:t1', source: 'telegram', title: '推进中', at: '2026-09-23T02:00:00Z',
    updatedAt: '2026-09-23T03:00:00Z', column: 'working', stageKind: 'working', entries: [],
    latestTicket: { id: 't1', ended: null, column: 'working', stageKind: 'working', summary: '', canAccept: false, canPromote: false, canDiscard: false, watchdog: healthy } } }
  await mount()
  await click(zh['tab.local'])
  expect(all('.dt-kanban-tag-watchdog')).toHaveLength(0)
  await click(document.querySelector<HTMLButtonElement>('[data-task-key="ticket:t1"]')!)
  const modal = document.querySelector('[role="dialog"]')!
  expect(modal.querySelector('.dt-watchdog-alert')).toBeNull()
  await click('看门狗记录 · 1')
  const row = modal.querySelector('.dt-watchdog-row')!
  expect(row.querySelector('.dt-tag')?.textContent).toBe(zh.watchdogAction_on_track)
  expect(row.querySelector('.dt-tag')?.getAttribute('data-tone')).toBe('success')
})

it('badges and alerts a nudged Ticket and shows its guidance in the records', async () => {
  const nudged = view(event('nudged', { signal: 'progress_check', reason: 'Drifting from the mandate.',
    evidence: { semantic: true, guidance: 'Return to the failing test.' } }))
  server.overviewTasks = [{ key: 'ticket:t1', id: 'ticket:t1', ticketId: 't1', source: 'telegram', title: '跑偏', at: '2026-09-23T02:00:00Z',
    updatedAt: '2026-09-23T03:00:00Z', column: 'working', stageKind: 'working', watchdog: nudged.active }]
  await mount()
  await click(zh['tab.local'])
  expect(all('[data-task-key="ticket:t1"] .dt-kanban-tag-watchdog').map(tag => tag.textContent)).toEqual([zh.watchdogAction_nudged])

  server.ticketDetails.t1 = { ...server.ticketDetails.t1!, watchdog: nudged }
  at({ page: 'execution', id: 't1' })
  await mount()
  expect(all('.dt-watchdog-alert').map(alert => alert.textContent)).toEqual([`${zh.watchdogAlertPrefix}${zh.watchdogSignal_progress_check} · Drifting from the mandate.`])
  await click('看门狗记录 · 1')
  const row = document.querySelector('.dt-watchdog-row')!
  expect(row.querySelector('.dt-watchdog-guidance')?.textContent).toBe('纠偏：Return to the failing test.')
  expect(row.textContent).toContain(zh.watchdogEvidence_semantic)
})

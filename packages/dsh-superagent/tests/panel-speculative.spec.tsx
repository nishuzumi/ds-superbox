// @vitest-environment jsdom
// Speculative execution: the Eval settings, the board badge, the card dialog actions and the Ticket page actions.
import { expect, it } from 'vitest'
import type { TicketSpeculative } from '../src/app/api.ts'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, all, find, click, text, at, type } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

const draft = (state: TicketSpeculative['state'], fields: Partial<TicketSpeculative> = {}): TicketSpeculative => ({ state, maxSteps: 15,
  maxMinutes: 10, stepsUsed: 4, startedAt: '2026-11-23T01:00:00Z', ...fields })
const field = (label: string) => document.getElementById(find(label, 'label').getAttribute('for')!) as HTMLInputElement

it('saves the speculative mode with its trigger, keywords, budget and ready note', async () => {
  await mount()
  await click(zh['tab.eval'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(text()).not.toContain(zh.speculativeSettings)
  await click(zh['mode.speculative'])
  await click(zh.speculativeTrigger_at)
  await type(field(zh.speculativeKeywords), 'bug，CI, bug, ,报错')
  await type(field(zh.speculativeMaxSteps), '20')
  await type(field(zh.speculativeMaxMinutes), '5')
  await click(find(zh.speculativeNotifyReady, '[role="switch"]'))
  await click(zh.save)
  expect(server.settings.eval.mode).toBe('speculative')
  expect(server.settings.eval.speculative).toEqual({ triggerMode: 'at', keywords: ['bug', 'CI', '报错'], maxSteps: 20, maxMinutes: 5,
    notifyReady: true })
})

it('badges a drafting card and promotes or discards it from its dialog', async () => {
  const page = (id: string, speculative: TicketSpeculative) => ({ key: `ticket:${id}`, source: 'telegram', title: `草稿 ${id}`,
    at: '2026-11-23T01:00:00Z', updatedAt: '2026-11-23T01:05:00Z', column: 'working' as const, stageKind: 'working' as const, entries: [],
    speculative, latestTicket: { id, ended: null, column: 'working' as const, stageKind: 'working' as const, summary: '', canAccept: false,
      canPromote: true, canDiscard: true, speculative } })
  const card = (id: string, speculative: TicketSpeculative) => ({ key: `ticket:${id}`, id: `ticket:${id}`, ticketId: id, source: 'telegram',
    title: `草稿 ${id}`, at: '2026-11-23T01:00:00Z', updatedAt: '2026-11-23T01:05:00Z', column: 'working' as const,
    stageKind: 'working' as const, speculative })
  server.overviewTasks = [card('s1', draft('running')), card('s2', draft('draft_ready'))]
  server.overviewPages = { 'ticket:s1': page('s1', draft('running')), 'ticket:s2': page('s2', draft('draft_ready')) }
  await mount()
  await click(zh['tab.local'])
  expect(all('[data-task-key="ticket:s1"] [data-speculative]').map(tag => tag.textContent)).toEqual([zh.speculativeState_running])
  expect(all('[data-task-key="ticket:s2"] [data-speculative]').map(tag => tag.textContent)).toEqual([zh.speculativeState_draft_ready])
  expect(all('.dt-kanban-card button')).toHaveLength(0)

  await click(document.querySelector<HTMLButtonElement>('[data-task-key="ticket:s1"]')!)
  const modal = document.querySelector('[role="dialog"]')!
  expect(modal.querySelector('.dt-banner[data-speculative]')?.textContent).toContain('步数 4/15')
  expect(modal.querySelector('#dt-local-followup')).toBeNull()
  await click(zh.speculativePromote)
  expect(server.overviewPages['ticket:s1']!.speculative?.state).toBe('promoted')
  expect(modal.querySelector('.dt-banner[data-speculative]')).toBeNull()
  expect(modal.querySelector('#dt-local-followup')).not.toBeNull()
  await click(zh.localClose)

  await click(document.querySelector<HTMLButtonElement>('[data-task-key="ticket:s2"]')!)
  await click(zh.speculativeDiscard)
  expect(server.overviewPages['ticket:s2']!.speculative?.state).toBe('discarded')
  expect(text()).not.toContain(zh.speculativePromote)
  expect(document.querySelector('#dt-local-followup')).toBeNull()
})

it('promotes a drafting Ticket from its page and shows the archive of a discarded one', async () => {
  const t1 = server.ticketDetails.t1!
  server.ticketDetails.t1 = { ...t1, speculative: draft('draft_ready'), actions: { ...t1.actions, retry: false, stop: false, promote: true,
    discard: true } }
  server.tickets.open = server.tickets.open.map(row => row.id === 't1' ? { ...row, speculative: draft('draft_ready') } : row)
  at({ page: 'execution', id: 't1' })
  await mount()
  expect(document.querySelector('.dt-status-line')?.textContent).toContain('草稿就绪 · 步数 4/15')
  expect(document.querySelector('.dt-banner[data-speculative]')?.textContent).toContain(zh.speculativeBanner)
  await click(find(zh.speculativePromote, '.dt-page-head button'))
  await click(zh.confirm)
  expect(server.ticketDetails.t1!.speculative?.state).toBe('promoted')

  server.ticketDetails.t1 = { ...t1, speculative: draft('discarded', { archiveFile: 'archive/t1.jsonl' }) }
  at({ page: 'execution', id: 't1' })
  await mount()
  expect(text()).toContain('排查线索已归档至 archive/t1.jsonl')
  expect(document.querySelector('.dt-banner[data-speculative]')).toBeNull()
})

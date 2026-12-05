// @vitest-environment jsdom
// Settings › Deployment owner notifications, and the ticket Trace & usage disclosure.
import { expect, it } from 'vitest'
import type { TicketTimelineView } from '../src/app/api.ts'
import { zh } from '../src/client/locales.ts'
import { all, at, click, find, mount, text, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
const card = () => document.querySelector<HTMLElement>('[data-owner-notify]')!
const button = (label: string) => [...card().querySelectorAll('button')].find(item => item.textContent === label)!
const requests = (method: string, path: string) => server.requests.filter(request => request.method === method && request.path === path)

it('masks the stored Bark key, replaces it on save and shows a test result', async () => {
  server.ownerNotify.barkKey = 'secret-device-a9F2'
  server.ownerNotify.view = { ...server.ownerNotify.view, enabled: true,
    bark: { ...server.ownerNotify.view.bark, keyConfigured: true, keyMasked: '••••a9F2' } }
  at({ page: 'settings', query: { group: 'deployment' } })
  await mount()
  expect(card().textContent).toContain('已配置 · ••••a9F2')
  expect(text()).not.toContain('secret-device')
  expect(card().querySelector('input[type="password"]')).toBeNull()
  expect((button(zh.save) as HTMLButtonElement).disabled).toBe(true)

  await click(button(zh.ownerNotifyTest))
  expect(requests('POST', 'notifications/test').at(-1)?.body).toEqual({ target: 'bark', serverUrl: 'https://api.day.app' })
  expect(card().querySelector('[data-on-test="bark"]')?.textContent).toBe('HTTP 200 · 120ms')

  await click(button(zh.ownerNotifyReplace))
  await type(card().querySelector<HTMLInputElement>('input[type="password"]')!, 'new-device-key-Zz99')
  await click(find(zh.ownerNotifyQuiet, '[role="switch"]'))
  expect((button(zh.save) as HTMLButtonElement).disabled).toBe(false)
  await click(button(zh.save))
  const body = requests('PUT', 'notifications').at(-1)?.body as Record<string, unknown>
  expect(body).toMatchObject({ enabled: true, barkDeviceKey: 'new-device-key-Zz99', quietHours: { enabled: true, start: '23:00', end: '08:00' } })
  expect(card().textContent).toContain('已配置 · ••••Zz99')
  expect(card().querySelector('input[type="password"]')).toBeNull()
  expect((button(zh.save) as HTMLButtonElement).disabled).toBe(true)

  server.notifyResult = { ok: false, status: 400, durationMs: 35, error: 'bad key' }
  await click(button(zh.ownerNotifyTest))
  expect(card().querySelector('[data-on-test="bark"]')?.textContent).toBe('HTTP 400 · 35ms · bad key')

  await click(button(zh.ownerNotifyClear))
  await click(button(zh.save))
  expect(requests('PUT', 'notifications').at(-1)?.body).toMatchObject({ clearBarkKey: true })
  expect(card().querySelector('input[type="password"]')).not.toBeNull()
})

const usage = { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 800, cacheWriteTokens: 40, reasoningTokens: 90, totalTokens: 2430,
  peakContextTokens: 5000, contextWindow: 200000, peakContextPct: 3, cacheHitPct: 40, compactions: 1, turns: 4, toolCalls: 7,
  topTools: [{ name: 'bash', count: 5 }] }
const timeline: TicketTimelineView = { ticketId: 't1', inputTokens: 200000, outputTokens: 13200, cacheReadTokens: 100000, cacheWriteTokens: 0,
  reasoningTokens: 0, totalTokens: 313200, cacheHitPct: 33.333333333333336, peakContextTokens: 90000, peakContextWindow: 200000, peakContextPct: 45.0000000000001,
  peakContextRole: 'main', totalCompactions: 2, totalTurns: 12, totalToolCalls: 40, teamRoleCount: 1, sessionCount: 3, totalDurationMs: 258000,
  phases: [{ kind: 'work', label: 'Work', durationMs: 200000, pct: 77.51937984496124 }, { kind: 'audit', label: 'Audit', durationMs: 58000, pct: 22.48062015503876 }],
  roles: [{ ...usage, roleId: 'main', label: '总调度', kind: 'orchestrator', sessionId: 's-main', model: 'm1', usageAvailable: true },
    { ...usage, roleId: 'rev', label: 'Reviewer', kind: 'teammate', sessionId: 's-rev', usageAvailable: false }],
  events: [{ id: 'e1', at: '2026-09-22T00:00:00Z', kind: 'dispatch', tone: 'info', title: '派发', roleId: 'main', usage },
    { id: 'e2', at: '2026-09-22T00:04:18Z', kind: 'pull', tone: 'success', title: 'PR 已开', url: 'https://github.com/acme/app/pull/1' }] }

it('loads the timeline only when opened, rounds percentages, maps peak role label and expands one step at a time', async () => {
  server.timelines.t1 = timeline
  at({ page: 'execution', id: 't1' })
  await mount()
  expect(requests('GET', 'tickets/t1/timeline')).toHaveLength(0)
  await click(zh.timelineTitle)
  expect(requests('GET', 'tickets/t1/timeline')).toHaveLength(1)
  const kpis = all('.dt-tl-kpi-value').map(item => item.textContent)
  expect(kpis).toEqual(['313.2k', '90.0k / 200.0k (45%)', '3 会话 · 12 轮 · 40 工具', '4m 18s'])
  const kpiSubs = all('.dt-tl-kpi-sub').map(item => item.textContent)
  expect(kpiSubs[0]).toContain('33.3%')
  expect(kpiSubs[0]).not.toContain('33.333')
  expect(kpiSubs[1]).toContain('总调度')
  expect(document.querySelector('.dt-scroll-x .dt-tl-roles')).not.toBeNull()
  const unavailable = document.querySelector('[data-tl-role="rev"]')!
  expect(unavailable.getAttribute('data-usage')).toBe('unavailable')
  expect(unavailable.textContent).toContain(zh.timelineUsageUnavailable)
  expect(document.querySelector('.dt-tl-roles')!.textContent).not.toMatch(/NaN|undefined/)
  expect(all('[data-tl-usage-detail]')).toHaveLength(0)
  await click(zh.timelineShowDetail)
  const detail = document.querySelector('[data-tl-usage-detail]')!
  expect(detail.querySelector('.dt-contents')).toBeNull()
  expect(detail.textContent).toContain('cacheWriteTokens40')
  expect(detail.textContent).toContain('reasoningTokens90')
  expect(detail.textContent).toContain('bash ×5')
  expect(document.querySelector('[data-tl-event="e2"] a')?.getAttribute('href')).toBe('https://github.com/acme/app/pull/1')
  await click(zh.timelineRefresh)
  expect(requests('GET', 'tickets/t1/timeline')).toHaveLength(2)
})

// @vitest-environment jsdom
// Panel search, glossary, route persistence, and host-down fallback.
import { act } from 'react'
import { expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { usePanel, mount, remount, settle, all, click, type, text, field } from './fixtures/panel.tsx'
import { server, found } from './fixtures/panel-server.ts'

usePanel()
it('states why a filtered search result has no Thread instead of opening an empty one', async () => {
  server.search = { items: [found('e9', '2026-09-20T00:00:00Z', { source: 'github', actor: { source: 'github', id: 'someone' },
    preview: 'issue text', threads: ['github:7'],
    filtered: 'source_disabled' })], threads: [] }
  await mount()
  await type(field<HTMLInputElement>(zh.searchLabel), 'issue')
  await act(async () => { field<HTMLInputElement>(zh.searchLabel).closest('form')!.requestSubmit() }); await settle()
  expect(text()).toContain('被来源过滤：来源已停用')
  expect(all('.dt-search-results button').some(button => button.textContent === 'issue text')).toBe(false)
})

it('opens a search result older than the newest page around its Trigger', async () => {
  server.search = { items: [found('e1', '2026-09-20T00:00:00Z')], threads: [] }
  await mount()
  await type(field<HTMLInputElement>(zh.searchLabel), 'message')
  await act(async () => { field<HTMLInputElement>(zh.searchLabel).closest('form')!.requestSubmit() }); await settle()
  expect(text()).toContain('找到 0 个工单、0 个线程、1 条触发')
  await click(all('.dt-search-results button').find(button => button.textContent === 'message e1')!)
  expect(server.requests.some(request => request.path.includes('around=e1'))).toBe(true)
  expect(document.querySelector('.dt-highlight')?.textContent).toContain('message e1')
})

it('explains what can be searched when nothing matches', async () => {
  await mount()
  await type(field<HTMLInputElement>(zh.searchLabel), 'nothing')
  await act(async () => { field<HTMLInputElement>(zh.searchLabel).closest('form')!.requestSubmit() }); await settle()
  expect(text()).toContain('没有找到。可以输入触发文字')
})

it('returns to the exact page after a remount of the main panel', async () => {
  await mount()
  await click('修复回归')
  await remount()
  expect(document.querySelector('.dt-page-title h2')?.textContent).toBe('修复回归')
})

it('shows domain terms in the interface language only and lists both languages in the (?) glossary', async () => {
  await mount(en)
  expect(all('[role="tab"]').map(tab => tab.textContent)).toEqual(['Overview', 'Task overview', 'Agents', 'Source', 'Trigger', 'Eval', 'Execution', 'VMs', 'Settings'])
  await click('Glossary')
  const dialog = document.querySelector('[role="dialog"]')!
  const row = [...dialog.querySelectorAll('tr')].find(item => item.textContent?.startsWith('Ticket'))!
  expect([...row.querySelectorAll('td')].map(cell => cell.textContent)).toEqual(['Ticket', '工单', 'An authorized unit of work'])
  expect(dialog.textContent).toContain('Accept 接单')
  // Terms are grouped the way the tabs follow the flow, after the roles that act in it.
  expect([...dialog.querySelectorAll('th.dt-glossary-group')].map(cell => cell.textContent)).toEqual(['Roles', 'Source', 'Trigger', 'Eval',
    'Execution'])
  expect([...dialog.querySelectorAll('tr')].find(item => item.textContent?.startsWith('Main Session'))!.textContent).toContain('prompts call it the orchestrator')
})

it('says dsh-superagent is not answering when its routes are gone, as while it restarts', async () => {
  server.down = true
  await mount()
  expect(text()).toContain(zh.hostNotRunning)
  expect(text()).not.toContain('404')
})

it('closes search results on Escape and on a click outside the search', async () => {
  await mount()
  const search = field<HTMLInputElement>(zh.searchLabel)
  const submit = async () => { await type(search,
    'nothing'); await act(async () => { search.closest('form')!.requestSubmit() }); await settle() }
  await submit()
  expect(document.querySelector('.dt-search-results')).not.toBeNull()
  await act(async () => { search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  expect(document.querySelector('.dt-search-results')).toBeNull()
  await submit()
  await act(async () => { document.querySelector('main')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
  expect(document.querySelector('.dt-search-results')).toBeNull()
})

it('shows the answer to the latest search only', async () => {
  server.search = { items: [found('e1', '2026-09-20T00:00:00Z', { preview: 'old message' }), found('e2', '2026-09-21T00:00:00Z',
    { preview: 'new message' })], threads: [] }
  let release = () => {}
  server.searching = async query => { if (query === 'old') await new Promise<void>(resolve => { release = resolve }) }
  await mount()
  const search = field<HTMLInputElement>(zh.searchLabel)
  for (const query of ['old', 'new']) { await type(search,
    query); await act(async () => { search.closest('form')!.requestSubmit() }); await settle() }
  expect(all('.dt-search-results .dt-row-title').map(title => title.textContent)).toEqual(['new message'])
  await act(async () => { release() }); await settle()
  expect(all('.dt-search-results .dt-row-title').map(title => title.textContent)).toEqual(['new message'])
})

it('renders a minimalist 4-column Trello kanban on Local tasks and discloses inputs/follow-ups in modals', async () => {
  server.localThreads = [
    { id: 't1', title: '修复转发泄漏', at: '2026-09-23T00:00:00Z', updatedAt: '2026-09-23T01:00:00Z', count: 2,
      last: { role: 'user', kind: 'task', text: '这段长输入不该出现在一层卡片上', at: '2026-09-23T00:00:00Z' },
      column: 'confirm', stageKind: 'review', vm: 'vm1', pull: { number: 5, url: 'https://example.com/pr/5', state: 'open' }, ticketId: 'tk1' },
  ]
  server.localEntries = [
    { id: 'e1', role: 'user', kind: 'task', text: '这段长输入不该出现在一层卡片上', at: '2026-09-23T00:00:00Z' },
    { id: 'e2', role: 'agent', kind: 'reply', text: '已完成修复并通过压测。', at: '2026-09-23T01:00:00Z' },
  ]
  await mount()
  await click(zh['tab.local'])
  expect(['col-queued', 'col-working', 'col-confirm', 'col-done'].map(id => document.querySelector(`[data-testid="${id}"]`))).not.toContain(null)
  expect(document.querySelectorAll('[role="tabpanel"] textarea, [role="tabpanel"] input')).toHaveLength(0)
  expect(text()).not.toContain('这段长输入不该出现在一层卡片上')
  expect(document.querySelector('[data-testid="col-confirm"]')?.textContent).toContain('修复转发泄漏')

  // Create a new task via modal -> appears in col-queued
  await click(zh.localNewBtn)
  await type(document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!, '新增健康检查\n详细要求第二行')
  await click(zh.localSubmit)
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(document.querySelector('[data-testid="col-queued"]')?.textContent).toContain('新增健康检查')

  // Open card detail modal -> summary visible, raw history collapsed until toggled, follow-up posts to messages
  await click(document.querySelector<HTMLButtonElement>('[data-thread-id="t1"]')!)
  const modal = document.querySelector('[role="dialog"]')!
  expect(modal.textContent).toContain('待确认 · 待验收')
  expect(modal.textContent).toContain('已完成修复并通过压测。')
  expect(modal.textContent).not.toContain('这段长输入不该出现在一层卡片上')
  await click(modal.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!)
  expect(modal.textContent).toContain('这段长输入不该出现在一层卡片上')
  await type(modal.querySelector<HTMLTextAreaElement>('#dt-local-followup')!, '补充压测报告')
  await click(zh.localSend)
  expect(server.requests.some(req => req.method === 'POST' && req.path.endsWith('local/threads/t1/messages'))).toBe(true)
})

it('polishes Local kanban and Ticket pages: cleanTitle prefix stripping, >6 done folding, deduplicated status tag, auto-focus, no redundant back button, and VM jump',
  async () => {
  server.openVmEnabled = true
  server.localThreads = [
    { id: 'c1', title: '[env:vm1] [repo:ds-superbox] 重构网络策略页', at: '2026-09-23T00:00:00Z', updatedAt: '2026-09-23T09:00:00Z', count: 1,
      column: 'confirm', stageKind: 'review', vm: 'vm1', ticketId: 't1' },
    ...Array.from({ length: 8 }, (_, idx) => ({
      id: `d${idx + 1}`, title: `[env:vm2] 已完成任务 ${idx + 1}`, at: '2026-09-23T00:00:00Z',
      updatedAt: `2026-09-23T0${8 - idx}:00:00Z`, count: 1, column: 'done' as const, stageKind: 'done' as const,
      vm: 'vm2', ticketId: 't1',
    })),
  ]
  server.ticketDetails.t1 = { ...server.ticketDetails.t1!, title: '[env:vm1] 修复回归', vm: 'vm1' }

  await mount()
  await click(zh['tab.local'])

  // Top-level Local tab has no redundant `< 概览` PageHead back button
  expect(document.querySelector('.dt-page-head')).toBeNull()
  expect(document.querySelector('.dt-local-head h2')?.textContent).toBe(zh['tab.local'])

  // Strips [env:...] / [repo:...] machine prefixes in UI display
  expect(text()).not.toContain('[env:vm1]')
  expect(text()).not.toContain('[repo:ds-superbox]')
  expect(document.querySelector('[data-testid="col-confirm"]')?.textContent).toContain('重构网络策略页')

  // Done column (> 6 items) shows newest 6 by default and toggles expand/collapse
  const doneCol = document.querySelector('[data-testid="col-done"]')!
  expect(doneCol.querySelector('.dt-kanban-col-count')?.textContent).toBe('8')
  expect(doneCol.querySelectorAll('.dt-kanban-card')).toHaveLength(6)
  const moreBtn = doneCol.querySelector<HTMLButtonElement>('.dt-kanban-more')!
  expect(moreBtn.textContent).toBe('展开其余 2 项')
  await click(moreBtn)
  expect(doneCol.querySelectorAll('.dt-kanban-card')).toHaveLength(8)
  expect(doneCol.querySelector<HTMLButtonElement>('.dt-kanban-more')?.textContent).toBe('收起较早项')

  // Deduplicates identical column/stage labels (`已完成` instead of `已完成 · 已完成`) and jumps to VM on click
  await click(document.querySelector<HTMLButtonElement>('[data-thread-id="d1"]')!)
  const doneModal = document.querySelector('[role="dialog"]')!
  expect(doneModal.querySelector('h2')?.textContent).toBe('已完成任务 1')
  expect(doneModal.querySelector('.dt-local-status-bar .dt-tag')?.textContent).toBe('已完成')
  expect(doneModal.textContent).not.toContain('已完成 · 已完成')
  await click([...doneModal.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === 'VM: vm2')!)
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(server.openedVms).toEqual([{ vmId: 'vm2', subtab: 'overview' }])

  // CreateTaskModal auto-focuses textarea via RAF
  await click(zh.localNewBtn)
  await act(async () => { await new Promise(resolve => requestAnimationFrame(() => resolve(undefined))) })
  const newTextarea = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!
  expect(document.activeElement).toBe(newTextarea)
  await click(zh.localCancel)

  // TicketPage strips prefix and renders clickable VM capsule when openVm is wired
  await click(zh['tab.execution'])
  await click('修复回归')
  expect(document.querySelector('.dt-page-title h2')?.textContent).toBe('修复回归')
  await click(document.querySelector<HTMLButtonElement>('.dt-vm-chip')!)
  expect(server.openedVms.at(-1)).toEqual({ vmId: 'vm1', subtab: 'overview' })
})

it('shows target repository/VM selector in CreateTaskModal when >1 VM exists, renders multi-repo tags on Kanban, and aggregates VM repository pools',
  async () => {
  globalThis.localStorage?.removeItem('dsh-superagent:local-target')
  server.loadVms = [
    { id: 'vm-a1', running: 1, maxWorkers: 2, repository: 'acme/alpha', online: true },
    { id: 'vm-a2', running: 0, maxWorkers: 2, repository: 'acme/alpha', online: true },
    { id: 'vm-b1', running: 0, maxWorkers: 2, repository: 'acme/beta', online: false },
  ]
  server.localThreads = [
    { id: 'm1', title: '升级鉴权组件', at: '2026-09-23T00:00:00Z', updatedAt: '2026-09-23T01:00:00Z', count: 1,
      column: 'working', stageKind: 'working', vm: 'vm-a2', repository: 'acme/alpha', ticketId: 't1' },
  ]
  server.vmsPage = {
    configured: true, versions: ['0.0.1'], repos: ['alpha', 'beta'], githubRepos: ['acme/alpha', 'acme/beta'], skills: [],
    repoPolicies: [], templates: [{ image: 'sa-repo:0', builtin: true }],
    vms: [
      { id: 'vm-a1', box: 'vm-a1', state: 'running', reachable: true, repository: 'alpha', github: 'acme/alpha',
        version: '0.0.1', runs: { dsh: '0.0.1', superagent: '0.1.36-s3' }, disk: { dsh: '0.0.1', superagent: '0.1.36-s3' },
        restartNeeded: false, running: 1, maxWorkers: 2, protected: false, skills: [] },
      { id: 'vm-a2', box: 'vm-a2', state: 'running', reachable: true, repository: 'alpha', github: 'acme/alpha',
        version: '0.0.1', runs: { dsh: '0.0.1', superagent: '0.1.36-s3' }, disk: { dsh: '0.0.1', superagent: '0.1.36-s3' },
        restartNeeded: false, running: 0, maxWorkers: 2, protected: false, skills: [] },
      { id: 'vm-b1', box: 'vm-b1', state: 'stopped', reachable: false, downSince: '2026-09-23T00:00:00Z', repository: 'beta', github: 'acme/beta',
        version: '0.0.1', disk: { dsh: '0.0.1', superagent: '0.1.36-s3' },
        restartNeeded: false, running: 0, maxWorkers: 2, protected: false, skills: [] },
    ],
  }

  await mount()
  await click(zh['tab.local'])

  // Multi-repo Kanban card displays short repository badge alongside VM badge
  const card = document.querySelector('[data-thread-id="m1"]')!
  expect(card.textContent).toContain('alpha')
  expect(card.textContent).toContain('vm-a2')

  // CreateTaskModal shows target selector defaulting to first repository pool and posts structured repository
  await click(zh.localNewBtn)
  const select = document.querySelector<HTMLSelectElement>('#dt-local-target')!
  expect(select).not.toBeNull()
  expect(select.value).toBe('repo:acme/alpha')
  expect(select.textContent).toContain('2 台 VM 并发池')
  await type(document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!, '修复并发池指标')
  await click(zh.localSubmit)
  const postPool = server.requests.find(req => req.method === 'POST' && req.path.endsWith('local/threads'))
  expect(postPool?.body).toEqual({ text: '修复并发池指标', repository: 'acme/alpha' })

  // VMs tab renders aggregated repository pool pills above the table
  await click(zh['tab.vms'])
  const pills = all('.dt-vm-pool-pill')
  expect(pills).toHaveLength(2)
  expect(pills[0]?.textContent).toContain('acme/alpha')
  expect(pills[0]?.textContent).toContain('2/2 台在线 · 负载 1/4')
  expect(pills[1]?.textContent).toContain('acme/beta')
  expect(pills[1]?.textContent).toContain('0/1 台在线 · 负载 0/2')
})

it('aggregates multi-channel tasks on Task overview, filters by channel pills, and sends follow-ups to external tickets via POST tickets/:id/messages',
  async () => {
  server.localThreads = [
    { id: 'loc1', title: '补充本地部署文档', at: '2026-09-23T01:00:00Z', updatedAt: '2026-09-23T01:00:00Z', count: 1,
      column: 'queued', stageKind: 'evaluating' },
  ]
  server.overviewTasks = [
    { key: 'ticket:t1', id: 'ticket:t1', ticketId: 't1', source: 'telegram', title: '改用 Base UI 作为组件框架',
      at: '2026-09-23T02:00:00Z', updatedAt: '2026-09-23T03:00:00Z', column: 'working', stageKind: 'working',
      vm: 'vm-demo-1', repository: 'acme/demo-repo' },
    { key: 'ticket:t2', id: 'ticket:t2', ticketId: 't2', source: 'github', title: '修复 Safari 剪贴板回退',
      at: '2026-09-23T01:30:00Z', updatedAt: '2026-09-23T02:30:00Z', column: 'confirm', stageKind: 'review',
      vm: 'vm-demo-1', pull: { number: 12, url: 'https://github.com/acme/repo/pull/12', state: 'open' } },
  ]
  server.overviewPages = {
    'ticket:t1': {
      key: 'ticket:t1',
      source: 'telegram',
      title: '改用 Base UI 作为组件框架',
      at: '2026-09-23T02:00:00Z',
      updatedAt: '2026-09-23T03:00:00Z',
      column: 'working',
      stageKind: 'working',
      entries: [
        { id: 'trig:1', role: 'user', actor: '@nishuzumi', text: '把弹窗和抽屉切换到 Base UI', at: '2026-09-23T02:00:00Z' },
        { id: 'rep:1', role: 'agent', text: '已完成 Dialog 组件替换，正在跑单测。', at: '2026-09-23T03:00:00Z' },
      ],
      latestTicket: {
        id: 't1',
        ended: null,
        column: 'working',
        stageKind: 'working',
        summary: '已完成 Dialog 组件替换，正在跑单测。',
        vm: 'vm-demo-1',
        repository: 'acme/demo-repo',
        canAccept: false, canPromote: false, canDiscard: false,
      },
    },
  }

  await mount()
  await click(zh['tab.local'])
  expect(document.querySelector('.dt-local-head h2')?.textContent).toBe('任务纵览')

  // Channel filter pills show counts and filter cards cleanly
  const filterPills = all('.dt-local-filters .dt-pill')
  expect(filterPills.map(p => p.textContent)).toContain('全部 (3)')
  expect(filterPills.map(p => p.textContent)).toContain('Telegram (1)')
  expect(filterPills.map(p => p.textContent)).toContain('GitHub (1)')
  expect(filterPills.map(p => p.textContent)).toContain('本地 (1)')

  // Cards display subtle channel badges
  expect(all('.dt-kanban-tag-source').map(el => el.textContent)).toEqual(expect.arrayContaining(['本地', 'Telegram', 'GitHub']))

  // Filter to Telegram -> only Telegram card remains visible
  await click('Telegram (1)')
  expect(all('.dt-kanban-card')).toHaveLength(1)
  expect(document.querySelector('[data-task-key="ticket:t1"]')?.textContent).toContain('改用 Base UI 作为组件框架')

  // Open Telegram ticket modal -> shows channel tag, synthesized history actor, and posts follow-up to POST tickets/t1/messages
  await click(document.querySelector<HTMLButtonElement>('[data-task-key="ticket:t1"]')!)
  const modal = document.querySelector('[role="dialog"]')!
  expect(modal.textContent).toContain('Telegram')
  expect(modal.textContent).toContain('已完成 Dialog 组件替换，正在跑单测。')
  await click(modal.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!)
  expect(modal.textContent).toContain('@nishuzumi')
  expect(modal.textContent).toContain('把弹窗和抽屉切换到 Base UI')

  await type(modal.querySelector<HTMLTextAreaElement>('#dt-local-followup')!, '顺便把 Tooltip 也替换掉')
  await click(zh.localSend)
  const msgReq = server.requests.find(req => req.method === 'POST' && req.path === 'tickets/t1/messages')
  expect(msgReq?.body).toEqual({ text: '顺便把 Tooltip 也替换掉', by: 'owner' })
})

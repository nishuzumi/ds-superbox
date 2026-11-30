// @vitest-environment jsdom
/**
 * Panel UI tests for the top-level `Agent` tab (roster, create/edit/reset/delete role, read-only experience search,
 * `[[slug]]` spillover preview, misjudgment removal & journal undo, layered experience scope, manual reflection and the
 * temporary observation pool), Execution settings switches (`dispatch`, `memoryDistill`),
 * and collapsed participated-Agents + jump-to-Agent sections in `TaskCardModal` and `TicketPage`.
 */
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { server } from './fixtures/panel-server.ts'
import { all, at, click, mount, remount, tab, text, type, usePanel } from './fixtures/panel.tsx'

usePanel()

describe('Agents tab, Execution switches, and Ticket/Kanban participated-Agent links', () => {
  it('renders the top-level Agent tab, groups static identities, creates a custom role via modal, and edits/deletes it', async () => {
    await mount()
    await click(tab('Agent'))

    expect(text()).toContain('调度器')
    expect(text()).toContain('acme/widgets')
    expect(text()).toContain('前端角色')
    expect(text()).toContain('独立审查角色')

    // Verify zero manual add-memory form or button exists on the page
    expect(all('textarea')).toHaveLength(0)
    expect(text()).toContain('由工单完结与人工追问纠正自动复盘演进')

    // Open `+ 添加 Agent` modal and create a custom role
    await click(zh.agentsCreateBtn)
    const dialog = document.querySelector('[role="dialog"]')!
    const inputs = [...dialog.querySelectorAll<HTMLInputElement>('input')]
    const personaBox = dialog.querySelector<HTMLTextAreaElement>('textarea')!
    await type(inputs[0]!, 'perf-tuner')
    await type(inputs[1]!, '性能调优专员')
    await type(inputs[2]!, '排查首屏与慢查询瓶颈')
    await type(personaBox, '专注火焰图与包体积定量分析。')
    await click(zh.agentsCreateSubmit)

    expect(server.requests.some(r => r.method === 'POST' && r.path === 'agents')).toBe(true)
    expect(text()).toContain('性能调优专员')
    expect(text()).toContain('perf-tuner')

    // Open the role's instructions tab, update duty, then delete it
    await click(zh.agentsTabInstructions)
    const editInputs = all('.dt-agent-persona-box input') as HTMLInputElement[]
    // Escape leaves a one-line field, as it leaves the editors.
    editInputs[0]!.focus()
    await act(async () => { editInputs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(document.activeElement).not.toBe(editInputs[0])
    await type(editInputs[1]!, '排查首屏、内存与慢查询瓶颈')
    await click(zh.save)
    expect(server.requests.some(r => r.method === 'PUT' && r.path === 'agents/role:perf-tuner')).toBe(true)

    await click(zh.agentsDeleteRoleBtn)
    await click(zh.confirm)
    expect(server.requests.some(r => r.method === 'DELETE' && r.path === 'agents/role:perf-tuner')).toBe(true)
  })

  it('searches experience notes, expands [[slug]] spillover detail, removes a misjudged entry, and rolls back via journal Undo', async () => {
    at({ page: 'agents', id: 'role:frontend' })
    await mount()

    expect(text()).toContain('弹窗与页面外框保持固定滚动槽避免布局跳动')
    expect(text()).toContain('72 / 6000')

    // Preview [[layout-stability]] spillover detail
    await click('展开 [[layout-stability]]')
    expect(text()).toContain('Spillover detail content for layout-stability')
    await click('收起 [[layout-stability]]')
    expect(text()).not.toContain('Spillover detail content for layout-stability')

    // Search FTS5 spillover hits
    const searchInput = document.querySelector<HTMLInputElement>('.dt-agent-mem-search input')!
    await type(searchInput, 'layout')
    expect(text()).toContain('Snippet for layout-stability')
    await type(searchInput, '')

    // Remove misjudged entry, then open journal and undo the removal!
    await click(zh.agentsRemoveEntry)
    await click(zh.confirm)
    expect(text()).not.toContain('弹窗与页面外框保持固定滚动槽避免布局跳动')

    const journalToggle = all('button').find(b => b.textContent?.includes('查看经验演进流水'))!
    await click(journalToggle)
    const undoButtons = all('.dt-agent-journal-box button').filter(b => b.textContent?.trim() === '撤销此演进')
    await click(undoButtons[0]!)

    expect(server.requests.some(r => r.method === 'POST' && r.path === 'agents/role:frontend/memory/undo')).toBe(true)
    expect(text()).toContain('弹窗与页面外框保持固定滚动槽避免布局跳动')
  })

  it('labels each layer of experience, reflects on demand with a toast, and manages the temporary observation pool', async () => {
    const toast = () => document.querySelector('.dt-toast')?.textContent
    const worker = server.agentMemories['worker:acme/widgets']!
    worker.observations.push({ id: 'o-worker-2', kind: 'rejection', text: '拒绝引入新依赖', reason: '评审驳回', sources: [],
      createdAt: '2026-09-23T01:00:00Z', expiresAt: '2026-10-23T01:00:00Z', reflectedAt: '2026-09-22T00:00:00Z' })

    // A role has its own scope line and no reflection.
    at({ page: 'agents', id: 'role:frontend' })
    await mount()
    expect(document.querySelector('[data-memory-scope="role"]')?.textContent).toContain(zh.agentsMemoryScopeRole)
    expect(all('button').some(b => b.textContent === zh.agentsReflectBtn)).toBe(false)
    expect(text()).not.toContain('临时经验与待思考观察')

    // The orchestrator is a weak, non-binding layer; too few repositories skip reflection.
    server.agentMemories.orchestrator!.entries = []
    at({ page: 'agents', id: 'orchestrator' })
    await remount()
    const scope = document.querySelector('[data-memory-scope="orchestrator"]')!
    expect(scope.querySelector('.dt-tag')?.textContent).toBe(zh.agentsMemoryWeakBadge)
    expect(scope.textContent).toContain(zh.agentsMemoryScopeOrchestrator)
    await click(zh.agentsReflectBtn)
    expect(server.requests.some(r => r.method === 'POST' && r.path === 'agents/orchestrator/memory/reflect')).toBe(true)
    expect(toast()).toBe(zh.agentsReflectSkip_insufficient)

    // A repository worker reflects its pending signals and shows when it last did.
    at({ page: 'agents', id: 'worker:acme/widgets' })
    await remount()
    expect(document.querySelector('[data-memory-scope="worker"]')?.textContent).toContain(zh.agentsMemoryScopeWorker)
    await click('▸临时经验与待思考观察（2 · 未思考 1）')
    const pool = () => document.querySelector('[data-observation-pool]')!
    expect(pool().textContent).toContain('不注入常驻提示词')
    const pref = pool().querySelector('[data-observation-id="o-worker-1"]')!
    expect(pref.querySelector('.dt-tag[data-tone="info"]')?.textContent).toBe(zh.agentsObservationKind_preference)
    expect(pref.textContent).toContain('#t1')
    expect(pref.textContent).toContain('到期 2026-10-23')
    const rejected = pool().querySelector('[data-observation-id="o-worker-2"]')!
    expect(rejected.querySelector('.dt-tag[data-tone="danger"]')?.textContent).toBe(zh.agentsObservationKind_rejection)
    expect(rejected.querySelector('.dt-tag[data-tone="quiet"]')?.textContent).toBe(zh.agentsObservationReflected)
    expect(pref.querySelector('.dt-tag[data-tone="quiet"]')).toBeNull()

    await click(zh.agentsReflectBtn)
    expect(toast()).toBe('思考整理完成：更新 1 条经验，吸收 1 条观察')
    expect(text()).toContain(zh.agentsLastReflected)
    expect(pool().querySelector('[data-observation-id="o-worker-1"] .dt-tag[data-tone="quiet"]')?.textContent).toBe(zh.agentsObservationReflected)

    // Removing an observation asks first, then drops it from the pool.
    await click(pool().querySelector<HTMLElement>('[data-observation-id="o-worker-2"] button')!)
    await click(zh.confirm)
    expect(server.requests.some(r => r.method === 'DELETE' && r.path === 'agents/worker:acme/widgets/memory/observations/o-worker-2')).toBe(true)
    expect(pool().querySelector('[data-observation-id="o-worker-2"]')).toBeNull()
  })

  it('edits a repository worker\'s supplementary instructions in the Agent center as part of the same Prompts configuration', async () => {
    at({ page: 'agents', id: 'worker:acme/widgets' })
    await mount()
    await click(zh.agentsTabInstructions)
    // The inherited shared worker instructions sit folded and read-only on top; the repository's own field is the one to type in.
    expect(document.querySelector('.dt-agent-inherit .dt-agent-inherit-head')?.textContent).toContain(zh.agentsSupplementInherit)
    expect(document.querySelector('[data-agent-inherit]')?.getAttribute('data-agent-inherit')).toBe('folded')
    expect(all('.dt-agent-instructions textarea')).toHaveLength(1)
    expect(all('.dt-agent-instructions .dt-savebar button').map(b => b.textContent)).toEqual([zh.cancel, zh.save])
    // The worker's templates and ready audit gate are folded at the bottom.
    const fold = all('.dt-agent-advanced button').find(b => b.textContent?.startsWith('▸'))!
    expect(fold.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('.dt-agent-advanced-box')).toBeNull()
    await click(fold)
    expect(all('.dt-agent-advanced-box [data-disclosure-row]').map(row => row.textContent)).toEqual([
      expect.stringContaining('runtime/work'), expect.stringContaining('runtime/handoff/worker'),
      expect.stringContaining('runtime/audit-gate'),
    ])
    await click(all('.dt-agent-advanced-box [data-disclosure-row]').find(row => row.textContent?.includes('runtime/audit-gate'))!)
    expect(text()).toContain(zh['promptReadBy.auditGate'])
    await type(document.querySelector<HTMLTextAreaElement>('.dt-agent-advanced-box textarea')!, 'Require an audit for any change.')
    await type(document.querySelector<HTMLTextAreaElement>('.dt-agent-supplement textarea')!, '本仓库测试一律用 pnpm test:e2e')
    await click('保存')
    const put = server.requests.find(r => r.method === 'PUT' && r.path === 'prompts')
    expect(put?.body).toMatchObject({ config: { workers: { 'acme/widgets': '本仓库测试一律用 pnpm test:e2e' },
      overrides: { 'runtime/audit-gate': { text: 'Require an audit for any change.' } } } })
    expect(server.prompts.current.config.workers).toEqual({ 'acme/widgets': '本仓库测试一律用 pnpm test:e2e' })

    // The effective prompt shows the supplement right after the shared worker role.
    await click(zh.agentsTabPreview)
    const heads = all('.dt-agent-preview .dt-preview-head b').map(b => b.textContent)
    const role = heads.indexOf(zh['promptPart.runtime/worker'])
    expect(role).toBeGreaterThanOrEqual(0)
    expect(heads[role + 1]).toBe('本仓库补充指令 · acme/widgets')
    expect(text()).toContain(zh.agentsPartMemory)
  })

  it('asks before saving the shared worker instructions, which every repository worker reads', async () => {
    at({ page: 'agents', id: 'worker:acme/widgets', query: { tab: 'instructions' } })
    await mount()
    await click(zh.agentsInheritEdit)
    expect(text()).toContain(zh.agentsInheritWarn.replace('{count}', '1'))
    const shared = document.querySelector<HTMLTextAreaElement>('.dt-agent-inherit textarea')!
    await type(shared, 'Workers keep every change small.')
    await click(zh.save)
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(zh.agentsWorkerConfirmTitle)
    expect(server.requests.some(r => r.method === 'PUT' && r.path === 'prompts')).toBe(false)
    await click(zh.agentsWorkerConfirmOk)
    expect(server.prompts.current.config.overrides?.['runtime/worker']?.text).toBe('Workers keep every change small.')
  })

  it('leaves an edit of the shared worker instructions that changed nothing on Escape or Cancel', async () => {
    at({ page: 'agents', id: 'worker:acme/widgets', query: { tab: 'instructions' } })
    await mount()
    const mode = () => document.querySelector('[data-agent-inherit]')?.getAttribute('data-agent-inherit')
    await click(zh.agentsInheritEdit)
    expect(mode()).toBe('edit')
    const shared = document.querySelector<HTMLTextAreaElement>('.dt-agent-inherit textarea')!
    await act(async () => { shared.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(mode()).toBe('folded')
    await click(zh.agentsInheritEdit)
    const cancel = all('.dt-agent-instructions .dt-savebar button').find(b => b.textContent === zh.cancel) as HTMLButtonElement
    expect(cancel.disabled).toBe(false)
    await click(cancel)
    expect(mode()).toBe('folded')
    // Folded again, Cancel has nothing to leave and nothing to discard.
    expect((all('.dt-agent-instructions .dt-savebar button').find(b => b.textContent === zh.cancel) as HTMLButtonElement).disabled).toBe(true)
    expect(server.requests.some(r => r.method === 'PUT' && r.path === 'prompts')).toBe(false)
  })

  it('opens at the orchestrator, keeps the identity and tab in the route, and reopens where it was left', async () => {
    at({ page: 'agents' })
    await mount()
    expect(document.querySelector('.dt-agent-item[aria-current="true"]')?.getAttribute('data-agent-id')).toBe('orchestrator')
    expect(document.querySelector('[data-agent-tab][aria-selected="true"]')?.getAttribute('data-agent-tab')).toBe('memory')
    await click(all('.dt-agent-item').find(b => b.getAttribute('data-agent-id') === 'worker:acme/widgets')!)
    await click(zh.agentsTabPreview)
    expect(JSON.parse(sessionStorage.getItem('dsh-superagent/route')!).route)
      .toEqual({ page: 'agents', id: 'worker:acme/widgets', query: { tab: 'preview' } })
    // A new visit without a place opens where the page was left, even after the session's route is gone.
    sessionStorage.clear()
    at({ page: 'overview' })
    await remount()
    await click(tab('Agent'))
    expect(document.querySelector('.dt-agent-item[aria-current="true"]')?.getAttribute('data-agent-id')).toBe('worker:acme/widgets')
    expect(document.querySelector('[data-agent-tab][aria-selected="true"]')?.getAttribute('data-agent-tab')).toBe('preview')
    // The effective prompt is folded to its parts' titles, with a jump to each kind and one toggle for all.
    expect(all('.dt-agent-preview pre')).toHaveLength(0)
    await click(zh.agentsPreviewExpandAll)
    expect(all('.dt-agent-preview pre').length).toBe(all('.dt-agent-preview-part').length)
    // A jump leaves room after the last part, so a part near the end can reach the top.
    expect(document.querySelector('.dt-agent-preview-room')).toBeNull()
    await click(all('[data-preview-jump]').at(-1)!)
    expect(document.querySelector('.dt-agent-preview-room')).not.toBeNull()
    // Escape leaves an editor.
    await click(zh.agentsTabInstructions)
    const supplement = document.querySelector<HTMLTextAreaElement>('.dt-agent-supplement textarea')!
    supplement.focus()
    supplement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(document.activeElement).not.toBe(supplement)
  })

  it('opens the Agent center team agreements, and keeps a saved change there', async () => {
    at({ page: 'agents', id: 'team', query: { tab: 'charter' } })
    await mount()
    expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Agent')
    expect(document.querySelector('.dt-agent-item[aria-current="true"]')?.getAttribute('data-agent-id')).toBe('team')
    expect(document.querySelector('[data-agent-tab][aria-selected="true"]')?.getAttribute('data-agent-tab')).toBe('charter')
    await type(document.querySelector<HTMLTextAreaElement>('.dt-prompt-main textarea')!, '只在需要人决定时说话。')
    await click('保存')
    expect(server.prompts.current.config.communication).toBe('只在需要人决定时说话。')
    await click(tab('设置'))
    await click(tab('Agent'))
    await click(all('.dt-agent-item').find(b => b.getAttribute('data-agent-id') === 'team')!)
    expect(document.querySelector<HTMLTextAreaElement>('.dt-agent-instructions .dt-prompt-main textarea')!.value).toBe('只在需要人决定时说话。')
    const fold = all('.dt-agent-advanced button').find(b => b.textContent?.startsWith('▸'))!
    expect(fold.getAttribute('aria-expanded')).toBe('false')
    await click(fold)
    expect(all('.dt-agent-advanced-box [data-disclosure-row]').map(row => row.textContent?.match(/(runtime|memory)\/[a-z/]+/)?.[0]))
      .toEqual(['runtime/shared', 'runtime/subscriptions', 'runtime/replies', 'memory/distill', 'memory/reflect/repo', 'memory/reflect/global'])
  })

  it('opens the distillation rule templates from an experience section, and only from there', async () => {
    at({ page: 'agents', id: 'role:frontend', query: { tab: 'memory' } })
    await mount()
    await click(document.querySelector<HTMLElement>('[data-memory-rules]')!)
    expect(document.querySelector('.dt-agent-item[aria-current="true"]')?.getAttribute('data-agent-id')).toBe('team')
    expect(document.querySelector('[data-agent-tab][aria-selected="true"]')?.getAttribute('data-agent-tab')).toBe('charter')
    const rows = all('.dt-agent-advanced-box [data-disclosure-row]')
    const distill = rows.find(row => row.textContent?.includes('memory/distill'))!
    expect(rows.some(row => row.textContent?.includes('memory/reflect/repo'))).toBe(true)
    expect(rows.some(row => row.textContent?.includes('memory/reflect/global'))).toBe(true)
    await click(distill.querySelector<HTMLElement>('button') ?? distill)
    expect(document.querySelector('.dt-agent-advanced-box textarea')).not.toBeNull()
    // Choosing the team from the roster folds the templates again.
    await click(all('.dt-agent-item').find(b => b.getAttribute('data-agent-id') === 'team')!)
    expect(all('.dt-agent-advanced button').find(b => b.textContent?.startsWith('▸'))?.getAttribute('aria-expanded')).toBe('false')
  })

  it('creates a repository role, marks its scope, and edits and deletes it by its scoped id', async () => {
    await mount()
    await click(tab('Agent'))
    await click(zh.agentsCreateBtn)
    const dialog = document.querySelector('[role="dialog"]')!
    const select = dialog.querySelector<HTMLSelectElement>('[data-agent-create-repo]')!
    expect([...select.options].map(option => option.value)).toEqual(['', 'acme/widgets'])
    const inputs = [...dialog.querySelectorAll<HTMLInputElement>('input')]
    await type(inputs[0]!, 'perf-tuner')
    await type(inputs[1]!, '性能调优专员')
    await type(inputs[2]!, '排查首屏瓶颈')
    await type(select, 'acme/widgets')
    await type(dialog.querySelector<HTMLTextAreaElement>('textarea')!, '专注火焰图。')
    await click(zh.agentsCreateSubmit)
    const post = server.requests.find(r => r.method === 'POST' && r.path === 'agents')!
    expect(post.body).toMatchObject({ id: 'perf-tuner', repo: 'acme/widgets' })
    const id = 'role:acme/widgets:perf-tuner'
    expect(document.querySelector('.dt-agent-item[aria-current="true"]')?.getAttribute('data-agent-id')).toBe(id)
    expect(document.querySelector(`.dt-agent-item[data-agent-id="${id}"] [data-role-repo]`)?.textContent).toBe('widgets')
    expect(document.querySelector('[data-role-scope]')?.textContent).toBe('专属：acme/widgets')
    expect(document.querySelector('[data-memory-scope="role"]')?.textContent).toContain('仅在 acme/widgets 生效')
    await click(zh.agentsTabInstructions)
    await type((all('.dt-agent-persona-box input') as HTMLInputElement[])[1]!, '排查首屏与慢查询瓶颈')
    await click(zh.save)
    expect(server.requests.some(r => r.method === 'PUT' && r.path === `agents/${id}`)).toBe(true)
    await click(zh.agentsDeleteRoleBtn)
    expect(text()).toContain('删除仓库 acme/widgets 的专属角色「性能调优专员」（perf-tuner）')
    await click(zh.confirm)
    expect(server.requests.some(r => r.method === 'DELETE' && r.path === `agents/${id}`)).toBe(true)
  })

  it('shows Team members only on a repository worker, switches a global role off there, and keeps the switch on a refusal', async () => {
    at({ page: 'agents', id: 'worker:acme/widgets', query: { tab: 'team' } })
    await mount()
    const switchOf = (roleId: string) => document.querySelector<HTMLButtonElement>(`[data-team-role="role:${roleId}"] [role="switch"]`)!
    expect(document.querySelector('[data-agent-tab="team"]')?.getAttribute('aria-selected')).toBe('true')
    expect(document.querySelector('[data-worker-team="acme/widgets"]')).not.toBeNull()

    await click(switchOf('frontend'))
    const put = server.requests.find(r => r.method === 'PUT' && r.path === 'agents/worker:acme/widgets/team')!
    expect(put.body).toEqual({ roleId: 'frontend', enabled: false })
    expect(switchOf('frontend').getAttribute('aria-checked')).toBe('false')

    await click(switchOf('audit'))
    expect(document.querySelector('.dt-toast')?.textContent).toContain('acme/widgets 的角色名册至少需要一个可写角色和一个只读审查角色')
    expect(switchOf('audit').getAttribute('aria-checked')).toBe('true')

    // Another identity has no Team tab, and falls back to its experience.
    await click(all('.dt-agent-item').find(b => b.getAttribute('data-agent-id') === 'orchestrator')!)
    expect(document.querySelector('[data-agent-tab="team"]')).toBeNull()
    expect(document.querySelector('[data-agent-tab="memory"]')?.getAttribute('aria-selected')).toBe('true')
    await click(all('.dt-agent-item').find(b => b.getAttribute('data-agent-id') === 'role:frontend')!)
    expect(document.querySelector('[data-agent-tab="team"]')).toBeNull()
  })

  it('adds a repository role from Team members, locked to the repository, which overrides the global role there', async () => {
    at({ page: 'agents', id: 'worker:acme/widgets', query: { tab: 'team' } })
    await mount()
    await click(zh.agentsTeamAddRepoRole)
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('为 acme/widgets 添加专属角色')
    const select = dialog.querySelector<HTMLSelectElement>('[data-agent-create-repo]')!
    expect(select.disabled).toBe(true)
    expect([...select.options].map(option => option.value)).toEqual(['acme/widgets'])
    const inputs = [...dialog.querySelectorAll<HTMLInputElement>('input')]
    await type(inputs[0]!, 'frontend')
    await type(inputs[1]!, '本仓前端')
    await type(inputs[2]!, '按本仓组件库实现界面')
    await type(dialog.querySelector<HTMLTextAreaElement>('textarea')!, '使用本仓设计系统。')
    await click(zh.agentsCreateSubmit)
    expect(server.requests.find(r => r.method === 'POST' && r.path === 'agents')!.body).toMatchObject({ id: 'frontend', repo: 'acme/widgets' })

    const id = 'role:acme/widgets:frontend'
    await click(all('.dt-agent-item').find(b => b.getAttribute('data-agent-id') === 'worker:acme/widgets')!)
    await click(zh.agentsTabTeam)
    const globalRow = document.querySelector('[data-team-role="role:frontend"]')!
    expect(globalRow.textContent).toContain(zh.agentsTeamOverridden)
    expect(globalRow.querySelector('[role="switch"]')).toBeNull()
    const localRow = document.querySelector(`[data-team-role="${id}"]`)!
    expect(localRow.textContent).toContain(zh.agentsTeamOverridesGlobal)
    await click([...localRow.querySelectorAll('button')].find(b => b.textContent === zh.agentsTeamManage)!)
    expect(document.querySelector('.dt-agent-item[aria-current="true"]')?.getAttribute('data-agent-id')).toBe(id)
  })

  it('omits the removed Agent Team status row and still saves dispatch: true', async () => {
    at({ page: 'settings', query: { group: 'execution' } })
    await mount()

    expect(document.querySelector('[data-agent-team-status]')).toBeNull()
    expect(text()).not.toContain('Agent Team 按身份协作')
    expect(text()).not.toContain('@deepseek-ai/dsh-experimental-agent-team-profile')
    expect(all('.dt-switch-row').map(row => row.querySelector('[role="switch"]')?.getAttribute('aria-label')))
      .toEqual([zh.executorAcceptance, zh.executorMemoryDistill])

    const distill = all('[role="switch"]').find(el => el.getAttribute('aria-label') === zh.executorMemoryDistill)!
    expect(distill.getAttribute('aria-checked')).toBe('true')
    await click(distill)
    expect(distill.getAttribute('aria-checked')).toBe('false')
    await click('保存')
    const putReq = server.requests.find(r => r.method === 'PUT' && r.path === 'settings/executor')
    expect(putReq?.body).toMatchObject({ value: expect.objectContaining({ dispatch: true, memoryDistill: false }) })
  })

  it('keeps Kanban first-layer cards clean while TaskCardModal and TicketPage disclose participated Agents & jump to Agent detail', async () => {
    const teamActivity = {
      workerAgentId: 'worker:acme/widgets',
      workerName: 'acme/widgets',
      roles: [
        { roleId: 'frontend', agentId: 'role:frontend', name: '前端角色', kind: 'role' as const, write: true, spawned: true },
        { roleId: 'audit', agentId: 'role:audit', name: '独立审查角色', kind: 'role' as const, write: false, spawned: true, auditPassed: true },
      ],
      auditsCount: 1,
      latestAuditPassed: true,
      distilled: [
        {
          journalId: 'j-orch-1',
          agentId: 'orchestrator',
          agentName: '调度器',
          action: 'revise' as const,
          text: '不同仓库组件体系独立演进，勿跨仓套用旧项目选型',
          reason: '跨仓库观测冲突自动修正',
          at: '2026-09-23T01:00:00Z',
          undone: false,
        },
      ],
    }
    server.overviewTasks = [{
      key: 'ticket:t1',
      id: 't1',
      ticketId: 't1',
      source: 'github',
      title: '[repo:acme/widgets] 修复回归',
      at: '2026-09-22T00:00:00Z',
      updatedAt: '2026-09-23T00:00:00Z',
      column: 'done',
      stageKind: 'done',
      repository: 'acme/widgets',
    }]
    server.overviewPages = {
      'ticket:t1': {
        key: 'ticket:t1',
        source: 'github',
        title: '[repo:acme/widgets] 修复回归',
        at: '2026-09-22T00:00:00Z',
        updatedAt: '2026-09-23T00:00:00Z',
        entries: [],
        column: 'done',
        stageKind: 'done',
        latestTicket: {
          id: 't1',
          ended: 'completed',
          column: 'done',
          stageKind: 'done',
          summary: '修复已完成',
          canAccept: false, canPromote: false, canDiscard: false,
          teamActivity,
        },
      },
    }
    server.ticketDetails.t1 = { ...server.ticketDetails.t1!, teamActivity }

    // 1) Task overview Kanban board: 1st-layer card does NOT leak role badges or memory notes
    at({ page: 'local' })
    await mount()
    expect(text()).toContain('修复回归')
    expect(text()).not.toContain('前端角色')
    expect(text()).not.toContain('不同仓库组件体系独立演进')

    // Click card -> second-layer modal -> expand default-collapsed team section -> click jump to `orchestrator`
    await click(all('.dt-kanban-card')[0]!)
    const modalToggle = all('[role="dialog"] button').find(b => b.textContent?.includes('本单参与 Agent 与经验演进'))!
    expect(modalToggle.getAttribute('aria-expanded')).toBe('false')
    await click(modalToggle)
    expect(text()).toContain('审查通过')
    expect(text()).toContain('信念修正')
    const jumpBtns = all('[role="dialog"] button').filter(b => b.textContent?.trim() === '查看 Agent →')
    await click(jumpBtns.at(-1)!)

    // Landed on Agents tab with `orchestrator` selected!
    expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Agent')
    expect(document.querySelector('.dt-agent-item[aria-current="true"]')?.getAttribute('data-agent-id')).toBe('orchestrator')

    // 2) TicketPage also renders default-collapsed participated Agents & jump button
    await click(tab('执行'))
    await click('修复回归')
    const ticketDisclosure = all('[data-disclosure-row]').find(el => el.textContent?.includes('参与 Agent 与经验演进'))!
    expect(ticketDisclosure.getAttribute('aria-expanded')).toBe('false')
    await click(ticketDisclosure)
    expect(text()).toContain('前端角色')
    const ticketJump = all('.dt-team-activity-box button').find(b => b.textContent?.trim() === '查看 Agent →')!
    await click(ticketJump)
    expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Agent')
  })
})

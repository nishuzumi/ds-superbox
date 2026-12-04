// @vitest-environment jsdom
// The Source status and settings.
import { act } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { zh } from '../src/client/locales.ts'
import type { SourceKind } from '../src/sources/kind.ts'
import { githubKind } from '../src/sources/github.ts'
import { telegramKind } from '../src/sources/telegram.ts'
import { xKind } from '../src/x-watch.ts'
import { usePanel, mount, remount, settle, all, find, tab, click, type, text, field, at, openSource } from './fixtures/panel.tsx'
import { server, problemOf, droppedReply, actor } from './fixtures/panel-server.ts'
import type { SourceStatusRow } from '../src/client/api.ts'

usePanel()
const runtimeTab = () => click(document.querySelector<HTMLElement>('.dt-source-tabs [role="tab"]:last-child')!)
it('lists each Source with its live state and last-day counts, and opens its detail page with live status and settings', async () => {
  await mount()
  await click(zh['tab.source'])
  expect(document.querySelector('.dt-status-title')?.textContent).toBe(zh.statusTitle)
  expect(all('[data-source-row] .dt-row-name').map(title => title.textContent)).toEqual(['飞书', 'GitHub'])
  expect(document.querySelector('[data-source-row="feishu"] .dt-tag')?.textContent).toBe(zh['sourceState.error'])
  expect(document.querySelector('[data-source-row="feishu"] .dt-source-row-meta')?.textContent).toMatch(/ · 已接收 12 · 已过滤 2$/)
  expect(document.querySelector('[data-source-row="github"] .dt-source-row-meta')?.textContent).not.toContain('已接收')
  expect(all('.dt-card')).toHaveLength(0)
  await openSource('feishu')
  const strip = document.querySelector('.dt-source-health-strip')!
  expect(strip.querySelector('.dt-status-text')?.textContent).toBe(zh['sourceState.error'])
  expect(strip.textContent).toContain('24 小时到达 12')
  expect(text()).toContain('socket closed')
  expect(document.getElementById('dt-source-feishu')).not.toBeNull()
  await click(find(zh.sourceBack, '.dt-source-crumbs button'))
  expect(all('[data-source-row]')).toHaveLength(2)
  server.setup = { ...server.setup, problem: problemOf('agentCliUnset') }
  await remount()
  await click(zh['tab.source'])
  expect(document.querySelector('[data-source-row="github"] [data-problem]')?.textContent).toContain(zh['setup.agentCliUnset'])
  await openSource('github')
  expect(document.querySelector('[data-source-detail="github"]')!.textContent).toContain(`部署检查未通过：${zh['setup.agentCliUnset']}`)
})

it('folds more than six chats into a line of their names', async () => {
  const chats = Array.from({ length: 7 }, (_, n) => ({ chatId: n ? `oc_c${n}` : 'oc_team', listen: 'all' as const }))
  server.settings.sources.feishu = { ...server.settings.sources.feishu!, config: { ...server.settings.sources.feishu!.config, chats } }
  await mount()
  await click(zh['tab.source'])
  await openSource('feishu')
  const summary = all('.dt-card')[0]!.querySelector('.dt-rows-summary')!
  expect(summary.textContent).toBe(['团队群', 'oc_c1', 'oc_c2', 'oc_c3', 'oc_c4', 'oc_c5', 'oc_c6'].join('、'))
})

it('rereads the chats the bot has joined on request and says which are new, keeping unsaved edits', async () => {
  await mount()
  await click(zh['tab.source'])
  await openSource('feishu')
  const feishu = () => all('.dt-card')[0]!
  const button = () => [...feishu().querySelectorAll('button')].find(item => item.textContent === '刷新群列表')!
  await click([...feishu().querySelectorAll('button')].find(item => item.textContent === '添加')!)
  server.joining = { oc_new: '新群' }
  await click(button())
  expect(server.requests.find(request => request.path === 'sources/feishu/labels')).toMatchObject({ method: 'POST' })
  expect(document.querySelector('.dt-toast')?.textContent).toBe('列表已更新，新增：新群')
  // The row being added stays, and now offers the new chat.
  const pick = feishu().querySelectorAll('.dt-rows-item')[1]!.querySelector<HTMLSelectElement>('select[aria-label="选择机器人已加入的群"]')!
  expect([...pick.options].map(option => option.textContent)).toEqual(['选择机器人已加入的群', '另一个群', '新群'])
  await click(button())
  expect([...document.querySelectorAll('.dt-toast')].at(-1)?.textContent).toBe(zh.labelsCurrent)
  server.joinError = 'lark-cli: token expired'
  await click(button())
  expect([...document.querySelectorAll('.dt-toast')].at(-1)?.textContent).toBe('读取失败，列表保持不变：lark-cli: token expired')
  expect(button().disabled).toBe(false)
  // Only a field whose key column offers a refresh shows the button.
  await click(zh.sourceBack)
  await openSource('github')
  expect([...all('.dt-card')[0]!.querySelectorAll('button')].some(item => item.textContent === '刷新群列表')).toBe(false)
})

it('renders each Source\'s settings from its kind\'s fields and saves one Source against its own revision', async () => {
  await mount()
  await click(zh['tab.source'])
  expect(all('[data-source-row] .dt-row-name').map(name => name.textContent)).toEqual(['飞书', 'GitHub'])
  await openSource('feishu')
  const feishu = all('.dt-card')[0]!
  expect(feishu.textContent).toContain('接收的群')
  await click([...feishu.querySelectorAll('button')].find(button => button.textContent === '添加')!)
  const rows = feishu.querySelectorAll('.dt-rows-item')
  // A saved chat shows its name; a row being added picks from the joined chats not yet configured.
  expect(rows[0]!.querySelector('.dt-row-label')?.textContent).toBe('团队群')
  expect(rows[0]!.querySelector('select[aria-label="选择机器人已加入的群"]')).toBeNull()
  const pick = rows[1]!.querySelector<HTMLSelectElement>('select[aria-label="选择机器人已加入的群"]')!
  expect([...pick.options].map(option => option.textContent)).toEqual(['选择机器人已加入的群', '另一个群'])
  await type(pick, 'oc_other')
  await type(rows[1]!.querySelector('select[aria-label="接收"]')!, 'all')
  await click('接收私聊')
  await act(async () => { feishu.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.requests.find(request => request.path === 'settings/source:feishu')).toMatchObject({ method: 'PUT', body: { revision: 0,
    value: { enabled: true, config: { chats: [{ chatId: 'oc_team', listen: 'mentions' }, { chatId: 'oc_other', listen: 'all' }],
      directMessages: false } } } })
  expect(server.settings.sources.feishu!.config).toMatchObject({ directMessages: false })
  await click(zh.sourceBack)
  await openSource('github')
  const github = all('.dt-card')[0]!
  await click('运行来源：GitHub')
  server.revisions['source:github'] = 5
  await act(async () => { github.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  // Another save changed nothing this draft changed, so the draft moves onto the newer revision and saves from there.
  expect(github.querySelector('.dt-savebar')?.textContent).toContain('设置已在别处修改，你的修改已合并到最新版本')
  await act(async () => { github.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.settings.sources.github).toMatchObject({ enabled: false })
  expect(server.revisions['source:github']).toBe(6)
})

it('shows the account each CLI signs in as, and keeps a saved CLI on screen while dsh-superagent restarts', async () => {
  await mount()
  await click(tab(zh['tab.source']))
  await openSource('github')
  const github = all('.dt-card')[0]!
  const cliSpec = githubKind.fields.find(spec => spec.key === 'cli')!
  const cliLabel = typeof cliSpec.label === 'string' ? cliSpec.label : cliSpec.label.zh
  const labelOf = (spec: typeof githubKind.fields[number]) => typeof spec.label === 'string' ? spec.label : spec.label.zh
  const hasLabel = (spec: typeof githubKind.fields[number]) => spec.type === 'text' || spec.type === 'number' || spec.type === 'select'
  const expectedTopLabels = [
    zh.githubTokenLabel,
    ...githubKind.fields.filter(spec => !spec.advanced && hasLabel(spec) && spec.key !== 'repository' && spec.key !== 'repositories').map(labelOf),
  ]
  const expectedAllLabels = [...expectedTopLabels, ...githubKind.fields.filter(spec => spec.advanced && hasLabel(spec)).map(labelOf)]
  const labels = () => [...github.querySelectorAll('label')].map(label => label.textContent)
  expect(labels()).toEqual(expectedTopLabels)
  const repoInput = field<HTMLInputElement>('监听的仓库')
  expect(repoInput.value).toBe('acme/widgets')
  const repoPattern = repoInput.getAttribute('pattern')!
  expect(repoPattern).toBeTruthy()
  expect(() => new RegExp(`^(?:${repoPattern})$`, 'v')).not.toThrow()
  expect(new RegExp(`^(?:${repoPattern})$`, 'v').test('nishuzumi/vm-test')).toBe(true)
  expect(new RegExp(`^(?:${repoPattern})$`, 'v').test('invalid')).toBe(false)
  await click([...github.querySelectorAll<HTMLElement>('[data-disclosure-row]')].find(row => row.textContent?.includes('高级'))!)
  expect(labels()).toEqual(expectedAllLabels)
  expect(github.textContent).toContain('当前账号 @agent-bot')
  // A fact describes the saved value, so an edited CLI shows none until it is saved.
  await type(field<HTMLInputElement>(cliLabel), 'gh-other')
  expect(github.textContent).not.toContain('当前账号 @agent-bot')
  await click(zh.discard)
  expect(github.textContent).toContain('当前账号 @agent-bot')
  await click(zh.sourceBack)
  await openSource('feishu')
  expect(all('.dt-card')[0]!.textContent).toContain('当前机器人 Widgets Bot')
  await click(zh.sourceBack)
  await openSource('github')
  const githubAgain = all('.dt-card')[0]!
  await click([...githubAgain.querySelectorAll<HTMLElement>('[data-disclosure-row]')].find(row => row.textContent?.includes('高级'))!)
  await type(field<HTMLInputElement>(cliLabel), '/opt/bin/gh-agent')
  expect(githubAgain.textContent).toContain('保存会重启 dsh-superagent：2 个进行中的派工会中断，并带恢复说明重新开始。')
  await act(async () => { githubAgain.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.settings.sources.github!.config).toMatchObject({ cli: '/opt/bin/gh-agent' })
  expect(text()).toContain(zh.savedRestarting)
  // The saved value stays, and the card's fields are disabled, until the saved revision returns with the restarted dsh-superagent.
  expect(field<HTMLInputElement>(cliLabel).value).toBe('/opt/bin/gh-agent')
  expect(field(cliLabel).matches(':disabled')).toBe(true)
  expect(sessionStorage.getItem('dsh-superagent/draft/master/source:github')).toBeNull()
})

it('points a setup problem at the settings that fix it', async () => {
  server.setup = { ...server.setup, problem: problemOf('agentCliUnset'), accounts: null }
  await mount()
  expect(text()).toContain(zh.problemSetup)
  expect(text()).toContain(zh['setup.agentCliUnset'])
  // Nothing runs while setup waits, so the Executor says so instead of counting.
  expect(text()).toContain(zh.executorWaitingSetup)
  expect(all('.dt-stat').map(stat => stat.textContent)).not.toContain('执行中2 / 3')
  expect(text()).toContain('在来源 › GitHub 的配置页填写或更新 GitHub Token 后保存，会自动重新检查')
  await click(find(zh.problemSetup, 'button, a, [role="button"]'))
  expect(tab(zh['tab.source']).getAttribute('aria-selected')).toBe('true')
  expect(document.querySelector('[data-source-detail]')?.getAttribute('data-source-detail')).toBe('github')
  expect(document.querySelector('[data-source-detail="github"]')!.textContent).toContain(`部署检查未通过：${zh['setup.agentCliUnset']}`)
  await click(tab(zh['tab.settings']))
  await click(find(zh['settingsGroup.deployment'], '.dt-settings-link'))
  expect(text()).toContain(`部署检查未通过：${zh['setup.agentCliUnset']}`)
  // After a fix outside dsh-superagent, a check runs setup again.
  await click(zh.setupCheck)
  expect(server.requests.filter(request => request.path === 'setup/check')).toEqual([{ path: 'setup/check', method: 'POST' }])
  expect(text()).toContain(zh.setupChecking)
  server.setup = { ...server.setup, problem: problemOf('gitTooOld') }
  await remount()
  await click(zh['tab.overview'])
  await click(find(zh.problemSetup, 'button, a, [role="button"]'))
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['settingsGroup.deployment'])
  expect(text()).toContain('部署检查未通过：git 没有读取 dsh-superagent 为 github.com 写的凭据配置')
})

it('shows a failed Feishu bot check as a problem of the Feishu Source only, with a check after a fix outside dsh-superagent', async () => {
  server.setup = { ...server.setup, feishuProblem: problemOf('feishuBotNotReady', { app: 'cli_bot', status: 'missing' }),
    accounts: { ...server.setup.accounts!, feishu: null } }
  await mount()
  expect(text()).toContain(zh.problemSetupFeishu)
  expect(text()).not.toContain('飞书 来源异常')
  await click(find(zh.problemSetupFeishu, 'button, a, [role="button"]'))
  expect(document.querySelector('[data-source-detail]')?.getAttribute('data-source-detail')).toBe('feishu')
  const feishu = document.querySelector('[data-source-detail="feishu"]')!
  expect(feishu.textContent).toContain('部署检查未通过：应用 cli_bot 的机器人身份状态是 missing；用 lark-cli 配置应用密钥。')
  // dsh-superagent runs meanwhile, so checking again asks first: the restart interrupts running Executor Sessions.
  await click([...feishu.querySelectorAll('button')].find(button => button.textContent === '重新检查')!)
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('重新检查会重启 dsh-superagent：2 个进行中的派工会中断')
  expect(server.requests.some(request => request.path === 'setup/check')).toBe(false)
  await click(zh.confirm)
  expect(server.requests.some(request => request.path === 'setup/check')).toBe(true)
  await click(tab(zh['tab.source']))
  // The Source's state carries the problem once, not again as its health.
  expect(document.querySelector('[data-source-row="feishu"]')!.textContent?.match(/cli_bot 的机器人身份状态是 missing/g)).toHaveLength(1)
})

it('shows the Sources waiting for the deployment check, and the problem on the Source that fixes it, with its link', async () => {
  server.setup = { ...server.setup, problem: problemOf('repositoryUnset'), accounts: null }
  await mount()
  await click(zh['tab.source'])
  const rows = all('[data-source-row]')
  // The GitHub Source is where the problem is fixed, so it shows the error; Feishu waits.
  expect(rows.map(row => row.querySelector('.dt-tag')?.textContent)).toEqual(['等待部署检查', zh['sourceState.error']])
  expect(text()).not.toContain('Waiting for setup')
  expect(rows[1]!.querySelector('[data-problem]')?.textContent).toContain('GitHub 来源没有设置监听的仓库。')
  await click(find(zh.sourceManage, '[data-source-row="github"] button'))
  expect(document.querySelector('[data-source-detail]')?.getAttribute('data-source-detail')).toBe('github')
  expect(document.querySelector('.dt-source-health-strip + .dt-error')?.textContent).toContain('部署检查未通过：GitHub 来源没有设置监听的仓库。')
})

it('shows a Source\'s health in the interface language, and a diagnostic as reported', async () => {
  server.health = { github: { state: 'error', detail: '3 consecutive failed polls; last: EOF', code: 'pollFailures', values: { count: '3',
    error: 'EOF' } } }
  await mount()
  await click(zh['tab.source'])
  await openSource('github')
  expect(text()).toContain('GitHub 来源：连续 3 次轮询失败，最近一次：EOF')
  expect(text()).not.toContain('consecutive')
  await click(zh.sourceBack)
  await openSource('feishu')
  await runtimeTab()
  // Diagnostics list every part's health, healthy ones too; a diagnostic without a code shows as reported.
  const health = document.querySelector('[data-source-runtime="feishu"] .dt-list')!
  expect(health.querySelector('.dt-mono')?.textContent).toBe('socket closed')
})

it('shows a refused Source save with the output of the tool that failed on its own line', async () => {
  await mount()
  await click(zh['tab.source'])
  await openSource('feishu')
  const feishu = all('.dt-card')[0]!
  await type(field<HTMLInputElement>('机器人的 lark-cli'), 'lark-broken')
  await act(async () => { feishu.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(feishu.querySelector('.dt-savebar [role="alert"]')?.textContent).toBe('机器人的 lark-cli 不可用。\nlark-cli: app secret missing')
})

it('shows a setup problem on its Source card within one read of the settings, which the settings groups share', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  at({ page: 'settings', query: { group: 'source', source: 'github' } })
  await mount()
  const detail = () => document.querySelector('[data-source-detail="github"]')!
  expect(detail().textContent).not.toContain(zh['setup.agentCliUnset'])
  server.setup = { ...server.setup, problem: problemOf('agentCliUnset') }
  // A stored Settings › Sources route opens the Source page; the settings are read every five seconds, as the state is.
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) }); await settle()
  expect(server.requests.filter(request => request.path === 'settings')).toHaveLength(2)
  expect(detail().textContent).toContain(zh['setup.agentCliUnset'])
})

it('lists the messages a Source did not send in the last day under it, newest first, with why and where they belong', async () => {
  // Include a drop older than 24h (m0) and one with a missing thread (m1).
  server.dropped = [droppedReply('m3', 1, 'feishu', 'channelGone', { ticket: { id: 't1', title: '修复回归' } }),
    droppedReply('m2', 3, 'feishu', 'channelIgnored'), droppedReply('m1', 4, 'feishu', 'channelGone', { thread: false }),
    droppedReply('m0', 30, 'feishu', 'channelGone'), droppedReply('g0', 2, 'github', 'channelGone')]
  await mount()
  await click(zh['tab.source'])
  await openSource('github')
  // The tab counts the filtered Triggers and unsent messages it lists.
  expect(document.querySelector('.dt-source-tabs [role="tab"]:last-child')?.textContent).toBe('运行记录与诊断 (2)')
  await runtimeTab()
  expect(text()).toContain(`${zh.sourceDroppedTitle} 1`)
  await click(zh.sourceBack)
  await openSource('feishu')
  await runtimeTab()
  const feishu = document.querySelector('[data-source-runtime="feishu"]')!
  const disclosure = (scope: Element) =>
    [...scope.querySelectorAll<HTMLElement>('[data-disclosure-row]')].find(row => row.textContent?.includes(zh.sourceDroppedTitle))!
  await click(disclosure(feishu))
  const rows = [...feishu.querySelectorAll('.dt-disclosure-body .dt-row')].map(row => [row.querySelector('.dt-row-title')?.textContent,
    row.querySelector('.dt-tag')?.textContent, row.querySelector('button')?.textContent])
  expect(rows).toEqual([['Reply m3', zh['reason.channelGone'], '修复回归'],
    ['Reply m2', zh['reason.channelIgnored'], zh['term.thread']], ['Reply m1', zh['reason.channelGone'], undefined]])
  await click(find('修复回归', '.dt-disclosure-body button'))
  expect(tab(zh['tab.execution']).getAttribute('aria-selected')).toBe('true')
  await remount()
  await click(zh['tab.source'])
  await openSource('feishu')
  await runtimeTab()
  await click(disclosure(document.body))
  // A Feishu Channel names its chat; the link opens the Thread of the message it answers, which the host found.
  await click(find(zh['term.thread'], '.dt-disclosure-body button'))
  expect(server.requests.some(request => request.path.startsWith('threads/feishu:oc_1:om_root'))).toBe(true)
  expect(text()).not.toContain(zh.threadNotFound)
})

it('takes no space for messages that were all sent, and says so when a Source has no records', async () => {
  await mount()
  await click(zh['tab.source'])
  expect(text()).not.toContain(zh.sourceDroppedTitle)
  await openSource('feishu')
  expect(document.querySelector('.dt-source-health-strip button')?.textContent).toBeUndefined()
  expect(document.querySelector('.dt-source-tabs [role="tab"]:last-child')?.textContent).toBe(zh.sourceTab_runtime)
  await runtimeTab()
  expect(text()).not.toContain(zh.sourceDroppedTitle)
  expect(document.querySelector('[data-source-runtime="feishu"]')?.textContent).toContain(zh.sourceRuntimeEmpty)
  expect(document.getElementById('dt-source-feishu')?.closest('[hidden]')).not.toBeNull()
  await click(find(zh.sourceTab_config, '.dt-source-tabs [role="tab"]'))
  expect(document.getElementById('dt-source-feishu')?.closest('[hidden]')).toBeNull()
  // Unsaved in-memory token draft survives switching between Configuration and Activity & diagnostics.
  await click(zh.sourceBack)
  await openSource('github')
  await type(field<HTMLInputElement>(zh.githubTokenLabel), 'draft-token-value')
  await runtimeTab()
  await click(find(zh.sourceTab_config, '.dt-source-tabs [role="tab"]'))
  expect(field<HTMLInputElement>(zh.githubTokenLabel).value).toBe('draft-token-value')
})

type PollRun = SourceStatusRow['activity'][number]
const pollRun = (id: string, status: PollRun['status'], fields: Partial<PollRun> = {}): PollRun => ({ id, at: '2026-09-23T00:00:00Z',
  durationMs: 100, status, fetched: 0, accepted: 0, excluded: { seen: 0, self: 0, blocked: 0, filtered: 0 }, streams: [], ...fields })
it('lists the latest polls with what each fetched, accepted and excluded, five at a time, without counting them on the tab', async () => {
  server.sourceActivity = { feishu: [
    pollRun('r1', 'ok', { provider: 'newsliquid', durationMs: 320, fetched: 20, accepted: 5, excluded: { seen: 14, self: 1, blocked: 0, filtered: 0 },
      streams: [{ stream: 'mentions', label: '@SuperBoxAgent', ok: true, fetched: 0 }, { stream: 'queries', label: 'magpie', ok: true, fetched: 20 }] }),
    pollRun('r2', 'partial', { provider: 'cookie', durationMs: 1234, fetched: 3, accepted: 1, excluded: { seen: 0, self: 0, blocked: 1, filtered: 1 },
      streams: [{ stream: 'mentions', label: '@SuperBoxAgent', ok: true, fetched: 3 },
        { stream: 'queries', label: 'magpie', ok: false, fetched: 0, error: 'rate limited' }] }),
    pollRun('r3', 'error', { error: 'X cookies expired' }),
    ...['r4', 'r5', 'r6', 'r7'].map(id => pollRun(id, 'ok'))] }
  await mount()
  await click(zh['tab.source'])
  await openSource('feishu')
  // Polls are routine; only filtered Triggers and unsent messages count on the tab.
  expect(document.querySelector('.dt-source-tabs [role="tab"]:last-child')?.textContent).toBe(zh.sourceTab_runtime)
  await runtimeTab()
  const runtime = document.querySelector('[data-source-runtime="feishu"]')!
  expect(runtime.textContent).not.toContain(zh.sourceRuntimeEmpty)
  expect(runtime.querySelector('[data-poll-summary]')?.textContent).toBe('成功 5 · 部分成功 1 · 失败 1 · 搜到 23 · 有效 6 · 排除 17')
  const run = (id: string) => runtime.querySelector(`[data-poll-run="${id}"]`)!
  expect(all('[data-poll-run]').map(row => row.getAttribute('data-poll-run'))).toEqual(['r1', 'r2', 'r3', 'r4', 'r5'])
  expect([...run('r1').querySelectorAll('.dt-tag')].map(tag => tag.textContent)).toEqual(['成功', 'NewsLiquid'])
  expect(run('r1').querySelector('[data-poll-counts]')?.textContent).toBe('搜到 20 · 有效 5 · 排除 15（重复 14 · 自身 1）')
  expect(run('r1').querySelector('[data-poll-duration]')?.textContent).toBe('320ms')
  expect([...run('r1').querySelectorAll('[data-poll-stream]')].map(stream => stream.textContent))
    .toEqual(['提及 @SuperBoxAgent: 0', '搜索 magpie: 20'])
  expect([...run('r2').querySelectorAll('.dt-tag')].map(tag => tag.textContent)).toEqual(['部分成功', 'Cookie'])
  expect(run('r2').querySelector('[data-poll-counts]')?.textContent).toBe('搜到 3 · 有效 1 · 排除 2（屏蔽 1 · 策略过滤 1）')
  expect(run('r2').querySelector('[data-poll-duration]')?.textContent).toBe('1.2s')
  const failed = run('r2').querySelector('[data-poll-stream][data-ok="false"]')!
  expect([failed.textContent, failed.className, failed.getAttribute('title')]).toEqual(['搜索 magpie: 失败', 'dt-error-text', 'rate limited'])
  expect(run('r3').getAttribute('data-status')).toBe('error')
  expect(run('r3').querySelector('[data-poll-counts]')?.textContent).toBe('搜到 0 · 有效 0 · 排除 0')
  expect(run('r3').querySelector('[data-poll-error]')?.textContent).toBe('X cookies expired')
  expect(run('r4').querySelector('.dt-row-meta')).toBeNull()
  const toggle = runtime.querySelector<HTMLElement>('[data-poll-toggle]')!
  expect(toggle.textContent).toBe('查看全部 7 条')
  await click(toggle)
  expect(all('[data-poll-run]')).toHaveLength(7)
  expect(toggle.textContent).toBe(zh.sourcePollCollapse)
  await click(toggle)
  expect(all('[data-poll-run]')).toHaveLength(5)
})

it('lists the latest accepted Triggers behind a fold, linking only to http(s) originals', async () => {
  server.sourceRecent = { feishu: [
    { id: 'a1', at: '2026-09-23T00:01:00Z', actor: actor('x', 'alice'), preview: 'please fix the build', url: 'https://x.com/alice/status/1',
      stream: 'queries', query: 'magpie' },
    { id: 'a2', at: '2026-09-23T00:00:00Z', actor: actor('x', 'bob'), preview: 'hello bot', url: 'javascript:alert(1)', stream: 'mentions' },
    { id: 'a3', at: '2026-09-22T23:59:00Z', actor: actor('x', 'carol'), preview: 'hey', stream: 'mentions', mentionHandle: 'SuperBoxAgent' }] }
  await mount()
  await click(zh['tab.source'])
  await openSource('feishu')
  await runtimeTab()
  const runtime = document.querySelector('[data-source-runtime="feishu"]')!
  expect(runtime.textContent).not.toContain(zh.sourceRuntimeEmpty)
  expect(runtime.querySelector('[data-poll-activity]')).toBeNull()
  // Folded by default: only the titled count shows.
  expect(runtime.querySelector('[data-recent-trigger]')).toBeNull()
  const fold = [...runtime.querySelectorAll<HTMLElement>('[data-disclosure-row]')].find(row => row.textContent?.includes(zh.sourceRecentTitle))!
  expect(fold.textContent).toContain(`${zh.sourceRecentTitle} 3`)
  await click(fold)
  const first = runtime.querySelector('[data-recent-trigger="a1"]')!
  expect(first.querySelector('.dt-row-title')?.textContent).toContain('please fix the build')
  expect(first.querySelector('.dt-tag')?.textContent).toBe('搜索 · magpie')
  const link = first.querySelector('a')!
  expect([link.getAttribute('href'), link.getAttribute('target'), link.getAttribute('rel')])
    .toEqual(['https://x.com/alice/status/1', '_blank', 'noopener noreferrer'])
  const second = runtime.querySelector('[data-recent-trigger="a2"]')!
  expect(second.querySelector('.dt-tag')?.textContent).toBe(zh.sourcePollStream_mentions)
  expect(second.querySelector('a')).toBeNull()
  expect(runtime.querySelector('[data-recent-trigger="a3"] .dt-tag')?.textContent).toBe('提及 · @SuperBoxAgent')
})

it('reads the settings again as soon as dsh-superagent answers after a save restarted it', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  at({ page: 'settings', query: { group: 'source', source: 'github' } })
  await mount()
  const github = all('.dt-card')[0]!
  const cliSpec = githubKind.fields.find(spec => spec.key === 'cli')!
  const cliLabel = typeof cliSpec.label === 'string' ? cliSpec.label : cliSpec.label.zh
  if (cliSpec.advanced) {
    await click([...github.querySelectorAll<HTMLElement>('[data-disclosure-row]')].find(row => row.textContent?.includes('高级'))!)
  }
  await type(field<HTMLInputElement>(cliLabel), '/opt/bin/gh-agent')
  await act(async () => { github.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(field(cliLabel).matches(':disabled')).toBe(true)
  // dsh-superagent restarts: DSH answers with empty 404s, then it answers again.
  server.down = true
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) }); await settle()
  server.down = false
  const reads = server.requests.filter(request => request.path === 'settings').length
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) }); await settle()
  expect(server.requests.filter(request => request.path === 'settings').length).toBeGreaterThan(reads)
  expect(field(cliLabel).matches(':disabled')).toBe(false)
  expect(field<HTMLInputElement>(cliLabel).value).toBe('/opt/bin/gh-agent')
})

it('manages the write-only Telegram Bot Token field integrated with SaveBar and keeps advanced fields folded', async () => {
  server.kinds.push(telegramKind(() => undefined) as unknown as SourceKind)
  server.telegramCredentials = { TELEGRAM_BOT_TOKEN: { env: '111:env_token_placeholder_00000000000' } }
  at({ page: 'settings', query: { group: 'source', source: 'telegram' } })
  await mount()

  const card = () => document.getElementById('dt-source-telegram')!
  // Main view has clean top-level fields only; tokenRef is tucked inside Advanced
  const visibleLabels = () => [...card().querySelectorAll('label')].map(el => el.textContent)
  expect(visibleLabels()).toEqual(['机器人 Bot Token', 'HTTP 代理地址（可选）', '其他群'])
  expect(card().textContent).toContain('接收的群')
  expect(card().textContent).toContain('接收私聊')
  expect(card().textContent).toContain('已从环境变量读取 (TELEGRAM_BOT_TOKEN)')

  // Opening Advanced reveals tokenRef; the retired token file field is gone
  await click([...card().querySelectorAll<HTMLElement>('[data-disclosure-row]')].find(row => row.textContent?.includes('高级'))!)
  expect(visibleLabels()).toContain('凭据变量名')
  expect(visibleLabels()).not.toContain('机器人 Token 文件路径')

  const tokenInput = () => field<HTMLInputElement>('机器人 Bot Token')
  expect(tokenInput().type).toBe('password')
  expect(tokenInput().placeholder).toBe(zh.telegramTokenPlaceholderEnv)

  // Typing ONLY in the password input activates SaveBar without storing plaintext in sessionStorage
  await type(tokenInput(), 'bad-token')
  expect(sessionStorage.getItem('dsh-superagent/draft/master/source:telegram')).toBeNull()
  expect(card().querySelector('.dt-savebar')).not.toBeNull()

  // Toggle Show / Hide
  await click(find('显示', '#dt-source-telegram button'))
  expect(tokenInput().type).toBe('text')
  await click(find('隐藏', '#dt-source-telegram button'))
  expect(tokenInput().type).toBe('password')

  // Saving an invalid token shows localized error in SaveBar alert without echoing secret
  await act(async () => { card().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(card().querySelector('.dt-savebar [role="alert"]')?.textContent).toBe(zh['userError.invalidTelegramToken'])

  // Paste valid BotFather token AND enable Telegram in one Save -> PUT credentials/telegram runs BEFORE PUT settings/source:telegram
  const validToken = ['99887766', 'AAH_WebPasteBotFatherToken_123456'].join(':')
  await type(tokenInput(), validToken)
  await click('运行来源：Telegram')
  await act(async () => { card().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()

  const writeOrder = server.requests
    .filter(req => req.method === 'PUT' && (req.path === 'credentials/telegram' || req.path === 'settings/source:telegram'))
    .map(req => req.path)
  expect(writeOrder.slice(-2)).toEqual(['credentials/telegram', 'settings/source:telegram'])
  expect(tokenInput().value).toBe('')
  expect(card().textContent).toContain('已保存在 DSH 凭据库')
  expect(tokenInput().placeholder).toBe(zh.telegramTokenPlaceholderStored)
  expect(server.settings.sources.telegram?.enabled).toBe(true)

  // Clear button removes stored file credential cleanly
  await click(find('清除', '#dt-source-telegram button'))
  expect(server.requests.some(req => req.method === 'DELETE' && req.path === 'credentials/telegram')).toBe(true)
  expect(card().textContent).toContain('已从环境变量读取 (TELEGRAM_BOT_TOKEN)')
})

it('shows clean GitHub Token unset copy on the GitHub detail page, right above its settings', async () => {
  server.health = { github: { state: 'paused', detail: 'The Source is on, and its GitHub token is not set', code: 'githubCliUnset' } }
  await mount()
  await click(zh['tab.source'])
  expect(document.querySelector('[data-source-row="github"] .dt-tag')?.textContent).toBe(zh['sourceState.warning'])
  await openSource('github')
  const detail = document.querySelector('[data-source-detail="github"]')!
  expect(detail.querySelector('.dt-source-health-strip .dt-status-text')?.textContent).toBe(zh['sourceState.warning'])
  const note = detail.querySelector('.dt-source-health-strip ~ .dt-hint')?.textContent
  expect(note).toContain('GitHub 来源：来源已打开，还没有设置 GitHub Token')
  expect(note).not.toContain('自定义 CLI')
  expect(detail.querySelector('#dt-source-github')).not.toBeNull()
})

const installX = () => { server.kinds = [...server.kinds, xKind(() => { throw new Error('unused') }, () => { throw new Error('unused') }) as unknown as SourceKind] }
const capRow = (cap: string) => document.querySelector<HTMLElement>(`[data-x-cap="${cap}"]`)!
const pressedPresets = () => all('[data-x-preset][aria-pressed="true"]').map(preset => preset.getAttribute('data-x-preset'))
const segment = (cap: string, label: string) => [...capRow(cap).querySelectorAll<HTMLElement>('.dt-segment')].find(button => button.textContent === label)!
const xSubmit = async () => {
  await act(async () => { document.getElementById('dt-source-x')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
  await settle()
}

it('routes each X read capability through one list with presets, saves all three keys, and relabels the credential rows', async () => {
  installX()
  server.settings = { ...server.settings, sources: { ...server.settings.sources, x: { enabled: false, config: { readProvider: 'cookie' } } } }
  await mount()
  await click(zh['tab.source'])
  await openSource('x')
  // One routing list replaces the four generic provider fields.
  expect(all('[data-x-cap-routing]')).toHaveLength(1)
  expect(all('#dt-source-x [role="tablist"]').map(list => list.getAttribute('aria-label')).filter(label => /通道|来源/.test(label ?? '')))
    .toEqual([])
  expect(all('[data-x-cap-routing] [role="tablist"]').map(list => list.getAttribute('aria-label')))
    .toEqual([zh['xCaps.mentions'], zh['xCaps.search'], zh['xCaps.thread']])
  expect(all('[data-x-cap]').map(row => row.getAttribute('data-x-cap'))).toEqual(['mentions', 'search', 'thread', 'reply'])
  expect(capRow('reply').querySelector('.dt-tag')?.textContent).toBe(zh['xCaps.replyFixed'])
  expect(capRow('reply').querySelector('[role="tablist"]')).toBeNull()
  expect(pressedPresets()).toEqual(['allCookie'])
  expect(document.querySelector('[data-x-role="cookie"]')?.textContent).toBe('承担：提及 · 搜索 · 上下文 · 回复')

  await click(document.querySelector<HTMLElement>('[data-x-preset="minCookie"]')!)
  expect(pressedPresets()).toEqual(['minCookie'])
  expect(segment('search', 'NewsLiquid').getAttribute('aria-selected')).toBe('true')
  await click(segment('search', 'Cookie'))
  expect(pressedPresets()).toEqual(['hybrid'])
  await xSubmit()
  expect(server.requests.filter(request => request.path === 'settings/source:x' && request.method === 'PUT').at(-1)?.body).toMatchObject({
    value: { config: { readProvider: 'newsliquid', mentionsProvider: 'newsliquid', searchProvider: 'cookie', threadProvider: 'newsliquid' } } })
  await settle()
  expect(document.querySelector('[data-x-role="cookie"]')?.textContent).toBe('承担：搜索 · 回复')
  expect(document.querySelector('[data-x-role="newsliquid"]')?.textContent).toBe('承担：提及 · 上下文')
  // Reads routed to an unconfigured credential are flagged on that row.
  expect(document.querySelector('[data-x-role-warn="newsliquid"]')?.textContent).toBe('未配置 · 提及 · 上下文将失败')
  expect(document.querySelector('[data-x-role-warn="cookie"]')?.textContent).toBe('未配置 · 搜索将失败')
})

type RequestLog = SourceStatusRow['requests'][number]
const requestLog = (id: string, fields: Partial<RequestLog> = {}): RequestLog => ({ id, at: '2026-12-04T13:56:14.408Z', capability: 'search',
  provider: 'newsliquid', ok: true, transport: 'http', method: 'POST', target: '/open/twitter_search', argSummary: 'keywords="magpie"',
  statusCode: 200, durationMs: 412, request: { headers: { Authorization: '[redacted]' }, body: { keywords: 'magpie' } }, response: { success: true },
  ...fields })

it('shows X requests as a filterable log in place of the poll list, expanding one row into its redacted request and response', async () => {
  installX()
  const writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  onTestFinished(() => { Reflect.deleteProperty(navigator, 'clipboard') })
  server.sourceActivity = { x: [pollRun('r1', 'ok')] }
  server.sourceRequests = { x: [
    requestLog('q1', { outcome: { fetched: 20, accepted: 3, excluded: { seen: 16, self: 1, blocked: 0, filtered: 0 } } }),
    requestLog('q2', { ok: false, statusCode: 400, durationMs: 1540, error: 'query failed', response: { success: false } }),
    requestLog('q3', { capability: 'reply', provider: 'cookie', transport: 'cli', method: 'CLI', target: 'twitter post', statusCode: undefined,
      exitCode: 0, argSummary: '--reply-to 1', durationMs: 680, outcome: { sentUrl: 'https://x.com/bot/status/9' } }),
    requestLog('q4', { capability: 'reply', provider: 'cookie', transport: 'cli', method: 'CLI', target: 'twitter post', statusCode: undefined,
      exitCode: 0, outcome: { sentUrl: 'javascript:alert(1)' } }),
    requestLog('q5', { capability: 'mentions', provider: 'cookie', transport: 'cli', method: 'CLI', target: 'twitter search', statusCode: undefined,
      ok: false, exitCode: 1 })] }
  await mount()
  await click(zh['tab.source'])
  await openSource('x')
  // Requests are routine; only filtered Triggers and unsent messages count on the tab (the fixture's one filtered Trigger).
  expect(document.querySelector('.dt-source-tabs [role="tab"]:last-child')?.textContent).toBe('运行记录与诊断 (1)')
  await runtimeTab()
  const runtime = { querySelector: <E extends Element = Element>(selector: string) => document.querySelector(`[data-source-runtime="x"] ${selector}`) as E | null }
  // The request log replaces the poll list on X.
  expect(runtime.querySelector('[data-poll-activity]')).toBeNull()
  expect(runtime.querySelector('[data-request-count]')?.textContent).toBe('5 / 5')
  expect(runtime.querySelector('[data-request-summary]')?.textContent).toBe('成功 3 · 失败 2')
  const ids = () => all('[data-request-log]').map(row => row.getAttribute('data-request-log'))
  const row = (id: string) => runtime.querySelector<HTMLElement>(`[data-request-log="${id}"]`)!
  expect(row('q1').querySelector('.dt-reqlog-time')?.textContent).toMatch(/^\d\d:\d\d:\d\d\.408$/)
  expect(all('[data-request-status]').map(status => status.textContent)).toEqual(['200', '400', 'CLI 0', 'CLI 0', 'EXIT 1'])
  expect([...row('q1').querySelectorAll('.dt-tag')].map(tag => tag.textContent)).toEqual(['NewsLiquid', '搜索'])
  expect(row('q1').querySelector('.dt-reqlog-target')?.textContent).toBe('POST/open/twitter_search' + 'keywords="magpie"')
  expect(all('[data-request-result]').map(result => result.textContent))
    .toEqual(['3/20 · 412ms', '失败 · 1.54s', '已发出 · 680ms', '已发出 · 412ms', '失败 · 412ms'])

  const pill = (key: string) => runtime.querySelector<HTMLElement>(`[data-request-filter="${key}"]`)!
  expect(pill('failed').textContent).toBe('仅失败 (2)')
  expect(pill('identity')).toBeNull()
  await click(pill('failed'))
  expect(ids()).toEqual(['q2', 'q5'])
  await click(pill('cookie'))
  expect(ids()).toEqual(['q5'])
  expect(runtime.querySelector('[data-request-count]')?.textContent).toBe('1 / 5')
  await click(pill('thread'))
  expect(runtime.querySelector('.dt-reqlog-empty')?.textContent).toBe(zh['reqlog.empty'])
  await click(pill('all'))
  expect(ids()).toEqual(['q1', 'q2', 'q3', 'q4', 'q5'])
  expect(pill('all').getAttribute('aria-pressed')).toBe('true')

  // Collapsed by default; one row expands at a time.
  expect(runtime.querySelector('[data-request-detail]')).toBeNull()
  await click(row('q1').querySelector<HTMLElement>('.dt-reqlog-row')!)
  const detail = () => runtime.querySelector<HTMLElement>('[data-request-detail]')!
  expect(detail().getAttribute('data-request-detail')).toBe('q1')
  expect(detail().textContent).toContain('HTTP 200')
  expect(detail().querySelector('[data-request-outcome]')?.textContent).toBe('搜到 20 · 有效 3 · 排除 17（重复 16 · 自身 1）')
  expect(detail().querySelector('[data-request-json="request"]')?.textContent).toBe(JSON.stringify(requestLog('q1').request, null, 2))
  await click(detail().querySelector<HTMLElement>('[data-request-copy] button')!)
  expect(JSON.parse(String((writeText.mock.calls as unknown as string[][])[0]![0])).id).toBe('q1')
  expect(detail().querySelector('[data-request-copy]')?.textContent).toBe(zh['reqlog.copied'])

  await click(row('q2').querySelector<HTMLElement>('.dt-reqlog-row')!)
  expect(all('[data-request-detail]').map(item => item.getAttribute('data-request-detail'))).toEqual(['q2'])
  expect(detail().querySelector('[data-request-outcome]')?.textContent).toBe('query failed')
  await click(row('q3').querySelector<HTMLElement>('.dt-reqlog-row')!)
  const link = detail().querySelector('[data-request-outcome] a')!
  expect([link.getAttribute('href'), link.getAttribute('rel')]).toEqual(['https://x.com/bot/status/9', 'noopener noreferrer'])
  await click(row('q4').querySelector<HTMLElement>('.dt-reqlog-row')!)
  expect(detail().querySelector('[data-request-outcome] a')).toBeNull()
  expect(detail().querySelector('[data-request-outcome]')?.textContent).toBe(zh['reqlog.sent'])
  await click(find(zh['reqlog.collapse'], '[data-request-detail] button'))
  expect(runtime.querySelector('[data-request-detail]')).toBeNull()
})

it('edits X mention handles under the mentions switch, with live mode and fallback badges, and saves them', async () => {
  installX()
  server.settings = { ...server.settings, sources: { ...server.settings.sources, x: { enabled: true,
    config: { readProvider: 'newsliquid', mentions: true } } } }
  await mount()
  await click(zh['tab.source'])
  await openSource('x')
  const box = () => document.querySelector<HTMLElement>('[data-x-mention-handles]')
  const count = () => box()!.querySelector('[data-x-mention-count]')
  // No cookies, no legacy handle, nothing listed: a warning asks for a handle; no cadence line yet.
  expect(count()?.getAttribute('data-x-mention-count')).toBe('missing')
  expect(count()?.textContent).toBe(zh['xMention.missingBadge'])
  expect(box()!.querySelector('[data-x-mention-fallback="missing"]')?.textContent).toBe(zh['xMention.missingNote'])
  expect(box()!.querySelector('[data-x-mention-cadence]')).toBeNull()
  expect(box()!.querySelector('[data-x-mention-mode]')?.textContent).toBe(zh['xMention.modeNewsLiquid'])

  const add = () => [...box()!.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === zh.addRow)!
  const handles = () => [...box()!.querySelectorAll<HTMLInputElement>('.dt-rows-item input[aria-label="X 账号（如 @my_bot）"]')]
  await click(add())
  await click(add())
  await type(handles()[0]!, '@SuperBoxAgent')
  await type(handles()[1]!, '@MagpieAI')
  expect(count()?.textContent).toBe('2 个账号')
  expect(box()!.querySelector('[data-x-mention-fallback]')).toBeNull()
  expect(box()!.querySelector('[data-x-mention-cadence]')?.textContent).toBe(zh['xMention.cadence'].replace('{seconds}', '60'))

  // The mode badge follows the mentions provider in the routing list.
  await click(segment('mentions', 'Cookie'))
  expect(box()!.querySelector('[data-x-mention-mode]')?.getAttribute('data-x-mention-mode')).toBe('cookie')
  expect(box()!.querySelector('[data-x-mention-mode]')?.textContent).toBe(zh['xMention.modeCookie'])
  await click(segment('mentions', 'NewsLiquid'))
  expect(box()!.querySelector('[data-x-mention-mode]')?.getAttribute('data-x-mention-mode')).toBe('newsliquid')

  await click(box()!.querySelectorAll<HTMLElement>('.dt-rows-item button')[1]!)
  expect(count()?.textContent).toBe('1 个账号')
  await xSubmit()
  expect(server.requests.filter(request => request.path === 'settings/source:x' && request.method === 'PUT').at(-1)?.body).toMatchObject({
    value: { config: { mentionHandles: [{ handle: '@SuperBoxAgent' }] } } })

  // Turning mentions off hides the list.
  await click(document.querySelector<HTMLElement>(`[role="switch"][aria-label="接收提及"]`)!)
  expect(box()).toBeNull()
})

it('caps X mention handles at sixteen and explains an empty list from the legacy handle or the Cookie account', async () => {
  installX()
  server.settings = { ...server.settings, sources: { ...server.settings.sources, x: { enabled: true,
    config: { mentions: true, accountHandle: 'legacy_bot' } } } }
  await mount()
  await click(zh['tab.source'])
  await openSource('x')
  const box = () => document.querySelector<HTMLElement>('[data-x-mention-handles]')!
  expect(box().querySelector('[data-x-mention-fallback]')?.textContent).toBe('留空时沿用旧配置 @legacy_bot 查询提及。')
  expect(box().querySelector('[data-x-mention-mode]')?.getAttribute('data-x-mention-mode')).toBe('cookie')
  expect(box().querySelector('[data-x-mention-cadence]')).not.toBeNull()

  server.settings.sources.x = { enabled: true, config: { mentions: true,
    mentionHandles: Array.from({ length: 16 }, (_, n) => ({ handle: `bot${n}` })) } }
  server.xAccount = { handle: 'agent', userId: '123', isBlueVerified: false, maxReplyLength: 280, checkedAt: '2026-12-04T00:00:00Z' }
  await remount()
  await click(zh['tab.source'])
  await openSource('x')
  expect(box().querySelector('[data-x-mention-count]')?.textContent).toBe('16 个账号')
  expect([...box().querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === zh.addRow)?.disabled).toBe(true)

  server.settings.sources.x = { enabled: true, config: { mentions: true } }
  await remount()
  await click(zh['tab.source'])
  await openSource('x')
  expect(box().querySelector('[data-x-mention-count]')?.textContent).toBe(zh['xMention.cookieBadge'])
  expect(box().querySelector('[data-x-mention-fallback="cookie"]')?.textContent).toBe('留空时自动沿用 Cookie 登录账号 @agent 查询提及。')
})

it('labels each recent Trigger with its Eval decision and sends an ignored one to Eval again', async () => {
  server.sourceRecent = { feishu: [
    { id: 'b1', at: '2026-09-23T00:01:00Z', actor: actor('x', 'alice'), preview: 'please', decision: { kind: 'ignore', reason: { code: 'not_a_member' } } },
    { id: 'b2', at: '2026-09-23T00:00:00Z', actor: actor('x', 'bob'), preview: 'fix', decision: { kind: 'accept', reason: { code: 'said', values: { text: 'Started ticket' } } } },
    { id: 'b3', at: '2026-09-22T23:59:00Z', actor: actor('x', 'carol'), preview: 'hey' }] }
  await mount()
  await click(zh['tab.source'])
  await openSource('feishu')
  await runtimeTab()
  const runtime = document.querySelector('[data-source-runtime="feishu"]')!
  await click([...runtime.querySelectorAll<HTMLElement>('[data-disclosure-row]')].find(row => row.textContent?.includes(zh.sourceRecentTitle))!)
  const row = (id: string) => runtime.querySelector(`[data-recent-trigger="${id}"]`)!
  expect(row('b1').querySelector('[data-recent-decision="ignore"]')?.textContent)
    .toBe(`${zh['decision.ignore']}${zh.labelSeparator}${zh['reason.not_a_member']}`)
  expect(row('b2').querySelector('[data-recent-decision="accept"]')?.textContent).toBe(zh['decision.accept'])
  expect(row('b2').querySelector('[data-recent-requeue]')).toBeNull()
  expect(row('b3').querySelector('[data-recent-decision]')).toBeNull()
  // The host queues it for re-evaluation; the next status read shows queued state and hides the button.
  server.sourceRecent = { feishu: [{ id: 'b1', at: '2026-09-23T00:01:00Z', actor: actor('x', 'alice'), preview: 'please',
    evalState: 'queued', decision: { kind: 'ignore', reason: { code: 'not_a_member' } } }] }
  await click(row('b1').querySelector<HTMLElement>('[data-recent-requeue]')!)
  expect(server.queued.has('b1')).toBe(true)
  expect(document.querySelector('.dt-toast')?.textContent).toContain(zh.sourceRecentRequeued)
  expect(row('b1').querySelector('[data-recent-eval="queued"]')?.textContent).toBe(zh.dispositionQueued)
  expect(row('b1').querySelector('[data-recent-requeue]')).toBeNull()
})

it('warns on an enabled X Source whose Policy admits nobody, until a sender is listed or a cell admits', async () => {
  installX()
  server.settings = { ...server.settings, sources: { ...server.settings.sources, x: { enabled: true, config: { mentions: true } } } }
  await mount()
  await click(zh['tab.source'])
  await openSource('x')
  const note = () => document.querySelector('[data-x-policy-empty]')
  expect(note()?.textContent).toContain(zh.xPolicyEmptyNote)
  await click(note()!.querySelector<HTMLElement>('button')!)
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['term.eval'])
  expect(document.querySelector('.dt-subtab[aria-selected="true"]')?.textContent).toBe('X')

  type Part = { allowed: { id: string }[]; admission: Record<string, { unlistedAddressed?: 'explicit' }> }
  for (const part of [{ allowed: [{ id: 'alice' }], admission: {} }, { allowed: [], admission: { mentions: { unlistedAddressed: 'explicit' } } }] satisfies Part[] as Part[]) {
    server.settings.policy = { ...server.settings.policy, sources: { ...server.settings.policy.sources, x: part } }
    at({ page: 'source', id: 'x' })
    await remount()
    expect(document.querySelector('[data-source-detail="x"]')).not.toBeNull()
    expect(note()).toBeNull()
  }
  server.settings.policy = { ...server.settings.policy, sources: { ...server.settings.policy.sources,
    x: { allowed: [], admission: { mentions: { listedUnaddressed: 'inferred', unlistedAddressed: 'ignore' } } } } }
  at({ page: 'source', id: 'x' })
  await remount()
  expect(note()).not.toBeNull()
})

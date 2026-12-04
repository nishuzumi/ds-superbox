// @vitest-environment jsdom
// The Settings groups, drafts, save bars and history.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Fields } from '../src/client/settings-kit.tsx'
import { expect, it, onTestFinished } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, remount, settle, all, find, tab, click, type, text, field, openSource } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
it('keeps a person\'s own value where another save changed the same setting, and says so', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  await type(field<HTMLInputElement>(zh.maxWorkers), '6')
  server.settings = { ...server.settings, executor: { ...server.settings.executor, maxWorkers: 4 } }
  server.revisions.executor = 1
  await click(zh.save)
  expect(document.querySelector('.dt-savebar [role="alert"]')?.textContent).toBe(zh.saveConflict)
  expect(field<HTMLInputElement>(zh.maxWorkers).value).toBe('6')
  await click(zh.save)
  expect(server.settings.executor.maxWorkers).toBe(6)
})

it('saves the Eval block on the Policy settings and the Executor with its execution environment on the Execution settings, each against its own revision', async () => {
  await mount()
  await click(zh['tab.eval'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  await click(zh['mode.auto'])
  await type(field<HTMLInputElement>(zh.evalTimeout), '180')
  const [provider, model, evalEffort] = all('.dt-model select') as HTMLSelectElement[]
  expect(evalEffort!.disabled).toBe(true)
  expect(evalEffort!.options[0]?.textContent).toBe(zh.modelInherit)
  // Clicking Model directly while inheriting sets both provider and model in one step via optgroup options.
  await type(model!, 'worker-provider\tworker-model')
  expect(provider!.value).toBe('worker-provider')
  expect(model!.value).toBe('worker-model')
  await click(zh.save)
  expect(server.settings.eval).toMatchObject({ mode: 'auto', timeoutSeconds: 180, model: { provider: 'worker-provider', model: 'worker-model' } })
  await click(find(zh['promptPart.runtime/work'], '.dt-settings-link'))
  await type(field<HTMLInputElement>(zh.maxWorkers), '5')
  expect([zh.memoryReflectThreshold, zh.memoryOneOffTtlDays, zh.memorySignalTtlDays].map(label => field<HTMLInputElement>(label).value))
    .toEqual(['1', '7', '14'])
  await type(field<HTMLInputElement>(zh.memoryReflectThreshold), '3')
  await type(field<HTMLInputElement>(zh.memoryOneOffTtlDays), '10')
  // An empty root uses the default directory, which the field names instead of looking set.
  expect(field<HTMLInputElement>(zh.executionDirectory).closest('.dt-field')!.querySelector('small')?.textContent).toBe('留空时用 /srv/dsh-superagent/work')
  await type(field<HTMLInputElement>(zh.executionDirectory), '/srv/work')
  // A variable picked from the list goes where the caret is in the prepare command.
  const prepare = field<HTMLTextAreaElement>(zh.prepareCommand)
  await type(prepare, 'git worktree add ')
  prepare.setSelectionRange(17, 17)
  await click('可用的环境变量 3')
  expect(all('.dt-table tbody tr').map(row => row.textContent)).toEqual(['DSH_SUPERAGENT_DIR工单的执行目录执行器', 'DSH_SUPERAGENT_NAME工单短名执行器',
    'DSH_SUPERAGENT_GITHUB_REPOSITORY仓库GitHub · 已关闭'])
  await click('DSH_SUPERAGENT_DIR')
  expect(field<HTMLTextAreaElement>(zh.prepareCommand).value).toBe('git worktree add "$DSH_SUPERAGENT_DIR"')
  await type(field<HTMLInputElement>(zh.blockedCommands), 'gh-personal  gh.other')
  const [workerProvider, workerModel, effort] = all('.dt-model select') as HTMLSelectElement[]
  await type(workerProvider!, 'worker-provider')
  expect(workerModel!.value).toBe('worker-model')
  expect([...workerModel!.options].map(option => option.value)).toEqual(['', 'worker-model', 'fast-model', '__custom__'])
  expect(effort!.disabled).toBe(false)
  expect([...effort!.options].map(option => option.value)).toEqual(['', 'off', 'low', 'high'])
  await type(effort!, 'high')
  await click(find(zh.executorAcceptance, '[role="switch"]'))
  await click(zh.save)
  expect(server.settings.executor).toEqual({ maxWorkers: 5, directory: '/srv/work',
    prepare: 'git worktree add "$DSH_SUPERAGENT_DIR"', blockedCommands: ['gh-personal', 'gh.other'], model: { provider: 'worker-provider',
      model: 'worker-model', reasoningEffort: 'high' }, watchdogMode: 'observe', autoPreview: 'off', dispatch: true, memoryDistill: true, acceptance: true,
    memoryReflectThreshold: 3, memoryOneOffTtlDays: 10, memorySignalTtlDays: 14 })
  expect(server.requests.filter(request => request.method === 'PUT').map(request => request.path)).toEqual(['settings/eval',
    'settings/executor'])
})

it('always lists every catalog model, reconciles unsupported reasoning effort, and supports custom unlisted routes', async () => {
  server.settings = { ...server.settings, eval: { ...server.settings.eval, model: { provider: 'worker-provider', model: 'fast-model' } } }
  await mount()
  await click(zh['tab.eval'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  const [provider, model, effort] = all('.dt-model select') as HTMLSelectElement[]
  // Even when a non-reasoning model is saved, the Model dropdown still exposes every model in the group without filtering.
  expect(provider!.value).toBe('worker-provider')
  expect(model!.value).toBe('fast-model')
  expect([...model!.options].map(option => option.textContent)).toEqual([
    zh.modelInherit,
    `Worker model (worker-model)${zh.modelReasoningTag}`,
    'Fast model (fast-model)',
    zh.modelCustomOption,
  ])
  expect(effort!.disabled).toBe(true)
  expect(effort!.getAttribute('title')).toBe(zh.modelEffortUnsupportedHint)
  expect(effort!.options[0]?.textContent).toBe(zh.modelEffortUnsupported)
  // Switching to a reasoning model unlocks reasoningEffort; switching back strips reasoningEffort to prevent UNSUPPORTED_REASONING_EFFORT.
  await type(model!, 'worker-model')
  expect(effort!.disabled).toBe(false)
  await type(effort!, 'high')
  await type(model!, 'fast-model')
  expect(effort!.disabled).toBe(true)
  await type(field<HTMLInputElement>(zh.evalTimeout), '150')
  await click(zh.save)
  expect(server.settings.eval.model).toEqual({ provider: 'worker-provider', model: 'fast-model' })
  // Choosing Inherit resets all three fields to null.
  await type(provider!, '')
  await click(zh.save)
  expect(server.settings.eval.model).toBeNull()
  // Choosing Custom input switches to free-text inputs with standard effort suggestions, and remounts in custom mode for unlisted routes.
  await type(all('.dt-model select')[0] as HTMLSelectElement, '__custom__')
  const [customProvider, customModel, customEffort] = all('.dt-model input') as HTMLInputElement[]
  expect([...document.querySelectorAll('#dt-eval-model-efforts option')].map(option => option.getAttribute('value')))
    .toEqual(['off', 'low', 'medium', 'high', 'xhigh', 'max'])
  await type(customProvider!, 'custom-gateway')
  await type(customModel!, 'exp/model-v1')
  await type(customEffort!, 'xhigh')
  await click(zh.save)
  expect(server.settings.eval.model).toEqual({ provider: 'custom-gateway', model: 'exp/model-v1', reasoningEffort: 'xhigh' })
  await remount()
  await click(zh['tab.eval'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(all('.dt-model input')).toHaveLength(3)
  await click(zh.modelUseCatalog)
  expect(all('.dt-model select')).toHaveLength(3)
})

it('loads configuration history on demand with localized changes, Source field labels and notified Tickets', async () => {
  server.history = { current: 3, policyVersion: 'abcdef1234567890', items: [{ revision: 3, savedAt: '2026-09-22T00:00:00Z',
    source: 'sync', policyVersion: 'abcdef1234567890', policyChanged: true, notified: [{ id: 't1', title: '修复回归' }], block: 'policy',
    changes: [{ code: 'mode', from: 'off', to: 'observe' }, { code: 'sourceRowsAdded', source: 'feishu', field: 'allowed', items: ['Bob'],
      part: true }, { code: 'sourceField', source: 'feishu', field: 'syncChat', from: '', to: 'oc_team', part: true }] }] }
  await mount()
  await click(zh['tab.eval'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(server.requests.some(request => request.path === 'policy/history')).toBe(false)
  await click(zh.configHistory)
  for (const expected of ['第 3 次保存 · 从群同步', '生成策略版本 abcdef12', '接单模式：关闭 → 仅观察', '飞书 · 能发起工作的飞书用户 新增：Bob', '飞书 · 同步来源群：未设置 → oc_team',
    '因策略变更通知了 1 个进行中的工单：修复回归']) expect(text()).toContain(expected)
})

it('shows save and discard only while a settings block has edits, at the end of that block', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(all('.dt-savebar')).toHaveLength(0)
  await type(field<HTMLInputElement>(zh.maxWorkers), '6')
  expect(all('.dt-savebar')).toHaveLength(1)
  await type(field<HTMLInputElement>(zh.maxWorkers), '3')
  expect(all('.dt-savebar')).toHaveLength(0)
  await type(field<HTMLInputElement>(zh.maxWorkers), '6')
  await click(zh.discard)
  expect(all('.dt-savebar')).toHaveLength(0)
  // A save submitted from a field keeps the focus there; one from the bar hands it to the block when the bar closes.
  const workers = field<HTMLInputElement>(zh.maxWorkers)
  await type(workers, '5')
  workers.focus()
  await act(async () => { workers.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.settings.executor.maxWorkers).toBe(5)
  expect(document.activeElement).toBe(workers)
  await type(workers, '4')
  const save = find(zh.save)
  save.focus()
  await click(save)
  expect(all('.dt-savebar')).toHaveLength(0)
  expect(document.activeElement).toBe(workers.form)
  await click(tab(zh['tab.source']))
  await openSource('github')
  expect(all('.dt-savebar')).toHaveLength(0)
  const github = all('.dt-card').find(card => card.querySelector('.dt-card-title')?.textContent === 'GitHub')!
  await type(field<HTMLInputElement>('监听的仓库'), 'acme/other')
  expect(github.lastElementChild!.classList.contains('dt-savebar')).toBe(true)
  // Watched repositories hot-reload in place without restarting dsh-superagent; only custom CLI under Advanced warns of a restart.
  expect(github.lastElementChild!.textContent).not.toContain('2 个进行中的派工会中断')
  await click([...github.querySelectorAll<HTMLElement>('[data-disclosure-row]')].find(row => row.textContent?.includes('高级'))!)
  await type(field<HTMLInputElement>('自定义 GitHub CLI（可选）'), '/opt/bin/gh-custom')
  expect(github.lastElementChild!.textContent).toContain('2 个进行中的派工会中断')
})

it('gives the focus back to the field that had it once a block\'s save ends', async () => {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  onTestFinished(() => { act(() => { root.unmount() }); container.remove() })
  const render = (disabled: boolean) => act(async () => { root.render(<Fields disabled={disabled}><input aria-label="value" /></Fields>) })
  await render(false)
  const input = container.querySelector('input')!
  input.focus()
  await render(true)
  // jsdom does not blur a control when it becomes disabled; move focus away manually.
  const elsewhere = document.createElement('button'); document.body.append(elsewhere); elsewhere.focus(); elsewhere.remove()
  expect(document.activeElement).toBe(document.body)
  await render(false)
  expect(document.activeElement).toBe(input)
})

it('lists the settings groups stages first, opens each stage\'s group from its status, and returns to the last group opened',
  async () => {
  await mount()
  await click(tab(zh['tab.settings']))
  // Sources are configured on the top-bar Source page, so Settings opens at Eval.
  expect(all('.dt-settings-link').map(link => link.textContent)).toEqual(['评估', '执行', '公网隧道', '部署'])
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['term.eval'])
  await click(tab(zh['tab.source']))
  expect(all('.dt-status-head button').map(button => button.textContent)).not.toContain(zh['tab.settings'])
  for (const [tab, group] of [['评估', '评估'], ['执行', '执行']] as const) {
    await click(find(tab, '[role="tab"]'))
    await click(find(zh['tab.settings'], '.dt-status-head button'))
    expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(group)
  }
  // The Trigger stage has no settings, so its status offers none.
  await click(tab(zh['tab.trigger']))
  expect(all('.dt-status-head button').map(button => button.textContent)).not.toContain(zh['tab.settings'])
  await click(tab(zh['tab.settings']))
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['promptPart.runtime/work'])
  await click(tab(zh['tab.trigger']))
  await remount()
  await click(tab(zh['tab.settings']))
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['promptPart.runtime/work'])
})

it('renders unified GithubRepositoriesField with zero mount dirtiness, forward VM binding badges, and write-only GitHub token save', async () => {
  server.vmCounts = { 'acme/bound-repo': 2 }
  server.setup = {
    ...server.setup,
    accounts: null,
    problem: null,
  }
  server.settings = {
    ...server.settings,
    sources: {
      ...server.settings.sources,
      github: { enabled: true, config: { repositories: [], cli: '' } },
    },
  }
  await mount()
  await click(tab(zh['tab.source']))
  await openSource('github')

  const card = () => document.getElementById('dt-source-github')!
  const repoField = () =>
    [...card().querySelectorAll('.dt-field')].find(el => el.textContent?.includes(zh.githubWatchedReposLabel))!
  const repoTags = () => [...repoField().querySelectorAll('.dt-tag')].map(el => el.textContent)

  // Clean mount: SaveBar is hidden (dirty === false), empty state hint is shown, no reverse VM repo leakage
  expect(card().querySelector('.dt-savebar')).toBeNull()
  expect(card().querySelector('.dt-tag')?.textContent).toBe(zh.githubTokenNotSet)
  expect(card().textContent).toContain(zh.githubWatchedReposEmpty)
  expect(card().textContent).not.toContain('acme/bound-repo')
  expect(card().textContent).not.toContain('自动监听已绑定 VM 的 GitHub 仓库')

  // Clicking 添加仓库 adds a row, focuses its input, and updates forward VM binding badges as user types
  await click(find(zh.githubAddRepo, '#dt-source-github button'))
  const firstInput = () => repoField().querySelectorAll<HTMLInputElement>('input')[0]!
  expect(document.activeElement).toBe(firstInput())
  expect(repoTags()).toEqual([])

  await type(firstInput(), 'ACME/BOUND-REPO')
  expect(repoTags()).toEqual(['长驻 VM · 2 台'])

  await click(find(zh.githubAddRepo, '#dt-source-github button'))
  const secondInput = () => repoField().querySelectorAll<HTMLInputElement>('input')[1]!
  await type(secondInput(), 'acme/new-unbound')
  expect(repoTags()).toEqual(['长驻 VM · 2 台', '长驻 VM · 未绑定'])

  // Discard restores clean empty state with SaveBar gone
  await click(zh.discard)
  expect(card().querySelector('.dt-savebar')).toBeNull()
  expect(card().textContent).toContain(zh.githubWatchedReposEmpty)

  // Typing ONLY a GitHub Token shows SaveBar with 未保存 (never misleadingly 已保存 and no restart warning) without storing plaintext in sessionStorage
  const secretToken = `${'ghp'}_SecretGithubTokenValue1234567890`
  const tokenInput = () => field<HTMLInputElement>(zh.githubTokenLabel)
  expect(tokenInput().type).toBe('password')
  await type(tokenInput(), secretToken)
  expect(sessionStorage.getItem('dsh-superagent/draft/master/source:github')).toBeNull()
  expect(card().querySelector('.dt-savebar')).not.toBeNull()
  expect(card().querySelector('.dt-savebar .dt-hint')?.textContent).toBe(zh.unsaved)
  expect(card().querySelector('.dt-savebar .dt-hint')?.textContent).not.toBe(zh.saved)
  expect(card().querySelector('.dt-savebar')?.textContent).not.toContain('进行中的派工会中断')

  // Toggle Show / Hide
  await click(find(zh.githubTokenShow, '#dt-source-github button'))
  expect(tokenInput().type).toBe('text')
  await click(find(zh.githubTokenHide, '#dt-source-github button'))
  expect(tokenInput().type).toBe('password')

  // Saving calls PUT credentials/github, clears input, shows 已存储 + @agent-bot account in place without restarting, and echoes zero plaintext
  await click(zh.save)
  expect(server.requests.some(req => req.method === 'PUT' && req.path === 'credentials/github')).toBe(true)
  expect(tokenInput().value).toBe('')
  expect(card().querySelector('.dt-tag')?.textContent).toBe(zh.githubTokenStored)
  expect(card().textContent).toContain('@agent-bot')
  expect(text()).not.toContain(secretToken)
  expect(document.querySelector('.dt-toast')?.textContent).toBe(zh.saved)

  // Clear button calls DELETE credentials/github without restarting and returns badge to 未配置
  await click(find(zh.githubTokenClear, '#dt-source-github button'))
  expect(server.requests.some(req => req.method === 'DELETE' && req.path === 'credentials/github')).toBe(true)
  expect(card().querySelector('.dt-tag')?.textContent).toBe(zh.githubTokenNotSet)
  expect(document.querySelector('.dt-toast')?.textContent).toBe(zh.githubTokenCleared)

  // Combined save: adding watched repository + pasting GitHub Token submits normalized { repositories: [...] } without restarting
  await click(find(zh.githubAddRepo, '#dt-source-github button'))
  await type(repoField().querySelector<HTMLInputElement>('input')!, 'acme/bound-repo')
  expect(repoTags()).toEqual(['长驻 VM · 2 台'])
  const secondSecret = `${'github_pat'}_11ABCDEFG0123456789abcdefABCDEF`
  await type(tokenInput(), secondSecret)
  await click(zh.save)
  const githubPuts = server.requests
    .filter(req => req.method === 'PUT' && (req.path === 'credentials/github' || req.path === 'settings/source:github'))
  expect(githubPuts.slice(-2).map(req => req.path)).toEqual(['credentials/github', 'settings/source:github'])
  expect(githubPuts.at(-1)?.body).toMatchObject({
    value: {
      enabled: true,
      config: { repositories: [{ repository: 'acme/bound-repo' }] },
    },
  })
  expect(tokenInput().value).toBe('')
  expect(card().querySelector('.dt-tag')?.textContent).toBe(zh.githubTokenStored)
  expect(text()).not.toContain(secondSecret)
})

it('opens searchable accessible repository dropdown on 添加仓库, filters by prefix and substring, marks already-added rows, and fills owner/name on click or Enter', async () => {
  server.githubRepositories = [
    { fullName: 'other/my-box', private: false, push: true },
    { fullName: 'nishuzumi/ds-superbox', private: true, push: true },
    { fullName: 'nishuzumi/truebot', private: true, push: true },
    { fullName: 'acme/box-kit', private: false, push: false },
  ]
  server.setup = { ...server.setup, accounts: null, problem: null }
  server.settings = {
    ...server.settings,
    sources: {
      ...server.settings.sources,
      github: { enabled: true, config: { repositories: [], cli: '' } },
    },
  }
  await mount()
  await click(tab(zh['tab.source']))
  await openSource('github')

  const card = () => document.getElementById('dt-source-github')!
  const optionsOf = (rowIdx: number) =>
    [...card().querySelectorAll(`[data-repo-dropdown="${rowIdx}"] [role="option"]`)].map(el =>
      el.querySelector('.dt-mono')?.textContent ?? '',
    )

  // Without Token or tokenDraft, clicking 添加仓库 shows the friendly token guidance
  await click(find(zh.githubAddRepo, '#dt-source-github button'))
  expect(card().querySelector('[data-repo-dropdown="0"]')?.textContent).toContain(zh.githubRepoNeedToken)

  // Pasting an unsaved tokenDraft and focusing the repo input immediately loads accessible repos via POST github/repositories
  const tokenInput = field<HTMLInputElement>(zh.githubTokenLabel)
  await type(tokenInput, `${'ghp'}_UnsavedDraftTokenValue0123456789`)
  const firstRepoInput = () => card().querySelectorAll<HTMLInputElement>('[data-repo-combobox] input')[0]!
  await act(async () => { firstRepoInput().focus() })
  await settle()

  expect(server.requests.some(req => req.method === 'POST' && req.path === 'github/repositories')).toBe(true)
  expect(optionsOf(0)).toEqual([
    'other/my-box',
    'nishuzumi/ds-superbox',
    'nishuzumi/truebot',
    'acme/box-kit',
  ])

  // Prefix filtering: 'nishuzumi/'
  await type(firstRepoInput(), 'nishuzumi/')
  expect(optionsOf(0)).toEqual(['nishuzumi/ds-superbox', 'nishuzumi/truebot'])

  // Substring + short-name prefix ranking: 'box' ranks repo-short-name prefix 'acme/box-kit' before substring matches
  await type(firstRepoInput(), 'box')
  expect(optionsOf(0)).toEqual(['acme/box-kit', 'other/my-box', 'nishuzumi/ds-superbox'])

  // Clicking an option via mousedown fills owner/name and closes the dropdown
  const secondOption = card().querySelectorAll<HTMLElement>('[data-repo-dropdown="0"] [role="option"]')[2]!
  await act(async () => {
    secondOption.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
  })
  await settle()
  expect(firstRepoInput().value).toBe('nishuzumi/ds-superbox')
  expect(card().querySelector('[data-repo-dropdown="0"]')).toBeNull()

  // Adding a second row marks 'nishuzumi/ds-superbox' as 已选 (disabled) and supports keyboard ArrowDown + Enter selection
  await click(find(zh.githubAddRepo, '#dt-source-github button'))
  const secondRepoInput = () => card().querySelectorAll<HTMLInputElement>('[data-repo-combobox] input')[1]!
  const addedItem = [...card().querySelectorAll<HTMLElement>('[data-repo-dropdown="1"] [role="option"]')]
    .find(el => el.textContent?.includes('nishuzumi/ds-superbox'))!
  expect(addedItem.getAttribute('aria-disabled')).toBe('true')
  expect(addedItem.textContent).toContain(zh.githubRepoAlreadyAdded)

  await type(secondRepoInput(), 'bot')
  expect(optionsOf(1)).toEqual(['nishuzumi/truebot'])
  await act(async () => {
    secondRepoInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  await settle()
  expect(secondRepoInput().value).toBe('nishuzumi/truebot')
  expect(card().querySelector('[data-repo-dropdown="1"]')).toBeNull()
})

it('auto-saves dirty watched repositories and dispatches bindGithub / filterRepo openVm intents with 148px fixed badge slots', async () => {
  server.openVmEnabled = true
  server.vmCounts = { 'acme/bound-repo': 2 }
  server.githubCredentials = { GITHUB_TOKEN: { value: ['ghp', 'existingTokenValue0123456789'].join('_') } }
  server.settings = {
    ...server.settings,
    sources: {
      ...server.settings.sources,
      github: {
        enabled: true,
        config: {
          repositories: [{ repository: 'acme/bound-repo' }],
          cli: '',
        },
      },
    },
  }
  await mount()
  await click(tab(zh['tab.source']))
  await openSource('github')

  const card = () => document.getElementById('dt-source-github')!
  // Bound repo's policy chip opens the second-level dialog; its shortcut dispatches the filterRepo intent
  const policyBtn = find('长驻 VM · 2 台', '#dt-source-github button')
  expect(policyBtn.parentElement?.classList.contains('dt-repo-vm')).toBe(true)
  await click(policyBtn)
  await click(find(zh.repoVmViewShared.replace('{count}', '2'), '.dt-modal button'))
  expect(server.openedVms).toEqual([{ vmId: undefined, subtab: undefined, intent: { filterRepo: 'acme/bound-repo' } }])

  // A saved row's dialog writes its policy straight through PUT repos/policy and leaves the card draft clean
  const policyPuts = () => server.requests.filter(req => req.method === 'PUT' && req.path === 'repos/policy').map(req => req.body)
  await click(policyBtn)
  expect(document.querySelector('[data-repo-policy-draft-hint]')).toBeNull()
  await click(find(zh.repoVmModePerTicket, '.dt-modal button'))
  await click(find(zh.repoVmSave, '.dt-modal button'))
  expect(policyPuts()).toEqual([{ repository: 'acme/bound-repo', vmMode: 'per-ticket', template: 'sa-repo:0' }])
  expect(document.querySelector('.dt-repo-policy-modal')).toBeNull()
  expect(card().querySelector('.dt-savebar')).toBeNull()
  expect(find('临时 VM · sa-repo:0', '#dt-source-github button').parentElement?.classList.contains('dt-repo-vm')).toBe(true)

  // Add a brand-new unbound repo row without saving; its dialog applies to the card draft only
  await click(find(zh.githubAddRepo, '#dt-source-github button'))
  const secondInput = () => card().querySelectorAll<HTMLInputElement>('[data-repo-combobox] input')[1]!
  await type(secondInput(), 'acme/demo-repo')
  expect(card().querySelector('.dt-savebar')).not.toBeNull()

  const bindBtn = find(zh.repoVmPolicyUnbound, '#dt-source-github button')
  expect(bindBtn.parentElement?.classList.contains('dt-repo-vm')).toBe(true)
  await click(bindBtn)
  expect(document.querySelector('[data-repo-policy-draft-hint]')?.textContent).toBe(zh.repoVmDraftHint)
  await click(find(zh.repoVmApply, '.dt-modal button'))
  expect(document.querySelector('.dt-repo-policy-modal')).toBeNull()
  expect(policyPuts()).toHaveLength(1)

  // The dialog's create shortcut auto-saves the card then opens bindGithub
  await click(find(zh.repoVmPolicyUnbound, '#dt-source-github button'))
  await click(find(zh.repoVmCreateShared, '.dt-modal button'))

  const saveReqs = server.requests.filter(req => req.method === 'PUT' && req.path === 'settings/source:github')
  expect(saveReqs).toHaveLength(1)
  expect(saveReqs[0]?.body).toMatchObject({
    value: {
      enabled: true,
      config: {
        repositories: [
          { repository: 'acme/bound-repo', vmMode: 'per-ticket', template: 'sa-repo:0' },
          { repository: 'acme/demo-repo' },
        ],
      },
    },
  })
  expect(saveReqs[0]?.body).not.toHaveProperty('value.config.repository')
  expect(server.openedVms.at(-1)).toEqual({
    vmId: undefined,
    subtab: undefined,
    intent: { bindGithub: 'acme/demo-repo' },
  })
  expect(policyPuts()).toHaveLength(1)

  // Switching a saved shared row to per-ticket and creating a template saves the policy first, then opens the template studio
  await click(document.querySelector<HTMLElement>('[data-repo-policy="acme/demo-repo"]')!)
  await click(find(zh.repoVmModePerTicket, '.dt-modal button'))
  await click(find(zh.repoVmTemplateCreateSave, '.dt-modal button'))
  expect(policyPuts().at(-1)).toEqual({ repository: 'acme/demo-repo', vmMode: 'per-ticket', template: 'sa-repo:0' })
  expect(server.settings.sources.github?.config.repositories).toContainEqual(
    { repository: 'acme/demo-repo', vmMode: 'per-ticket', template: 'sa-repo:0' })
  expect(server.openedVms.at(-1)).toEqual({ vmId: undefined, subtab: undefined,
    intent: { tab: 'templates', createTemplate: true, bindGithub: 'acme/demo-repo', initialImage: 'sa-repo:0' } })
  expect(document.querySelector('.dt-repo-policy-modal')).toBeNull()

  // A saved shared row creating a shared VM uses PUT repos/policy (not full-card save) even when the card has an unsaved empty row
  await click(document.querySelector<HTMLElement>('[data-repo-policy="acme/demo-repo"]')!)
  await click(find(zh.repoVmModeShared, '.dt-modal button'))
  await click(find(zh.repoVmSave, '.dt-modal button'))
  await click(find(zh.githubAddRepo, '#dt-source-github button'))
  expect(card().querySelector('.dt-savebar')).not.toBeNull()
  await click(document.querySelector<HTMLElement>('[data-repo-policy="acme/demo-repo"]')!)
  await click(find(zh.repoVmCreateShared, '.dt-modal button'))
  expect(server.requests.filter(req => req.method === 'PUT' && req.path === 'settings/source:github')).toHaveLength(1)
  expect(server.openedVms.at(-1)).toEqual({ vmId: undefined, subtab: undefined, intent: { bindGithub: 'acme/demo-repo' } })

  // A brand-new unsaved row creating a template auto-saves the card first so the repo policy exists on the server when committing
  const thirdInput = () => card().querySelectorAll<HTMLInputElement>('[data-repo-combobox] input')[2]!
  await type(thirdInput(), 'acme/new-per-ticket')
  await click(document.querySelector<HTMLElement>('[data-repo-policy="acme/new-per-ticket"]')!)
  await click(find(zh.repoVmModePerTicket, '.dt-modal button'))
  await click(find(zh.repoVmTemplateCreate, '.dt-modal button'))
  expect(server.requests.filter(req => req.method === 'PUT' && req.path === 'settings/source:github')).toHaveLength(2)
  expect(server.settings.sources.github?.config.repositories).toContainEqual(
    { repository: 'acme/new-per-ticket', vmMode: 'per-ticket', template: 'sa-repo:0' })
  expect(server.openedVms.at(-1)).toEqual({ vmId: undefined, subtab: undefined,
    intent: { tab: 'templates', createTemplate: true, bindGithub: 'acme/new-per-ticket', initialImage: 'sa-repo:0' } })

  // Direct policy save while a dirty draft exists on that same row syncs the draft row cleanly without reviving cleared fields
  const draftKey = 'dsh-superagent/draft/master/source:github'
  sessionStorage.setItem(draftKey, JSON.stringify({
    base: server.settings.sources.github,
    value: {
      ...server.settings.sources.github,
      config: {
        ...server.settings.sources.github!.config,
        repositories: (server.settings.sources.github!.config.repositories as Array<Record<string, unknown>>).map(row =>
          row.repository === 'acme/demo-repo' ? { repository: 'acme/demo-repo', autoPreview: 'off' } : row),
      },
    },
    revision: server.revisions['source:github'],
  }))
  await click(tab(zh['tab.overview']))
  await click(tab(zh['tab.source']))
  await openSource('github')
  expect(card().querySelector('.dt-savebar')).not.toBeNull()
  await click(document.querySelector<HTMLElement>('[data-repo-policy="acme/demo-repo"]')!)
  await click(find(zh.repoAutoPreview_inherit, '.dt-repo-policy > .dt-field:last-child button'))
  await click(find(zh.repoVmSave, '.dt-modal button'))
  expect(card().querySelector('.dt-savebar')).toBeNull()
})

it('saves the global auto preview mode and per-repository overrides in shared and per-ticket modes', async () => {
  server.settings = { ...server.settings, sources: { ...server.settings.sources, github: { enabled: true, config: {
    repositories: [{ repository: 'acme/shared' }, { repository: 'acme/ticket', vmMode: 'per-ticket', template: 'sa-repo:0', autoPreview: 'off' }],
    cli: '' } } } }
  await mount()
  await click(tab(zh['tab.source']))
  await openSource('github')
  const preview = (label: string) => find(label, '.dt-repo-policy > .dt-field:last-child button')
  const policy = (repository: string) => document.querySelector<HTMLElement>(`[data-repo-policy="${repository}"]`)!
  expect(policy('acme/ticket').title).toContain(zh.repoAutoPreviewTitle.replace('{mode}', zh.autoPreview_off))
  await click(policy('acme/shared'))
  await click(preview(zh.autoPreview_all))
  await click(find(zh.repoVmSave, '.dt-modal button'))
  await click(policy('acme/ticket'))
  await click(preview(zh.repoAutoPreview_inherit))
  await click(find(zh.repoVmSave, '.dt-modal button'))
  expect(server.settings.sources.github?.config.repositories).toEqual([
    { repository: 'acme/shared', autoPreview: 'all' },
    { repository: 'acme/ticket', vmMode: 'per-ticket', template: 'sa-repo:0' },
  ])

  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  await click(zh.autoPreview_private)
  await click(zh.save)
  expect(server.settings.executor.autoPreview).toBe('private')
})

it('lists Sources as compact read-only rows, filters them by state, and opens one Source\'s detail page and back', async () => {
  server.settings = { ...server.settings, sources: { ...server.settings.sources,
    feishu: { ...server.settings.sources.feishu!, enabled: false } } }
  await mount()
  await click(tab(zh['tab.source']))
  const rows = () => all('[data-source-row]').map(row => row.dataset.sourceRow)
  expect(rows()).toEqual(['feishu', 'github'])
  expect(all('.dt-card')).toHaveLength(0)
  expect(document.querySelector('[data-source-row="github"]')?.textContent).toContain('1 个仓库 · 仅轮询')
  expect(text()).toContain('1 / 2 已启用')
  await click(find(zh.sourceFilter_enabled, '.dt-source-filters button'))
  expect(rows()).toEqual(['github'])
  await click(find(zh.sourceFilter_disabled, '.dt-source-filters button'))
  expect(rows()).toEqual(['feishu'])
  await click(find(zh.sourceFilter_all, '.dt-source-filters button'))
  await click(find(zh.sourceManage, '[data-source-row="github"] button'))
  expect(document.querySelector('[data-source-detail]')?.getAttribute('data-source-detail')).toBe('github')
  expect(all('.dt-card').map(card => card.id)).toEqual(['dt-source-github'])
  await click(find(zh.sourceBack, '.dt-source-crumbs button'))
  expect(rows()).toEqual(['feishu', 'github'])
})

it('saves the GitHub webhook mode through the card draft, then shows the live callback, syncs hooks and reveals a rotated secret once', async () => {
  server.githubWebhook = { mode: 'cloudflare', status: 'ready', callbackUrl: 'https://abc.trycloudflare.com/webhooks/github',
    cloudflaredAvailable: true, secretConfigured: false, lastDeliveryAt: null, lastEvent: null,
    events: ['issues', 'issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'check_suite', 'check_run'],
    deliveryCount: 0, repoHooks: [{ repository: 'acme/widgets', status: 'manual_required' }, { repository: 'acme/tools', status: 'synced' },
      { repository: 'acme/docs', status: 'error', error: 'Resource not accessible by integration' }] }
  await mount()
  await click(tab(zh['tab.source']))
  await openSource('github')
  const webhook = () => document.querySelector<HTMLElement>('.dt-webhook')!
  expect(webhook().dataset.webhookMode).toBe('off')
  await click(find(zh.githubWebhookMode_manual, '.dt-webhook button'))
  expect(field<HTMLInputElement>(zh.githubWebhookUrlLabel).placeholder).toBe('https://hub.example.com')
  await click(find(zh.githubWebhookMode_cloudflare, '.dt-webhook button'))
  expect(webhook().textContent).toContain(zh.githubWebhookUnsaved)
  expect(webhook().querySelector('[data-webhook-callback]')).toBeNull()
  await click(find(zh.save, '#dt-source-github button'))
  expect(server.settings.sources.github?.config).toMatchObject({ webhookMode: 'cloudflare' })
  await settle()
  expect(webhook().querySelector('[data-webhook-callback]')?.textContent).toBe('https://abc.trycloudflare.com/webhooks/github')
  expect(webhook().textContent).toContain(zh.githubWebhookOnline)
  expect(document.querySelector('[data-webhook-hook="acme/widgets"]')?.textContent).toContain(zh.githubWebhookHook_manual_required)
  const link = document.querySelector<HTMLAnchorElement>('[data-webhook-hook="acme/widgets"] a')!
  expect(link.getAttribute('href')).toBe('https://github.com/acme/widgets/settings/hooks/new')
  expect(link.target).toBe('_blank')
  expect(link.rel).toBe('noopener noreferrer')
  expect(document.querySelector('[data-webhook-hook="acme/tools"] a')).toBeNull()

  expect(webhook().querySelector('[data-webhook-guide]')).toBeNull()
  await click(find(zh.githubWebhookGuide, '.dt-webhook [data-disclosure-row]'))
  const guide = webhook().querySelector<HTMLElement>('[data-webhook-guide]')!.textContent
  for (const text of ['application/json', 'Enable SSL verification', 'Issues', 'Issue comments', 'Pull requests', 'Pull request reviews',
    'Pull request review comments', 'Check suites', 'Check runs']) expect(guide).toContain(text)

  await click(webhook().querySelector<HTMLElement>('[data-webhook-sync]')!)
  const dialog = () => document.querySelector<HTMLElement>('.dt-webhook-sync-modal')!
  const checked = () => [...dialog().querySelectorAll<HTMLElement>('[data-webhook-sync-repo]')]
    .filter(row => row.querySelector<HTMLInputElement>('input')!.checked).map(row => row.dataset.webhookSyncRepo)
  expect(checked()).toEqual(['acme/widgets', 'acme/docs'])
  expect(dialog().querySelector('[data-webhook-sync-repo="acme/widgets"] a')?.getAttribute('href'))
    .toBe('https://github.com/acme/widgets/settings/hooks/new')
  expect(dialog().textContent).toContain('https://abc.trycloudflare.com/webhooks/github')
  await click(dialog().querySelector<HTMLElement>('[data-webhook-select="all"]')!)
  expect(checked()).toEqual(['acme/widgets', 'acme/tools', 'acme/docs'])
  await click(dialog().querySelector<HTMLElement>('[data-webhook-select="unsynced"]')!)
  await click(dialog().querySelector<HTMLElement>('[data-webhook-sync-repo="acme/widgets"] input')!)
  expect(checked()).toEqual(['acme/docs'])
  await click(dialog().querySelector<HTMLElement>('[data-webhook-sync-submit]')!)
  expect(server.requests.find(req => req.method === 'POST' && req.path === 'github/webhook/sync')?.body)
    .toEqual({ repositories: ['acme/docs'] })
  const result = dialog().querySelector<HTMLElement>('[role="status"][data-webhook-sync-result]')!.textContent
  expect(result).toContain('Resource not accessible by integration')
  expect(result).toContain('admin:repo_hook')
  await click(find(zh.close, '.dt-webhook-sync-modal .dt-modal-footer button'))
  expect(document.querySelector('.dt-webhook-sync-modal')).toBeNull()

  await click(webhook().querySelector<HTMLElement>('[data-webhook-rotate]')!)
  const secret = webhook().querySelector('[data-webhook-secret]')?.textContent ?? ''
  expect(secret).toMatch(/^[0-9a-f]{64}$/)
  expect(webhook().textContent).toContain(zh.githubWebhookSecretSet)
  expect(JSON.stringify({ ...localStorage })).not.toContain(secret)
  await click(find(zh.close, '.dt-webhook-secret button'))
  expect(webhook().querySelector('[data-webhook-secret]')).toBeNull()
})

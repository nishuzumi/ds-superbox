// @vitest-environment jsdom
// The shared prompt editors, in the Agent center's team page.
import { builtInBase, builtInParts, defaultPrompts } from '../src/app/prompts.ts'
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, all, tab, click, type, text, field, at } from './fixtures/panel.tsx'
import { server, promptVersion } from './fixtures/panel-server.ts'

usePanel()
const team = (tab: 'charter' | 'skills' | 'history' = 'charter') => at({ page: 'agents', id: 'team', query: { tab } })
const navItem = (name: string) => all('.dt-prompt-nav .dt-nav-item').find(item => item.querySelector('span')!.firstChild?.textContent === name)!

it('lists the team sections, edits and saves one, and resets it', async () => {
  team()
  await mount()
  expect(all('.dt-prompt-nav .dt-nav-item > span').map(item => item.firstChild?.textContent)).toEqual(['沟通方式', '工单范围', '交付要求'])
  await type(field<HTMLTextAreaElement>(zh.promptBody), 'Custom communication rule')
  expect(text()).toContain('1 处修改')
  await click(zh.promptResetSection)
  expect(text()).not.toContain('处修改')
  await type(field<HTMLTextAreaElement>(zh.promptBody), 'Second rule')
  await click(zh.save)
  expect(server.prompts.current.config.communication).toBe('Second rule')
  expect(server.requests.some(request => request.path.startsWith('settings/'))).toBe(false)
})

it('keeps a conflicting prompt draft, rebases it onto the newer version and saves on retry', async () => {
  team()
  await mount()
  await type(field<HTMLTextAreaElement>(zh.promptBody), 'Mine')
  server.prompts.revision = 1; server.prompts.current = promptVersion(1, { ...defaultPrompts(), scope: 'Theirs' })
  await click(zh.save)
  expect(document.querySelector('.dt-savebar')?.textContent).toContain('提示词已被修改到版本 1。已保留你的草稿')
  await click(zh.save)
  // The other save's section stays: the draft moved onto version 1 section by section, not as a whole.
  expect(server.prompts.current.config).toMatchObject({ communication: 'Mine', scope: 'Theirs' })
})

it('discards a prompt draft by reading the saved version again', async () => {
  team()
  await mount()
  await type(field<HTMLTextAreaElement>(zh.promptBody), 'Mine')
  server.prompts.revision = 1; server.prompts.current = promptVersion(1, { ...defaultPrompts(), communication: 'Theirs' })
  await click(zh.cancel)
  expect(field<HTMLTextAreaElement>(zh.promptBody).value).toBe('Theirs')
})

it('marks team sections that differ from the defaults', async () => {
  server.prompts.current = promptVersion(1, { ...defaultPrompts(), delivery: `${defaultPrompts().delivery}\nCommit as the bot account.` })
  server.prompts.revision = 1
  team()
  await mount()
  expect(all('.dt-prompt-nav .dt-nav-item').filter(item => item.querySelector('.dt-changed-tag'))
    .map(item => item.querySelector('span')!.firstChild?.textContent)).toEqual(['交付要求'])
})

it('adds a team skill but no skill under a built-in name', async () => {
  team('skills')
  await mount()
  for (const name of ['Bad Name', 'github']) {
    await type(field<HTMLInputElement>(zh.promptAddSkill), name)
    await click(zh.promptAddSkillAction)
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(zh.promptSkillNameInvalid)
  }
  await type(field<HTMLInputElement>(zh.promptAddSkill), 'testing')
  await click(zh.promptAddSkillAction)
  expect(all('.dt-nav-item').map(item => item.textContent)).toContain('dsh-superagent-testing')
})

it('edits a built-in part as an override of its built-in text, and resets it to the built-in text', async () => {
  team('skills')
  await mount()
  const github = builtInParts()['skill/github']!
  await click(navItem(zh['promptPart.skill/github']))
  expect(field<HTMLTextAreaElement>(zh.promptBody).value).toBe(github.text)
  await type(field<HTMLTextAreaElement>(zh.promptBody), 'GitHub, the team way.')
  expect(navItem(zh['promptPart.skill/github']).querySelector('.dt-changed-tag')?.textContent).toBe(zh.promptChanged)
  await click(zh.save)
  // The override records the built-in text it was edited from.
  expect(server.prompts.current.config.overrides).toEqual({ 'skill/github': { text: 'GitHub, the team way.', base: builtInBase(github.text) } })
  await click(zh.promptResetSection)
  expect(field<HTMLTextAreaElement>(zh.promptBody).value).toBe(github.text)
  await click(zh.save)
  expect(server.prompts.current.config).not.toHaveProperty('overrides')
})

it('marks an override whose built-in text an upgrade changed, shows how it changed, and keeps the team\'s text or takes the new one', async () => {
  const github = builtInParts()['skill/github']!
  const overrides = { 'skill/github': { text: '## github\nOur way.', base: builtInBase('## github\nThe old way.') } }
  server.prompts.revision = 1; server.prompts.current = promptVersion(1, { ...defaultPrompts(), overrides })
  server.prompts.defaultChanged = [{ part: 'skill/github', base: overrides['skill/github'].base, previous: '## github\nThe old way.' }]
  team('skills')
  await mount()
  expect(all('.dt-prompt-nav .dt-updated-tag').map(tag => tag.closest('.dt-nav-item')!.querySelector('span')!.firstChild?.textContent))
    .toEqual([zh['promptPart.skill/github']])
  await click(navItem(zh['promptPart.skill/github']))
  const box = () => document.querySelector(`section[aria-label="${zh.promptDefaultUpdated}"]`)
  expect(box()!.textContent).toContain('下面是默认内容的变化。')
  expect([...box()!.querySelectorAll('del')].map(line => line.textContent)).toContain('The old way.\n')
  expect(field<HTMLTextAreaElement>(zh.promptBody).value).toBe('## github\nOur way.')
  await click(zh.promptTakeDefault)
  expect(field<HTMLTextAreaElement>(zh.promptBody).value).toBe(github.text)
  expect(all('.dt-default-updated')).toHaveLength(0)
  await click(zh.cancel)
  await click(navItem(zh['promptPart.skill/github']))
  // Keeping the team's text records the new built-in text as the one it was edited from.
  await click(zh.promptKeepMine)
  expect(all('.dt-default-updated')).toHaveLength(0)
  await click(zh.save)
  expect(server.prompts.current.config.overrides).toEqual({ 'skill/github': { text: '## github\nOur way.', base: builtInBase(github.text) } })
})

it('lists the overrides of parts this version no longer has, which the next save drops', async () => {
  server.prompts.defaultChanged = [{ part: 'runtime/retired', base: 'b', removed: true }]
  team()
  await mount()
  expect(text()).toContain(zh.promptRemovedParts.replace('{parts}', 'runtime/retired'))
})

it('loads all defaults into the draft from the history without saving them', async () => {
  server.prompts.current = promptVersion(0, { ...defaultPrompts(), scope: 'Old scope' })
  team('history')
  await mount()
  const first = `版本 0 · ${zh.promptHistoryInitial} · ${zh['historySource.defaults']}`
  expect(all('.dt-row-title').map(title => title.textContent)).toContain(first)
  await click(zh.promptDefaults)
  expect(text()).toContain(zh.promptDraftFromDefaults)
  expect(server.requests.some(request => request.path === 'prompts' && request.method === 'PUT')).toBe(false)
})

it('loads a version from the history without its overrides of parts this version no longer has, so it saves', async () => {
  const dispatch = { text: '## dispatch\nOurs.', base: builtInBase(builtInParts()['runtime/dispatch'].text) }
  team('history')
  await mount()
  const saved = server.prompts.current
  server.prompts.current = promptVersion(0, { ...defaultPrompts(), overrides: { 'runtime/dispatch': dispatch, 'runtime/retired': { text: 'Old.', base: 'b' } } })
  await click(zh.promptRestore)
  server.prompts.current = saved
  await click(zh.save)
  expect(server.prompts.current.config.overrides).toEqual({ 'runtime/dispatch': dispatch })
})

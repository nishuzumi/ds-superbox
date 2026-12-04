// @vitest-environment jsdom
// X Source: kanban channel tag, Ticket-dialog reply draft review (280 limit, send, discard, errors), and the Source list pending count.
import { expect, it } from 'vitest'
import type { XDraft } from '../src/app/api.ts'
import { zh } from '../src/client/locales.ts'
import { xStatusUrl, xTextLength } from '../src/client/x-drafts.tsx'
import type { SourceKind } from '../src/sources/kind.ts'
import { xKind } from '../src/x-watch.ts'
import { usePanel, mount, remount, all, at, click, type, openSource } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

const xDraft = (id: string, fields: Partial<XDraft> = {}): XDraft => ({ id, threadKey: 'x:100', ticketId: 'tx', replyToTweetId: '101',
  conversationId: '100', authorHandle: 'alice', text: '已修复，见 PR #12', createdAt: '2026-12-03T10:00:00.000Z', status: 'pending', ...fields })

function xTask() {
  server.overviewTasks = [{ key: 'ticket:tx', id: 'ticket:tx', ticketId: 'tx', source: 'x', title: '回复 X 提问', at: '2026-12-03T09:00:00Z',
    updatedAt: '2026-12-03T10:00:00Z', column: 'confirm', stageKind: 'review' }]
  server.overviewPages = { 'ticket:tx': { key: 'ticket:tx', source: 'x', title: '回复 X 提问', at: '2026-12-03T09:00:00Z',
    updatedAt: '2026-12-03T10:00:00Z', column: 'confirm', stageKind: 'review', entries: [],
    latestTicket: { id: 'tx', ended: null, column: 'confirm', stageKind: 'review', summary: '', canAccept: false, canPromote: false,
      canDiscard: false } } }
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
const button = (root: HTMLElement, name: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === name)!

it('counts X text the way X does and validates X status URLs', () => {
  expect(xTextLength('abc')).toBe(3)
  expect(xTextLength('修复')).toBe(4)
  expect(xTextLength('…')).toBe(2)
  expect(xStatusUrl('@alice', '101')).toBe('https://x.com/alice/status/101')
  expect(xStatusUrl('javascript:alert(1)', '101')).toBeUndefined()
  expect(xStatusUrl('alice', '101/../../evil')).toBeUndefined()
})

it('keeps the X kanban card to a tag, and reviews, edits and sends its reply draft in the card dialog', async () => {
  xTask()
  server.xDrafts = [xDraft('d1')]
  await mount()
  await click(zh['tab.local'])
  const card = document.querySelector<HTMLElement>('[data-task-key="ticket:tx"]')!
  expect(card.querySelector('.dt-kanban-tag-source[data-source="x"]')?.textContent).toBe('X')
  expect(card.querySelectorAll('textarea, button')).toHaveLength(0)
  expect(all('.dt-local-filters button').map(pill => pill.textContent)).toContain('X (1)')

  await click(card)
  const item = dialog().querySelector<HTMLElement>('[data-x-draft="d1"]')!
  expect(item.querySelector('a')?.getAttribute('href')).toBe('https://x.com/alice/status/101')
  expect(item.textContent).toContain('回复 @alice')
  expect(item.querySelector('.dt-tag')?.textContent).toBe(zh['xDrafts.pending'])
  const area = item.querySelector('textarea')!
  expect(item.querySelector('.dt-x-draft-count')?.textContent).toBe(`${xTextLength(area.value)} / 280`)

  await type(area, '长'.repeat(141))
  expect(item.querySelector('.dt-x-draft-count')?.textContent).toBe('282 / 280')
  expect(item.querySelector('.dt-x-draft-count')?.hasAttribute('data-over')).toBe(true)
  expect(item.textContent).toContain('超出 280 字上限')
  expect(button(item, zh['xDrafts.send']).disabled).toBe(true)

  await type(area, '谢谢，已修复')
  server.xSendRefusal = { status: 429, error: 'X reply rate limit reached' }
  await click(button(item, zh['xDrafts.send']))
  expect(item.querySelector('[role="alert"]')?.textContent).toBe(zh['xDrafts.rateLimited'])
  expect(server.xDrafts[0]!.status).toBe('pending')

  server.xSendRefusal = { status: 409, error: 'The X Source is disabled' }
  await click(button(item, zh['xDrafts.send']))
  expect(item.querySelector('[role="alert"]')?.textContent).toBe('无法发送：The X Source is disabled')

  await click(button(item, zh['xDrafts.send']))
  expect(server.requests.filter(request => request.path === 'x/drafts/d1/send').at(-1)?.body).toEqual({ text: '谢谢，已修复' })
  const sent = dialog().querySelector<HTMLElement>('[data-x-draft="d1"]')!
  expect(sent.dataset.status).toBe('sent')
  expect(sent.querySelector('textarea')).toBeNull()
  expect([...sent.querySelectorAll('a')].map(link => link.getAttribute('href'))).toContain('https://x.com/agent/status/9101')
  expect(document.querySelector('.dt-toast')?.textContent).toBe(zh['xDrafts.sentToast'])
})

it('discards a draft, falling back from the Ticket to its X Thread on the Ticket page', async () => {
  server.xDrafts = [xDraft('d2', { ticketId: undefined })]
  const detail = server.ticketDetails.t1!
  server.ticketDetails.t1 = { ...detail, threads: [...detail.threads, { ...detail.threads[0]!, key: 'x:100', source: 'x' }] }
  at({ page: 'execution', id: 't1' })
  await mount()
  const block = document.querySelector<HTMLElement>('[data-ticket-x-drafts="t1"]')!
  expect(server.requests.map(request => request.path)).toEqual(expect.arrayContaining(['x/drafts?ticketId=t1', 'x/drafts?threadKey=x:100']))
  await click(button(block, zh['xDrafts.discard']))
  expect(server.xDrafts[0]!.status).toBe('discarded')
  expect(block.querySelector('[data-x-draft="d2"] .dt-tag')?.textContent).toBe(zh['xDrafts.discarded'])
})

it('badges pending drafts on the X Source row and reviews them on the X detail page', async () => {
  server.kinds.push(xKind(() => { throw new Error('unused') }, () => { throw new Error('unused') }) as unknown as SourceKind)
  server.xDrafts = [xDraft('d3'), xDraft('d4', { status: 'sent' })]
  await mount()
  await click(zh['tab.source'])
  expect(document.querySelector('[data-source-row="x"] .dt-source-badge')?.textContent).toBe('X')
  expect(document.querySelector('[data-source-row="x"] [data-x-pending]')?.textContent).toBe('1 条待审')
  expect(document.querySelector('[data-source-row="github"] [data-x-pending]')).toBeNull()
  await openSource('x')
  const pending = document.querySelector<HTMLElement>('[data-x-pending-drafts]')!
  expect(all('[data-x-pending-drafts] [data-x-draft]').map(item => item.dataset.xDraft)).toEqual(['d3'])
  await click(button(pending, zh['xDrafts.send']))
  expect(server.xDrafts[0]!.status).toBe('sent')
  await click(zh['sourceBack'])
  expect(document.querySelector('[data-source-row="x"] [data-x-pending]')).toBeNull()
})

const installX = () => { server.kinds.push(xKind(() => { throw new Error('unused') }, () => { throw new Error('unused') }) as unknown as SourceKind) }
const bar = () => document.querySelector<HTMLElement>('[data-x-account]')!
const credentialWrites = () => server.requests.filter(request => request.path === 'credentials/x' && request.method === 'PUT')

it('logs in to X from the guided dialog by pasting a cURL, detecting both cookies without echoing them', async () => {
  installX()
  await mount()
  await click(zh['tab.source'])
  await openSource('x')
  expect(bar().dataset.xAccount).toBe('none')
  expect(bar().querySelectorAll('input, textarea')).toHaveLength(0)
  await click(button(bar(), zh['xLogin.login']))
  expect(all('[data-x-login-steps] > li')).toHaveLength(3)
  expect(dialog().textContent).toContain('Copy as cURL')
  const submit = () => button(dialog(), zh['xLogin.submit'])
  expect(submit().disabled).toBe(true)
  const area = dialog().querySelector('textarea')!
  await type(area, "curl 'https://x.com/i/api' -b 'auth_token=secretA1; lang=en'")
  expect(dialog().querySelector('[data-x-detect="auth_token"]')?.hasAttribute('data-found')).toBe(true)
  expect(dialog().querySelector('[data-x-detect="ct0"]')?.hasAttribute('data-found')).toBe(false)
  expect(submit().disabled).toBe(true)
  const raw = "curl 'https://x.com/i/api' -b 'auth_token=secretA1; ct0=csrfB2; lang=en'"
  await type(area, raw)
  expect(dialog().querySelector('[data-x-detect="ct0"]')?.textContent).toBe('✓ 已识别 ct0')
  expect(dialog().querySelector('.dt-x-login-detect')?.textContent).not.toContain('secretA1')
  await click(submit())
  expect(credentialWrites().at(-1)?.body).toEqual({ rawCookie: raw })
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(bar().dataset.xAccount).toBe('account')
  expect(bar().textContent).toContain('@agent')
  expect(bar().querySelector('[data-x-limit]')?.textContent).toBe('普通账号 · 自动上限 280')
  expect(bar().textContent).not.toContain('secretA1')
})

it('logs in with the two write-only fields, re-checks to Premium, and logs out after confirming', async () => {
  installX()
  await mount()
  await click(zh['tab.source'])
  await openSource('x')
  await click(button(bar(), zh['xLogin.login']))
  await click(button(dialog(), zh['xLogin.modeManual']))
  const [token, ct0] = [...dialog().querySelectorAll<HTMLInputElement>('input')]
  expect([token!.type, ct0!.type]).toEqual(['password', 'password'])
  await type(token!, ' tok ')
  expect(button(dialog(), zh['xLogin.submit']).disabled).toBe(true)
  await type(ct0!, 'csrf')
  await click(button(dialog(), zh['xLogin.submit']))
  expect(credentialWrites().at(-1)?.body).toEqual({ authToken: 'tok', ct0: 'csrf' })

  server.xAccount = { ...server.xAccount!, isBlueVerified: true, maxReplyLength: 4000 }
  await click(button(bar(), zh['xLogin.recheck']))
  expect(server.requests.some(request => request.path === 'credentials/x/verify' && request.method === 'POST')).toBe(true)
  expect(bar().querySelector('[data-x-limit]')?.textContent).toBe('X Premium · 自动上限 4,000')

  await click(button(bar(), zh['xLogin.logout']))
  expect(dialog().textContent).toContain(zh['xLogin.logoutMessage'])
  await click(button(dialog(), zh.confirm))
  expect(server.xAccount).toBeUndefined()
  expect(bar().dataset.xAccount).toBe('none')
})

it('verifies environment-provided X cookies but cannot log them out', async () => {
  installX()
  server.xEnvCredentials = true
  await mount()
  await click(zh['tab.source'])
  await openSource('x')
  expect(bar().dataset.xAccount).toBe('configured')
  expect(button(bar(), zh['xLogin.logout'])).toBeUndefined()
  expect(bar().querySelector('.dt-hint')?.textContent).toContain('X_AUTH_TOKEN')
  await click(button(bar(), zh['xLogin.verify']))
  expect(bar().dataset.xAccount).toBe('account')
  expect(button(bar(), zh['xLogin.logout'])).toBeUndefined()
})

const nlRow = () => document.querySelector<HTMLElement>('[data-x-newsliquid]')!

it('sets up NewsLiquid from its dialog, re-verifies and clears it, never echoing the token', async () => {
  installX()
  server.settings = { ...server.settings, sources: { ...server.settings.sources, x: { enabled: false, config: { readProvider: 'newsliquid' } } } }
  await mount()
  await click(zh['tab.source'])
  await openSource('x')
  expect(nlRow().dataset.xNewsliquid).toBe('none')
  expect(document.querySelector('.dt-x-creds')!.querySelectorAll('input, textarea')).toHaveLength(0)
  expect(nlRow().querySelector('.dt-x-account-id')?.textContent).toBe('ai.6551.io')
  expect(nlRow().querySelector('[data-x-role="newsliquid"]')?.textContent).toBe('承担：提及 · 搜索 · 上下文')
  expect(nlRow().querySelector('[data-x-role-warn="newsliquid"]')?.textContent).toBe('未配置 · 提及 · 搜索 · 上下文将失败')
  expect(bar().querySelector('[data-x-role="cookie"]')?.textContent).toBe('承担：回复')
  expect(bar().querySelector('[data-x-role-warn]')).toBeNull()

  await click(button(nlRow(), zh['xNewsLiquid.configure']))
  expect(all('[data-x-newsliquid-steps] > li')).toHaveLength(2)
  expect(dialog().querySelector('a')?.getAttribute('href')).toBe('https://app.newsliquid.com/mcp')
  expect(dialog().querySelector('.dt-kv')?.textContent).toContain('https://ai.6551.io')
  expect(dialog().querySelector('.dt-kv')?.textContent).toContain('OPENNEWS_TOKEN')
  const input = dialog().querySelector('input')!
  expect(input.type).toBe('password')
  const submit = () => button(dialog(), zh['xNewsLiquid.submit'])
  expect(submit().disabled).toBe(true)
  await type(input, 'nl secret')
  expect(dialog().querySelector('[data-x-newsliquid-invalid]')?.textContent).toBe(zh['xNewsLiquid.invalid'])
  expect(submit().disabled).toBe(true)
  await type(input, ' nlSecret42 ')
  expect(dialog().querySelector('[data-x-newsliquid-invalid]')).toBeNull()

  server.xNewsLiquidRefusal = { status: 502, error: 'NewsLiquid token verification failed' }
  await click(submit())
  expect(dialog().querySelector('[role="alert"]')?.textContent).toBe('NewsLiquid token verification failed')
  expect(server.xNewsLiquid).toBeUndefined()
  await click(submit())
  expect(server.requests.filter(request => request.path === 'credentials/x/newsliquid' && request.method === 'PUT').at(-1)?.body)
    .toEqual({ token: 'nlSecret42' })
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(document.querySelector('.dt-toast')?.textContent).toBe(zh['xNewsLiquid.savedToast'])
  expect(nlRow().dataset.xNewsliquid).toBe('verified')
  expect(nlRow().textContent).toContain(zh['xNewsLiquid.verified'])
  expect(document.querySelector('.dt-x-creds')!.textContent).not.toContain('nlSecret42')

  await click(button(nlRow(), zh['xNewsLiquid.recheck']))
  expect(server.requests.some(request => request.path === 'credentials/x/newsliquid/verify' && request.method === 'POST')).toBe(true)
  await click(button(nlRow(), zh['xNewsLiquid.clear']))
  await click(button(dialog(), zh.confirm))
  expect(server.xNewsLiquid).toBeUndefined()
  expect(nlRow().dataset.xNewsliquid).toBe('none')
})

it('verifies an environment-provided NewsLiquid token but cannot replace or clear it, and marks it idle while cookies read', async () => {
  installX()
  server.xNewsLiquid = { ref: 'OPENNEWS_TOKEN', baseUrl: 'https://old.example', verifiedAt: '2026-12-03T10:00:00.000Z', source: 'env' }
  await mount()
  await click(zh['tab.source'])
  await openSource('x')
  expect(nlRow().dataset.xNewsliquid).toBe('configured')
  expect(nlRow().querySelector('[data-x-role="newsliquid"]')?.textContent).toBe(zh['xRole.idle'])
  expect(nlRow().querySelector('[data-x-role-warn]')).toBeNull()
  expect(bar().querySelector('[data-x-role="cookie"]')?.textContent).toBe('承担：提及 · 搜索 · 上下文 · 回复')
  expect(button(nlRow(), zh['xNewsLiquid.change'])).toBeUndefined()
  expect(button(nlRow(), zh['xNewsLiquid.clear'])).toBeUndefined()
  expect(nlRow().querySelector('.dt-hint')?.textContent).toContain('OPENNEWS_TOKEN')
  await click(button(nlRow(), zh['xNewsLiquid.verify']))
  expect(nlRow().dataset.xNewsliquid).toBe('verified')
  expect(document.querySelector('.dt-toast')?.textContent).toBe(zh['xNewsLiquid.verifiedToast'])
  expect(button(nlRow(), zh['xNewsLiquid.clear'])).toBeUndefined()
})

it('sizes reply drafts to the logged-in account limit', async () => {
  xTask()
  const text = 'a'.repeat(296)
  server.xDrafts = [xDraft('d5', { text })]
  server.xAccount = { handle: 'agent', userId: '1', isBlueVerified: true, maxReplyLength: 4000, checkedAt: '2026-12-03T10:00:00.000Z' }
  await mount()
  await click(zh['tab.local'])
  await click(document.querySelector<HTMLElement>('[data-task-key="ticket:tx"]')!)
  let item = dialog().querySelector<HTMLElement>('[data-x-draft="d5"]')!
  expect(item.querySelector('.dt-x-draft-count')?.textContent).toBe('296 / 4000')
  expect(button(item, zh['xDrafts.send']).disabled).toBe(false)

  server.xAccount = { ...server.xAccount, isBlueVerified: false, maxReplyLength: 280 }
  await remount()
  await click(zh['tab.local'])
  await click(document.querySelector<HTMLElement>('[data-task-key="ticket:tx"]')!)
  item = dialog().querySelector<HTMLElement>('[data-x-draft="d5"]')!
  expect(item.querySelector('.dt-x-draft-count')?.textContent).toBe('296 / 280')
  expect(item.textContent).toContain('超出 280 字上限')
  expect(button(item, zh['xDrafts.send']).disabled).toBe(true)
})

it('offers a repository dropdown populated from accessible GitHub token repositories on X search rows', async () => {
  server.kinds.push(xKind(() => { throw new Error('unused') }, () => { throw new Error('unused') }) as unknown as SourceKind)
  server.githubRepositories = [
    { fullName: 'acme/alpha', private: false, push: true },
    { fullName: 'acme/beta', private: true, push: true },
  ]
  await mount()
  await click(zh['tab.source'])
  await openSource('x')
  const addButtons = all('#dt-source-x button').filter(item => item.textContent === zh.addRow)
  await click(addButtons[0]!)
  const select = document.querySelector<HTMLSelectElement>('#dt-source-x .dt-rows select')!
  expect(select).toBeTruthy()
  expect([...select.options].map(option => option.value)).toEqual(expect.arrayContaining(['', 'acme/alpha', 'acme/beta']))
})

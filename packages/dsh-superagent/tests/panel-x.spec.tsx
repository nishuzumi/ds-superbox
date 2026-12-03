// @vitest-environment jsdom
// X Source: kanban channel tag, Ticket-dialog reply draft review (280 limit, send, discard, errors), and the Source list pending count.
import { expect, it } from 'vitest'
import type { XDraft } from '../src/app/api.ts'
import { zh } from '../src/client/locales.ts'
import { xStatusUrl, xTextLength } from '../src/client/x-drafts.tsx'
import type { SourceKind } from '../src/sources/kind.ts'
import { xKind } from '../src/x-watch.ts'
import { usePanel, mount, all, at, click, type, openSource } from './fixtures/panel.tsx'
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
  expect(item.textContent).toContain(zh['xDrafts.tooLong'])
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

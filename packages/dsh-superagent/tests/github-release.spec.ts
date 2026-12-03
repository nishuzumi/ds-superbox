import { expect, it, vi } from 'vitest'
import type { OutboundMessage } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { pollReleases } from '../src/sources/github-release.ts'
import type { SourceContext } from '../src/sources/host.ts'

const repo = 'acme/widgets'
const release = (tag_name: string, published_at: string, body = '', draft = false, prerelease = false) => ({
  tag_name, published_at, body, draft, prerelease, html_url: `https://github.com/${repo}/releases/tag/${tag_name}`,
})

it('records a quiet baseline, skips prereleases, covers VM execution pulls, and notifies original channels once per repository, tag, and thread', async () => {
  const values = new Map<string, unknown>()
  const pages = vi.fn()
  const api = vi.fn(async () => ({ merged_at: '2026-11-30T00:00:00Z' }))
  const commands = { pages, api, withSignal: () => commands, forRepo: () => commands }
  const notify = vi.fn<(message: OutboundMessage) => void>()
  const cases = [
    { id: 'issue', number: 11, source: 'github', origin: '55', closed: '2026-12-02T00:00:00.000Z' },
    { id: 'tweet', number: 12, source: 'x', origin: '200', closed: '2026-12-02T12:00:00.000Z' },
    { id: 'tweet2', number: 13, source: 'x', origin: '200', closed: '2026-12-02T13:00:00.000Z' },
    { id: 'feishu', number: 14, source: 'feishu', origin: 'meeting' },
    { id: 'telegram', number: 15, source: 'telegram', origin: 'group:42', closed: '2026-12-02T15:00:00.000Z' },
    { id: 'other', number: 16, source: 'x', origin: '300', repository: 'other/repo', closed: '2026-12-02T18:00:00.000Z' },
    { id: 'old', number: 17, source: 'x', origin: '400', closed: '2026-11-30T19:00:00.000Z' },
    { id: 'future', number: 18, source: 'x', origin: '500', closed: '2026-12-04T00:00:00.000Z' },
  ]
  const threads = cases.map(row => ({ key: `github:${row.repository ? `${row.repository}#` : ''}${row.number}`,
    meta: { isPr: true }, subscriptions: [row.id] }))
  const tickets = [
    ...cases.map((row, index) => ({ id: row.id, origin: { triggerId: row.id },
      follows: [{ thread: threads[index]!.key, ...(row.closed ? { closed: { outcome: 'merged', at: row.closed } } : {}) }] })),
    { id: 'vm-ticket', origin: { triggerId: 'vm-ticket' },
      execution: { pull: { repository: repo, number: 19, url: `https://github.com/${repo}/pull/19`, state: 'merged', checkedAt: '2026-12-02T16:00:00.000Z' } } },
    { id: 'spec-discarded', origin: { triggerId: 'spec-discarded' }, speculative: { state: 'discarded' },
      execution: { pull: { repository: repo, number: 20, url: `https://github.com/${repo}/pull/20`, state: 'merged', checkedAt: '2026-12-02T16:30:00.000Z' } } },
  ]
  const triggerRows = [
    ...cases,
    { id: 'vm-ticket', source: 'x', origin: '600' },
    { id: 'spec-discarded', source: 'x', origin: '700' },
  ]
  const ctx = {
    deployment: { repository: repo }, commands, notify,
    atomic: <T>(work: () => T) => work(),
    state: { get: (key: string) => values.get(key), set: (key: string, data: unknown) => values.set(key, data) },
    threads: { subscribed: () => threads },
    tickets: { get: (id: string) => tickets.find(ticket => ticket.id === id), list: () => tickets },
    triggers: { get: (id: string) => {
      const row = triggerRows.find(item => item.id === id)!
      return { channel: { source: row.source, address: { id: row.origin } }, threads: [{ source: row.source, id: row.origin }] }
    } },
  } as unknown as SourceContext
  const baseline = release('v1', '2026-12-01T00:00:00Z', '#17')
  pages.mockResolvedValue([baseline])
  await pollReleases(ctx, repo)
  expect(notify).not.toHaveBeenCalled()
  pages.mockResolvedValue([
    release('draft', '2026-12-04T00:00:00Z', '#18', true),
    release('v2-rc.1', '2026-12-02T20:00:00Z', '#11', false, true),
    release('v2', '2026-12-03T00:00:00Z', 'Includes #14 and #18'),
    baseline,
  ])
  await pollReleases(ctx, repo)
  expect(api).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'pulls/14')
  expect(notify.mock.calls.map(([message]) => [message.channel.source, message.ticketId, message.text])).toEqual([
    ['github', 'issue', `Released v2\nhttps://github.com/${repo}/releases/tag/v2`],
    ['x', 'tweet', `Released v2\nhttps://github.com/${repo}/releases/tag/v2`],
    ['feishu', 'feishu', `Released v2\nhttps://github.com/${repo}/releases/tag/v2`],
    ['telegram', 'telegram', `Released v2\nhttps://github.com/${repo}/releases/tag/v2`],
    ['x', 'vm-ticket', `Released v2\nhttps://github.com/${repo}/releases/tag/v2`],
  ])
  expect(notify.mock.calls.every(([message]) => /^[0-9a-f]{32}$/.test(message.id))).toBe(true)
  await pollReleases(ctx, repo.toUpperCase())
  values.set(KV.github.releaseCursor(repo), { at: '2026-12-01T00:00:00.000Z', tags: ['v1'] })
  await pollReleases(ctx, repo)
  expect(notify).toHaveBeenCalledTimes(5)
})

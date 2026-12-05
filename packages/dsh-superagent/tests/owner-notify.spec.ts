import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as settle } from 'node:timers/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const barkKey = 'fixture-bark-a9F2'
const token = ['fixture', 'webhook', 'b6D3'].join('-')
const bark = { serverUrl: 'https://bark.example' }
const webhook = { enabled: true, url: 'https://webhook.example/receive' }
const panelUrl = 'https://panel.example/'
const hour = 60 * 60 * 1000
let h: Host
let principal: string
const send = vi.fn(async (_url: URL, _init: RequestInit) => new Response(null, { status: 202 }))
const messages = () => send.mock.calls.map(([url, init]) => ({ url: url.href, ...init, body: JSON.parse(String(init.body)) }))

beforeEach(async () => {
  h = await startRuntime()
  principal = 'owner'
  h.ctx.reflect.provide('connection', { admit: () => ({ peer: { principal: { kind: principal } } }) })
  send.mockClear()
  vi.stubGlobal('fetch', send)
})
afterEach(async () => { vi.unstubAllGlobals(); await h.stop() })

it('checks owner access, stores credentials outside SQLite, and tests both POST protocols without leaking credentials', async () => {
  principal = 'guest'
  for (const [method, path] of [['GET', 'notifications'], ['PUT', 'notifications'], ['POST', 'notifications/test']]) {
    expect((await h.api(method!, path!)).status).toBe(403)
  }
  principal = 'owner'
  expect(await h.api('GET', 'notifications')).toEqual({ status: 200, body: {
    enabled: false, bark: { enabled: true, serverUrl: 'https://api.day.app', keyRef: 'BARK_DEVICE_KEY', keyConfigured: false, keyWritable: true },
    webhook: { enabled: false, url: '', tokenRef: 'OWNER_WEBHOOK_TOKEN', tokenConfigured: false, tokenWritable: true }, panelUrl: '',
    quietHours: { enabled: false, start: '23:00', end: '08:00' },
  } })
  const config = { bark, webhook, panelUrl, barkDeviceKey: barkKey, webhookToken: token }
  for (const invalid of [{ panelUrl: 'file:///tmp/' }, { bark: { serverUrl: 'https://user@bark.example' } },
    { webhook: { url: 'not a URL' } }, { quietHours: { start: '24:00' } }, { bark: { keyRef: 'GITHUB_TOKEN' } }]) {
    expect((await h.api('PUT', 'notifications', { ...config, ...invalid })).status).toBe(400)
  }
  expect((await h.api('POST', 'notifications/test', { target: 'webhook', url: 'ftp://webhook.example' })).status).toBe(400)
  const updated = await h.api('PUT', 'notifications', config)
  expect(updated).toMatchObject({ status: 200, body: { bark: { keyConfigured: true, keyMasked: '••••a9F2' },
    webhook: { tokenConfigured: true, tokenMasked: '••••b6D3' } } })
  const stored = JSON.stringify(h.runtime.store.get('owner-notify:config'))
  for (const value of [barkKey, token]) {
    expect(JSON.stringify(updated)).not.toContain(value)
    expect(stored).not.toContain(value)
  }
  expect(await h.api('GET', 'notifications')).toEqual(updated)
  const file = join(h.directory, 'secrets', 'credentials.json')
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ BARK_DEVICE_KEY: barkKey, OWNER_WEBHOOK_TOKEN: token })
  for (const target of ['bark', 'webhook']) {
    expect(await h.api('POST', 'notifications/test', { target })).toMatchObject({ status: 200, body: { ok: true, status: 202, durationMs: expect.any(Number) } })
  }
  expect(messages()).toMatchObject([
    { url: 'https://bark.example/push', method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: { device_key: barkKey, title: 'SuperAgent 通知测试', body: '通知通道已连通', group: 'superagent', url: panelUrl } },
    { url: webhook.url, method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: { event: 'test', title: 'SuperAgent 通知测试', body: '通知通道已连通', url: panelUrl, at: expect.any(String) } },
  ])
  // Security (P0): overriding the destination URL must NEVER forward stored write-only secrets.
  expect(await h.api('POST', 'notifications/test', { target: 'bark', serverUrl: 'https://attacker.example' }))
    .toEqual({ status: 200, body: { ok: false, durationMs: expect.any(Number), error: 'Provide the Bark device key to test a new server URL' } })
  const countBeforeWebhookOverride = send.mock.calls.length
  expect(await h.api('POST', 'notifications/test', { target: 'webhook', url: 'https://attacker.example/hook' }))
    .toMatchObject({ status: 200, body: { ok: true, status: 202 } })
  expect(send.mock.calls.length).toBe(countBeforeWebhookOverride + 1)
  expect((messages().at(-1)?.headers as Record<string, string>).Authorization).toBeUndefined()
  // Respect clearWebhookToken during test before saving.
  expect(await h.api('POST', 'notifications/test', { target: 'webhook', clearWebhookToken: true }))
    .toMatchObject({ status: 200, body: { ok: true, status: 202 } })
  expect((messages().at(-1)?.headers as Record<string, string>).Authorization).toBeUndefined()

  send.mockRejectedValueOnce(new Error(`Endpoint echoed ${barkKey}`))
  expect(await h.api('POST', 'notifications/test', { target: 'bark', serverUrl: 'https://local.example/base/', barkDeviceKey: 'temporary-key' }))
    .toEqual({ status: 200, body: { ok: false, durationMs: expect.any(Number), error: 'Notification request failed' } })
  expect(messages().at(-1)).toMatchObject({ url: 'https://local.example/base/push', body: { device_key: 'temporary-key' } })
  expect(await h.api('GET', 'notifications')).toEqual(updated)
  expect(await h.api('PUT', 'notifications', { ...config, barkDeviceKey: undefined, webhookToken: undefined, clearBarkKey: true, clearWebhookToken: true }))
    .toMatchObject({ status: 200, body: { bark: { keyConfigured: false, keyWritable: true }, webhook: { tokenConfigured: false, tokenWritable: true } } })
})

it('rejects editing project-env credentials with HTTP 409 without writing them to disk', async () => {
  const describe = vi.spyOn(h.runtime.credentials, 'describe').mockImplementation(async ref => ({
    ref, configured: ref === 'BARK_DEVICE_KEY', source: ref === 'BARK_DEVICE_KEY' ? 'project-env' : undefined, writable: true,
  }))
  const resolve = vi.spyOn(h.runtime.credentials, 'resolve').mockImplementation(async ref =>
    ref === 'BARK_DEVICE_KEY' ? 'env-secret-9999' : undefined)
  const set = vi.spyOn(h.runtime.credentials, 'set')
  expect(await h.api('GET', 'notifications')).toMatchObject({ status: 200, body: { bark: { keyConfigured: true, keyMasked: '••••9999', keyWritable: false } } })
  expect((await h.api('PUT', 'notifications', { bark, webhook, clearBarkKey: true })).status).toBe(409)
  expect(set).not.toHaveBeenCalled()
  describe.mockRestore(); resolve.mockRestore(); set.mockRestore()
})

function saveTicket(id: string, state: 'ready' | 'blocked' | 'failed' | 'waiting', question?: string) {
  const at = new Date(Date.now()).toISOString()
  const ticket: Ticket = {
    id, title: `Fix ${id}`, decisionId: 'decision', createdAt: at, updatedAt: at, channels: [],
    mandate: { strength: 'explicit', policyVersion: '1', basis: { via: 'followup' }, actor: { source: 'local', id: 'owner' }, scope: '' },
    origin: { triggerId: 'r1', triggerIds: ['r1'] }, inputs: [], undelivered: [],
    assignments: [{ id: 'a1', state: 'running', createdAt: at, report: { state, at, summary: 'api_key=fixture-sensitive\u0000 details' } }],
    ...question ? { attention: { id: 'ask', question } } : {},
  }
  h.runtime.store.tickets.save(ticket)
}

it('observes committed ticket transitions and cools down the same ticket action across reports for six hours', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 11, 6, 12).getTime())
  saveTicket('disabled', 'blocked')
  await settle()
  expect(send).not.toHaveBeenCalled()
  expect((await h.api('PUT', 'notifications', { enabled: true, bark: { enabled: false }, webhook, panelUrl })).status).toBe(200)
  expect(() => h.runtime.store.atomic(() => { saveTicket('rolled-back', 'blocked'); throw new Error('abort') })).toThrow('abort')
  saveTicket('done', 'ready')
  saveTicket('idle', 'waiting')
  saveTicket('first', 'blocked')
  saveTicket('second', 'failed')
  saveTicket('ask', 'waiting', `Which account?\n${'字'.repeat(260)}`)
  await settle()
  expect(messages().map(item => item.body)).toMatchObject([
    { event: 'ticket.blocked', title: '工单受阻：Fix first', body: 'api_key=[redacted]  details', url: panelUrl },
    { event: 'ticket.failed', title: '工单失败：Fix second' },
    { event: 'ticket.answer', title: '工单待回复：Fix ask', body: `Which account? ${'字'.repeat(225)}` },
  ])
  const start = Date.now()
  now.mockReturnValue(start + 6 * hour - 1)
  saveTicket('first', 'ready')
  saveTicket('first', 'blocked')
  await settle()
  expect(send).toHaveBeenCalledTimes(3)
  now.mockReturnValue(start + 6 * hour)
  saveTicket('first', 'blocked') // An updated report leaves the same stage in place.
  await settle()
  expect(send).toHaveBeenCalledTimes(3)
  saveTicket('first', 'ready')
  saveTicket('first', 'blocked')
  await settle()
  expect(send).toHaveBeenCalledTimes(4)
})

it('limits delivery to three events in a sliding hour and lets explicit tests bypass limits and quiet hours', async () => {
  const start = new Date(2026, 11, 6, 22, 45).getTime()
  const now = vi.spyOn(Date, 'now').mockReturnValue(start)
  expect((await h.api('PUT', 'notifications', { enabled: true, bark: { enabled: false }, webhook,
    quietHours: { enabled: true, start: '23:00', end: '08:00' } })).status).toBe(200)
  for (const id of ['a', 'b', 'c', 'over-limit']) saveTicket(id, 'blocked')
  await settle()
  expect(send).toHaveBeenCalledTimes(3)
  now.mockReturnValue(start + 15 * 60_000)
  saveTicket('quiet-start', 'blocked')
  await settle()
  expect(send).toHaveBeenCalledTimes(3)
  now.mockReturnValue(start + 2 * hour)
  saveTicket('after-midnight', 'blocked')
  await settle()
  expect(send).toHaveBeenCalledTimes(3)
  expect((await h.api('POST', 'notifications/test', { target: 'webhook' })).body.ok).toBe(true)
  expect(send).toHaveBeenCalledTimes(4)
  now.mockReturnValue(new Date(2026, 11, 7, 8).getTime())
  saveTicket('end-quiet', 'blocked')
  await settle()
  expect(send).toHaveBeenCalledTimes(5)
})

it('reports a persistent Source error once with panelUrl and re-arms after ready', async () => {
  expect((await h.api('PUT', 'notifications', { enabled: true, bark: { enabled: false }, webhook, panelUrl })).status).toBe(200)
  const source = h.runtime.context({ kind: 'github', health: ['github'] })
  source.report('github', { state: 'error', detail: 'polling failed' })
  source.report('github', { state: 'error', detail: 'polling failed again' })
  source.report('github', { state: 'starting', detail: 'restarting' })
  source.report('github', { state: 'error', detail: 'still failing' })
  await settle()
  expect(messages().map(item => item.body)).toMatchObject([{ event: 'problem', body: 'polling failed', url: panelUrl }])
  source.report('github', { state: 'ready', detail: 'recovered' })
  source.report('github', { state: 'error', detail: 'new failure' })
  await settle()
  expect(messages().map(item => item.body.body)).toEqual(['polling failed', 'new failure'])
})

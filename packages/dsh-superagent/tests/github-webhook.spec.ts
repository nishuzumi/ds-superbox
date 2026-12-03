import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { GithubWebhookStatusView } from '../src/app/api.ts'
import { GITHUB_WEBHOOK_PATH, GithubWebhookManager } from '../src/app/github-webhook.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { Store } from '../src/app/store.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { KV } from '../src/kv.ts'
import { testDeployment } from './fixtures/deployment.ts'

const repo = 'Acme/Widgets'
const manualUrl = 'https://hooks.example.test'
const payload = JSON.stringify({ repository: { full_name: 'acme/WIDGETS' } })
const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.unstubAllEnvs()
})

function setup(probe?: ConstructorParameters<typeof GithubWebhookManager>[0]['probe']) {
  const dir = mkdtempSync(join(tmpdir(), 'github-webhook-'))
  const store = new Store(join(dir, 'state.sqlite'))
  const lifetime = new AbortController()
  const commands = new Commands(testDeployment, {}, lifetime.signal)
  const gh = vi.spyOn(commands, 'gh').mockRejectedValue(new Error('Unexpected GitHub API call'))
  const wakeSource = vi.fn()
  const webhook = new GithubWebhookManager({ store, commands, lifetime: lifetime.signal,
    githubConfigured: () => true, wakeSource, ...(probe ? { probe } : {}) })
  cleanup.push(async () => { lifetime.abort(); await webhook.stop(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, gh, store, wakeSource, webhook }
}

async function mount(webhook: GithubWebhookManager): Promise<string> {
  const connection = { admit: (req: IncomingMessage) => req.headers.cookie === 'session=owner' ? { peer: { principal: { kind: 'owner' } } }
    : req.headers.cookie ? { peer: { principal: { kind: 'member' } } } : { rejection: 401 } }
  const server = createServer()
  const ctx = {
    webServer: { host: '127.0.0.1', port: 0,
      register: (route: { handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) => {
        server.on('request', route.handler)
        return () => { server.off('request', route.handler) }
      } },
    get: () => connection,
  }
  const unregister = registerHttp(ctx as never, { githubWebhook: webhook, ready: Promise.resolve() } as unknown as HttpHost)
  cleanup.push(async () => {
    unregister()
    const { promise, resolve } = Promise.withResolvers<void>()
    server.close(() => resolve())
    server.closeAllConnections()
    await promise
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

function signed(secret: string, body = payload, delivery = 'delivery-1', event = 'issues') {
  return {
    'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
    'x-github-delivery': delivery,
    'x-github-event': event,
  }
}

it('accepts a signed release.published delivery and wakes the GitHub source', async () => {
  const { webhook, store, wakeSource } = setup()
  const url = `${await mount(webhook)}${GITHUB_WEBHOOK_PATH}`
  webhook.update({ mode: 'manual', url: manualUrl, repositories: [repo] })
  const body = JSON.stringify({ action: 'published', repository: { full_name: repo }, release: { tag_name: 'v2.0' } })
  const response = await fetch(url, { method: 'POST', body, headers: signed(store.get(KV.github.webhookSecret)!, body, 'release-1', 'release') })
  expect(response.status).toBe(202)
  expect(await response.json()).toEqual({ ok: true, accepted: true })
  expect(wakeSource).toHaveBeenCalledExactlyOnceWith('github')
})

it('admits signed Hub deliveries without a panel session and deduplicates tracked events case-insensitively', async () => {
  const { webhook, store, wakeSource } = setup()
  const url = `${await mount(webhook)}${GITHUB_WEBHOOK_PATH}`
  expect((await fetch(url, { method: 'POST' })).status).toBe(404)
  webhook.update({ mode: 'manual', url: manualUrl, repositories: [repo] })
  const secret = store.get(KV.github.webhookSecret)!
  const post = (body: string, headers?: Record<string, string>) => fetch(url, { method: 'POST', body, headers })
  expect((await post(payload)).status).toBe(401)
  expect((await post(payload, signed('wrong key'))).status).toBe(401)
  expect((await post(payload, { ...signed(secret), 'x-hub-signature-256': 'sha256=xyz' })).status).toBe(401)
  expect((await post(payload, { ...signed(secret), 'x-github-delivery': '' })).status).toBe(400)
  expect((await post(payload, signed(secret, payload, 'ping', 'ping'))).status).toBe(200)
  const other = JSON.stringify({ repository: { full_name: 'acme/Other' } })
  expect(await (await post(other, signed(secret, other, 'unwatched'))).json()).toEqual({ ok: true, ignored: 'unwatched_repository' })
  expect(await (await post(payload, signed(secret, payload, 'push', 'push'))).json()).toEqual({ ok: true, ignored: 'untracked_event' })
  expect(wakeSource).not.toHaveBeenCalled()
  const accepted = await post(payload, signed(secret))
  expect(accepted.status).toBe(202)
  expect(await accepted.json()).toEqual({ ok: true, accepted: true })
  const repeated = await post(payload, signed(secret))
  expect(repeated.status).toBe(200)
  expect(await repeated.json()).toEqual({ ok: true, duplicate: true })
  expect(wakeSource.mock.calls).toEqual([['github']])
  expect(webhook.status()).toMatchObject({ deliveryCount: 2, lastDeliveryAt: expect.any(String), lastEvent: 'issues' })
  expect(webhook.status().repoHooks[0]?.status).toBe('verified')
})

it('returns 413 for oversized Content-Length and chunked request bodies', async () => {
  const { webhook, store, wakeSource } = setup()
  webhook.update({ mode: 'manual', url: manualUrl, repositories: [repo] })
  const url = `${await mount(webhook)}${GITHUB_WEBHOOK_PATH}`
  const secret = store.get(KV.github.webhookSecret)!
  const limit = 1024 * 1024
  const body = payload.padEnd(limit, ' ')
  const valid = await fetch(url, { method: 'POST', body, headers: signed(secret, body) })
  expect(valid.status).toBe(202)
  const tooLarge = `${body} `
  const oversized = await fetch(url, { method: 'POST', body: tooLarge, headers: signed(secret, tooLarge, 'oversized') })
  expect(oversized.status).toBe(413)
  const { promise, resolve, reject } = Promise.withResolvers<number | undefined>()
  const chunked = request(url, { method: 'POST', headers: signed(secret, tooLarge, 'chunked') }, res => {
    res.resume()
    resolve(res.statusCode)
  })
  chunked.once('error', reject)
  chunked.write(body.slice(0, 1024))
  chunked.end(tooLarge.slice(1024))
  expect(await promise).toBe(413)
  expect(wakeSource).toHaveBeenCalledTimes(1)
})

it('derives the manual callback from a base URL and preserves a complete callback', () => {
  const { webhook } = setup()
  webhook.update({ mode: 'manual', url: `${manualUrl}/`, repositories: [] })
  expect(webhook.status()).toMatchObject({ status: 'ready', callbackUrl: `${manualUrl}${GITHUB_WEBHOOK_PATH}`, secretConfigured: true })
  const full = `${manualUrl}/proxy${GITHUB_WEBHOOK_PATH}?service=dsh`
  webhook.update({ mode: 'manual', url: full, repositories: [] })
  expect(webhook.status().callbackUrl).toBe(full)
  webhook.update({ mode: 'manual', url: `${manualUrl}${GITHUB_WEBHOOK_PATH}/`, repositories: [] })
  expect(webhook.status().callbackUrl).toBe(`${manualUrl}${GITHUB_WEBHOOK_PATH}`)
  webhook.update({ mode: 'manual', url: 'https://', repositories: [] })
  expect(webhook.status()).toMatchObject({ status: 'error', callbackUrl: null })
})

it('requires an owner session and same-origin marker on management routes and only reveals the rotated secret once', async () => {
  const { webhook, store } = setup()
  const base = await mount(webhook)
  const url = `${base}/orchestrator/api/github/webhook`
  const owner = { cookie: 'session=owner', 'x-orchestrator-request': '1' }
  expect((await fetch(url, { headers: { 'x-orchestrator-request': '1' } })).status).toBe(401)
  expect((await fetch(`${url}/sync`, { method: 'POST', headers: { ...owner, cookie: 'session=member' } })).status).toBe(403)
  expect((await fetch(`${url}/rotate-secret`, { method: 'POST', headers: { ...owner, origin: 'https://other.test' } })).status).toBe(403)
  webhook.update({ mode: 'manual', url: manualUrl, repositories: [repo] })
  const previous = store.get(KV.github.webhookSecret)!
  const rotated = await fetch(`${url}/rotate-secret`, { method: 'POST', headers: owner })
  expect(rotated.status).toBe(200)
  expect(rotated.headers.get('cache-control')).toBe('no-store')
  const { secret, status } = await rotated.json() as { secret: string; status: unknown }
  expect(secret).toMatch(/^[a-f0-9]{64}$/)
  expect(secret).not.toBe(previous)
  expect(status).toMatchObject({ secretConfigured: true })
  const statusResponse = await fetch(url, { headers: owner })
  expect(statusResponse.status).toBe(200)
  const statusBody = await statusResponse.text()
  expect(JSON.parse(statusBody)).toMatchObject({ secretConfigured: true,
    events: ['issues', 'issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'check_suite', 'check_run', 'release'] })
  expect(statusBody.includes(secret)).toBe(false)
  const oldDelivery = await fetch(`${base}${GITHUB_WEBHOOK_PATH}`, { method: 'POST', body: payload, headers: signed(previous) })
  expect(oldDelivery.status).toBe(401)
  const newDelivery = await fetch(`${base}${GITHUB_WEBHOOK_PATH}`, { method: 'POST', body: payload, headers: signed(secret) })
  expect(newDelivery.status).toBe(202)
})

it.each([undefined, '', '{}'])('supports full sync with body %j and preserves an unselected repository error during subset sync', async body => {
  const { gh, webhook } = setup()
  const other = 'Acme/Other'
  webhook.update({ mode: 'manual', url: manualUrl, repositories: [repo, other] })
  const url = `${await mount(webhook)}/orchestrator/api/github/webhook/sync`
  const headers = { cookie: 'session=owner', 'x-orchestrator-request': '1', 'content-type': 'application/json' }
  gh.mockResolvedValueOnce([[]]).mockResolvedValueOnce({ id: 42 }).mockRejectedValueOnce(new CliError('Forbidden', 403))
  const full = await fetch(url, { method: 'POST', headers, body })
  expect(full.status).toBe(200)
  const before = await full.json() as GithubWebhookStatusView
  expect(before.repoHooks).toMatchObject([{ repository: repo, status: 'synced' }, { repository: other, status: 'manual_required' }])

  gh.mockClear().mockResolvedValueOnce({ id: 42 })
  const subset = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ repositories: [repo.toLowerCase(), repo] }) })
  expect(subset.status).toBe(200)
  expect(gh.mock.calls.map(([args]) => args)).toEqual([['api', '--method', 'PATCH', `repos/${repo}/hooks/42`, '--input', '-']])
  const after = await subset.json() as GithubWebhookStatusView
  expect(after.repoHooks[1]).toEqual(before.repoHooks[1])
})

it.each(['{"repositories":[]}', JSON.stringify({ repositories: [repo, 'External/Unwatched'] }),
  '{"repositories":[42]}', 'null', '{'])('rejects invalid sync input %s before any GitHub call', async body => {
  const { gh, webhook } = setup()
  webhook.update({ mode: 'manual', url: manualUrl, repositories: [repo] })
  const url = `${await mount(webhook)}/orchestrator/api/github/webhook/sync`
  const response = await fetch(url, { method: 'POST', body,
    headers: { cookie: 'session=owner', 'x-orchestrator-request': '1', 'content-type': 'application/json' } })
  expect(response.status).toBe(400)
  expect(gh).not.toHaveBeenCalled()
})

it('creates and updates the managed hook over stdin, leaving other integrations intact and surfacing missing rights', async () => {
  const { gh, store, webhook } = setup()
  const path = `repos/${repo}/hooks`
  const foreignHook = { id: 25, config: { url: 'https://another.example.test/webhooks/github' } }
  gh.mockResolvedValueOnce([[foreignHook]]).mockResolvedValueOnce({ id: 42 })
  webhook.update({ mode: 'manual', url: manualUrl, repositories: [repo, 'acme/Forbidden', 'acme/Missing'] })
  gh.mockRejectedValueOnce(new CliError('Forbidden', 403)).mockRejectedValueOnce(new CliError('Not Found', 404))
  const created = await webhook.syncRepos()
  const url = `${manualUrl}${GITHUB_WEBHOOK_PATH}`
  expect(created.repoHooks).toMatchObject([{ status: 'synced', hookId: 42 }, { status: 'manual_required' }, { status: 'manual_required' }])
  expect(gh.mock.calls[1]?.[0]).toEqual(['api', '--method', 'POST', path, '--input', '-'])
  const secret = store.get(KV.github.webhookSecret)!
  expect(JSON.parse(gh.mock.calls[1]![1]!)).toMatchObject({ name: 'web', active: true,
    events: ['issues', 'issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'check_suite', 'check_run', 'release'],
    config: { url, secret, content_type: 'json' } })
  expect(store.get(KV.github.webhookHooks)?.['acme/widgets']).toEqual({ hookId: 42, url, syncedAt: expect.any(String) })
  const newUrl = `https://moved.example.test${GITHUB_WEBHOOK_PATH}`
  webhook.update({ mode: 'manual', url: newUrl, repositories: [repo] })
  gh.mockResolvedValueOnce({ id: 42 })
  expect((await webhook.syncRepos()).repoHooks).toMatchObject([{ status: 'synced', hookId: 42 }])
  expect(gh.mock.lastCall?.[0]).toEqual(['api', '--method', 'PATCH', `${path}/42`, '--input', '-'])
  expect(JSON.parse(gh.mock.lastCall![1]!)).toMatchObject({ active: true, config: { url: newUrl, secret } })
  gh.mockRejectedValueOnce(new CliError('Not Found', 404))
    .mockResolvedValueOnce([[foreignHook], [{ id: 43, config: { url: newUrl } }]])
    .mockResolvedValueOnce({ id: 43 })
  expect((await webhook.syncRepos()).repoHooks).toMatchObject([{ status: 'synced', hookId: 43 }])
  expect(gh.mock.lastCall?.[0]).toEqual(['api', '--method', 'PATCH', `${path}/43`, '--input', '-'])
})

it('delivers the hook request body to the configured CLI through stdin', async () => {
  const deployment = testDeployment()
  const commands = new Commands(() => ({ ...deployment, github: { ...deployment.github, cli: process.execPath } }), {}, AbortSignal.timeout(5000))
  const args = ['-e', 'console.log(JSON.stringify({ args: process.argv.slice(1), data: require("node:fs").readFileSync(0, "utf8") }))', '--', '--input', '-']
  await expect(commands.gh(args, '{"config":{"secret":"test-stdin-value"}}')).resolves.toEqual({
    args: ['--input', '-'], data: '{"config":{"secret":"test-stdin-value"}}',
  })
})

it('isolates the loopback listener, resynchronizes on child exit, and closes the listener when switching off', async () => {
  const { dir, gh, webhook, store } = setup(async () => true)
  const state = join(dir, 'tunnel.json')
  const binary = join(dir, 'cloudflared')
  writeFileSync(binary, `#!${process.execPath}\nconst fs = require('node:fs')
const [command, flag, origin, protocol, value, update] = process.argv.slice(2)
if (command !== 'tunnel' || flag !== '--url' || protocol !== '--protocol' || value !== 'http2' || update !== '--no-autoupdate') process.exit(1)
fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify({ origin, pid: process.pid }))
console.error('https://tunnel-' + process.pid + '.trycloudflare.com')
console.error('Registered tunnel connection')
setInterval(() => {}, 1000)
`, { mode: 0o700 })
  vi.stubEnv('CLOUDFLARED_BIN', binary)
  vi.stubEnv('CLOUDFLARED_PROTOCOL', '')
  gh.mockResolvedValueOnce([[]]).mockResolvedValue({ id: 11 })
  webhook.update({ mode: 'cloudflare', url: '', repositories: [repo] })
  const readState = () => JSON.parse(readFileSync(state, 'utf8')) as { origin: string; pid: number }
  await vi.waitFor(() => expect(existsSync(state)).toBe(true))
  const first = readState()
  expect(first.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  const health = await fetch(`${first.origin}/__webhook_health`)
  expect(health.status).toBe(200)
  expect(await health.text()).toBe('ok')
  for (const [method, path] of [['GET', '/orchestrator/api/settings'], ['GET', '/webhooks/github'], ['POST', '/__webhook_health']]) {
    expect((await fetch(`${first.origin}${path}`, { method })).status).toBe(404)
  }
  const valid = await fetch(`${first.origin}/webhooks/github`, { method: 'POST', body: payload,
    headers: signed(store.get(KV.github.webhookSecret)!) })
  expect(valid.status).toBe(202)
  await vi.waitFor(() => expect(webhook.status().repoHooks[0]?.status).toBe('synced'), { timeout: 5000 })
  expect(webhook.status().callbackUrl).toBe(`https://tunnel-${first.pid}.trycloudflare.com/webhooks/github`)
  process.kill(first.pid, 'SIGTERM')
  await vi.waitFor(() => expect(webhook.status().callbackUrl).toBeNull())
  await vi.waitFor(() => expect(webhook.status().repoHooks[0]?.status).toBe('synced'), { timeout: 6000 })
  const second = readState()
  expect(second.pid).not.toBe(first.pid)
  const secondCallback = `https://tunnel-${second.pid}.trycloudflare.com/webhooks/github`
  expect(webhook.status().callbackUrl).toBe(secondCallback)
  expect(JSON.parse(gh.mock.lastCall![1]!)).toMatchObject({ config: { url: secondCallback } })
  webhook.update({ mode: 'off', url: '', repositories: [repo] })
  await webhook.stop()
  expect(webhook.status()).toMatchObject({ mode: 'off', status: 'off', callbackUrl: null })
  expect(() => process.kill(second.pid, 0)).toThrow()
  await expect(fetch(`${second.origin}/__webhook_health`)).rejects.toThrow()
}, 15_000)

it('reports covered() only once every watched repository is synced or has delivered a tracked event', async () => {
  const { webhook, gh, store } = setup()
  const base = await mount(webhook)
  const url = `${base}${GITHUB_WEBHOOK_PATH}`
  webhook.update({ mode: 'manual', url: manualUrl, repositories: [repo] })
  expect(webhook.ready()).toBe(true)
  expect(webhook.covered()).toBe(false)
  gh.mockRejectedValueOnce(new CliError('Not Found', 404))
  await webhook.syncRepos()
  expect(webhook.status().repoHooks[0]?.status).toBe('manual_required')
  expect(webhook.covered()).toBe(false)
  const secret = store.get(KV.github.webhookSecret)!
  // A non-JSON ping (e.g. GitHub default x-www-form-urlencoded) is rejected immediately with 400.
  const formPing = 'payload=%7B%7D'
  expect((await fetch(url, { method: 'POST', body: formPing, headers: signed(secret, formPing, 'cov-ping-form', 'ping') })).status).toBe(400)
  // A ping with only `push` warns about missing tracked events and does not mark the repo covered.
  const pushOnlyPing = JSON.stringify({ repository: { full_name: repo }, hook_id: 77, hook: { events: ['push'] } })
  expect((await fetch(url, { method: 'POST', body: pushOnlyPing, headers: signed(secret, pushOnlyPing, 'cov-ping-push', 'ping') })).status).toBe(200)
  expect(webhook.status().repoHooks[0]).toMatchObject({ status: 'error', hookId: 77, error: expect.stringContaining('missing events') })
  expect(webhook.covered()).toBe(false)
  // A bare ping without `hook.events` records delivery time without assuming event coverage.
  expect((await fetch(url, { method: 'POST', body: payload, headers: signed(secret, payload, 'cov-ping', 'ping') })).status).toBe(200)
  expect(webhook.status()).toMatchObject({ lastEvent: 'ping', deliveryCount: 2 })
  expect(webhook.covered()).toBe(false)
  // Existing manual hooks with the original seven-event selection still verify.
  const fullPing = JSON.stringify({ repository: { full_name: repo }, hook_id: 77,
    hook: { events: ['issues', 'issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'check_suite', 'check_run'] } })
  expect((await fetch(url, { method: 'POST', body: fullPing, headers: signed(secret, fullPing, 'cov-ping-full', 'ping') })).status).toBe(200)
  expect(webhook.status().repoHooks[0]).toMatchObject({ status: 'verified', hookId: 77 })
  expect(webhook.covered()).toBe(true)
  // Adding a second uncovered repository keeps the first repo `verified`, while dropping overall coverage until the new repo delivers or syncs.
  webhook.update({ mode: 'manual', url: manualUrl, repositories: [repo, 'acme/docs'] })
  expect(webhook.status().repoHooks[0]?.status).toBe('verified')
  expect(webhook.covered()).toBe(false)
  // Re-syncing without hook write permission does not downgrade an already-verified repo back to `manual_required`.
  gh.mockRejectedValueOnce(new CliError('Not Found', 404)).mockResolvedValueOnce([[]]).mockResolvedValueOnce({ id: 99 })
  await webhook.syncRepos()
  expect(webhook.status().repoHooks[0]?.status).toBe('verified')
  expect(webhook.status().repoHooks[1]?.status).toBe('synced')
  expect(webhook.covered()).toBe(true)
  // Rotating the secret clears delivery coverage for repos that cannot be auto-synced.
  gh.mockRejectedValueOnce(new CliError('Not Found', 404)).mockResolvedValueOnce([[]]).mockResolvedValueOnce({ id: 99 })
  await webhook.rotateSecret()
  expect(webhook.covered()).toBe(false)
  // Switching to a new endpoint clears prior delivery evidence until confirmed on the new URL.
  webhook.update({ mode: 'manual', url: 'https://hooks2.example.test', repositories: [repo] })
  expect(webhook.covered()).toBe(false)
})

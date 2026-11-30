import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testDeployment } from './fixtures/deployment.ts'
import type { ChannelRef, Thread, Ticket, Trigger } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { policyHistory } from '../src/app/settings-history.ts'
import { Store } from '../src/app/store.ts'
import { createTicketPreview, resolveAutoPreviewMode } from '../src/app/ticket-preview.ts'
import { executorTools, type ExecutorToolsHost } from '../src/app/tools/executor.ts'
import { KV } from '../src/kv.ts'

const at = '2026-11-28T00:00:00.000Z'
const tunnelHost = 'preview-example.trycloudflare.com'
const expiry = Date.parse(at) + 1_800_000
const url = `https://${tunnelHost}/__sb_auth?${new URLSearchParams({ token: 'a'.repeat(64), confirm: '1' })}`
const vm = {
  id: 'vm-preview', root: '/workspace', transport: { kind: 'truebot', box: 'box-preview' },
  repo: { path: '/repos/widgets.git' }, match: { tag: 'preview' },
  dsh: { port: 3082, tokenFile: '/run/token' },
}
const signal = new AbortController().signal
const github = (repository?: string): ChannelRef => ({
  source: 'github', thread: repository ? `github:${repository}#1` : 'github:1', address: { number: '1' },
})
const ticket = (overrides?: Partial<Ticket>): Ticket => ({
  id: 'ticket', title: 'Preview a web app', decisionId: 'decision',
  mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'followup', source: 'local' }, actor: { source: 'local', id: 'person' }, scope: 'Preview the app' },
  channels: [], assignments: [], inputs: [], undelivered: [], createdAt: at, updatedAt: at,
  origin: { triggerId: 'origin', triggerIds: ['origin'] },
  execution: { name: 'app', assignment: 'Preview the app', directory: '/workspace/app', environment: vm.id },
  ...overrides,
})

function setup(config: Parameters<typeof SettingsSchema.parse>[0] = { executor: { autoPreview: 'private', environments: [vm] } }) {
  const settings = SettingsSchema.parse(config)
  const deployment = testDeployment()
  const commands = new Commands(() => deployment, {}, signal)
  const gh = vi.spyOn(commands, 'run').mockResolvedValue('true\n')
  const adminTruebot = vi.fn().mockImplementation(async (_method, path: string, args?: { ttlSeconds?: number | null }) => path.startsWith('/v1/boxes/')
    ? { status: 201, body: { preview: { id: 'preview-id', tunnelHost, idleTimeoutMs: null } } }
    : { status: 201, body: { url, expiresAt: args?.ttlSeconds == null ? null : expiry } })
  const triggers = new Map<string, Trigger>()
  const threads = new Map<string, Pick<Thread, 'meta'>>()
  const directory = mkdtempSync(join(tmpdir(), 'orchestrator-ticket-preview-'))
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  onTestFinished(() => {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const preview = createTicketPreview({
    store: { settings: () => settings, triggers: triggers as never, threads: threads as never,
      atomic: store.atomic.bind(store), get: store.get.bind(store), set: store.set.bind(store) },
    commands, deployment: () => deployment, vmHost: () => ({ adminTruebot }),
  })
  return { preview, store, settings, deployment, gh, adminTruebot, triggers, threads }
}

afterEach(() => vi.restoreAllMocks())

it('defaults old and new settings to off and uses a supplied case-insensitive repository override', () => {
  expect(resolveAutoPreviewMode({ sources: {}, executor: {} })).toBe('off')
  expect(SettingsSchema.parse({}).executor.autoPreview).toBe('off')
  const settings = SettingsSchema.parse({ executor: { autoPreview: 'private' }, sources: { github: { config: { repositories: [
    { repository: 'acme/widgets', autoPreview: 'all' }, { repository: 'acme/docs', autoPreview: 'off' }, { repository: 'acme/site' },
  ] } } } })
  expect(resolveAutoPreviewMode(settings, 'ACME/Widgets')).toBe('all')
  expect(resolveAutoPreviewMode(settings, 'acme/docs')).toBe('off')
  expect(resolveAutoPreviewMode(settings, 'acme/site')).toBe('private')
})

it('records the global preview mode change from a legacy settings snapshot', () => {
  const before = SettingsSchema.parse({})
  const after = SettingsSchema.parse({ executor: { autoPreview: 'private' } })
  const registry = new SourceRegistry(() => after, new HealthBoard())
  const oldExecutor: Partial<typeof before.executor> = { ...before.executor }
  delete oldExecutor.autoPreview
  const record = { source: 'panel', block: 'executor', policyVersion: 'v1', policyChanged: false, notified: [], savedAt: at } as const
  const store = {
    get: () => 2,
    tickets: { get: () => undefined },
    settingsHistory: () => [
      { ...record, revision: 2, settings: after },
      { ...record, revision: 1, settings: { ...before, executor: oldExecutor } },
    ],
  } as unknown as Store
  expect(policyHistory(store, registry, 'v1').items[0]?.changes).toEqual([{ code: 'autoPreview', from: 'off', to: 'private' }])
})

it('creates a permanent confirmation link through orchestrator_preview_port and persists the preview ID once', async () => {
  const { preview, store, gh, adminTruebot } = setup()
  const current = ticket({ follows: [{ thread: 'github:acme/public#7', own: false }] })
  const host = { store: { tickets: { get: () => current } }, github: { deployment: testDeployment() }, previewPort: preview } as unknown as ExecutorToolsHost
  const tool = executorTools(host, current).find(item => item.name === 'orchestrator_preview_port')!
  const args = tool.schema.parse({ port: 5173, label: 'Site' })
  expect(await tool.execute(args, signal)).toEqual({ ok: true, allowed: true, policyMode: 'private', box: 'box-preview', port: 5173, label: 'Site',
    previewId: 'preview-id', url, tunnelHost, expiresAt: null, idleTimeoutMinutes: null })
  expect(gh).not.toHaveBeenCalled()
  expect(adminTruebot.mock.calls).toEqual([
    ['POST', '/v1/boxes/box-preview/previews', { port: 5173 }],
    ['POST', '/v1/previews/preview-id/links', { ttlSeconds: null, confirm: true, reusable: true }, undefined, signal],
  ])
  await tool.execute(args, signal)
  expect(store.get(KV.previews.ticket(current.id))).toEqual(['preview-id'])
})

it('checks every GitHub reply destination, including scoped own threads and legacy unscoped channels', async () => {
  const { preview, gh, adminTruebot } = setup()
  gh.mockImplementation(async (_cli, args) => args[1] === 'repos/acme/public' ? 'false\n' : 'true\n')
  const a = ticket({ channels: [github()], follows: [{ thread: 'github:ACME/Public#4', own: true }] })
  expect(await preview(a, { port: 5173 }, signal)).toMatchObject({ ok: false, allowed: false, reason: 'public_repo' })
  expect(gh).toHaveBeenCalledWith('/bin/false', ['api', 'repos/acme/widgets', '--jq', '.private'])
  expect(gh).toHaveBeenCalledWith('/bin/false', ['api', 'repos/acme/public', '--jq', '.private'])
  const b = ticket({ channels: [github()], execution: { ...a.execution!, repository: 'acme/private' } })
  const other = setup()
  other.gh.mockResolvedValue('false')
  expect(await other.preview(b, { port: 5173 }, signal)).toMatchObject({ reason: 'public_repo' })
  expect(other.gh).toHaveBeenCalledWith('/bin/false', ['api', 'repos/acme/widgets', '--jq', '.private'])
  expect(adminTruebot).not.toHaveBeenCalled()
  expect(other.adminTruebot).not.toHaveBeenCalled()
})

it.each(['trigger', 'thread'] as const)('checks the recorded %s repository even if an unscoped channel matches the thread', async metadata => {
  const { preview, gh, triggers, threads, adminTruebot } = setup()
  gh.mockImplementation(async (_cli, args) => args[1] === 'repos/acme/public' ? 'false' : 'true')
  const channel = github()
  triggers.set('origin', { id: 'origin', source: 'github', threads: [{ source: 'github', id: '1' }],
    actor: { source: 'github', id: 'person' }, human: true, at, text: 'Open the preview',
    meta: { repository: metadata === 'trigger' ? 'acme/public' : 'invalid' } })
  if (metadata === 'thread') threads.set(channel.thread, { meta: { repository: 'acme/public' } })
  expect(await preview(ticket({ channels: [channel] }), { port: 5173 }, signal)).toMatchObject({ reason: 'public_repo' })
  expect(adminTruebot).not.toHaveBeenCalled()
})

it.each(['private', 'all'] as const)('refuses unscoped GitHub reply targets with multiple watched repositories in %s mode', async autoPreview => {
  const { preview, deployment, adminTruebot } = setup({ executor: { autoPreview, environments: [vm] } })
  deployment.repositories.push('acme/console')
  expect(await preview(ticket({ channels: [github()] }), { port: 5173 }, signal))
    .toMatchObject({ policyMode: autoPreview, reason: 'repo_visibility_unknown' })
  expect(await preview(ticket({ follows: [{ thread: 'github:1', own: true }] }), { port: 5173 }, signal))
    .toMatchObject({ policyMode: autoPreview, reason: 'repo_visibility_unknown' })
  expect(adminTruebot).not.toHaveBeenCalled()
})

it('checks GitHub channel URLs outside the repositories the deployment watches', async () => {
  const { preview, deployment, gh, adminTruebot } = setup()
  deployment.repositories.push('acme/console')
  gh.mockImplementation(async (_cli, args) => args[1] === 'repos/acme/public' ? 'false' : 'true')
  const channel = github()
  channel.address.url = 'https://github.com/acme/public/pull/1'
  expect(await preview(ticket({ channels: [channel] }), { port: 5173 }, signal)).toMatchObject({ reason: 'public_repo' })
  expect(adminTruebot).not.toHaveBeenCalled()
})

it('checks the Stage 3 VM pull request repository even without a GitHub channel or follow', async () => {
  const { preview, gh, adminTruebot } = setup()
  gh.mockImplementation(async (_cli, args) => args[1] === 'repos/acme/public' ? 'false' : 'true')
  const current = ticket()
  current.execution = { ...current.execution!, repository: 'acme/widgets',
    pull: { repository: 'acme/public', number: 7, url: 'https://github.com/acme/public/pull/7', state: 'open', checkedAt: at } }
  expect(await preview(current, { port: 5173 }, signal)).toMatchObject({ reason: 'public_repo' })
  expect(adminTruebot).not.toHaveBeenCalled()
})

it('uses origin and follow-up trigger reply channels and rechecks privacy when the cache expires', async () => {
  const { preview, gh, adminTruebot, triggers } = setup()
  triggers.set('origin', { id: 'origin', source: 'github', threads: [{ source: 'github', id: 'ACME/Widgets#1' }],
    actor: { source: 'github', id: 'person' }, human: true, at, text: 'Start the app', meta: {} })
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(at))
  expect(await preview(ticket(), { port: 5173 }, signal)).toMatchObject({ ok: true })
  gh.mockResolvedValue('false')
  expect(await preview(ticket(), { port: 5173 }, signal)).toMatchObject({ ok: true })
  expect(gh).toHaveBeenCalledTimes(1)
  clock.mockReturnValue(Date.parse(at) + 5 * 60_000)
  expect(await preview(ticket(), { port: 5173 }, signal)).toMatchObject({ reason: 'public_repo' })
  expect(gh).toHaveBeenCalledTimes(2)
  triggers.delete('origin')
  triggers.set('follow-up', { id: 'follow-up', source: 'github', threads: [], channel: github('acme/widgets'),
    actor: { source: 'github', id: 'person' }, human: true, at, text: 'Show me the app', meta: {} })
  const withFollowUp = ticket({ inputs: [{ id: 'input', kind: 'trigger', triggerId: 'follow-up', at, human: true }] })
  expect(await preview(withFollowUp, { port: 5173 }, signal)).toMatchObject({ reason: 'public_repo' })
  expect(adminTruebot).toHaveBeenCalledTimes(4)
})

it('fails closed on missing repositories, missing CLI, CLI errors and non-boolean output', async () => {
  const { preview, deployment, gh, adminTruebot } = setup()
  const args = { port: 5173 }
  const known = ticket({ channels: [github()] })
  gh.mockResolvedValueOnce('"true"').mockRejectedValueOnce(new Error('API unavailable'))
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await preview(known, args, signal)).toMatchObject({ reason: 'repo_visibility_unknown' })
  }
  expect(await preview(ticket({ follows: [{ own: true, thread: 'github:unknown' }] }), args, signal)).toMatchObject({ reason: 'repo_visibility_unknown' })
  deployment.github.cli = ''
  expect(await preview(known, args, signal)).toMatchObject({ reason: 'repo_visibility_unknown' })
  expect(gh).toHaveBeenCalledTimes(2)
  expect(adminTruebot).not.toHaveBeenCalled()
})

it('uses the VM repository override in all mode and rejects unavailable VMs and reserved ports', async () => {
  const env = { ...vm, github: { repository: 'acme/widgets' }, transport: { kind: 'truebot', box: '' } }
  const { preview, gh, adminTruebot } = setup({ executor: { environments: [env] }, sources: { github: { config: { repositories: [
    { repository: 'acme/widgets', autoPreview: 'all' },
  ] } } } })
  const current = ticket({ channels: [github('acme/widgets')] })
  for (const port of [3082, 3083]) expect(await preview(current, { port }, signal)).toMatchObject({ reason: 'reserved_port' })
  expect(await preview({ ...current, execution: { ...current.execution!, environment: 'removed', repository: 'acme/widgets' } }, { port: 3000 }, signal))
    .toMatchObject({ reason: 'no_vm' })
  adminTruebot.mockResolvedValueOnce({ status: 201, body: { preview: { id: 'preview-id', tunnelHost, idleTimeoutMs: 900_000 } } })
  expect(await preview(current, { port: 3000, ttlMinutes: 11_000 }, signal))
    .toMatchObject({ ok: true, policyMode: 'all', box: vm.id, expiresAt: expiry, idleTimeoutMinutes: 15 })
  expect(await preview({ ...current, channels: [github('acme/public')] }, { port: 3000 }, signal))
    .toMatchObject({ policyMode: 'off', reason: 'disabled' })
  expect(await preview({ ...current, channels: [] }, { port: 3000 }, signal)).toMatchObject({ policyMode: 'off', reason: 'disabled' })
  expect(adminTruebot).toHaveBeenCalledTimes(2)
  expect(adminTruebot).toHaveBeenNthCalledWith(1, 'POST', `/v1/boxes/${vm.id}/previews`, { port: 3000 })
  expect(adminTruebot).toHaveBeenLastCalledWith('POST', '/v1/previews/preview-id/links', { ttlSeconds: 604_800, confirm: true, reusable: true }, undefined, signal)
  expect(gh).not.toHaveBeenCalled()
})

it('applies the stricter private mode to a cross-repository preview even when its execution repo allows public previews', async () => {
  const { preview, gh, adminTruebot } = setup({ executor: { autoPreview: 'all', environments: [vm] }, sources: { github: { config: { repositories: [
    { repository: 'acme/widgets', autoPreview: 'all' }, { repository: 'acme/public', autoPreview: 'private' },
  ] } } } })
  gh.mockImplementation(async (_cli, args) => args[1] === 'repos/acme/public' ? 'false' : 'true')
  const current = ticket({ channels: [github('acme/widgets'), github('acme/public')] })
  current.execution = { ...current.execution!, repository: 'acme/widgets' }
  expect(await preview(current, { port: 5173 }, signal)).toMatchObject({ policyMode: 'private', reason: 'public_repo' })
  expect(adminTruebot).not.toHaveBeenCalled()
})

it('returns a policy denial without creating a tunnel and refuses a legacy link without confirmation', async () => {
  const disabled = setup({ executor: { environments: [vm] } })
  expect(await disabled.preview(ticket(), { port: 5173 }, signal)).toMatchObject({ reason: 'disabled', policyMode: 'off' })
  expect(disabled.adminTruebot).not.toHaveBeenCalled()
  const enabled = setup()
  enabled.adminTruebot.mockResolvedValueOnce({ status: 201, body: { preview: { id: 'preview-id', tunnelHost } } })
    .mockResolvedValueOnce({ status: 201, body: { url: url.replace('&confirm=1', ''), expiresAt: expiry } })
  expect(await enabled.preview(ticket(), { port: 5173 }, signal)).toMatchObject({ reason: 'preview_failed' })
})

it('validates tool arguments and checks the current ticket for speculative work and Watchdog fences', async () => {
  const initial = ticket()
  let current = ticket({ speculative: { state: 'running', maxSteps: 20, maxMinutes: 10, startedAt: at } })
  const previewPort = vi.fn().mockResolvedValue({ ok: false, allowed: false, policyMode: 'off', reason: 'disabled' })
  const watchdogFenced = vi.fn().mockReturnValue(true)
  const host = { store: { tickets: { get: () => current } }, github: { deployment: testDeployment() }, previewPort, watchdogFenced } as unknown as ExecutorToolsHost
  const tool = executorTools(host, initial).find(item => item.name === 'orchestrator_preview_port')!
  for (const input of [{ port: 0 }, { port: 65_536 }, { port: 3000.5 }, { port: 3000, label: ' ' }, { port: 3000, ttl_minutes: 10_081 }, { port: 3000, box: 'other' }]) {
    expect(tool.schema.safeParse(input).success).toBe(false)
  }
  const args = tool.schema.parse({ port: 3000, label: ' Web ', ttl_minutes: 12 })
  await expect(tool.execute(args, signal)).rejects.toThrow('Speculative work is silent')
  expect(previewPort).not.toHaveBeenCalled()
  current = initial
  await expect(tool.execute(args, signal)).rejects.toThrow('Watchdog stopped this worker')
  expect(previewPort).not.toHaveBeenCalled()
  watchdogFenced.mockReturnValue(false)
  await tool.execute(args, signal)
  expect(previewPort).toHaveBeenCalledWith(current, { port: 3000, label: 'Web', ttlMinutes: 12 }, signal)
})

import { describe, expect, it, vi } from 'vitest'
import { RemoteEnvironments, selectEnvironment } from '../src/executor/environments.ts'
import type { Ticket } from '../src/core/index.ts'
import { EnvironmentSchema, SettingsSchema } from '../src/policy.ts'

const env = (id: string, tag: string, sources: string[] = []) => EnvironmentSchema.parse({ id, root: `/w/${id}`, transport: { kind: 'truebot', box: id },
  dsh: { port: 3100, tokenFile: '/tokens/vm' }, repo: { path: `/r/${id}.git` }, match: { tag, sources } })
const envs = [env('first', 'first-demo', ['local']), env('tb', 'tb-demo')]

it.each(['acp', 'manager-api'])('rejects the retired %s protocol field', protocol => {
  const current = envs[0]!
  expect(EnvironmentSchema.safeParse({ ...current, dsh: { ...current.dsh, protocol } }).success).toBe(false)
})

it('captures remote changed paths and keeps the existing dirty and diff measurements', async () => {
  const digest = 'd'.repeat(64)
  const stdout = `30\t5\tdrafts/预览.html\n0\t0\tdrafts/{before => after}.md\n-\t-\tdrafts/image.png\n\x1e?? notes.md\n\x1ehead\nticket-1\n${digest}\n`
  const exec = vi.fn(async () => ({ stdout, stderr: '', exitCode: 0, timedOut: false }))
  const settings = SettingsSchema.parse({ executor: { environments: envs } })
  const remote = new RemoteEnvironments({ stateDir: '/tmp', settings: () => settings, get: () => undefined,
    boxReviewer: async () => { throw new Error('unexpected review') },
    createTransport: () => ({ kind: 'test', maxWriteBytes: 0, exec, readFile: async () => null, writeFile: async () => ({ version: '' }) }) })
  const ticket = { execution: { environment: 'first', directory: '/work/ticket-1', base: 'abc1234' } } as Ticket
  expect(await remote.treeOf(ticket, new AbortController().signal)).toEqual({ digest, dirty: true, branch: 'ticket-1', size: {
    lines: 35, files: 4, base: 'abc1234', changed: [
      { path: 'drafts/预览.html', added: 30, removed: 5 }, { path: 'drafts/{before => after}.md', added: 0, removed: 0 },
      { path: 'drafts/image.png', added: 0, removed: 0 }, { path: 'notes.md', added: 0, removed: 0 },
    ],
  } })
  expect(exec).toHaveBeenCalledTimes(1)
})

describe('execution environments (S2 & multi-VM pool)', () => {
  it('chooses the one environment whose tag the request or its thread title carries, from one of its Sources', () => {
    expect(selectEnvironment(envs, { source: 'local', text: 'fix the title [env:first-demo]' })).toMatchObject({ id: 'first' })
    expect(selectEnvironment(envs, { source: 'local', text: 'fix the title' }, 'Title [env:tb-demo]')).toMatchObject({ id: 'tb' })
  })
  it('blocks a request with no tag, an unknown tag, a tag from another Source, or several tags', () => {
    for (const trigger of [{ source: 'local', text: 'no tag' }, { source: 'local', text: '[env:other]' },
      { source: 'github', text: '[env:first-demo]' }, { source: 'local', text: '[env:first-demo] [env:tb-demo]' }]) {
      expect(selectEnvironment(envs, trigger)).toHaveProperty('error')
    }
    expect(selectEnvironment([], { source: 'local', text: '[env:first-demo]' })).toHaveProperty('error')
  })
  it('never routes another ticket to a registered ephemeral VM', () => {
    const shared = env('shared', 'shared')
    const ephemeral = { ...env('eph-12345678', 'ephemeral'), github: { repository: 'acme/widgets' },
      ephemeral: { ticketId: 'owner', repository: 'acme/widgets', template: 'sa-repo:0', createdAt: '2026-01-01' } }
    expect(selectEnvironment([ephemeral, shared], { source: 'local', text: 'work' })).toMatchObject({ id: 'shared' })
    expect(selectEnvironment([ephemeral], { source: 'github', text: 'work', meta: { repository: 'acme/widgets' } })).toHaveProperty('error')
    expect(selectEnvironment([ephemeral], { source: 'local', text: '[env:ephemeral]' })).toHaveProperty('error')
    expect(selectEnvironment([ephemeral], { source: 'local', text: 'work' })).toHaveProperty('error')
  })
  it('chooses the VM or same-repository VM pool bound to the repository a request names, and blocks unknown or multi-repo ambiguity', () => {
    const vm = (id: string, path: string, name?: string, github?: string, maxWorkers = 2) => EnvironmentSchema.parse({ id, root: `/w/${id}`,
      transport: { kind: 'truebot', box: id }, dsh: { port: 3100, tokenFile: '/tokens/vm' }, repo: { path, ...name ? { name } : {} }, match: { tag: id, sources: ['local'] },
      maxWorkers, ...github ? { github: { repository: github } } : {} })
    const vms = [vm('vm1', '/r/demo.git'), vm('vm2', '/r/vm-test.git')]
    expect(selectEnvironment(vms, { source: 'local', text: 'add a footer [repo:demo]' })).toMatchObject({ id: 'vm1' })
    expect(selectEnvironment(vms, { source: 'local', text: 'readme' }, 'Readme [repo:VM-Test]')).toMatchObject({ id: 'vm2' })
    expect(selectEnvironment([vm('vm1', '/r/x.git', 'demo')], { source: 'local', text: '[repo:demo]' })).toMatchObject({ id: 'vm1' })
    expect(selectEnvironment(vms, { source: 'local', text: '[repo:other]' })).toHaveProperty('error')
    expect(selectEnvironment(vms, { source: 'local', text: 'no repository named' })).toHaveProperty('error')
    expect(selectEnvironment(vms, { source: 'local', text: '[repo:demo] [repo:vm-test]' })).toHaveProperty('error')
    // Two VMs bound to distinct org/demo repositories cannot be disambiguated by bare [repo:demo] alone.
    expect(selectEnvironment([vm('vm1', '/r/demo.git', undefined, 'org-a/demo'), vm('vm3', '/s/demo.git', undefined, 'org-b/demo')],
      { source: 'local', text: '[repo:demo]' })).toHaveProperty('error')
    // Multiple VMs bound to the same repository form a load-balanced pool instead of blocking.
    const pool = [...vms, vm('vm3', '/s/demo.git')]
    expect(selectEnvironment(pool, { source: 'local', text: '[repo:demo]' })).toMatchObject({ id: 'vm1', repository: 'demo', poolAssigned: true })
  })
  it('load-balances across a same-repository VM pool by free slots, round-robin tie-breaker, online reachability, and priority tiers', () => {
    const vm = (id: string, github: string, maxWorkers = 2) => EnvironmentSchema.parse({ id, root: `/w/${id}`,
      transport: { kind: 'truebot', box: id }, dsh: { port: 3100, tokenFile: '/tokens/vm' }, repo: { path: `/r/${github.split('/')[1]}.git` },
      match: { tag: id, sources: [] }, maxWorkers, github: { repository: github } })
    const pool = [vm('vm-a1', 'acme/alpha', 2), vm('vm-a2', 'acme/alpha', 4), vm('vm-b1', 'acme/beta', 2)]

    // Picks largest free slots (vm-a2 has 4 free vs vm-a1's 2 free)
    expect(selectEnvironment(pool, { source: 'feishu', text: 'fix bug', meta: { defaultRepository: 'acme/alpha' } }))
      .toMatchObject({ id: 'vm-a2', repository: 'acme/alpha', poolAssigned: true })

    // When loads equalize free slots (vm-a1: 0/2 -> 2 free; vm-a2: 2/4 -> 2 free), round-robin breaks ties
    const loads: Record<string, number> = { 'vm-a1': 0, 'vm-a2': 2 }
    let cursor = 0
    const nextIndex = (_key: string, count: number) => (cursor++) % count
    expect(selectEnvironment(pool, { source: 'github', text: 'fix', meta: { repository: 'acme/alpha' } }, undefined,
      { load: id => loads[id] ?? 0, nextIndex })).toMatchObject({ id: 'vm-a1' })
    expect(selectEnvironment(pool, { source: 'github', text: 'fix', meta: { repository: 'acme/alpha' } }, undefined,
      { load: id => loads[id] ?? 0, nextIndex })).toMatchObject({ id: 'vm-a2' })

    // Skips offline VM when an online sibling exists, and falls back if all are offline
    expect(selectEnvironment(pool, { source: 'local', text: 'work' }, undefined,
      { repository: 'acme/alpha', online: id => id !== 'vm-a2' })).toMatchObject({ id: 'vm-a1' })
    expect(selectEnvironment(pool, { source: 'local', text: 'work' }, undefined,
      { repository: 'acme/alpha', online: () => false })).toMatchObject({ id: 'vm-a2' })

    // Priority hierarchy: [env:...] > meta.environment > [repo:...] > options.repository > meta.repository > meta.defaultRepository
    expect(selectEnvironment(pool, { source: 'local', text: '[env:vm-a1] [repo:alpha]', meta: { defaultRepository: 'acme/beta' } },
      undefined, { repository: 'acme/beta' })).toMatchObject({ id: 'vm-a1' })
    expect(selectEnvironment(pool, { source: 'local', text: 'deploy', meta: { environment: 'vm-b1', defaultRepository: 'acme/alpha' } }))
      .toMatchObject({ id: 'vm-b1' })
    expect(selectEnvironment(pool, { source: 'feishu', text: 'check', meta: { defaultRepository: 'acme/alpha' } },
      undefined, { repository: 'acme/beta' })).toMatchObject({ id: 'vm-b1' })

    // Untagged fallback works automatically when all Truebot VMs belong to a single repository pool
    const singleRepoPool = [vm('vm-a1', 'acme/alpha', 2), vm('vm-a2', 'acme/alpha', 2)]
    expect(selectEnvironment(singleRepoPool, { source: 'feishu', text: 'untagged request' }, undefined,
      { load: id => (id === 'vm-a1' ? 1 : 0) })).toMatchObject({ id: 'vm-a2', repository: 'acme/alpha', poolAssigned: true })
  })
})

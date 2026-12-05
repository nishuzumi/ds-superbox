/** VM permissions, provisioning, and deletion from the hub. */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { VmError, VmHostSchema, createVmHost } from '../src/app/vm-host.ts'

const servers: Server[] = []
afterEach(() => { for (const server of servers.splice(0)) server.close() })

async function setup(options: {
  keyStatus?: number
  keyError?: string
  adminStatus?: number
  blocked?: string
  protect?: string[]
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vm-del-')), root = join(dir, 'box'), secrets = join(dir, 'secrets')
  const id = 'mt', tokenName = 'mt-daemon-token'
  mkdirSync(join(root, id, 'home', '.dsh', 'skills', 'repo-tour'), { recursive: true })
  writeFileSync(join(root, id, 'home', 'f'), 'x')
  writeFileSync(join(root, id, 'home', '.dsh', 'skills', 'repo-tour', 'SKILL.md'), '# skill\n')
  mkdirSync(join(dir, 'demo.git'), { recursive: true })
  mkdirSync(join(dir, 'release', 'daemon'), { recursive: true })
  writeFileSync(join(dir, 'release', 'daemon', 'daemon.mjs'), '')
  mkdirSync(join(dir, 'dsh-0.2.1-rc.5', 'node_modules'), { recursive: true })
  mkdirSync(secrets); writeFileSync(join(secrets, tokenName), 't'); writeFileSync(join(dir, 'admin'), 'admin')
  const adminSeen: string[] = []
  const modelPolicy = { routes: { 'model-p': { upstream: 'http://127.0.0.1:9', header: 'authorization', prefix: 'Bearer ', secret: 'model-p' } },
    groups: { models: { rules: ['model-p'] } } }
  const admin = createServer((req, res) => {
    adminSeen.push(`${req.method} ${req.url}`)
    if (req.method === 'GET' && (req.url === '/v1/policy' || req.url === '/v1/secrets')) {
      res.end(JSON.stringify(req.url === '/v1/policy' ? modelPolicy : [{ name: 'model-p' }]))
      return
    }
    res.writeHead(options.adminStatus ?? 200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise<void>(ok => admin.listen(0, '127.0.0.1', ok)); servers.push(admin)
  const keySeen: string[] = []
  const protect = options.protect ?? []
  let envs = [{
    id,
    transport: { kind: 'truebot', box: id },
    dsh: { port: 1, tokenFile: join(secrets, tokenName) },
    repo: { path: '/r.git', branch: 'main' },
    match: { sources: [], tag: id },
    root: '/w',
    prepare: '',
  }]
  const forgotten: string[] = []
  const config = {
    truebot: { url: `http://127.0.0.1:${(admin.address() as AddressInfo).port}`, tokenFile: join(dir, 'admin') },
    runtimeRoot: dir, secrets, superagent: join(dir, 'release'), catalog: dir, repos: dir,
    gateway: 'http://127.0.0.1:1', image: 'sa-repo:0', memoryMB: 1536,
  }
  const host = createVmHost({
    config: () => config,
    environments: () => envs,
    saveEnvironments: async (update: (list: any[]) => any[]) => { envs = update([...envs]) as never },
    truebot: () => ({
      isProtected: (name: string) => protect.includes(name),
      request: async (method: string, path: string) => {
        if (method !== 'GET') {
          const m = /^\/v1\/boxes\/([^/?]+)/.exec(path)
          if (m && protect.includes(m[1]!)) return { status: 403, body: { error: `${m[1]} is protected here` } }
        }
        keySeen.push(`${method} ${path}`)
        if (method === 'GET' && path === '/v1/policy') return { status: 200, body: { routes: { 'model-p': {} } } }
        return { status: method === 'GET' ? 200 : options.keyStatus ?? 200, body: options.keyError ? { error: options.keyError } : {} }
      },
    }),
    providers: () => ({ providers: { p: { baseURL: 'http://127.0.0.1:9/v1', models: [{ id: 'm' }] } }, default: { provider: 'p', model: 'm' } }),
    status: async () => ({ memory: null, rssBytes: 0, running: { dsh: '0.2.1-rc.5', superagent: '0.0.9' } }),
    blockers: () => options.blocked,
    forget: (name: string) => forgotten.push(name),
    log: () => {},
  } as never)
  return { host, dir, root, secrets, keySeen, adminSeen, forgotten, envs: () => envs }
}

it('uploads the release and reloads the ACP child using only admin file and exec operations', async () => {
  const t = await setup()
  const release = join(t.dir, 'release')
  mkdirSync(join(release, 'lib'), { recursive: true })
  writeFileSync(join(release, 'package.json'), JSON.stringify({ name: 'dsh-superagent', version: '0.1.0' }))
  await expect(t.host.update('mt', '0.2.1-rc.5')).resolves.toMatchObject({ id: 'mt', before: '0.2.1-rc.5', after: '0.2.1-rc.5' })
  expect(t.adminSeen).toEqual(['PUT /v1/boxes/mt/files?path=%2Ftmp%2Fsa-bundle.tgz', 'POST /v1/boxes/mt/exec', 'POST /v1/boxes/mt/exec'])
  expect(t.keySeen).toEqual([])
})

it('refuses while the VM has tickets open or not cleaned up, and touches nothing', async () => {
  const t = await setup({ blocked: 'mt 上有 1 张单待验收：先验收、停止或「删除并清理」这些单，再删除 VM' })
  await expect(t.host.remove('mt')).rejects.toThrow(/1 张单待验收/)
  expect(t.keySeen).toEqual([]); expect(t.adminSeen).toEqual([])
  expect(t.envs()).toHaveLength(1); expect(existsSync(join(t.root, 'mt', 'home', 'f'))).toBe(true)
})

it('deletes a minimal VM with the restricted key, then drops registration, stops its stream and removes its token', async () => {
  const t = await setup()
  const done = await t.host.remove('mt')
  expect(t.keySeen).toEqual(['DELETE /v1/boxes/mt']); expect(t.adminSeen).toEqual([])
  expect(t.envs()).toHaveLength(0); expect(t.forgotten).toEqual(['mt'])
  expect(existsSync(join(t.secrets, 'mt-daemon-token'))).toBe(false)
  expect(done).toEqual({ id: 'mt', deleted: true, box: 200 })
})

it('never falls back to the admin token when the restricted key gets 403 on delete or create', async () => {
  const t = await setup({ keyStatus: 403, keyError: 'box mt is not owned by this key' })
  await expect(t.host.remove('mt')).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/did not delete box mt \(403: box mt is not owned/) })
  expect(t.keySeen).toEqual(['DELETE /v1/boxes/mt'])
  expect(t.adminSeen).toEqual([])
  expect(t.envs()).toHaveLength(1); expect(t.forgotten).toEqual([])
  expect(existsSync(join(t.secrets, 'mt-daemon-token'))).toBe(true); expect(existsSync(join(t.root, 'mt', 'home', 'f'))).toBe(true)

  const t2 = await setup({ keyStatus: 403, keyError: 'mount source outside allowed roots' })
  await expect(t2.host.create({ name: 'mnew', repo: 'demo' })).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/403.*allowed roots/) })
  expect(t2.adminSeen).toEqual(['GET /v1/policy', 'GET /v1/secrets', 'PUT /v1/llm-gateway/upstreams/model-p'])
  expect(existsSync(join(t2.root, 'mnew'))).toBe(false)
})

it('refuses remove, update and deleteSkill for a protected registered VM before making requests', async () => {
  const t = await setup({ protect: ['mt'] })
  for (const fn of [
    () => t.host.remove('mt'),
    () => t.host.update('mt', '0.2.1-rc.5'),
    () => t.host.deleteSkill('mt', 'repo-tour'),
  ]) {
    let caught: unknown
    try { await fn() } catch (e) { caught = e }
    expect(caught).toBeInstanceOf(VmError)
    expect((caught as VmError).status).toBe(403)
    expect((caught as VmError).message).toMatch(/mt is protected here/)
  }
  expect(t.keySeen).toEqual([])
  expect(t.adminSeen).toEqual([])
  expect(t.envs()).toHaveLength(1)
  expect(existsSync(join(t.root, 'mt', 'home', '.dsh', 'skills', 'repo-tour', 'SKILL.md'))).toBe(true)
})

it('protects registered and unregistered box names during provisioning and deletion', async () => {
  const t = await setup({ protect: ['mt', 'mini-demo', 'vm2'] })
  for (const fn of [
    () => t.host.remove('mt'),
    () => t.host.remove('mini-demo'),
    () => t.host.remove('vm2'),
    () => t.host.create({ name: 'mini-demo', repo: 'demo' }),
    () => t.host.create({ name: 'vm2', repo: 'demo' }),
  ]) {
    let caught: unknown
    try { await fn() } catch (e) { caught = e }
    expect(caught).toBeInstanceOf(VmError)
    expect((caught as VmError).status).toBe(403)
    expect((caught as VmError).message).toMatch(/protected/)
  }
  expect(t.keySeen).toEqual([])
  expect(t.adminSeen).toEqual([])
  expect(t.envs()).toHaveLength(1)
})

it('changes nothing when truebot fails to delete the box', async () => {
  const t = await setup({ keyStatus: 500 })
  await expect(t.host.remove('mt')).rejects.toThrow(/did not delete box mt \(500/)
  expect(t.adminSeen).toEqual([])
  expect(t.envs()).toHaveLength(1); expect(t.forgotten).toEqual([])
  expect(existsSync(join(t.secrets, 'mt-daemon-token'))).toBe(true); expect(existsSync(join(t.root, 'mt', 'home', 'f'))).toBe(true)
})

it('skips remote port and status probes immediately when a box is exited, serves SWR cache with live load, and invalidates on mutation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vm-fast-')), secrets = join(dir, 'secrets')
  mkdirSync(secrets, { recursive: true })
  const tokenFile = join(dir, 'admin')
  writeFileSync(tokenFile, 'admin')
  const fileReads: string[] = []
  let skillListing: unknown = [{ name: 'smyw', type: 'directory' }, { name: 'README.md', type: 'file' }]
  const admin = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    fileReads.push(url.pathname)
    const file = url.searchParams.get('path')
    res.end(JSON.stringify(file === '/home/ubuntu/.superagent/bundle/package.json' ? { version: '0.1.0' }
      : file === '/usr/lib/node_modules/@deepseek-ai/dsh/package.json' ? { version: '0.2.1-rc.5' } : skillListing))
  })
  const listening = Promise.withResolvers<void>()
  admin.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  servers.push(admin)

  let statusProbes = 0
  let boxCalls = 0
  let liveRunning = 1

  const envs = [
    {
      id: 'vm-stopped',
      maxWorkers: 2,
      transport: { kind: 'truebot', box: 'vm-stopped' },
      dsh: { port: 3199, tokenFile: join(secrets, 'stopped-token') },
      repo: { path: '/repos/alpha.git', branch: 'main' },
      github: { repository: 'acme/alpha' },
      match: { sources: [], tag: 'vm-stopped' },
      root: '/w',
      prepare: '',
    },
    {
      id: 'vm-live',
      maxWorkers: 3,
      transport: { kind: 'truebot', box: 'vm-live' },
      dsh: { port: 3198, tokenFile: join(secrets, 'live-token') },
      repo: { path: '/repos/beta.git', branch: 'main' },
      github: { repository: 'acme/beta' },
      match: { sources: [], tag: 'vm-live' },
      root: '/w',
      prepare: '',
    },
  ]

  const host = createVmHost({
    config: () => ({
      truebot: { url: `http://127.0.0.1:${(admin.address() as AddressInfo).port}`, tokenFile },
      runtimeRoot: dir, secrets, superagent: dir, catalog: dir, repos: dir,
      gateway: 'http://127.0.0.1:1', image: 'sa-repo:0', memoryMB: 1536,
    }),
    environments: () => envs as never,
    saveEnvironments: async () => {},
    truebot: () => ({
      request: async (_method: string, path: string) => {
        boxCalls++
        if (path === '/v1/boxes/vm-stopped') return { status: 200, body: { state: 'exited' } }
        if (path === '/v1/boxes/vm-live') return { status: 200, body: { state: 'running' } }
        return { status: 200, body: {} }
      },
    }),
    status: async (env: { id: string }) => {
      statusProbes++
      if (env.id === 'vm-stopped') {
        await new Promise(resolve => setTimeout(resolve, 5000))
        throw new Error('should never status-probe stopped VM')
      }
      return { memory: { usedBytes: 256 * 1048576, totalBytes: 1536 * 1048576 }, rssBytes: 128 * 1048576, running: { dsh: '0.2.1-rc.5', superagent: '0.0.9' } }
    },
    down: () => undefined,
    load: () => [{ id: 'vm-stopped', running: 0, maxWorkers: 2 }, { id: 'vm-live', running: liveRunning, maxWorkers: 3 }],
    blockers: () => undefined,
    follow: () => {},
    providers: () => ({ providers: {} }),
    log: () => {},
  })

  const first = await host.list()
  expect(statusProbes).toBe(1)
  expect(boxCalls).toBe(2)
  expect(fileReads).toEqual(Array(3).fill('/v1/boxes/vm-live/files'))

  const stopped = first.find(v => v.id === 'vm-stopped')!
  expect(stopped).toMatchObject({
    id: 'vm-stopped',
    state: 'exited',
    reachable: false,
    skills: [],
  })
  expect(stopped.error).toBeUndefined()

  const live = first.find(v => v.id === 'vm-live')!
  expect(live).toMatchObject({ id: 'vm-live', state: 'running', reachable: true, running: 1, skills: ['smyw'],
    runs: { dsh: '0.2.1-rc.5', superagent: '0.0.9' }, disk: { dsh: '0.2.1-rc.5', superagent: '0.1.0' }, restartNeeded: true })

  // Second call within SWR window returns in 0ms without re-probing, while merging live running worker counts!
  liveRunning = 2
  const second = await host.list()
  expect(boxCalls).toBe(2)
  expect(statusProbes).toBe(1)
  expect(fileReads).toHaveLength(3)
  expect(second.find(v => v.id === 'vm-live')!.running).toBe(2)

  skillListing = { entries: [{ name: 'repo-tour', type: 'dir' }] }
  host.invalidateList()
  expect((await host.list()).find(v => v.id === 'vm-live')?.skills).toEqual(['repo-tour'])
  expect(boxCalls).toBe(4)
})

it('provisions ACP VMs with scoped create access, admin file access and configurable autostart', async () => {
  const adminExecCalls: Array<{ url: string; auth: string; body: any }> = []
  const adminRepoCalls: Array<{ url: string; auth: string; body: any }> = []
  const scopedDeletes: string[] = []
  let refuseRepo = false
  const dir = mkdtempSync(join(tmpdir(), 'vm-autostart-')), root = join(dir, 'box'), secrets = join(dir, 'secrets')
  mkdirSync(root, { recursive: true })
  mkdirSync(secrets, { recursive: true })
  writeFileSync(join(dir, 'admin'), 'admin-operator-secret\n')
  mkdirSync(join(dir, 'demo.git'), { recursive: true })
  mkdirSync(join(dir, 'daemon'), { recursive: true })
  writeFileSync(join(dir, 'daemon', 'daemon.mjs'), '')
  mkdirSync(join(dir, 'dsh-0.2.1-rc.5', 'node_modules'), { recursive: true })

  const adminSrv = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    if (req.method === 'GET' && req.url === '/v1/policy') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ routes: { 'model-p': { upstream: 'http://127.0.0.1:9', header: 'authorization', prefix: 'Bearer ', secret: 'model-p' } }, groups: { models: { rules: ['model-p'] } } }))
      return
    }
    if (req.method === 'GET' && req.url === '/v1/secrets') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify([{ name: 'model-p' }]))
      return
    }
    if (req.method === 'PUT' && req.url?.startsWith('/v1/llm-gateway/upstreams/')) {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.method === 'PUT' && req.url?.endsWith('/repo')) {
      adminRepoCalls.push({
        url: `${req.method} ${req.url}`,
        auth: String(req.headers.authorization ?? ''),
        body: raw ? JSON.parse(raw) : undefined,
      })
      if (refuseRepo) {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'protected box' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    adminExecCalls.push({
      url: `${req.method} ${req.url}`,
      auth: String(req.headers.authorization ?? ''),
      body: raw ? JSON.parse(raw) : undefined,
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ stdout: JSON.stringify({ host: 3188 }), exitCode: 0 }))
  })
  await new Promise<void>(ok => adminSrv.listen(0, '127.0.0.1', ok))
  servers.push(adminSrv)

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const createdSpecs: Array<{ name: string; repo?: string; autostart?: boolean; allow?: string[]; env?: Record<string, string> }> = []
    let templateReads = 0
    let envs: any[] = []

    const host = createVmHost({
      config: () => ({
        truebot: { url: `http://127.0.0.1:${(adminSrv.address() as AddressInfo).port}`, tokenFile: join(dir, 'admin') },
        root, runtimeRoot: dir, secrets, superagent: dir, catalog: dir, repos: dir,
        gateway: 'http://172.30.0.1:3427', image: 'sa-repo:0', memoryMB: 1536,
      }),
      environments: () => envs as never,
      saveEnvironments: async update => { envs = update([...envs]) },
      truebot: () => ({
        request: async (method: string, path: string, body?: unknown) => {
          if (method === 'POST' && path.endsWith('/exec')) {
            return { status: 403, body: { error: 'a boxes key cannot use exec' } }
          }
          if (method === 'GET' && path === '/v1/policy') {
            return { status: 200, body: { routes: { 'model-p': {} } } }
          }
          if (method === 'GET' && path === '/v1/templates') {
            templateReads++
            return { status: 200, body: { templates: [
              { image: 'sa-tpl-node24-chrome-headless:v1' },
              { image: 'sa-tpl-with-registry:v1', allow: ['pkg-npm'] },
            ] } }
          }
          if (method === 'POST' && path === '/v1/boxes') {
            const spec = body as (typeof createdSpecs)[number]
            if (spec.repo) return { status: 403, body: { error: 'repo binding is not allowed for this box' } }
            createdSpecs.push(spec)
            return { status: 201, body: { name: spec.name, ip: '172.30.0.10', state: 'running', autostart: spec.autostart } }
          }
          if (method === 'DELETE' && path.startsWith('/v1/boxes/')) {
            scopedDeletes.push(path)
            return { status: 200, body: { deleted: path.slice('/v1/boxes/'.length) } }
          }
          if (method === 'GET' && path.startsWith('/v1/boxes/')) {
            return { status: 200, body: { ip: '172.30.0.10', state: 'running', autostart: true } }
          }
          if (method === 'GET' && path === '/v1/ports') {
            return { status: 200, body: { claims: createdSpecs.map(s => ({ box: s.name, ports: [{ container: 3082, host: 3189 }] })) } }
          }
          return { status: 200, body: {} }
        },
      }),
      status: async () => ({ memory: { usedBytes: 128 * 1048576, totalBytes: 1536 * 1048576 }, rssBytes: 64 * 1048576 }),
      down: () => undefined,
      load: () => [],
      blockers: () => undefined,
      follow: () => {},
      providers: () => ({ providers: { p: { baseURL: 'http://127.0.0.1:9/v1', models: [{ id: 'm' }] } }, default: { provider: 'p', model: 'm' } }),
      log: () => {},
    })

    const pump = async <T>(work: Promise<T>): Promise<T> => {
      let done = false
      const tracked = work.finally(() => { done = true })
      while (!done) {
        await new Promise(resolve => setImmediate(resolve))
        await vi.advanceTimersByTimeAsync(2500)
      }
      return tracked
    }

    await pump(host.create({ name: 'vdefault', repo: 'demo', image: 'sa-tpl-node24-chrome-headless:v1' }))
    await pump(host.create({ name: 'voff', repo: 'demo', image: 'sa-tpl-with-registry:v1', autostart: false, allow: [] }))
    await pump(host.create({ name: 'vmin', repo: 'demo', github: ' Acme/demo ' }))

    expect(templateReads).toBe(1)
    expect(createdSpecs.find(spec => spec.name === 'voff')?.allow).toEqual(['models', 'control'])
    expect(createdSpecs.find(spec => spec.name === 'vmin')).not.toHaveProperty('repo')
    expect(createdSpecs.find(spec => spec.name === 'voff')).not.toHaveProperty('repo')
    expect(adminRepoCalls).toEqual([
      { url: 'PUT /v1/boxes/vmin/repo', auth: 'Bearer admin-operator-secret', body: { repo: 'Acme/demo' } },
    ])
    expect(createdSpecs.find(spec => spec.name === 'vmin')?.env).toMatchObject({
      DSH_PERMISSION_MODE: 'danger-full-access', NODE_PATH: '/usr/lib/node_modules', LLM_KEY: 'gateway-injected',
      HTTP_PROXY: 'http://172.30.0.1:7890', HTTPS_PROXY: 'http://172.30.0.1:7890', NO_PROXY: '127.0.0.1,localhost,172.30.0.1',
    })

    expect(createdSpecs.map(s => ({ name: s.name, autostart: s.autostart, mounts: (s as any).mounts }))).toEqual([
      { name: 'vdefault', autostart: true, mounts: [] },
      { name: 'voff', autostart: false, mounts: [] },
      { name: 'vmin', autostart: true, mounts: [] },
    ])
    const boot = (createdSpecs[0] as { cmd?: string[] } | undefined)?.cmd ?? []
    expect(boot.slice(0, 2)).toEqual(['/usr/bin/node', '-e'])
    expect(boot[2]).toContain('/home/ubuntu/.superagent/bundle/daemon/daemon.mjs')
    expect(boot[2]).toContain('/home/ubuntu/.dsh/profiles/acp/.ready')
    expect(adminExecCalls.every(c => c.auth === 'Bearer admin-operator-secret')).toBe(true)
    expect(adminExecCalls.map(c => c.url)).toEqual([
      'POST /v1/boxes/vdefault/exec',
      'POST /v1/boxes/voff/exec',
      'POST /v1/boxes/vmin/exec',
    ])
    for (const call of adminExecCalls) expect(String(call.body?.cmd?.[2] ?? '')).toContain('touch /home/ubuntu/.dsh/profiles/acp/.ready')
    const script = String(adminExecCalls.find(c => c.url === 'POST /v1/boxes/vmin/exec')?.body?.cmd?.[2])
    const patch = script.match(/'([A-Za-z0-9+/=]+)' \| base64 -d > \/home\/ubuntu\/\.dsh\/profiles\/acp\/cordis\.patch\.yml\n/)?.[1]
    expect(patch).toBeDefined()
    expect(JSON.parse(Buffer.from(patch!, 'base64').toString('utf8').split('\n').slice(1).join('\n'))).toEqual(expect.arrayContaining([
      { id: 'sandbox-policy', config: { mode: 'danger-full-access' } },
      { id: 'approval', config: { policy: 'never' } },
      { id: 'web-search-deepseek', disabled: true }, { id: 'web-deepseek-api', disabled: true },
      { id: 'web', config: { searchProvider: 'model-route', fetchProvider: 'http' } },
      { insert: [
        { id: 'dsh-superagent-vm-env', name: 'dsh-superagent/vm-env' },
        { id: 'dsh-superagent-web-search', name: 'dsh-superagent/web-search' },
      ] },
    ]))

    refuseRepo = true
    await expect(host.create({ name: 'vrepofail', repo: 'demo', github: 'Acme/demo' })).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/truebot repo bind answered 403/),
    })
    expect(scopedDeletes).toEqual(['/v1/boxes/vrepofail'])
    expect(existsSync(join(secrets, 'vrepofail-daemon-token'))).toBe(false)
    expect(envs.some(e => e.id === 'vrepofail')).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})

it('defaults the ACP image and memory and rejects retired VM host fields', () => {
  const config = {
    truebot: { url: 'http://127.0.0.1:3428', tokenFile: '/tmp/token' },
    runtimeRoot: '/tmp/runtime',
    secrets: '/tmp/secrets',
    superagent: '/tmp/superagent',
    catalog: '/tmp/catalog',
    repos: '/tmp/repos',
  }
  const parsed = VmHostSchema.parse(config)
  expect(parsed.memoryMB).toBe(4096)
  expect(parsed.image).toBe('sa-repo:0')
  expect(VmHostSchema.safeParse({ ...config, minimalImage: 'sa-daemon:0' }).success).toBe(false)
  expect(VmHostSchema.safeParse({ ...config, root: '/tmp/root' }).success).toBe(false)
})

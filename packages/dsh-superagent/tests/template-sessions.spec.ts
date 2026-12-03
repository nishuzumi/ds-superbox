/**
 * Tests for Worker VM custom template `image`, automatic GitHub bare-repository initialization with zero credential residue,
 * idle Worker VM rebinding (`bind`), and `TemplateSessions` builder orchestration (`create`, `exec_in_builder`, `commit`, `remove`).
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import {
  BUILDER_PRESET,
  TEMPLATE_NAME_RE,
  TemplateSessions,
  isPureInspectionCommand,
  sanitizeTemplateName,
  suggestTemplateNameFromRepo,
  synthesizeDockerfile,
} from '../src/app/template-sessions.ts'
import { createVmHost } from '../src/app/vm-host.ts'
import { UserError } from '../src/core/errors.ts'
import { KV } from '../src/kv.ts'
import type { Environment } from '../src/policy.ts'

const dirs: string[] = []
const servers: Server[] = []

afterEach(() => {
  for (const s of servers.splice(0)) s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

it('auto-initializes bare repo from GitHub with clean remote.origin.url, creates Worker VM with custom template image, and rebinds idle VM', async () => {
  const dir = tempDir('vm-bind-tpl-')
  const root = join(dir, 'box')
  const repos = join(dir, 'repos')
  const secrets = join(dir, 'secrets')
  mkdirSync(root, { recursive: true })
  mkdirSync(repos, { recursive: true })
  mkdirSync(secrets, { recursive: true })
  mkdirSync(join(dir, 'dsh-0.2.1-rc.5', 'node_modules'), { recursive: true })
  mkdirSync(join(dir, 'daemon'), { recursive: true })
  writeFileSync(join(dir, 'daemon', 'daemon.mjs'), '')
  writeFileSync(join(dir, 'admin-token'), 'admin-secret\n')

  // Create a fake gh wrapper that clones an upstream git repo and intentionally injects a dirty extraheader to test scrubbing!
  const upstreamBare = join(dir, 'upstream-smyw.git')
  execFileSync('git', ['init', '--bare', upstreamBare])
  const emptyTree = execFileSync('git', ['--git-dir', upstreamBare, 'hash-object', '-t', 'tree', '/dev/null'], { encoding: 'utf8' }).trim()
  const initCommit = execFileSync('git', ['--git-dir', upstreamBare, 'commit-tree', emptyTree, '-m', 'initial'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
  execFileSync('git', ['--git-dir', upstreamBare, 'update-ref', 'refs/heads/main', initCommit])
  execFileSync('git', ['--git-dir', upstreamBare, 'symbolic-ref', 'HEAD', 'refs/heads/main'])

  const fakeGh = join(dir, 'fake-gh')
  writeFileSync(
    fakeGh,
    `#!/bin/sh
set -e
if [ "$1" = "repo" ] && [ "$2" = "clone" ]; then
  git clone --bare "${upstreamBare}" "$4" >/dev/null 2>&1
  git --git-dir "$4" config remote.origin.url "https://x-access-token:${['ghp', 'SuperSecretLeakToken12345'].join('_')}@github.com/$3.git"
  git --git-dir "$4" config http.https://github.com/.extraheader "AUTHORIZATION: basic leaked"
  exit 0
fi
exit 1
`,
    { mode: 0o755 },
  )
  chmodSync(fakeGh, 0o755)

  const boxCalls: { method: string; url: string; body: any }[] = []
  let boxAllow: Record<string, string[]> = {}
  let refuseAllow = false
  const ephemeralBoxes = new Set<string>()
  const returned: string[] = []
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? JSON.parse(raw) : undefined
    boxCalls.push({ method: req.method ?? 'GET', url: req.url ?? '/', body })
    res.setHeader('content-type', 'application/json')
    if (req.method === 'GET' && req.url === '/v1/templates') {
      res.end(JSON.stringify({ templates: [
        { image: 'sa-tpl-rust-foundry:v1', allow: ['pkg-npm', 'pkg-python'] },
        { image: 'sa-tpl-rust:v1', allow: ['pkg-rust'] },
        { image: 'sa-tpl-legacy:v1', allow: ['pkg-build'] },
        { image: 'sa-tpl-ephemeral:v1', allow: ['pkg-build', 'custom-gh-group', 'pkg-npm'] },
      ] }))
      return
    }
    if (req.method === 'GET' && req.url === '/v1/policy') {
      res.writeHead(200)
      res.end(JSON.stringify({
        routes: { 'model-magpie': { upstream: 'http://192.0.2.177:3425', header: 'authorization', prefix: 'Bearer ', secret: 'model-magpie' } },
        domains: { 'custom-gh': { hosts: ['github.com'], ports: [443] }, npm: { hosts: ['registry.npmjs.org'], ports: [443] } },
        groups: { models: { rules: ['model-magpie'] }, 'pkg-npm': { rules: ['npm'] }, 'custom-gh-group': { rules: ['custom-gh', 'npm'] } },
      }))
      return
    }
    if (req.method === 'GET' && req.url === '/v1/secrets') {
      res.end(JSON.stringify([{ name: 'model-magpie' }]))
      return
    }
    if (req.method === 'POST' && req.url === '/v1/boxes') {
      boxAllow[body.name] = body.allow ?? []
      if (body.ephemeral) ephemeralBoxes.add(body.name)
      res.writeHead(201)
      res.end(JSON.stringify({ name: body.name, state: 'running', ip: '172.30.0.12', allow: body.allow }))
      return
    }
    if (req.method === 'GET' && req.url === '/v1/boxes') {
      res.end(JSON.stringify([
        { name: 'eph-11111111', ephemeral: true, createdAt: '2026-01-01T00:00:00Z' },
        { name: 'eph-22222222', ephemeral: true, createdAt: new Date().toISOString() },
        { name: 'eph-33333333', createdAt: '2026-01-01T00:00:00Z' },
      ]))
      return
    }
    if (req.method === 'GET' && req.url?.startsWith('/v1/boxes/')) {
      const name = req.url.slice('/v1/boxes/'.length)
      if (name.startsWith('eph-') && !ephemeralBoxes.has(name)) {
        res.writeHead(404)
        res.end('{}')
        return
      }
      const grants = (boxAllow[name] ?? ['models', 'control', 'worker-dev']).map(g => ({ name: g }))
      res.writeHead(200)
      res.end(JSON.stringify({
        name,
        ...(ephemeralBoxes.has(name) ? { ephemeral: true } : {}),
        state: 'running',
        ip: '172.30.0.12',
        grants,
        // Simulated expanded leaf rules (including private local rule) to prove bind() reads grants, not flattened allow.
        allow: [...(boxAllow[name] ?? ['models', 'control', 'worker-dev']), '@box/d1'],
      }))
      return
    }
    if (req.method === 'DELETE' && req.url?.startsWith('/v1/boxes/eph-')) {
      const name = req.url.slice('/v1/boxes/'.length)
      ephemeralBoxes.delete(name)
      delete boxAllow[name]
      res.end('{}')
      return
    }
    if (req.method === 'PUT' && req.url?.endsWith('/allow')) {
      const name = req.url.split('/')[3]!
      if (refuseAllow) { res.writeHead(400); res.end(JSON.stringify({ error: 'unknown rule' })); return }
      boxAllow[name] = body.allow
      res.writeHead(200)
      res.end(JSON.stringify({ name, allow: body.allow }))
      return
    }
    if (req.method === 'POST' && req.url?.endsWith('/exec')) {
      res.writeHead(200)
      res.end(JSON.stringify({ exitCode: 0, stdout: JSON.stringify({ host: 43083 }), stderr: '' }))
      return
    }
    if (req.method === 'GET' && req.url === '/v1/ports') {
      res.writeHead(200)
      res.end(JSON.stringify({ claims: ['vm-smyw-1', ...ephemeralBoxes].map(box => ({ box, ports: [{ container: 3082, host: 43082 }] })) }))
      return
    }
    res.writeHead(200)
    res.end('{}')
  })
  await new Promise<void>(ok => srv.listen(0, '127.0.0.1', ok))
  servers.push(srv)

  let envs: Environment[] = []
  let blockerMsg: string | undefined
  const host = createVmHost({
    config: () => ({
      truebot: { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, tokenFile: join(dir, 'admin-token') },
      root,
      runtimeRoot: dir,
      secrets,
      superagent: dir,
      catalog: dir,
      repos,
      gateway: 'http://172.30.0.1:3427',
      image: 'sa-repo:0',
      memoryMB: 1536,
    }),
    environments: () => envs,
    saveEnvironments: async update => { envs = update(envs) },
    status: async () => ({ memory: { usedBytes: 100, totalBytes: 1000 }, rssBytes: 100 }),
    down: () => undefined,
    load: () => [],
    blockers: () => blockerMsg,
    follow: () => {},
    syncEphemeral: async env => { returned.push(env.id) },
    providers: () => ({
      providers: { magpie: { baseURL: 'http://192.0.2.177:3425/v1', models: [{ id: 'm1' }] } },
      default: { provider: 'magpie', model: 'm1' },
    }),
    githubCli: () => fakeGh,
    log: () => {},
  })

  // 1. Create minimal VM with custom template image + autoInitRepo (0 host mounts!)
  const created = await host.create({
    name: 'vm-smyw-1',
    repo: 'demo-repo',
    github: 'acme/demo-repo',
    image: 'sa-tpl-rust-foundry:v1',
    autoInitRepo: true,
  })
  expect(created.id).toBe('vm-smyw-1')
  const postBox = boxCalls.find(c => c.method === 'POST' && c.url === '/v1/boxes' && c.body?.name === 'vm-smyw-1')!
  expect(postBox.body.image).toBe('sa-tpl-rust-foundry:v1')
  expect(postBox.body.allow).toEqual(['models', 'control', 'github-push'])
  expect(boxAllow['vm-smyw-1']).toEqual(['models', 'control', 'github-push', 'pkg-npm', 'pkg-python'])
  expect(postBox.body.mounts).toEqual([])
  expect(postBox.body.env.HOME).toBe('/home/ubuntu')
  expect(postBox.body.cmd?.[0]).toBe('/usr/bin/node')
  expect(postBox.body.cmd?.[1]).toBe('-e')
  expect(postBox.body.cmd?.[2]).toContain('/home/ubuntu/.superagent/bundle/daemon/daemon.mjs')
  expect(envs.find(e => e.id === 'vm-smyw-1')?.root).toBe('/home/ubuntu/workspace')

  // Verify bare repo was created AND scrubbed of any leaked token/extraheader!
  const bareGitConfig = readFileSync(join(repos, 'demo-repo.git', 'config'), 'utf8')
  expect(bareGitConfig).toContain('url = https://github.com/acme/demo-repo.git')
  expect(bareGitConfig).not.toContain('ghp_')
  expect(bareGitConfig).not.toContain('extraheader')

  const request = { repo: 'demo-repo', github: 'acme/demo-repo', image: 'sa-tpl-legacy:v1' }
  const beforeConflict = boxCalls.filter(c => c.method === 'POST' && c.url === '/v1/boxes').length
  await expect(host.create({ ...request, name: 'vm-conflict' })).rejects.toMatchObject({ status: 400 })
  for (const rule of ['github', 'worker-dev', 'pkg-build', 'custom-gh', 'custom-gh-group']) {
    await expect(host.create({ ...request, name: 'vm-conflict', allow: [rule] })).rejects.toMatchObject({ status: 400 })
  }
  await expect(host.create({ name: 'vm-conflict', repo: request.repo, allow: ['github-push', 'github'] })).rejects.toMatchObject({ status: 400 })
  expect(boxCalls.filter(c => c.method === 'POST' && c.url === '/v1/boxes')).toHaveLength(beforeConflict)

  refuseAllow = true
  await expect(host.create({ ...request, name: 'vm-rollback', allow: ['pkg-npm', 'pkg-npm'] })).rejects.toMatchObject({ status: 400 })
  expect(boxCalls).toContainEqual({ method: 'PUT', url: '/v1/boxes/vm-rollback/allow', body: { allow: ['models', 'control', 'github-push', 'pkg-npm'] } })
  expect(boxCalls).toContainEqual({ method: 'DELETE', url: '/v1/boxes/vm-rollback', body: undefined })
  expect(boxCalls.some(c => c.url === '/v1/boxes/vm-rollback/exec')).toBe(false)
  expect(existsSync(join(secrets, 'vm-rollback-daemon-token'))).toBe(false)
  refuseAllow = false

  // 2. Add an idle unbound Minimal VM with pkg-npm + shadowing rules in grants, then rebind via host.bind()
  mkdirSync(join(root, 'vm-idle', 'home', 'work'), { recursive: true })
  boxAllow['vm-idle'] = ['models', 'control', 'worker-dev', 'pkg-build', 'custom-gh-group', 'pkg-npm']
  envs.push({
    id: 'vm-idle',
    root: join(root, 'vm-idle', 'home', 'work'),
    transport: { kind: 'truebot', url: 'http://127.0.0.1:3200', tokenFile: join(dir, 'admin-token'), box: 'vm-idle' },
    repo: { path: join(repos, 'demo-repo.git'), branch: 'main' },
    prepare: '',
    match: { sources: [], tag: 'vm-idle' },
    dsh: { port: 43099, tokenFile: join(secrets, 'vm-idle-daemon-token') },
    maxWorkers: 2,
  })

  // Busy VM is refused with UserError('vmBusyForBind')
  blockerMsg = 'vm-idle 上有 1 张单在跑'
  await expect(host.bind('vm-idle', 'acme/demo-repo')).rejects.toBeInstanceOf(UserError)
  blockerMsg = undefined

  // Idle Minimal VM rebinds cleanly via admin token: adds github-push, strips shadowing rules, keeps pkg-npm without flattening allow
  const bound = await host.bind('vm-idle', 'acme/demo-repo')
  expect(bound).toEqual({
    id: 'vm-idle',
    github: 'acme/demo-repo',
    repository: 'demo-repo',
  })
  expect(boxAllow['vm-idle']).toEqual(['models', 'control', 'github-push', 'pkg-npm'])
  expect(envs.find(e => e.id === 'vm-idle')?.github?.repository).toBe('acme/demo-repo')

  // Unbinding removes github-push, preserves pkg-npm, and clears github binding
  const unbound = await host.bind('vm-idle', '')
  expect(unbound.github).toBeNull()
  expect(boxAllow['vm-idle']).toEqual(['models', 'control', 'pkg-npm'])
  expect(envs.find(e => e.id === 'vm-idle')?.github).toBeUndefined()

  const ephemeralRequest = { ticketId: 'ticket-1', repository: request.github, template: 'sa-tpl-ephemeral:v1' }
  const [first, second] = await Promise.all([host.createEphemeralForTicket(ephemeralRequest), host.createEphemeralForTicket(ephemeralRequest)])
  expect(first.id).toMatch(/^eph-[a-f0-9]{8}$/)
  expect(second.id).toBe(first.id)
  expect(boxCalls.filter(call => call.method === 'POST' && call.url === '/v1/boxes' && call.body.ephemeral).map(call => call.body)).toEqual([
    expect.objectContaining({ name: first.id, image: ephemeralRequest.template, autostart: false, mounts: [] }),
  ])
  expect(boxAllow[first.id]).toEqual(['models', 'control', 'github-push', 'pkg-npm'])
  expect(envs.find(env => env.id === first.id)).toMatchObject({ maxWorkers: 1, dsh: { port: 43082 },
    ephemeral: { ticketId: ephemeralRequest.ticketId, repository: request.github, template: ephemeralRequest.template } })
  await expect(host.bind(first.id, request.github)).rejects.toMatchObject({ status: 409 })
  const tokenFile = join(secrets, `${first.id}-daemon-token`)
  expect(existsSync(tokenFile)).toBe(true)
  await expect(host.destroyEphemeral(first.id, () => false)).resolves.toBe(false)
  expect(ephemeralBoxes.has(first.id)).toBe(true)
  await expect(host.destroyEphemeral(first.id)).resolves.toBe(true)
  expect(returned).toEqual([first.id, first.id])
  expect(ephemeralBoxes.has(first.id)).toBe(false)
  expect(envs.some(env => env.id === first.id)).toBe(false)
  expect(existsSync(tokenFile)).toBe(false)
  await expect(host.destroyEphemeral('vm-smyw-1')).rejects.toMatchObject({ status: 409 })
  refuseAllow = true
  await expect(host.createEphemeralForTicket({ ...ephemeralRequest, ticketId: 'rollback' })).rejects.toMatchObject({ status: 400 })
  expect([...ephemeralBoxes]).toEqual([])
  expect(envs.some(env => env.ephemeral)).toBe(false)
  expect(readdirSync(secrets).filter(file => file.startsWith('eph-'))).toEqual([])

  writeFileSync(join(secrets, 'eph-11111111-daemon-token'), 'orphan')
  await host.reconcileEphemerals(new Set())
  const orphanDeletes = boxCalls.filter(call => call.method === 'DELETE' && /\/eph-[123]{8}$/.test(call.url))
  expect(orphanDeletes.map(call => call.url)).toEqual(['/v1/boxes/eph-11111111'])
  expect(existsSync(join(secrets, 'eph-11111111-daemon-token'))).toBe(false)
}, 15_000)


it('syncs write-only gateway GitHub secrets, starts template builder with githubAuth: true & zero host repo file uploads, and injects git clone prompt', async () => {
  const dir = tempDir('tpl-gateway-gh-')
  const root = join(dir, 'box')
  const repos = join(dir, 'repos')
  const secrets = join(dir, 'secrets')
  mkdirSync(root, { recursive: true })
  mkdirSync(repos, { recursive: true })
  mkdirSync(secrets, { recursive: true })
  writeFileSync(join(dir, 'admin-token'), 'box-admin-secret\n')

  const fakeGithubToken = ['ghp', 'GatewayInjectedToken9876543210abcdef'].join('_')

  // Mock sa-control server receiving real HTTP requests through vmHost.adminTruebot
  const controlCalls: { method: string; url: string; contentType: string; rawBody: Buffer }[] = []
  const ctlSrv = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const rawBody = Buffer.concat(chunks)
    controlCalls.push({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      contentType: String(req.headers['content-type'] ?? ''),
      rawBody,
    })
    res.setHeader('content-type', 'application/json')
    if (req.method === 'POST' && req.url === '/v1/template-builders') {
      const parsed = JSON.parse(rawBody.toString('utf8'))
      res.writeHead(201)
      res.end(JSON.stringify({ name: parsed.name, state: 'running' }))
      return
    }
    if (req.method === 'POST' && req.url?.endsWith('/exec')) {
      res.writeHead(200)
      res.end(JSON.stringify({ exitCode: 0, stdout: 'ok\n', stderr: '' }))
      return
    }
    if (req.method === 'POST' && req.url === '/v1/templates') {
      const parsed = JSON.parse(rawBody.toString('utf8'))
      res.writeHead(201)
      res.end(
        JSON.stringify({
          template: {
            image: `sa-tpl-${parsed.name}:${parsed.tag}`,
            name: parsed.name,
            tag: parsed.tag,
            baseImage: 'sa-repo:0',
            description: parsed.description,
            allow: parsed.allow,
            createdAt: '2026-11-16T00:00:00Z',
          },
        }),
      )
      return
    }
    res.writeHead(200)
    res.end('{}')
  })
  await new Promise<void>(ok => ctlSrv.listen(0, '127.0.0.1', ok))
  servers.push(ctlSrv)

  const host = createVmHost({
    config: () => ({
      truebot: { url: `http://127.0.0.1:${(ctlSrv.address() as AddressInfo).port}`, tokenFile: join(dir, 'admin-token') },
      root,
      runtimeRoot: dir,
      secrets,
      superagent: dir,
      catalog: dir,
      repos,
      gateway: 'http://172.30.0.1:3427',
      image: 'sa-repo:0',
      memoryMB: 1536,
    }),
    environments: () => [],
    saveEnvironments: async () => {},
    status: async () => ({ memory: null, rssBytes: 0 }),
    down: () => undefined,
    load: () => [],
    blockers: () => undefined,
    follow: () => {},
    providers: () => ({ providers: {} }),
    log: () => {},
  })

  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const logs: string[] = []
  let promptSection: (() => string) | undefined
  const agent = {
    id: '',
    cancel: vi.fn(),
    ctx: {
      systemPrompt: { section: ({ text }: { text: () => string }) => { promptSection = text; return () => {} } },
      tools: { register: () => () => {}, get: () => undefined, restrict: () => () => {} },
    },
  }
  const ctx = {
    on: () => () => {},
    workspaceRegistry: { create: async () => ({ id: 'builder' }) },
    sessionController: {
      create: async ({ sessionId }: { sessionId: string }) => { agent.id = sessionId },
      resolveAgent: async () => ({ agent }),
      rename: async () => {},
    },
  }

  const sessions = new TemplateSessions({
    context: ctx as never,
    store,
    stateDir: join(dir, 'template-workspaces'),
    configured: () => host.configured(),
    adminTruebot: (method, path, body, timeoutMs) => host.adminTruebot(method, path, body, timeoutMs),
    preferredModel: () => undefined,
    resolveGithubToken: async () => fakeGithubToken,
    log: line => logs.push(line),
  })

  expect(suggestTemplateNameFromRepo('acme/demo.sample_repo')).toBe('demo-sample-repo-env')
  expect(TEMPLATE_NAME_RE.test(sanitizeTemplateName('py3.12_cuda_env'))).toBe(true)

  const created = await sessions.create({
    baseImage: 'sa-repo:0',
    github: 'acme/demo.sample_repo',
  })
  expect(created.github).toBe('acme/demo.sample_repo')
  expect(controlCalls).toContainEqual(expect.objectContaining({ method: 'GET', url: '/v1/templates' }))
  expect(created.availableTemplates).toBeUndefined()
  expect(created.repoNotice).toContain('网关已自动代注入 GitHub Token')
  expect(created.suggestedName).toBe('demo-sample-repo-env')

  // 1. Write-only gateway secrets `github-token` and base64 `github-basic` were synced to sa-control; zero host file uploads!
  const putToken = controlCalls.find(c => c.method === 'PUT' && c.url === '/v1/secrets/github-token')!
  const putBasic = controlCalls.find(c => c.method === 'PUT' && c.url === '/v1/secrets/github-basic')!
  expect(JSON.parse(putToken.rawBody.toString('utf8'))).toEqual({ value: fakeGithubToken })
  expect(JSON.parse(putBasic.rawBody.toString('utf8'))).toEqual({
    value: Buffer.from(`x-access-token:${fakeGithubToken}`, 'utf8').toString('base64'),
  })
  expect(controlCalls.some(c => c.url.includes('/files?path='))).toBe(false)

  // 2. POST /v1/template-builders received `githubAuth: true` and zero token in logs or KV!
  const postBuilder = controlCalls.find(c => c.method === 'POST' && c.url === '/v1/template-builders')!
  expect(JSON.parse(postBuilder.rawBody.toString('utf8'))).toEqual({
    name: created.box,
    baseImage: 'sa-repo:0',
    memoryMB: 6144,
    cpus: 4,
    githubAuth: true,
  })
  expect(created).toMatchObject({ memoryMB: 6144, cpus: 4 })
  expect(logs.join('\n')).not.toContain(fakeGithubToken)
  expect(JSON.stringify(sessions.get(created.id))).not.toContain(fakeGithubToken)

  // 3. System prompt instructs in-container `git clone --depth 1` via gateway auth and zero host file access
  expect(promptSection?.()).toContain('ZERO access to host files')
  expect(promptSection?.()).toContain('git clone --depth 1 https://github.com/acme/demo.sample_repo.git /tmp/repo')

  // 4. Commit wipes /tmp/repo and sanitizes name to sa-control's ^[a-z0-9][a-z0-9-]{0,30}$
  const committed = await sessions.commit(created.id, { name: 'show.me_skill', tag: 'v1', cleanup: true, allow: ['pkg-npm'] })
  expect(committed.template.image).toBe('sa-tpl-show-me-skill:v1')
  expect(committed.template.allow).toEqual(['pkg-npm'])
  const wipeExec = controlCalls.find(
    c => c.method === 'POST' && c.url === `/v1/boxes/${created.box}/exec` && c.rawBody.toString('utf8').includes('rm -rf /tmp/repo'),
  )
  expect(wipeExec).toBeDefined()

  sessions.stop()
  store.close()
})

it('syncs human messages across queued turns and skips internal session events', () => {
  const dir = tempDir('tpl-queued-turns-')
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const id = 'tbs-queued'
  const dshSessionId = 'tpl-session-queued'
  const at = '2026-11-16T00:00:00.000Z'
  const time = Date.parse(at)
  store.set(KV.templateSessions.session(id), {
    id, dshSessionId, box: 'builder', baseImage: 'sa-repo:0', status: 'idle', createdAt: at, messages: [],
  })
  const statusListeners: Array<(event: { agent: typeof agent; status: string }) => void> = []
  const agent = {
    id: dshSessionId,
    session: {
      snapshotEvents: () => [
        { type: 'turn/start', seq: 1, data: {} },
        { type: 'user/message', seq: 2, time, data: { source: { kind: 'user' }, content: 'First question' } },
        { type: 'turn/end', seq: 3, data: { reason: { kind: 'stop' } } },
        { type: 'turn/start', seq: 4, data: {} },
        { type: 'user/message', seq: 5, time, data: { source: { kind: 'time-context' }, content: 'Current time' } },
        { type: 'user/message', seq: 6, time, surfaceOp: { op: 'replace', seq: 2 }, data: { source: { kind: 'user' }, content: 'Replacement' } },
        { type: 'user/message', seq: 7, time: NaN, surfaceOp: 'append', data: { source: { kind: 'user' }, content: 'Second question' } },
        { type: 'turn/end', seq: 8, data: { reason: { kind: 'stop' } } },
      ],
    },
  }
  const sessions = new TemplateSessions({
    context: {
      on: (event: string, listener: typeof statusListeners[number]) => {
        if (event === 'agent/status') statusListeners.push(listener)
      },
    } as never,
    store,
    stateDir: dir,
    configured: () => true,
    adminTruebot: async () => { throw new Error('Unexpected control request') },
    preferredModel: () => undefined,
    log: () => {},
  })
  sessions.install()

  for (const listener of statusListeners) listener({ agent, status: 'idle' })
  for (const listener of statusListeners) listener({ agent, status: 'idle' })

  expect(sessions.get(id).messages).toEqual([
    { id: 'dsh-user-2', role: 'user', text: 'First question', at },
    { id: 'dsh-user-7', role: 'user', text: 'Second question', at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/) },
  ])
})

it('synthesizes fallback Dockerfile omitting git clone /tmp/repo & pure reads, supports update_template_spec, and wires native DSH Session tools & status sync', async () => {
  expect(isPureInspectionCommand('git clone --depth 1 https://github.com/acme/demo-repo.git /tmp/repo')).toBe(true)
  expect(isPureInspectionCommand('rm -rf /tmp/repo')).toBe(true)
  expect(isPureInspectionCommand('ls -la /tmp/repo && cat /tmp/repo/package.json')).toBe(true)
  expect(isPureInspectionCommand("su -s /bin/sh ubuntu -c 'rustc --version'")).toBe(true)
  expect(isPureInspectionCommand('apt-get update && apt-get install -y build-essential')).toBe(false)

  const synth = synthesizeDockerfile('sa-repo:0', [
    'git clone --depth 1 https://github.com/acme/demo-repo.git /tmp/repo',
    'ls -la /tmp/repo',
    'apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y jq ripgrep',
    "su -s /bin/sh ubuntu -c 'jq --version'",
    'rm -rf /tmp/repo',
  ])
  expect(synth).toContain('FROM sa-repo:0')
  expect(synth).toContain('RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y jq ripgrep')
  expect(synth).not.toContain('git clone')
  expect(synth).not.toContain('ls -la /tmp/repo')
  expect(synth).toContain('USER ubuntu')

  const dir = tempDir('tpl-native-dsh-')
  const wsBase = join(dir, 'template-workspaces')
  const store = new Store(join(dir, 'orchestrator.sqlite'))

  const registeredTools: Array<{
    name: string
    parameters: object
    execute: (args: unknown) => Promise<unknown>
    output: { render: (args: unknown, value: unknown) => Array<{ text: string }> }
  }> = []
  let restrictedAllow: string[] | undefined
  let promptSectionText: (() => string) | undefined
  const statusListeners: Array<(ev: { agent: any; status: string }) => void> = []
  const deliveredInbox: Array<{ content: Array<{ text: string }> }> = []
  const controlCalls: Array<{ method: string; path: string; body: any }> = []
  const userEvents: unknown[] = []
  let turnStartSeq = 0

  const fakeParentScope = {}
  const fakeAgent: any = {
    id: '',
    status: 'idle',
    session: {
      id: '',
      header: { agentPreset: BUILDER_PRESET },
      requestHeader: () => undefined,
      append: vi.fn(),
      snapshotEvents: () => [
        { type: 'turn/start', seq: turnStartSeq, data: {} },
        ...userEvents,
        {
          type: 'assistant/message',
          seq: turnStartSeq + 4,
          data: {
            message: {
              content: [
                {
                  type: 'text',
                  text: '已完成 Python 3.12 + uv 安装与验证。\nTEMPLATE_NAME: py312-uv\nTEMPLATE_SUMMARY: Python 3.12 + uv 0.6',
                },
              ],
            },
          },
        },
        { type: 'turn/end', seq: turnStartSeq + 5, data: { reason: { kind: 'stop' } } },
      ],
    },
    cancel: vi.fn(),
    inbox: { nextTurn: [], nextStep: [] },
    followup: vi.fn((msg: typeof deliveredInbox[number]) => {
      deliveredInbox.push(msg)
    }),
    ctx: {
      effect: (fn: () => unknown) => fn(),
      on: () => () => {},
      systemPrompt: {
        section: (spec: { text: () => string }) => {
          promptSectionText = spec.text
          return () => {}
        },
      },
      tools: {
        get: (name: string) => (name === 'todo_write' || name === 'truebot_delete' ? { name } : undefined),
        register: (spec: any) => {
          registeredTools.push(spec)
          return () => {}
        },
        restrict: (opts: { allow: string[] }) => {
          restrictedAllow = opts.allow
          return () => {}
        },
      },
    },
  }
  // Attach cordis scope symbol fallback so scopeParentOf resolves cleanly without throwing
  void fakeParentScope

  const workspaces = new Map<string, { id: string; title: string; path: string; sessionIds: string[] }>([
    [
      'ws-orphan-1',
      {
        id: 'ws-orphan-1',
        title: 'tbs-89787c50',
        path: join(wsBase, 'tbs-89787c50'),
        sessionIds: ['tpl-session-89787c50'],
      },
    ],
    [
      'ws-user-keep',
      {
        id: 'ws-user-keep',
        title: 'vm-view',
        path: join(dir, 'vm-view'),
        sessionIds: ['user-session-1'],
      },
    ],
  ])
  mkdirSync(join(wsBase, 'tbs-89787c50'), { recursive: true })
  const archivedCalls: Array<{ sessionId: string; options: any }> = []
  const deletedWsIds: string[] = []

  const ctx: any = {
    on: (event: string, fn: any) => {
      if (event === 'agent/status') statusListeners.push(fn)
      return () => {}
    },
    agents: {
      list: () => [],
      get: (sid: string) => (sid === fakeAgent.id ? fakeAgent : undefined),
    },
    workspaceRegistry: {
      list: vi.fn(() => [...workspaces.values()]),
      create: vi.fn(async (cwd: string) => {
        const title = cwd.split('/').pop()!
        const id = `ws-${title}`
        const rec = { id, title, path: cwd, sessionIds: [] as string[] }
        workspaces.set(id, rec)
        return rec
      }),
      resolveByPath: vi.fn(async (cwd: string) => [...workspaces.values()].find(w => w.path === cwd)),
      archiveSession: vi.fn(async (sessionId: string, options?: any) => {
        archivedCalls.push({ sessionId, options })
      }),
      delete: vi.fn(async (id: string) => {
        deletedWsIds.push(id)
        return workspaces.delete(id)
      }),
    },
    sessionController: {
      create: vi.fn(async ({ sessionId, agentPreset }: { sessionId: string; agentPreset: string }) => {
        expect(agentPreset).toBe(BUILDER_PRESET)
        fakeAgent.id = sessionId
        fakeAgent.session.id = sessionId
      }),
      resolveAgent: vi.fn(async () => ({ agent: fakeAgent })),
      rename: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
      selectModel: vi.fn(async () => {}),
    },
    sessionPersistence: {
      flush: vi.fn(async () => {}),
      open: vi.fn(async () => ({ read: async () => ({ events: [] }), [Symbol.asyncDispose]: async () => {} })),
    },
    permissionPresets: {
      set: vi.fn(),
    },
    llm: {
      resolveCallConfig: vi.fn(async (cfg: any) => ({ provider: cfg.provider, model: cfg.model })),
    },
  }

  let catalogMode: 'full' | 'empty' | 'unavailable' = 'full'
  const extraTemplates = Array.from({ length: 32 }, (_, i) => ({ image: `sa-tpl-extra-${i}:0` }))
  const sessions = new TemplateSessions({
    context: ctx,
    store,
    stateDir: wsBase,
    configured: () => true,
    preferredModel: () => ({ provider: 'magpie', model: 'claude' }),
    adminTruebot: async (method, path, body, timeoutMs) => {
      controlCalls.push({ method, path, body })
      if (method === 'GET' && path === '/v1/policy') {
        expect(timeoutMs).toBe(10_000)
        return { status: 200, body: { limits: { memoryMB: 4096, cpus: 2 } } }
      }
      if (method === 'GET' && path === '/v1/templates') {
        expect(timeoutMs).toBe(15_000)
        if (catalogMode === 'unavailable') throw new Error('catalog unavailable')
        if (catalogMode === 'empty') return { status: 200, body: { templates: [] } }
        return { status: 200, body: { templates: [
          null,
          { image: 'invalid image' },
          { image: 'sa-repo:0', builtin: true, allow: [], description: '  \t' },
          { image: 'sa-repo-docker:0', builtin: true, docker: true, baseImage: 'sa-repo:0', allow: ['bad rule'] },
          { image: 'sa-tpl-python:1', description: 'x'.repeat(170), allow: ['pkg-python', false, 'bad rule'] },
          ...extraTemplates,
        ] } }
      }
      if (method === 'POST' && path === '/v1/template-builders') {
        return { status: 201, body: { name: (body as any).name, state: 'running' } }
      }
      if (method === 'POST' && path.endsWith('/exec')) {
        return { status: 200, body: { exitCode: 0, stdout: 'uv 0.6.0\n', stderr: '' } }
      }
      if (method === 'POST' && path === '/v1/templates') {
        const req = body as any
        return {
          status: 201,
          body: {
            template: {
              image: `sa-tpl-${req.name}:${req.tag}`,
              name: req.name,
              tag: req.tag,
              baseImage: 'sa-repo:0',
              description: req.description,
              dockerfile: req.dockerfile,
              createdAt: '2026-11-16T00:00:00Z',
            },
          },
        }
      }
      if (method === 'DELETE' && path.startsWith('/v1/boxes/')) {
        return { status: 200, body: { deleted: true } }
      }
      return { status: 200, body: {} }
    },
    log: () => {},
  })

  const created = await sessions.create({
    baseImage: 'sa-repo:0',
    prompt: '请安装 Python 3.12 与 uv',
  })
  expect(created).toMatchObject({ memoryMB: 4096, cpus: 2 })
  expect(controlCalls).toContainEqual({
    method: 'POST', path: '/v1/template-builders',
    body: { name: created.box, baseImage: 'sa-repo:0', memoryMB: 4096, cpus: 2 },
  })
  // Startup orphan sweep ran during install(): orphan tbs-89787c50 archived & deleted, user vm-view untouched!
  await vi.waitFor(() => {
    expect(workspaces.has('ws-orphan-1')).toBe(false)
  })
  expect(workspaces.has('ws-user-keep')).toBe(true)
  expect(archivedCalls).toContainEqual({
    sessionId: 'tpl-session-89787c50',
    options: { stopActivity: true },
  })
  expect(existsSync(join(wsBase, 'tbs-89787c50'))).toBe(false)

  expect(created.dshSessionId).toMatch(/^tpl-session-[0-9a-f]{8}$/)
  expect(created.workspaceId).toBe(`ws-${created.id}`)
  expect(created.dockerfile).toContain('FROM sa-repo:0')
  expect(created.availableTemplates).toEqual([
    { image: 'sa-repo:0', builtin: true },
    { image: 'sa-repo-docker:0', builtin: true, docker: true, baseImage: 'sa-repo:0' },
    { image: 'sa-tpl-python:1', description: 'x'.repeat(160), allow: ['pkg-python'] },
    ...extraTemplates.slice(0, 29),
  ])
  expect(existsSync(join(wsBase, created.id))).toBe(true)

  // Verify tool registration lossless JSON & global tool restriction (`truebot_delete` excluded, only `todo_write` allowed!)
  expect(registeredTools.map(t => t.name)).toEqual(['exec_in_builder', 'update_template_spec'])
  for (const t of registeredTools) {
    expect(Object.getOwnPropertySymbols(t.parameters)).toHaveLength(0)
    expect('~standard' in t.parameters).toBe(false)
  }
  expect(restrictedAllow).toEqual(['todo_write'])
  expect(promptSectionText?.()).toContain(created.box)
  expect(promptSectionText?.()).toContain('update_template_spec')
  const systemPrompt = promptSectionText?.() ?? ''
  expect(systemPrompt).toContain('AVAILABLE BASE IMAGES & EXISTING TEMPLATES ON THIS HOST')
  expect(systemPrompt).toContain('- sa-repo:0 [CURRENT BASE] [builtin]')
  expect(systemPrompt).toContain('- sa-repo-docker:0 [builtin] [docker-in-gvisor] base=sa-repo:0')
  expect(systemPrompt).toContain('- sa-tpl-python:1 allow=["pkg-python"] description=')
  for (const { image } of created.availableTemplates!) expect(systemPrompt).toContain(`- ${image}`)
  expect(systemPrompt).not.toContain('allow=[]')
  expect(systemPrompt).not.toContain('description="  ')
  expect(systemPrompt).toContain('never run `apt-get install docker.io`')
  expect(systemPrompt).toContain('recommendedAllow: ["pkg-docker"]')
  expect(systemPrompt).toContain('reuse it directly')

  // Execute `exec_in_builder` -> updates fallback Dockerfile
  const execTool = registeredTools.find(t => t.name === 'exec_in_builder')!
  const execResult = await execTool.execute({ command: 'curl -LsSf https://astral.sh/uv/install.sh | sh', timeoutSec: 60 })
  expect(execResult).toMatchObject({ exitCode: 0 })
  expect(sessions.get(created.id).dockerfile).toContain('RUN curl -LsSf https://astral.sh/uv/install.sh | sh')

  // Execute `update_template_spec` -> persists explicit clean Dockerfile & redacts any accidental token
  const specTool = registeredTools.find(t => t.name === 'update_template_spec')!
  const leakedToken = ['ghp', 'AccidentalTokenInDockerfile99999999'].join('_')
  await specTool.execute({
    suggestedName: 'py312_uv_clean',
    suggestedDescription: 'Ubuntu 24.04 + Python 3.12 + uv',
    dockerfile: `FROM sa-repo:0\nUSER root\n# token ${leakedToken}\nRUN uv python install 3.12\nUSER ubuntu\nWORKDIR /home/ubuntu`,
  })
  const afterSpec = sessions.get(created.id)
  expect(afterSpec.suggestedName).toBe('py312-uv-clean')
  expect(afterSpec.dockerfile).toContain('RUN uv python install 3.12')
  expect(afterSpec.dockerfile).not.toContain(leakedToken)

  await expect(specTool.execute({ recommendedBaseReason: 'Docker required' })).rejects.toThrow('Provide dockerfile')
  await expect(specTool.execute({ recommendedBaseImage: 'sa-tpl-unknown:1' })).rejects.toThrow('available template catalog')
  await expect(specTool.execute({ recommendedBaseImage: 'invalid image' })).rejects.toThrow()
  await expect(specTool.execute({ recommendedAllow: ['invalid rule'] })).rejects.toThrow()
  const baseReceipt = await specTool.execute({ recommendedBaseImage: 'sa-repo-docker:0', recommendedBaseReason: 'x'.repeat(250) })
  expect(baseReceipt).toMatchObject({ dockerfileLines: 6, recommendedBaseImage: 'sa-repo-docker:0' })
  expect(baseReceipt).not.toHaveProperty('recommendedAllow')
  const allowReceipt = await specTool.execute({ recommendedAllow: ['pkg-docker', 'pkg-docker'] })
  expect(allowReceipt).toMatchObject({ dockerfileLines: 6, recommendedBaseImage: 'sa-repo-docker:0', recommendedAllow: ['pkg-docker'] })
  expect(specTool.output.render(undefined, allowReceipt)[0]?.text).toBe(
    'Updated template spec (6 Dockerfile lines, slug: sa-tpl-py312-uv-clean, recommendedBaseImage: sa-repo-docker:0, recommendedAllow: ["pkg-docker"]).',
  )
  expect(sessions.get(created.id)).toMatchObject({
    baseImage: 'sa-repo:0',
    recommendedBaseImage: 'sa-repo-docker:0',
    recommendedBaseReason: 'x'.repeat(240),
    recommendedAllow: ['pkg-docker'],
    dockerfile: afterSpec.dockerfile,
    dockerfileExplicit: true,
  })
  await specTool.execute({ recommendedBaseImage: 'sa-repo:0' })
  expect(sessions.get(created.id).recommendedBaseImage).toBeUndefined()
  expect(sessions.get(created.id).recommendedBaseReason).toBeUndefined()
  expect(sessions.get(created.id).recommendedAllow).toEqual(['pkg-docker'])
  const domainReceipt = await specTool.execute({ recommendedDomains: [
    { name: 'playwright', hosts: ['playwright.dev'] },
    { name: ' Playwright ', hosts: [' CDN.Playwright.dev ', '*.playwright.dev'], ports: [443, 8443, 443], reason: ' Browser downloads ' },
    { name: 'deepseek', hosts: ['api.deepseek.com'] },
  ] })
  const expectedDomains = [
    { name: 'playwright', hosts: ['cdn.playwright.dev', '*.playwright.dev'], ports: [443, 8443], reason: 'Browser downloads' },
    { name: 'deepseek', hosts: ['api.deepseek.com'], ports: [443] },
  ]
  expect(domainReceipt).toMatchObject({ recommendedDomains: expectedDomains })
  for (const host of ['*', 'com', '*.com', 'localhost', 'bad-.example', 'github.com', '*.github.com', 'api.github.com', 'uploads.github.com', '127.0.0.1', '127.1', '[::1]']) {
    await expect(specTool.execute({ recommendedDomains: [{ name: 'runtime', hosts: [host] }] })).rejects.toThrow()
  }
  for (const name of [' WEB-DOCS ', 'public-web', 'pkg-build', 'pkg-build-gh', 'models', 'control', 'github-push', 'github', 'worker-dev']) {
    await expect(specTool.execute({ recommendedDomains: [{ name, hosts: ['cdn.playwright.dev'] }] })).rejects.toThrow('Reserved rule name')
  }
  expect(sessions.get(created.id).recommendedDomains).toEqual(expectedDomains)
  expect(store.get(KV.templateSessions.session(created.id))?.recommendedDomains).toEqual(expectedDomains)

  const emitIdle = () => {
    for (const fn of statusListeners) fn({ agent: fakeAgent, status: 'idle' })
  }
  await vi.waitFor(() => expect(deliveredInbox).toHaveLength(1))
  const time = Date.parse('2026-11-16T00:00:00Z')
  userEvents.push(
    { type: 'user/message', seq: 1, time, data: deliveredInbox[0] },
    { type: 'user/message', seq: 2, time, data: { source: { kind: 'user' }, content: ' 请安装 Docker ' } },
    { type: 'user/message', seq: 3, time, data: { source: { kind: 'user' }, content: [
      { type: 'text', text: '请安装 Docker' },
      { type: 'image' },
      { type: 'text', text: '并保留 uv' },
    ] } },
  )
  emitIdle()
  emitIdle()
  expect(sessions.get(created.id).messages.map(({ role, text }) => [role, text])).toEqual([
    ['user', '请安装 Python 3.12 与 uv'],
    ['user', '请安装 Docker'],
    ['user', '请安装 Docker\n\n并保留 uv'],
    ['assistant', '已完成 Python 3.12 + uv 安装与验证。'],
  ])
  await sessions.sendMessage(created.id, '验证 Docker')
  await vi.waitFor(() => expect(deliveredInbox).toHaveLength(2))
  turnStartSeq = 101
  userEvents.splice(0, userEvents.length, { type: 'user/message', seq: 102, time, data: deliveredInbox[1] })
  emitIdle()
  const settled = sessions.get(created.id)
  expect(settled.status).toBe('idle')
  expect(settled.messages.filter(msg => msg.role === 'user').map(msg => msg.text)).toEqual([
    '请安装 Python 3.12 与 uv', '请安装 Docker', '请安装 Docker\n\n并保留 uv', '验证 Docker',
  ])

  // Commit sends dockerfile to sa-control POST /v1/templates, archives DSH session with stopActivity, deletes workspace registration, and removes workspace dir
  const committed = await sessions.commit(created.id, {
    name: settled.suggestedName!,
    tag: 'v1',
    dockerfile: settled.dockerfile,
  })
  expect(committed.template.dockerfile).toContain('RUN uv python install 3.12')
  const postTpl = controlCalls.find(c => c.method === 'POST' && c.path === '/v1/templates')!
  expect(postTpl.body.dockerfile).toContain('RUN uv python install 3.12')
  expect(postTpl.body).not.toHaveProperty('recommendedDomains')
  expect(archivedCalls).toContainEqual({
    sessionId: created.dshSessionId!,
    options: { stopActivity: true },
  })
  expect(deletedWsIds).toContain(created.workspaceId!)
  expect([...workspaces.values()].some(w => w.title.startsWith('tbs-'))).toBe(false)
  expect(existsSync(join(wsBase, created.id))).toBe(false)

  const truncated = await sessions.create({ baseImage: extraTemplates.at(-1)!.image })
  expect(truncated.availableTemplates?.map(entry => entry.image)).not.toContain(truncated.baseImage)
  const latestSpecTool = () => registeredTools.findLast(tool => tool.name === 'update_template_spec')!
  await latestSpecTool().execute({ recommendedBaseImage: 'sa-repo-docker:0', recommendedBaseReason: 'Docker required' })
  const cleared = await latestSpecTool().execute({ recommendedBaseImage: truncated.baseImage })
  expect(cleared).not.toHaveProperty('recommendedBaseImage')
  expect(sessions.get(truncated.id).recommendedBaseReason).toBeUndefined()
  await sessions.remove(truncated.id)

  catalogMode = 'empty'
  const emptyCatalog = await sessions.create({ baseImage: 'sa-repo:0' })
  expect(emptyCatalog.availableTemplates).toEqual([])
  await expect(latestSpecTool().execute({ recommendedBaseImage: 'sa-repo-docker:0' })).rejects.toThrow('available template catalog')
  await sessions.remove(emptyCatalog.id)

  // Verify remove() archives the native session with stopActivity and deletes its workspace.
  catalogMode = 'unavailable'
  const discarded = await sessions.create({ baseImage: 'sa-repo:0' })
  expect(discarded.availableTemplates).toBeUndefined()
  await expect(latestSpecTool().execute({ recommendedBaseImage: 'sa-repo-docker:0' })).resolves.toMatchObject({
    recommendedBaseImage: 'sa-repo-docker:0',
  })
  expect(workspaces.has(discarded.workspaceId!)).toBe(true)
  await sessions.remove(discarded.id)
  expect(archivedCalls).toContainEqual({
    sessionId: discarded.dshSessionId!,
    options: { stopActivity: true },
  })
  expect(workspaces.has(discarded.workspaceId!)).toBe(false)
  expect(existsSync(join(wsBase, discarded.id))).toBe(false)

  sessions.stop()
  store.close()
})

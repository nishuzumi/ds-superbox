import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex, Readable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as plugin from '../src/index.js'
import {
  appendPresetToPrompt,
  buildRepoScanPrompt,
  defaultDockerfileFor,
  ensureBaseTemplateList,
  filterRecommendedAllow,
  sanitizeTemplateSlug,
  suggestTemplateSlugFromRepo,
} from '../src/templates.js'

/** One request truebot received. */
interface Seen { method: string; path: string; auth: string | undefined; body: string }

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** A fake truebot: two boxes, policy/rules/secrets/files/egress + WS terminal, every request recorded. */
async function fakeTruebot(gateway?: unknown): Promise<{ url: string; seen: Seen[]; server: Server }> {
  const seen: Seen[] = []
  const boxes: Record<string, any> = {
    mt: { name: 'mt', state: 'exited', image: 'sa-daemon:0', allow: ['model-demo-provider', 'control'], grants: [{ name: 'models' }, { name: 'control' }], local: { domains: [], destinations: [] }, deny: [], resources: { memoryMB: 1536 } },
    vm1: { name: 'vm1', state: 'running', image: 'sa-repo:0', allow: ['model-demo-provider'], resources: { memoryMB: 4096 } },
  }
  const files: Record<string, Buffer> = {
    'mt:/workspace/readme.txt': Buffer.from('initial file\n', 'utf8'),
  }
  const rules: Record<string, Record<string, any>> = {
    groups: { models: { rules: ['model-demo-provider'], source: 'policy.json' } },
    domains: {},
    routes: { 'model-demo-provider': { upstream: 'http://192.0.2.10:3425', header: 'Authorization', prefix: 'Bearer ', secret: 'demo-provider', source: 'policy.json' } },
    destinations: {},
  }
  const secrets: Record<string, string> = { 'demo-provider': 'sk-init' }
  const templates: Record<string, any> = {
    'sa-repo:0': { image: 'sa-repo:0', name: 'sa-repo', tag: '0', baseImage: 'ubuntu:24.04', description: 'Official base', createdAt: '2026-11-01T00:00:00Z', builtin: true },
    'sa-repo-docker:0': { image: 'sa-repo-docker:0', name: 'sa-repo-docker', tag: '0', baseImage: 'sa-repo:0', description: 'Official Docker base', createdAt: '2026-11-01T00:00:00Z', builtin: true, docker: true },
    'sa-tpl-docker:v1': { image: 'sa-tpl-docker:v1', name: 'docker', tag: 'v1', baseImage: 'sa-repo-docker:0', description: 'Custom Docker base', createdAt: '2026-11-16T00:00:00Z', docker: true },
    'sa-tpl-rust-foundry:v1': { image: 'sa-tpl-rust-foundry:v1', name: 'rust-foundry', tag: 'v1', baseImage: 'sa-repo:0', description: 'Rust + Foundry', createdAt: '2026-11-16T00:00:00Z' },
  }
  const previews: Record<string, any> = {
    'pv-mt': { id: 'pv-mt', box: 'mt', port: 5173, tunnelHost: 'quiet-fox.trycloudflare.com', status: 'ready', createdAt: 1_764_288_000_000, lastActivityAt: 1_764_288_000_000, idleTimeoutMs: null },
    'pv-vm1': { id: 'pv-vm1', box: 'vm1', port: 3000, tunnelHost: 'loud-owl.trycloudflare.com', status: 'ready', createdAt: 1_764_288_000_000, lastActivityAt: 1_764_288_000_000, idleTimeoutMs: null },
  }
  const previewList = (box?: string) => ({ previews: Object.values(previews).filter(p => !box || p.box === box), maxPreviews: 10, cloudflaredAvailable: true })

  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => {
      const rawBuf = Buffer.concat(chunks)
      const body = rawBuf.toString('utf8')
      const path = req.url ?? '/'
      seen.push({ method: req.method ?? 'GET', path, auth: req.headers.authorization, body })
      const isAdmin = req.headers.authorization === 'Bearer tb_panel'
      const send = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
      const cleanPath = path.split('?')[0]!
      const urlObj = new URL(path, 'http://127.0.0.1')

      if (cleanPath === '/v1/llm-gateway' && gateway && isAdmin) return send(200, gateway)
      if (cleanPath === '/v1/repo-envs' || cleanPath.startsWith('/v1/repo-envs/') || cleanPath === '/v1/llm-gateway' || cleanPath.startsWith('/v1/llm-gateway/')) {
        return isAdmin ? send(200, { ok: true }) : send(403, { error: 'admin required' })
      }
      if (cleanPath === '/v1/boxes/mt/repo' && req.method === 'PUT') {
        if (!isAdmin) return send(403, { error: 'admin required' })
        boxes.mt.repo = JSON.parse(body).repo
        return send(200, { repo: boxes.mt.repo })
      }
      if (cleanPath === '/v1/boxes' && req.method === 'GET') return send(200, Object.values(boxes))
      if (cleanPath === '/v1/boxes' && req.method === 'POST') {
        const spec = JSON.parse(body)
        boxes[spec.name] = { name: spec.name, state: 'running', image: spec.image, allow: spec.allow ?? [], autostart: Boolean(spec.autostart), resources: { memoryMB: spec.memoryMB ?? 1024 } }
        if (templates[spec.image]?.docker) boxes[spec.name].docker = true
        return send(200, boxes[spec.name])
      }
      if (cleanPath === '/v1/ports') return send(200, { claims: [{ box: 'mt', ports: [{ container: 3082, host: 3109 }] }] })
      if (cleanPath === '/v1/egress') {
        return send(200, {
          records: [{
            box: 'mt', dest: 'example.com:443', action: 'blocked',
            limit: urlObj.searchParams.get('limit'),
            filter: urlObj.searchParams.get('filter'),
            boxParam: urlObj.searchParams.get('box'),
            actionParam: urlObj.searchParams.get('action'),
            kindParam: urlObj.searchParams.get('kind'),
            qParam: urlObj.searchParams.get('q'),
            target: urlObj.searchParams.get('target'),
            from: urlObj.searchParams.get('from'),
            to: urlObj.searchParams.get('to'),
            windowFrom: urlObj.searchParams.get('windowFrom'),
            windowTo: urlObj.searchParams.get('windowTo'),
            slices: urlObj.searchParams.get('slices'),
          }],
        })
      }
      if (cleanPath === '/v1/policy') {
        if (!isAdmin) return send(403, { error: 'admin scope required' })
        return send(200, { images: ['sa-daemon:0', 'sa-exec:0'], ...rules })
      }
      if (cleanPath === '/v1/templates' && req.method === 'GET') {
        if (!isAdmin) return send(403, { error: 'admin scope required' })
        return send(200, { templates: Object.values(templates) })
      }
      const templateAllow = /^\/v1\/templates\/([^/]+)\/allow$/.exec(cleanPath)
      if (templateAllow && req.method === 'PUT') {
        if (!isAdmin) return send(403, { error: 'admin scope required' })
        const ref = decodeURIComponent(templateAllow[1]!)
        if (!templates[ref]) return send(404, { error: 'no such template' })
        templates[ref].allow = JSON.parse(body).allow
        return send(200, { template: templates[ref] })
      }
      if (cleanPath.startsWith('/v1/templates/') && req.method === 'DELETE') {
        if (!isAdmin) return send(403, { error: 'admin scope required' })
        const ref = decodeURIComponent(cleanPath.slice('/v1/templates/'.length))
        if (!templates[ref]) return send(404, { error: 'no such template' })
        delete templates[ref]
        return send(200, { deleted: ref })
      }
      const ruleMatch = /^\/v1\/rules\/(groups|domains|routes|destinations)\/([a-z0-9-]+)$/.exec(cleanPath)
      if (ruleMatch) {
        if (!isAdmin) return send(403, { error: 'admin scope required' })
        const [, type, rname] = ruleMatch
        if (req.method === 'PUT') {
          const parsed = JSON.parse(body)
          if ('source' in parsed) return send(400, { error: 'unexpected field: source' })
          rules[type!]![rname!] = { ...parsed, source: 'runtime' }
          return send(200, { ok: true })
        }
        if (req.method === 'DELETE') {
          delete rules[type!]![rname!]
          return send(200, { ok: true })
        }
      }
      if (cleanPath === '/v1/secrets' && req.method === 'GET') {
        if (!isAdmin) return send(403, { error: 'admin scope required' })
        return send(200, { secrets: Object.entries(secrets).map(([name, val]) => ({ name, length: val.length, updatedAt: '2026-11-14T00:00:00Z', routes: [], domains: [] })) })
      }
      const secMatch = /^\/v1\/secrets\/([a-z0-9-]+)$/.exec(cleanPath)
      if (secMatch) {
        if (!isAdmin) return send(403, { error: 'admin scope required' })
        const sname = secMatch[1]!
        if (req.method === 'PUT') { secrets[sname] = JSON.parse(body).value; return send(200, { ok: true }) }
        if (req.method === 'DELETE') { delete secrets[sname]; return send(200, { ok: true }) }
      }

      const fileMatch = /^\/v1\/boxes\/([a-z0-9-]+)\/files$/.exec(cleanPath)
      if (fileMatch) {
        if (!isAdmin) return send(403, { error: 'admin scope required' })
        const box = fileMatch[1]!, rel = urlObj.searchParams.get('path') ?? ''
        if (!rel) return send(400, { error: 'path query parameter is required' })
        if (req.method === 'GET' && urlObj.searchParams.get('list') === '1') {
          return send(200, [{ name: 'readme.txt', type: 'file', size: 13 }])
        }
        if (req.method === 'GET') {
          const buf = files[`${box}:${rel}`]
          if (!buf) return send(404, { error: 'file not found' })
          res.writeHead(200, { 'content-type': 'application/octet-stream' })
          res.end(buf)
          return
        }
        if (req.method === 'PUT') {
          files[`${box}:${rel}`] = rawBuf
          return send(200, { written: rawBuf.byteLength })
        }
      }

      const boxPorts = /^\/v1\/boxes\/([a-z0-9-]+)\/ports$/.exec(cleanPath)
      if (boxPorts && req.method === 'GET') {
        if (!isAdmin) return send(403, { error: 'admin scope required' })
        return send(200, {
          box: boxPorts[1],
          ports: [{ port: 5173, bind: '0.0.0.0', loopbackOnly: false, kind: 'http' }, { port: 5900, bind: '127.0.0.1', loopbackOnly: true, kind: 'vnc' }],
          vncAvailable: true,
        })
      }
      const boxPreviews = /^\/v1\/boxes\/([a-z0-9-]+)\/previews$/.exec(cleanPath)
      if (boxPreviews) {
        if (!isAdmin) return send(403, { error: 'admin scope required' })
        const box = boxPreviews[1]!
        if (req.method === 'GET') return send(200, previewList(box))
        const { port } = JSON.parse(body)
        const preview = { ...previews['pv-mt'], id: `pv-${box}-${port}`, box, port }
        previews[preview.id] = preview
        return send(200, { preview, openUrl: `https://${preview.tunnelHost}/__sb_auth?token=one-time` })
      }
      if (cleanPath === '/v1/previews' && req.method === 'GET') return send(200, previewList())
      const previewOne = /^\/v1\/previews\/([^/]+)(\/links)?$/.exec(cleanPath)
      if (previewOne) {
        if (!isAdmin) return send(403, { error: 'admin scope required' })
        const id = decodeURIComponent(previewOne[1]!)
        if (!previews[id]) return send(404, { error: 'no such preview' })
        if (previewOne[2] && req.method === 'POST') {
          const { ttlSeconds, confirm } = JSON.parse(body || '{}')
          return send(200, {
            url: `https://${previews[id].tunnelHost}/__sb_auth?token=ttl-${ttlSeconds ?? 'permanent'}${confirm ? '&confirm=1' : ''}`,
            expiresAt: ttlSeconds == null ? null : 1_764_288_000_000 + ttlSeconds * 1000,
          })
        }
        if (!previewOne[2] && req.method === 'DELETE') { delete previews[id]; return send(200, { deleted: true, id }) }
      }
      const one = /^\/v1\/boxes\/([a-z0-9-]+)(\/[a-z]+)?$/.exec(cleanPath)
      if (one && !one[2] && req.method === 'DELETE') { delete boxes[one[1]!]; return send(200, {}) }
      if (one && !one[2] && req.method === 'GET') return boxes[one[1]!] ? send(200, boxes[one[1]!]) : send(404, { error: 'no such box' })
      if (one?.[2] === '/start') { boxes[one[1]!].state = 'running'; return send(200, {}) }
      if (one?.[2] === '/stop') { boxes[one[1]!].state = 'exited'; return send(200, {}) }
      if (one?.[2] === '/logs') {
        const tok = 'abc' + 'DEF123'
        return send(200, { logs: `open http://127.0.0.1:3082/?token=${tok} to log in\nready` })
      }
      if (one?.[2] === '/override' && req.method === 'PUT') {
        if (!isAdmin) return send(403, { error: 'admin scope required' })
        const parsed = JSON.parse(body)
        boxes[one[1]!].local = parsed.local ?? { domains: [], destinations: [] }
        boxes[one[1]!].deny = parsed.deny ?? []
        return send(200, {})
      }
      if (one?.[2] === '/autostart' && req.method === 'PUT') {
        if (!boxes[one[1]!]) return send(404, { error: 'no such box' })
        const parsed = JSON.parse(body)
        boxes[one[1]!].autostart = Boolean(parsed.autostart)
        return send(200, boxes[one[1]!])
      }
      if (one?.[2] === '/allow') {
        const allow = JSON.parse(body).allow as string[]
        if (!isAdmin) {
          const bad = allow.filter(item => !['models', 'control', 'github-push'].includes(item))
          if (bad.length) return send(403, { error: `this key may grant only models, control and github-push, not: ${bad.join(', ')}` })
        }
        boxes[one[1]!].allow = allow
        return send(200, {})
      }
      send(404, { error: 'unknown' })
    })
  })

  server.on('upgrade', (req, socket) => {
    const path = req.url ?? '/'
    seen.push({ method: 'UPGRADE', path, auth: req.headers.authorization, body: '' })
    if (req.headers.authorization !== 'Bearer tb_panel') {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const key = String(req.headers['sec-websocket-key'] ?? '')
    const accept = createHash('sha1').update(key + WS_MAGIC).digest('base64')
    const offered = req.headers['sec-websocket-protocol']
    const chosen = typeof offered === 'string' ? offered.split(',')[0]!.trim() : ''
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${chosen ? `Sec-WebSocket-Protocol: ${chosen}\r\n` : ''}\r\n`)
    socket.on('data', chunk => {
      socket.write(Buffer.concat([Buffer.from('pty:'), chunk]))
    })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, server }
}

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>
type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void
interface Registered { name: string; execute(args: unknown, execution: { agent?: unknown; callId?: string; signal: AbortSignal }): Promise<any> }

const servers: Server[] = []
afterEach(() => { for (const server of servers.splice(0)) server.close() })

async function setup(options: { approval?: string | null; principal?: string | null; blocked?: Record<string, string>; withPanelKey?: boolean; templateBlocked?: Record<string, string>; gateway?: unknown; modelCatalog?: () => Promise<unknown> } = {}) {
  const truebot = await fakeTruebot(options.gateway); servers.push(truebot.server)
  const dir = mkdtempSync(join(tmpdir(), 'dsh-truebot-'))
  const keyFile = join(dir, 'key'); writeFileSync(keyFile, 'tb_first\n', { mode: 0o600 })
  const panelKeyFile = options.withPanelKey ? join(dir, 'panel-key') : undefined
  if (panelKeyFile) writeFileSync(panelKeyFile, 'tb_panel\n', { mode: 0o600 })
  const registered: Registered[] = []
  let handler: Handler | undefined
  let upgradeHandler: UpgradeHandler | undefined
  const approvals: string[] = []
  const ctx = new Context()
  if (options.modelCatalog) ctx.reflect.provide('sessionController', { modelCatalog: options.modelCatalog })
  ctx.reflect.provide('tools', { register: (definition: Registered) => { registered.push(definition); return () => {} } })
  ctx.reflect.provide('webServer', {
    register: (route: { handler: Handler }) => { handler = route.handler; return () => {} },
    registerUpgrade: (route: { path: string; handler: UpgradeHandler }) => { upgradeHandler = route.handler; return () => {} },
  })
  if (options.approval !== null) ctx.reflect.provide('approval', { request: async (req: { reason: string }) => { approvals.push(req.reason); return options.approval ?? 'allowed-once' } })
  if (options.blocked || options.templateBlocked) ctx.reflect.provide('orchestrator', {
    vmDeleteBlocker: (box: string) => options.blocked?.[box],
    templateDeleteBlocker: (image: string) => options.templateBlocked?.[image],
  })
  if (options.principal !== null) ctx.reflect.provide('connection', { admit: () => ({ peer: { principal: { kind: options.principal ?? 'owner' } } }) })
  await ctx.plugin(plugin, {
    url: truebot.url,
    keyFile,
    ...(panelKeyFile ? { panelKeyFile } : {}),
    grants: ['models', 'control', 'github-push'],
    protect: ['vm1'],
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  const run = (name: string, args: unknown, ...rest: [unknown?]) =>
    registered.find(item => item.name === name)!.execute(args, { agent: rest.length ? rest[0] : {}, callId: 'c1', signal: new AbortController().signal })
  const api = async (method: string, path: string, headers: Record<string, string> = { 'x-truebot-request': '1', origin: 'http://dsh.test' }, body?: unknown) => {
    const req = Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), {
      method, url: `/truebot/api/${path}`, headers: { host: 'dsh.test', ...headers },
    }) as unknown as IncomingMessage
    let status = 200, out = ''
    const res = { writeHead: (code: number) => { status = code }, end: (chunk = '') => { out += chunk } } as unknown as ServerResponse
    await handler!(req, res)
    return { status, body: out ? JSON.parse(out) : undefined }
  }
  return { truebot, keyFile, panelKeyFile, registered, approvals, run, api, upgradeHandler, service: (ctx as unknown as { truebot: plugin.Truebot }).truebot }
}

/** true when a value is plain JSON, with no prototype or symbol that DSH's IPC or schema serializer would reject. */
function plainJson(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return true
  if (Array.isArray(value)) return value.every(plainJson)
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false
  const own = Reflect.ownKeys(value)
  return own.length === Object.keys(value).length && Object.values(value).every(plainJson)
}

/** A plain HTTP server that hands every upgrade to the plugin's `/truebot/ws` handler, plus a raw WebSocket handshake client. */
async function wsProxy(upgradeHandler: UpgradeHandler) {
  const proxy = createServer()
  servers.push(proxy)
  proxy.on('upgrade', (req, socket, head) => upgradeHandler(req, socket, head))
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const port = (proxy.address() as AddressInfo).port
  const origin = `http://127.0.0.1:${port}`
  const tryUpgrade = (query: string, from: string | undefined = origin, subprotocol?: string) => {
    const { promise, resolve, reject } = Promise.withResolvers<{ status: number; socket?: Duplex; protocol?: string }>()
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: `/truebot/ws?${query}`,
      headers: {
        host: `127.0.0.1:${port}`,
        ...(from ? { origin: from } : {}),
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': Buffer.from('0123456789abcdef').toString('base64'),
        ...(subprotocol ? { 'sec-websocket-protocol': subprotocol } : {}),
      },
    })
    req.on('upgrade', (res, sock) => {
      const protocol = res.headers['sec-websocket-protocol']
      resolve({ status: 101, socket: sock, ...(typeof protocol === 'string' ? { protocol } : {}) })
    })
    req.on('response', res => { res.resume(); resolve({ status: res.statusCode ?? 500 }) })
    req.on('error', reject)
    req.end()
    return promise
  }
  return { origin, tryUpgrade }
}

describe('dsh-truebot', () => {
  it('registers its tools with plain JSON parameters (DSH refuses a turn otherwise)', async () => {
    const t = await setup()
    expect(t.registered.map(item => item.name).sort()).toEqual(['truebot_autostart', 'truebot_create', 'truebot_delete', 'truebot_list', 'truebot_logs', 'truebot_set_allow', 'truebot_start', 'truebot_status', 'truebot_stop'])
    for (const item of t.registered) expect(plainJson((item as unknown as { parameters: unknown }).parameters), item.name).toBe(true)
  })

  it('sends the key in the Authorization header only, read from its file for each request, never in a result', async () => {
    const t = await setup()
    const first = await t.run('truebot_list', {})
    writeFileSync(t.keyFile, 'tb_second\n')
    await t.run('truebot_status', { name: 'mt' })
    const auths = t.truebot.seen.map(item => item.auth)
    expect(auths.slice(0, 2)).toEqual(['Bearer tb_first', 'Bearer tb_first'])
    expect(auths.at(-1)).toBe('Bearer tb_second')
    expect(t.truebot.seen.every(item => !item.path.includes('tb_') && !item.body.includes('tb_'))).toBe(true)
    expect(JSON.stringify(first)).not.toContain('tb_')
    expect(first.map((box: { name: string }) => box.name)).toEqual(['mt', 'vm1'])
  })

  it('asks the person before a change, and changes nothing unless allowed once', async () => {
    const denied = await setup({ approval: 'denied' })
    expect((await denied.run('truebot_start', { name: 'mt' })).refused).toMatch(/did not allow/)
    await expect((await setup({ approval: null })).run('truebot_start', { name: 'mt' })).resolves.toMatchObject({ refused: expect.stringMatching(/confirm/) })
    expect((await denied.run('truebot_start', { name: 'mt' }, undefined)).refused).toMatch(/confirm/)
    expect(denied.truebot.seen).toHaveLength(0)

    const allowed = await setup()
    expect((await allowed.run('truebot_start', { name: 'mt' })).state).toBe('running')
    expect(allowed.approvals).toEqual(['启动 VM mt'])
  })

  it('only lists a protected box: no change reaches truebot from tools, page API, files, override, or service.request', async () => {
    const t = await setup({ withPanelKey: true })
    for (const [tool, args] of [['truebot_start', { name: 'vm1' }], ['truebot_stop', { name: 'vm1' }], ['truebot_delete', { name: 'vm1' }], ['truebot_set_allow', { name: 'vm1', allow: ['models'] }], ['truebot_autostart', { name: 'vm1', autostart: true }], ['truebot_create', { name: 'vm1', image: 'sa-exec:0', allow: ['models'] }]] as const)
      expect((await t.run(tool, args)).error).toMatch(/protected/)
    for (const [method, path, body] of [
      ['POST', 'boxes/vm1/start', undefined],
      ['POST', 'boxes/vm1/stop', undefined],
      ['POST', 'boxes/vm1/delete', undefined],
      ['POST', 'boxes/vm1/allow', { allow: ['models'] }],
      ['PUT', 'boxes/vm1/autostart', { autostart: true }],
      ['POST', 'boxes/vm1/autostart', { autostart: false }],
      ['PUT', 'boxes/vm1/override', { local: { domains: [], destinations: [] }, deny: [] }],
      ['GET', 'boxes/vm1/files?path=/workspace&list=1', undefined],
      ['GET', 'boxes/vm1/files?path=/workspace/readme.txt', undefined],
      ['PUT', 'boxes/vm1/files', { path: '/workspace/a.txt', content: 'nope' }],
      ['POST', 'boxes', { name: 'vm1', image: 'sa-exec:0' }],
    ] as const) {
      expect((await t.api(method, path, undefined, body)).status, `${method} ${path}`).toBe(403)
    }
    await expect(t.service.setAutostart('vm1', true)).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/protected/) })
    expect((await t.service.request('PUT', '/v1/boxes/vm1/autostart', { autostart: true })).status).toBe(403)
    expect((await t.service.request('DELETE', '/v1/boxes/vm1')).status).toBe(403)
    expect((await t.service.request('DELETE', '/v1/boxes/other/../vm1')).status).toBe(403)
    expect((await t.service.request('POST', '/v1/boxes/vm1/stop')).status).toBe(403)
    expect((await t.service.request('POST', '/v1/boxes', { name: 'vm1', image: 'sa-daemon:0' })).status).toBe(403)
    expect(t.service.isProtected('vm1')).toBe(true)
    expect(t.service.isProtected('mt')).toBe(false)
    expect(t.truebot.seen.some(item => item.method !== 'GET')).toBe(false)
    expect(t.truebot.seen.some(item => item.path.includes('/files'))).toBe(false)
    expect((await t.service.request('GET', '/v1/boxes/vm1')).status).toBe(200)
    expect((await t.api('GET', 'boxes')).body.find((box: { name: string }) => box.name === 'vm1').protected).toBe(true)
  })

  it('refuses a grant this page may not give when panelKeyFile is unset, before truebot', async () => {
    const t = await setup()
    expect((await t.api('POST', 'boxes/mt/allow', undefined, { allow: ['models', 'secrets'] })).status).toBe(400)
    expect(t.truebot.seen.some(item => item.path.endsWith('/allow'))).toBe(false)
    expect((await t.api('POST', 'boxes/mt/allow', undefined, { allow: ['models', 'github-push'] })).body.allow).toEqual(['models', 'github-push'])
  })

  it('keeps agent tools and service.request on scoped keyFile while Web console routes use panelKeyFile', async () => {
    const t = await setup({ withPanelKey: true })
    await t.run('truebot_list', {})
    expect(t.truebot.seen.map(s => s.auth)).toEqual(['Bearer tb_first', 'Bearer tb_first'])
    t.truebot.seen.length = 0

    await t.service.request('GET', '/v1/boxes')
    expect(t.truebot.seen[0]!.auth).toBe('Bearer tb_first')
    t.truebot.seen.length = 0

    expect((await t.api('GET', 'policy')).status).toBe(200)
    expect(t.truebot.seen[0]!.auth).toBe('Bearer tb_panel')

    // Rules PUT strips 'source' before sending upstream
    const putRule = await t.api('PUT', 'rules/routes/custom-llm', undefined, {
      upstream: 'http://192.0.2.10:3425',
      header: 'Authorization',
      prefix: 'Bearer ',
      secret: 'demo-provider',
      source: 'policy.json',
    })
    expect(putRule.status).toBe(200)
    expect((await t.api('DELETE', 'rules/routes/custom-llm')).status).toBe(200)

    // Write-only secrets CRUD + name validation
    expect((await t.api('PUT', 'secrets/BAD_UPPER', undefined, { value: 'x' })).status).toBe(400)
    expect((await t.api('PUT', 'secrets/test-key', undefined, { value: 'sk-secret-999' })).status).toBe(200)
    const secList = await t.api('GET', 'secrets')
    expect(secList.status).toBe(200)
    expect(JSON.stringify(secList.body)).not.toContain('sk-secret-999')
    expect(secList.body.secrets.some((s: { name: string }) => s.name === 'test-key')).toBe(true)
    expect((await t.api('DELETE', 'secrets/test-key')).status).toBe(200)

    // Override, ports, egress
    expect((await t.api('PUT', 'boxes/mt/override', undefined, { local: { domains: [], destinations: [] }, deny: ['control'] })).body.deny).toEqual(['control'])
    expect((await t.api('GET', 'ports')).status).toBe(200)
    expect((await t.api('GET', 'egress?limit=25')).body.records[0].limit).toBe('25')
    expect((await t.api('GET', 'egress')).body.records[0].limit).toBe('200')
    expect((await t.api('GET', 'egress?limit=0')).body.records[0].limit).toBe('1')
    const egressFilters = { target: 'api.github.com/items/a%20b', from: '2026-11-26T11:22:00+00:00', to: '1795692180000',
      windowFrom: '1795692000000', windowTo: '2026-11-26T12:00:00Z', slices: '6' }
    const egressQuery = new URLSearchParams({ limit: '9999', box: 'mt', action: 'deny', kind: 'inject', q: 'github', filter: 'legacy', ...egressFilters })
    expect((await t.api('GET', `egress?${egressQuery}`)).body.records[0]).toMatchObject({
      limit: '500', filter: 'legacy', boxParam: 'mt', actionParam: 'deny', kindParam: 'inject', qParam: 'github',
      ...egressFilters,
    })
  })

  it('reads, lists, and writes UTF-8 box files via panelKeyFile while blocking path traversal', async () => {
    const t = await setup({ withPanelKey: true })
    expect((await t.api('GET', 'boxes/mt/files?path=/workspace/../etc/passwd')).status).toBe(400)
    expect((await t.api('GET', 'boxes/mt/files?path=relative/file.txt')).status).toBe(400)
    expect((await t.api('PUT', 'boxes/mt/files', undefined, { path: '/a/../b', content: 'x' })).status).toBe(400)

    const listed = await t.api('GET', 'boxes/mt/files?path=/workspace&list=1')
    expect(listed.status).toBe(200)
    expect(listed.body[0].name).toBe('readme.txt')

    const wrote = await t.api('PUT', 'boxes/mt/files', undefined, { path: '/workspace/hello.txt', content: '你好 truebot\n' })
    expect(wrote.status).toBe(200)

    const readBack = await t.api('GET', 'boxes/mt/files?path=/workspace/hello.txt')
    expect(readBack.status).toBe(200)
    expect(readBack.body.content).toBe('你好 truebot\n')
  })

  it('bridges owner same-origin /truebot/ws PTY upgrades with panelKeyFile and rejects protected or cross-origin upgrades', async () => {
    const t = await setup({ withPanelKey: true })
    const { origin, tryUpgrade } = await wsProxy(t.upgradeHandler!)

    // Cross-origin rejected with 403
    expect((await tryUpgrade('box=mt', 'http://evil.test')).status).toBe(403)
    // Protected box vm1 rejected with 403 before upstream
    expect((await tryUpgrade('box=vm1', origin)).status).toBe(403)
    expect(t.truebot.seen.some(s => s.method === 'UPGRADE')).toBe(false)

    // Valid owner same-origin upgrade succeeds and streams bidirectionally
    const ok = await tryUpgrade('box=mt&cols=120&rows=40', origin)
    expect(ok.status).toBe(101)
    expect(ok.protocol).toBeUndefined()
    const echoed = await new Promise<string>(resolve => {
      ok.socket!.once('data', chunk => resolve(chunk.toString('utf8')))
      ok.socket!.write('ls -la\n')
    })
    expect(echoed).toBe('pty:ls -la\n')
    ok.socket!.destroy()
    expect(t.truebot.seen.find(s => s.method === 'UPGRADE')).toMatchObject({
      path: '/v1/boxes/mt/terminal?cols=120&rows=40',
      auth: 'Bearer tb_panel',
    })
  })

  it('bridges /truebot/ws?kind=vnc to the box desktop with viewOnly and the noVNC subprotocol, refusing bad kinds, ports and protected boxes', async () => {
    const t = await setup({ withPanelKey: true })
    const { tryUpgrade } = await wsProxy(t.upgradeHandler!)
    const upstream = () => t.truebot.seen.filter(s => s.method === 'UPGRADE').map(s => s.path)

    expect((await tryUpgrade('kind=shell&box=mt')).status).toBe(400)
    expect((await tryUpgrade('kind=vnc&box=mt&port=70000')).status).toBe(400)
    expect((await tryUpgrade('kind=vnc&box=mt&port=59x0')).status).toBe(400)
    expect((await tryUpgrade('kind=vnc&box=vm1&viewOnly=0', undefined, 'binary')).status).toBe(403)
    expect((await tryUpgrade('kind=vnc&box=mt', 'http://evil.test', 'binary')).status).toBe(403)
    expect(upstream()).toEqual([])

    const control = await tryUpgrade('kind=vnc&box=mt&port=5901&viewOnly=0', undefined, 'binary')
    expect(control).toMatchObject({ status: 101, protocol: 'binary' })
    const echoed = await new Promise<string>(resolve => {
      control.socket!.once('data', chunk => resolve(chunk.toString('utf8')))
      control.socket!.write('RFB 003.008\n')
    })
    expect(echoed).toBe('pty:RFB 003.008\n')
    control.socket!.destroy()

    // Anything but an explicit viewOnly=0 watches only; the port defaults to :5900.
    const watch = await tryUpgrade('kind=vnc&box=mt&viewOnly=yes', undefined, 'binary')
    expect(watch).toMatchObject({ status: 101, protocol: 'binary' })
    watch.socket!.destroy()

    expect(t.truebot.seen.filter(s => s.method === 'UPGRADE')).toEqual([
      expect.objectContaining({ path: '/v1/boxes/mt/vnc?port=5901&viewOnly=0', auth: 'Bearer tb_panel' }),
      expect.objectContaining({ path: '/v1/boxes/mt/vnc?port=5900&viewOnly=1', auth: 'Bearer tb_panel' }),
    ])
  })

  it('proxies box ports and Quick Tunnel previews with panelKeyFile, validating bodies and refusing protected boxes before truebot', async () => {
    const t = await setup({ withPanelKey: true })
    const touched = (fragment: string) => t.truebot.seen.filter(s => s.path.includes(fragment))

    const ports = await t.api('GET', 'boxes/mt/ports')
    expect(ports).toMatchObject({ status: 200, body: { box: 'mt', vncAvailable: true } })
    expect(ports.body.ports.map((p: { port: number; kind: string }) => `${p.port}:${p.kind}`)).toEqual(['5173:http', '5900:vnc'])
    expect(touched('/v1/boxes/mt/ports')[0]?.auth).toBe('Bearer tb_panel')
    expect((await t.api('GET', 'boxes/mt/previews')).body.previews.map((p: { id: string }) => p.id)).toEqual(['pv-mt'])

    // Protected vm1: the box routes and its preview's links/stop never reach truebot.
    expect((await t.api('GET', 'boxes/vm1/ports')).status).toBe(403)
    expect((await t.api('GET', 'boxes/vm1/previews')).status).toBe(403)
    expect((await t.api('POST', 'boxes/vm1/previews', undefined, { port: 3000 })).status).toBe(403)
    expect((await t.api('POST', 'previews/pv-vm1/links', undefined, {})).status).toBe(403)
    expect((await t.api('DELETE', 'previews/pv-vm1')).status).toBe(403)
    expect(touched('/v1/boxes/vm1')).toEqual([])
    expect(touched('/v1/previews/pv-vm1')).toEqual([])

    // The global list still shows every box's previews (it counts against one shared cap).
    expect((await t.api('GET', 'previews')).body).toMatchObject({ maxPreviews: 10, cloudflaredAvailable: true, previews: [{ id: 'pv-mt' }, { id: 'pv-vm1' }] })

    for (const bad of [{ port: 0 }, { port: 65536 }, { port: '5173' }, { port: 51.5 }, { port: 5173, host: 'x' }]) {
      expect((await t.api('POST', 'boxes/mt/previews', undefined, bad)).status).toBe(400)
    }
    const started = await t.api('POST', 'boxes/mt/previews', undefined, { port: 8080 })
    expect(started).toMatchObject({ status: 200, body: { preview: { id: 'pv-mt-8080', box: 'mt', port: 8080 }, openUrl: expect.stringContaining('one-time') } })
    expect(touched('/v1/boxes/mt/previews').find(s => s.method === 'POST')?.body).toBe('{"port":8080}')

    for (const bad of [{ ttlSeconds: 30 }, { ttlSeconds: 604_801 }, { reusable: 'true' }, { unknown: true }]) {
      expect((await t.api('POST', 'previews/pv-mt/links', undefined, bad)).status).toBe(400)
    }
    const link = (body: object) => t.api('POST', 'previews/pv-mt/links', undefined, body)
    expect((await link({ ttlSeconds: 604_800 })).body.url).toContain('ttl-604800')
    expect((await link({})).body).toMatchObject({ url: expect.stringContaining('ttl-permanent'), expiresAt: null })
    const permanent = { ttlSeconds: null, confirm: true, reusable: true }
    expect((await link(permanent)).body).toMatchObject({ url: expect.stringContaining('ttl-permanent&confirm=1'), expiresAt: null })
    expect(touched('/v1/previews/pv-mt/links').map(({ body }) => JSON.parse(body))).toEqual([{ ttlSeconds: 604_800 }, {}, permanent])
    expect((await t.api('POST', 'previews/bad%20id/links', undefined, {})).status).toBe(400)
    expect((await t.api('DELETE', 'previews/pv-gone')).status).toBe(404)
    expect((await t.api('POST', 'previews/pv-mt/links/extra', undefined, {})).status).toBe(404)

    expect(await t.api('DELETE', 'previews/pv-mt')).toEqual({ status: 200, body: { deleted: true, id: 'pv-mt' } })
    expect((await t.api('GET', 'previews')).body.previews.map((p: { id: string }) => p.id)).toEqual(['pv-vm1', 'pv-mt-8080'])
  })

  it('hides a login token in a box\'s logs', async () => {
    const t = await setup()
    const { logs } = await t.run('truebot_logs', { name: 'mt', tail: 50 })
    expect(logs).toContain('?token=<hidden>')
    expect(logs).not.toContain('abc' + 'DEF123')
    expect(t.truebot.seen.at(-1)!.path).toBe('/v1/boxes/mt/logs?tail=50')
  })

  it('answers the VM page\'s API only to this DSH\'s owner, same origin, with its marker', async () => {
    const t = await setup()
    expect((await t.api('GET', 'boxes', { origin: 'http://dsh.test' })).status).toBe(403)
    expect((await t.api('GET', 'boxes', { 'x-truebot-request': '1', origin: 'http://evil.test' })).status).toBe(403)
    expect((await t.api('GET', 'boxes')).status).toBe(200)
    expect((await t.api('GET', 'grants')).body).toEqual({ grants: ['models', 'control', 'github-push'] })
    expect((await (await setup({ principal: 'guest' })).api('GET', 'boxes')).status).toBe(403)
    expect((await (await setup({ principal: null })).api('GET', 'boxes')).status).toBe(401)
  })

  it('proxies repository environment and LLM gateway operations through the admin key', async () => {
    const t = await setup({ withPanelKey: true })
    const repo = 'acme/widgets'
    const key = { name: 'Worker', repo, upstreamId: 'primary', allowedModels: ['fast'],
      expiresAt: null, injectToRepoEnv: { baseUrlKey: 'LLM_BASE_URL', apiKeyKey: 'WORKER_API_KEY' } }
    const calls: Array<[string, string, unknown?]> = [
      ['GET', 'repo-envs'],
      ['GET', 'repo-envs?repo=acme%2Fwidgets'],
      ['PUT', 'repo-envs/acme/widgets/FEATURE_FLAG', { value: '', note: 'empty allowed' }],
      ['PUT', 'repo-envs/acme/widgets/FEATURE_FLAG', { sensitive: true }],
      ['DELETE', 'repo-envs/acme/widgets/FEATURE_FLAG'],
      ['PUT', 'boxes/mt/repo', { repo }],
      ['PUT', 'boxes/mt/repo', { repo: null }],
      ['GET', 'llm-gateway'],
      ['PUT', 'llm-gateway/upstreams/primary', { upstream: 'https://models.test', pathPrefix: '/v1', apiKey: 'test-credential', prefix: 'Bearer ', models: ['fast'] }],
      ['DELETE', 'llm-gateway/upstreams/primary'],
      ['POST', 'llm-gateway/keys', key],
      ['PATCH', 'llm-gateway/keys/key-1', { enabled: false, expiresAt: null }],
      ['DELETE', 'llm-gateway/keys/key-1'],
    ]
    for (const [method, path, body] of calls) {
      const result = await t.api(method, path, undefined, body)
      expect(result.status, path).toBe(200)
      expect(result.body).toEqual(path.startsWith('boxes/') ? body : path === 'llm-gateway' ? { ok: true, dshCatalog: { providers: [] } } : { ok: true })
      const forwarded = t.truebot.seen.at(-1)!
      expect(forwarded).toMatchObject({ method, path: `/v1/${path}`, auth: 'Bearer tb_panel' })
      expect(forwarded.body ? JSON.parse(forwarded.body) : undefined).toEqual(body)
      if (path.startsWith('boxes/')) {
        expect((await t.api('GET', 'boxes/mt')).body).toMatchObject(body)
      }
    }
  })

  it('merges runtime models into synced upstreams and accepts metadata-only edits', async () => {
    const upstream = { id: 'model-openai', upstream: 'https://models.test', source: 'synced', label: 'model-openai', models: ['manual', 'fast'] }
    const t = await setup({ withPanelKey: true, gateway: { upstreams: [upstream] }, modelCatalog: async () => ({
      default: { provider: 'openai', model: 'fast' },
      groups: [{ id: 'openai', name: 'OpenAI', models: [{ id: 'fast' }, { id: 'slow' }] }],
    }) })
    expect(await t.api('GET', 'llm-gateway')).toEqual({ status: 200, body: {
      upstreams: [{ ...upstream, label: 'OpenAI', models: ['manual', 'fast', 'slow'], defaultModel: 'fast' }],
      dshCatalog: { default: { provider: 'openai', model: 'fast' }, providers: [{ id: 'openai', routeId: 'model-openai', name: 'OpenAI', models: ['fast', 'slow'] }] },
    } })
    expect((await t.api('PUT', 'llm-gateway/upstreams/model-openai', undefined, { models: ['manual'] })).status).toBe(200)
    expect(JSON.parse(t.truebot.seen.at(-1)!.body)).toEqual({ models: ['manual'] })
  })

  it('rejects unauthorized and invalid repository and gateway operations before contacting Truebot', async () => {
    const t = await setup({ withPanelKey: true })
    const cases: Array<[string, string, unknown?]> = [
      ['GET', 'repo-envs?repo=bad'],
      ['PUT', 'repo-envs/acme/widgets/FEATURE_FLAG', { value: 'x'.repeat(8193) }],
      ['PUT', 'repo-envs/acme/widgets/FEATURE_FLAG', { note: 'x'.repeat(161) }],
      ['PUT', 'repo-envs/acme/widgets/FEATURE_FLAG', { sensitive: 'true' }],
      ['PUT', 'repo-envs/acme/widgets/PATH', { value: '' }],
      ['DELETE', 'repo-envs/acme/widgets/lowercase'],
      ['DELETE', 'repo-envs/%2e%2e/widgets/FEATURE_FLAG'],
      ['DELETE', 'repo-envs/acme%2Fwidgets/widgets/FEATURE_FLAG'],
      ['PUT', 'boxes/mt/repo', { repo: 'bad' }],
      ['PUT', 'llm-gateway/upstreams/primary', { upstream: 'file:///etc/passwd' }],
      ['PUT', 'llm-gateway/upstreams/primary', { models: ['fast'] }],
      ['PUT', 'llm-gateway/upstreams/primary', { upstream: 'https://models.test', header: 'auth\nkey' }],
      ['DELETE', 'llm-gateway/upstreams/INVALID'],
      ['POST', 'llm-gateway/keys', { name: 'Worker', repo: 'acme/widgets', upstreamId: 'primary', injectToRepoEnv: { apiKeyKey: 'PATH' } }],
      ['PATCH', 'llm-gateway/keys/key-1', { enabled: 'false' }],
      ['DELETE', 'llm-gateway/keys/key%5C1'],
      ['PATCH', 'llm-gateway/keys/key-1', { redactionEnabled: true }],
    ]
    for (const [method, path, body] of cases) {
      expect((await t.api(method, path, undefined, body)).status, `${method} ${path}`).toBe(400)
    }
    expect((await t.api('PUT', 'llm-gateway/redaction')).status).toBe(404)
    expect((await t.api('POST', 'llm-gateway/redaction/test')).status).toBe(404)
    expect((await t.api('GET', 'llm-gateway/audit')).status).toBe(404)
    expect((await t.api('PUT', 'boxes/vm1/repo', undefined, { repo: null })).status).toBe(403)
    expect((await t.api('GET', 'repo-envs', { 'x-truebot-request': '1', origin: 'https://other.test' })).status).toBe(403)
    expect((await t.api('GET', 'llm-gateway', { origin: 'http://dsh.test' })).status).toBe(403)
    expect(t.truebot.seen).toEqual([])
    const guest = await setup({ principal: 'guest', withPanelKey: true })
    expect((await guest.api('GET', 'llm-gateway')).status).toBe(403)
    expect(guest.truebot.seen).toEqual([])
  })

  it('refuses to delete a box whose VM still has tickets open or not cleaned up, whichever way it is asked, and says why on the page', async () => {
    const t = await setup({ blocked: { mt: 'mt 上有 2 张单待验收：先验收、停止或「删除并清理」这些单，再删除 VM' } })
    const viaApi = await t.api('POST', 'boxes/mt/delete')
    expect(viaApi.status).toBe(409); expect(viaApi.body.error).toMatch(/2 张单待验收/)
    expect((await t.run('truebot_delete', { name: 'mt' })).error).toMatch(/2 张单待验收/)
    expect(t.truebot.seen.some(item => item.method === 'DELETE')).toBe(false)
    const boxes = (await t.api('GET', 'boxes')).body
    expect(boxes.find((box: { name: string }) => box.name === 'mt').blocked).toMatch(/2 张单待验收/)
    expect(boxes.find((box: { name: string }) => box.name === 'vm1').blocked).toBeUndefined()
  })

  it('toggles box autostart via panel API and agent tool, and defaults new boxes to autostart: true', async () => {
    const t = await setup({ withPanelKey: true })

    // Panel PUT / POST boxes/:name/autostart uses panelKeyFile and immediately reflects in list().
    const putOn = await t.api('PUT', 'boxes/mt/autostart', undefined, { autostart: true })
    expect(putOn.status).toBe(200)
    expect(putOn.body.autostart).toBe(true)
    expect(t.truebot.seen.find(s => s.path === '/v1/boxes/mt/autostart')).toMatchObject({
      method: 'PUT',
      auth: 'Bearer tb_panel',
      body: JSON.stringify({ autostart: true }),
    })
    expect((await t.api('GET', 'boxes')).body.find((b: { name: string }) => b.name === 'mt').autostart).toBe(true)

    const postOff = await t.api('POST', 'boxes/mt/autostart', undefined, { autostart: false })
    expect(postOff.status).toBe(200)
    expect(postOff.body.autostart).toBe(false)
    expect((await t.service.list()).find(b => b.name === 'mt')!.autostart).toBe(false)

    // Agent tool truebot_autostart asks approval and uses the scoped keyFile.
    t.truebot.seen.length = 0
    const toolOn = await t.run('truebot_autostart', { name: 'mt', autostart: true })
    expect(toolOn.autostart).toBe(true)
    expect(t.approvals).toContain('将 VM mt 的随宿主自启设为开启')
    expect(t.truebot.seen[0]).toMatchObject({
      method: 'PUT',
      path: '/v1/boxes/mt/autostart',
      auth: 'Bearer tb_first',
      body: JSON.stringify({ autostart: true }),
    })
    expect((await t.service.list()).find(b => b.name === 'mt')!.autostart).toBe(true)

    // Creating a box defaults autostart to true on both panel API and agent tool unless explicitly false
    const panelCreated = await t.api('POST', 'boxes', undefined, { name: 'box-default', image: 'sa-exec:0', allow: ['models'] })
    expect(panelCreated.status).toBe(200)
    expect(panelCreated.body.autostart).toBe(true)

    const panelCreatedOff = await t.api('POST', 'boxes', undefined, { name: 'box-manual', image: 'sa-exec:0', allow: ['models'], autostart: false })
    expect(panelCreatedOff.status).toBe(200)
    expect(panelCreatedOff.body.autostart).toBe(false)

    const toolCreated = await t.run('truebot_create', { name: 'box-agent', image: 'sa-exec:0', allow: ['models'] })
    expect(toolCreated.autostart).toBe(true)
  })

  it('lists Docker templates and surfaces Docker capability on VMs created from either base', async () => {
    const t = await setup({ withPanelKey: true })
    const list = await t.api('GET', 'templates')
    const templates = ensureBaseTemplateList(list.body.templates)
    const dockerTemplates = templates.filter(template => template.docker)
    expect(dockerTemplates.map(({ image }) => image)).toEqual(['sa-repo-docker:0', 'sa-tpl-docker:v1'])
    expect(ensureBaseTemplateList().map(({ image }) => image)).toEqual(['sa-repo:0'])

    for (const [i, template] of dockerTemplates.entries()) {
      const name = `docker-vm-${i}`
      const created = await t.api('POST', 'boxes', undefined, { name, image: template.image, allow: ['pkg-docker'] })
      expect(created.status).toBe(200)
      expect(created.body).toMatchObject({ name, image: template.image, docker: true, allow: ['pkg-docker'] })
    }
  })

  it('lists and deletes custom environment templates via owner panel API while protecting builtin images', async () => {
    const t = await setup({ withPanelKey: true })

    const listRes = await t.api('GET', 'templates')
    expect(listRes.status).toBe(200)
    expect(listRes.body.templates.map((x: { image: string }) => x.image)).toEqual([
      'sa-repo:0',
      'sa-repo-docker:0',
      'sa-tpl-docker:v1',
      'sa-tpl-rust-foundry:v1',
    ])

    // Refuses deleting builtin sa-repo:0 with 400 before hitting upstream
    const badDel = await t.api('DELETE', `templates/${encodeURIComponent('sa-repo:0')}`)
    expect(badDel.status).toBe(400)
    expect(t.truebot.seen.some(s => s.method === 'DELETE' && s.path.startsWith('/v1/templates/'))).toBe(false)

    // Deletes custom sa-tpl-* template using panelKeyFile
    const okDel = await t.api('DELETE', `templates/${encodeURIComponent('sa-tpl-rust-foundry:v1')}`)
    expect(okDel.status).toBe(200)
    expect(okDel.body).toEqual({ deleted: 'sa-tpl-rust-foundry:v1' })
    expect(t.truebot.seen.find(s => s.method === 'DELETE' && s.path.startsWith('/v1/templates/'))).toMatchObject({
      path: '/v1/templates/sa-tpl-rust-foundry%3Av1',
      auth: 'Bearer tb_panel',
    })

    const afterList = await t.api('GET', 'templates')
    expect(afterList.body.templates.map((x: { image: string }) => x.image)).toEqual(['sa-repo:0', 'sa-repo-docker:0', 'sa-tpl-docker:v1'])
  })

  it('returns 409 without deleting an image bound to a repository', async () => {
    const image = 'sa-tpl-rust-foundry:v1'
    const t = await setup({ withPanelKey: true, templateBlocked: { [image]: 'This template is bound to acme/widgets' } })
    const result = await t.api('DELETE', `templates/${encodeURIComponent(image)}`)
    expect(result.status).toBe(409)
    expect(result.body.error).toContain('acme/widgets')
    expect(t.truebot.seen.some(request => request.method === 'DELETE')).toBe(false)
  })

  it('updates and clears a custom template allowlist through the owner panel', async () => {
    const t = await setup({ withPanelKey: true })
    const headers = { 'x-truebot-request': '1', origin: 'http://dsh.test' }
    const path = 'templates/sa-tpl-rust-foundry%3Av1/allow'
    for (const allow of [['pkg-rust'], []]) {
      const response = await t.api('PUT', path, headers, { allow })
      expect(response.status).toBe(200)
      expect(response.body.template.allow).toEqual(allow)
    }
    expect((await t.api('PUT', path, headers, { allow: ['bad name'] })).status).toBe(400)
    expect((await t.api('PUT', 'templates/sa-repo%3A0/allow', headers, { allow: [] })).status).toBe(400)
    expect(t.truebot.seen.filter(s => s.method === 'PUT' && s.path.endsWith('/allow'))).toEqual([
      { method: 'PUT', path: `/v1/${path}`, auth: 'Bearer tb_panel', body: JSON.stringify({ allow: ['pkg-rust'] }) },
      { method: 'PUT', path: `/v1/${path}`, auth: 'Bearer tb_panel', body: JSON.stringify({ allow: [] }) },
    ])
  })

  it('builds repo-scan prompt, appends preset supplements without overwriting, and sanitizes template slugs', () => {
    const initial = buildRepoScanPrompt('acme/demo-repo')
    expect(initial).toContain('acme/demo-repo')
    expect(initial).toContain('/tmp/repo')
    expect(initial.endsWith('补充要求：')).toBe(true)

    const pyPreset = {
      prompt: '安装 Python 3.12',
      supplement: '额外全局预装 Python 3.12、uv 与 ruff',
    }
    const rustPreset = {
      prompt: '安装 Rust',
      supplement: '额外全局预装 Rust stable 工具链',
    }

    // With repo selected, preset appends onto 补充要求： instead of replacing repo-scan instructions
    const withPy = appendPresetToPrompt(initial, pyPreset, 'acme/demo-repo')
    expect(withPy).toContain('请直接通过网关代管的 GitHub 权限拉取仓库 acme/demo-repo')
    expect(withPy).toContain('git clone --depth 1 https://github.com/acme/demo-repo.git /tmp/repo')
    expect(withPy).toContain('补充要求：额外全局预装 Python 3.12、uv 与 ruff')

    const withBoth = appendPresetToPrompt(withPy, rustPreset, 'acme/demo-repo')
    expect(withBoth).toContain('补充要求：额外全局预装 Python 3.12、uv 与 ruff；额外全局预装 Rust stable 工具链')

    // Without repo selected and empty prompt, preset replaces cleanly
    expect(appendPresetToPrompt('', pyPreset, '')).toBe('安装 Python 3.12')

    // Template slug sanitization conforms to sa-control ^[a-z0-9][a-z0-9-]{0,30}$
    expect(sanitizeTemplateSlug('sa-tpl-show.me_you_want')).toBe('show-me-you-want')
    expect(suggestTemplateSlugFromRepo('acme/demo.sample_repo')).toBe('demo-sample-repo-env')
    expect(/^[a-z0-9][a-z0-9-]{0,30}$/.test(suggestTemplateSlugFromRepo('nishuzumi/very-long-repository-name-exceeding-limit'))).toBe(true)
  })

  it('synthesizes clean default Dockerfile and strips redundant 左侧/右侧 copy with collapsible terminal + native conversation', () => {
    const df = defaultDockerfileFor('sa-repo:0')
    expect(df).toContain('FROM sa-repo:0')
    expect(df).toContain('USER root')
    expect(df).toContain('/etc/profile.d/truebot-tpl.sh')
    expect(df).toContain('USER ubuntu')
    expect(df).toContain('WORKDIR /home/ubuntu')

    const templatesSrc = readFileSync(new URL('../src/templates.tsx', import.meta.url), 'utf8')
    const clientSrc = readFileSync(new URL('../src/client.tsx', import.meta.url), 'utf8')
    expect(templatesSrc).not.toContain('左侧：')
    expect(templatesSrc).not.toContain('右侧：')
    expect(clientSrc).not.toContain('左侧：')
    expect(clientSrc).not.toContain('右侧：')

    expect(templatesSrc).toContain('data-truebot-toggle-terminal')
    expect(templatesSrc).toContain('打开容器终端')
    expect(templatesSrc).toContain('收起容器终端')
    expect(templatesSrc).toContain('data-truebot-view-dockerfile')
    expect(templatesSrc).toContain('data-truebot-commit-dockerfile')
    expect(clientSrc).toContain('truebot.builder.conversation')
    expect(clientSrc).toContain("source: 'truebotBuilder'")
    expect(clientSrc).toContain('真隔离自包含模式（0 宿主机业务目录与二进制挂载）')
    expect(clientSrc).toContain('网关透明网络 / CA 注入')
    expect(templatesSrc).toContain('零宿主机文件挂载 · 网关透明代注入 GitHub 权限，明文 Token 不进容器')
  })

  it('registers its client bundle loader id and cordis patch under the package.json name', async () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { name: string }
    const patch = readFileSync(join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8')
    const { default: configs } = await import('../tsdown.config.ts') as { default: Array<{ outputOptions?: { banner?: string } }> }
    const clientConfig = configs.find(config => config.outputOptions?.banner)
    expect(patch).toMatch(new RegExp(`^\\s+name:\\s+${pkg.name}\\s*$`, 'm'))
    expect(clientConfig?.outputOptions?.banner).toContain(`window.__ModuleLoader__.load({ id: ${JSON.stringify(pkg.name)},`)
  })
})

describe('filterRecommendedAllow', () => {
  const policy = {
    groups: { 'pkg-npm': { rules: ['npm'] }, models: {}, control: {}, 'gh-bundle': { rules: ['gh-raw'] } },
    domains: { npm: { hosts: ['registry.npmjs.org'] }, 'gh-raw': { hosts: ['api.github.com'] }, 'gh-inj': { hosts: ['github.com'], inject: 'gh-git' } },
    routes: { 'llm-proxy': {} },
    destinations: { 'db-lan': {} },
  }

  it('keeps known groups/domains/routes/destinations and drops unknown names', () => {
    expect(filterRecommendedAllow(policy, ['pkg-npm', 'npm', 'llm-proxy', 'db-lan', 'nope', 'gh-inj']))
      .toEqual(['pkg-npm', 'npm', 'llm-proxy', 'db-lan', 'gh-inj'])
  })

  it('drops auto grants and GitHub-shadowing rules', () => {
    expect(filterRecommendedAllow(policy, ['models', 'control', 'github-push', 'gh-raw', 'gh-bundle', 'github', 'npm']))
      .toEqual(['npm'])
  })

  it('dedupes, caps at 16 and tolerates empty input', () => {
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`d${i}`, {}]))
    const names = Object.keys(many)
    expect(filterRecommendedAllow({ destinations: many }, ['d0', 'd0', ...names])).toEqual(names.slice(0, 16))
    expect(filterRecommendedAllow(null, ['npm'])).toEqual([])
    expect(filterRecommendedAllow(policy, undefined)).toEqual([])
  })
})

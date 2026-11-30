/** The minimal VM's daemon (daemon/daemon.mjs): token check, JSON-RPC passed to its dsh process, MCP relayed to the hub. */
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect, createServer as createNetServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DaemonWorkers } from '../src/executor/daemon-workers.ts'

const DAEMON = join(import.meta.dirname, '../daemon/daemon.mjs')
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const made: { dir: string; child: ChildProcess }[] = []
afterEach(() => { for (const { dir, child } of made.splice(0)) { child.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }) } })

async function start(extra: string[] = [], childCode = '') {
  const dir = mkdtempSync(join(tmpdir(), 'sa-daemon-'))
  mkdirSync(join(dir, 'work')); mkdirSync(join(dir, '.superagent'))
  // A stand-in for `dsh --profile acp`: answers each request with the method it got.
  const fake = join(dir, 'fake-dsh.mjs')
  writeFileSync(fake, "let b='';process.stdin.on('data',d=>{b+=d;let i;while((i=b.indexOf('\\n'))>=0){const l=b.slice(0,i);b=b.slice(i+1);const m=JSON.parse(l);if(m.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{echo:m.method}})+'\\n')}})\n")
  if (childCode) writeFileSync(fake, childCode)
  // A stand-in for gh: notes that it ran, prints its arguments.
  const gh = join(dir, 'fake-gh')
  writeFileSync(gh, `#!/bin/sh\necho ran >> ${JSON.stringify(join(dir, 'gh-ran'))}\necho "$@"\n`, { mode: 0o755 })
  writeFileSync(join(dir, 'hash'), createHash('sha256').update('right-token').digest('hex'))
  const port = 20000 + Math.floor(Math.random() * 20000), mcp = port + 1
  const child = spawn(process.execPath, [DAEMON, '--port', String(port), '--mcp-port', String(mcp), '--token-hash', join(dir, 'hash'), '--profile', 'acp', ...extra],
    { env: { ...process.env, HOME: dir, DSH_BIN: fake, GH_BIN: gh }, stdio: 'ignore' })
  made.push({ dir, child })
  for (let i = 0; i < 50; i++) { if (await new Promise(ok => { const s = connect(port, '127.0.0.1'); s.once('connect', () => { s.destroy(); ok(true) }); s.once('error', () => ok(false)) })) break; await sleep(100) }
  return { port, mcp, dir }
}
function open(port: number, token: string) {
  const sock: Socket = connect(port, '127.0.0.1'); const lines: any[] = []; let buf = ''
  sock.on('error', () => {})
  sock.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1) } })
  sock.on('connect', () => sock.write(`${JSON.stringify({ auth: token })}\n`))
  const until = async (test: (m: any) => boolean) => { for (let i = 0; i < 100; i++) { const m = lines.find(test); if (m) return m; await sleep(100) } throw new Error(`no such line in ${JSON.stringify(lines)}`) }
  return { sock, lines, until }
}

it('refuses a wrong token and closes; a right one gets ready and its JSON-RPC reaches the dsh process', async () => {
  const { port } = await start()
  const bad = open(port, 'wrong')
  expect(await bad.until(m => m.daemon === 'denied')).toBeTruthy()
  const hub = open(port, 'right-token')
  const ready = await hub.until(m => m.daemon === 'ready')
  expect(ready.profile).toBe('acp')
  hub.sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'session/new', params: {} })}\n`)
  expect((await hub.until(m => m.id === 7)).result).toEqual({ echo: 'session/new' })
  hub.sock.destroy(); bad.sock.destroy()
})
it('forwards steering to vm-env, deduplicates and clears requests when the child exits', async () => {
  const vmEnv = new URL('../src/vm-env.ts', import.meta.url).href
  const { port } = await start([], `
    import { apply } from ${JSON.stringify(vmEnv)}
    const agent = { status: 'running', steer(message) {
      if (!Object.isFrozen(message.content[0]) || !Object.isFrozen(message.source)) throw Error('mutable message')
      if (message.id !== 'dsh-superagent:req') throw Error('unstable id')
      this.status = 'idle'
    } }
    agent.ctx = { tools: { guard(check) {
      if (!check({ name: 'write' })) throw Error('write was not denied')
      return () => {}
    } } }
    apply({ shellEnv: { register() {} }, on() {}, get: () => ({ get: id => id === 'active' ? agent : id === 'cancelling' ? cancelling : undefined }) })
    const cancelling = { ...agent, phase: { abort: { signal: { aborted: true } } } }
    process.send(null)
    process.prependListener('message', frame => { if (frame.text === 'exit' || frame.reason === 'exit') process.exit(0) })
  `)
  const hub = open(port, 'right-token')
  try {
    expect(await hub.until(m => m.daemon === 'ready')).toMatchObject({ capabilities: { steer: true, policy: true } })
    hub.sock.write(`${JSON.stringify({ daemon: 'policy', id: 'policy', sessionId: 'active', deny: ['write'] })}\n`)
    expect(await hub.until(m => m.daemon === 'policy-answer' && m.id === 'policy')).toMatchObject({ applied: true })
    const steer = (id: string, sessionId: string, requestId: string, text = 'new instructions') => {
      hub.sock.write(`${JSON.stringify({ daemon: 'steer', id, sessionId, requestId, text })}\n`)
      return hub.until(m => m.daemon === 'steer-answer' && m.id === id)
    }
    expect(await steer('1', 'missing', 'req')).toMatchObject({ delivered: false, reason: 'not-loaded' })
    expect(await steer('cancelled', 'cancelling', 'req')).toMatchObject({ delivered: false, reason: 'idle' })
    expect(await steer('2', 'active', 'req')).toMatchObject({ delivered: true })
    expect(await steer('3', 'active', 'req')).toMatchObject({ delivered: true, duplicate: true })
    expect(await steer('4', 'active', 'new')).toMatchObject({ delivered: false, reason: 'idle' })
    hub.sock.write(`${JSON.stringify({ daemon: 'policy', id: 'policy-exit', sessionId: 'active', deny: ['write'], reason: 'exit' })}\n`)
    expect(await hub.until(m => m.daemon === 'policy-answer' && m.id === 'policy-exit')).toMatchObject({ applied: false, reason: 'child-exited' })
  } finally { hub.sock.destroy() }
}, 15_000)
it.each(['accepted', 'idle', 'old daemon', 'disconnected', 'timeout', 'repeated timeout'])('delivers an active ACP turn follow-up with %s', async scenario => {
  const retry = ['disconnected', 'timeout', 'repeated timeout'].includes(scenario)
  const accepted = scenario === 'accepted' || scenario === 'disconnected' || scenario === 'timeout'
  let attempts = 0
  const startTurn = Promise.withResolvers<void>()
  const frames: Record<string, unknown>[] = []
  let release: (() => void) | undefined
  const server = createNetServer(socket => {
    let buffer = ''
    socket.on('data', chunk => {
      buffer += chunk.toString()
      for (let nl; (nl = buffer.indexOf('\n')) >= 0;) {
        const m: Record<string, unknown> = JSON.parse(buffer.slice(0, nl))
        buffer = buffer.slice(nl + 1)
        frames.push(m)
        const answer = (value: object) => socket.write(`${JSON.stringify(value)}\n`)
        if (m.auth) answer({ daemon: 'ready', boot: 'boot', starts: 1, ...(scenario !== 'old daemon' && { capabilities: { steer: true } }) })
        if (m.method === 'session/new') answer({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'acp' } })
        if (m.method === 'session/prompt') {
          const finish = () => answer({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
          if (!release) { release = finish; startTurn.resolve() } else finish()
        }
        if (m.daemon === 'steer') {
          attempts++
          if (scenario === 'disconnected' && attempts === 1) { socket.destroy(); continue }
          const delivered = accepted && (!retry || attempts > 1)
          const reason = !delivered ? scenario.endsWith('timeout') ? 'timeout' : 'idle' : undefined
          answer({ daemon: 'steer-answer', id: m.id, delivered, duplicate: delivered && retry, reason })
        }
      }
    })
    socket.on('error', () => {})
  })
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  const dir = mkdtempSync(join(tmpdir(), 'sa-steer-'))
  const tokenFile = join(dir, 'token')
  writeFileSync(tokenFile, 'test-token')
  const env = { id: 'vm', dsh: { port: (server.address() as AddressInfo).port, tokenFile }, transport: { kind: 'truebot' } }
  const lifetime = new AbortController()
  const user = vi.fn()
  const workers = new DaemonWorkers({ stateDir: dir, lifetime: lifetime.signal, environments: () => [env],
    ticket: () => ({ id: 'ticket', title: 'Ticket', execution: { directory: '/work/ticket' }, inputs: [], assignments: [{ id: 'assignment', state: 'running' }] }),
    mirror: { started() {}, ended() {}, user }, idle() {}, log() {}, restarted() {},
  } as unknown as ConstructorParameters<typeof DaemonWorkers>[0])
  try {
    await workers.prompt(env as never, 'worker-ticket', 'original', 'start')
    await startTurn.promise
    expect(workers.canSteer(env as never)).toBe(scenario !== 'old daemon')
    const delivery = workers.prompt(env as never, 'worker-ticket', 'follow-up', 'correct course', 'steer')
    if (scenario === 'repeated timeout') await expect(delivery).rejects.toThrow('Could not confirm steer delivery')
    else await delivery
    expect(frames.filter(m => m.daemon === 'steer').map(m => m.requestId)).toEqual(
      Array.from({ length: scenario === 'old daemon' ? 0 : retry ? 2 : 1 }, () => 'follow-up'))
    expect(frames.filter(m => m.method === 'session/prompt')).toHaveLength(1)
    if (accepted) expect(user).toHaveBeenCalledExactlyOnceWith('vm', 'worker-ticket', 'correct course', 'dsh-superagent:follow-up')
    else expect(user).not.toHaveBeenCalled()
    if (scenario !== 'disconnected') release?.()
    if (scenario === 'idle' || scenario === 'old daemon') await vi.waitFor(() => expect(frames.filter(m => m.method === 'session/prompt')).toHaveLength(2))
  } finally {
    lifetime.abort()
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
it('relays an MCP request from the box to the hub and answers it with the hub\'s reply', async () => {
  const { port, mcp } = await start()
  const hub = open(port, 'right-token')
  await hub.until(m => m.daemon === 'ready')
  const reply = fetch(`http://127.0.0.1:${mcp}/mcp/key-0123456789`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) })
  const frame = await hub.until(m => m.daemon === 'mcp')
  expect(frame.key).toBe('key-0123456789'); expect(frame.body.method).toBe('tools/list')
  hub.sock.write(`${JSON.stringify({ daemon: 'mcp-answer', id: frame.id, body: { result: { tools: [] } } })}\n`)
  expect(await (await reply).json()).toEqual({ jsonrpc: '2.0', id: 3, result: { tools: [] } })
  hub.sock.destroy()
})
it('runs the VM\'s gh for the hub only as `gh pr list`; anything else is refused before gh runs', async () => {
  const { port, dir } = await start()
  const hub = open(port, 'right-token')
  await hub.until(m => m.daemon === 'ready')
  hub.sock.write(`${JSON.stringify({ daemon: 'gh', id: 'g1', args: ['pr', 'merge', '4'] })}\n`)
  expect(await hub.until(m => m.daemon === 'gh' && m.id === 'g1')).toMatchObject({ ok: false, stderr: 'only gh pr list' })
  expect(existsSync(join(dir, 'gh-ran'))).toBe(false)
  hub.sock.write(`${JSON.stringify({ daemon: 'gh', id: 'g2', args: ['pr', 'list', '--head', 'superagent/x', '--json', 'number,url,state'] })}\n`)
  expect(await hub.until(m => m.daemon === 'gh' && m.id === 'g2')).toMatchObject({ ok: true, stdout: 'pr list --head superagent/x --json number,url,state\n' })
  expect(readFileSync(join(dir, 'gh-ran'), 'utf8')).toBe('ran\n')
  hub.sock.destroy()
})
it('with --box, claims its own port through the gateway\'s control route (the hub needs no exec)', async () => {
  const seen: { url: string; body: string }[] = []
  const gateway = createServer((req, res) => { let body = ''; req.on('data', d => { body += d }); req.on('end', () => { seen.push({ url: `${req.method} ${req.url}`, body }); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"host":3109}') }) })
  await new Promise<void>(ok => gateway.listen(0, '127.0.0.1', ok))
  try {
    const { port } = await start(['--box', 'mt', '--gateway', `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`])
    for (let i = 0; i < 50 && !seen.length; i++) await sleep(100)
    expect(seen).toEqual([{ url: 'POST /control/boxes/mt/ports', body: JSON.stringify({ port }) }])
  } finally { gateway.close() }
})
describe('the hub\'s stream to a VM (DaemonWorkers)', () => {
  /** A port that counts connections and answers any token with `denied`, keeping its end open. */
  async function denyingPort() {
    const seen = { opened: 0, closedByHub: 0 }
    const server = createNetServer(sock => {
      seen.opened++
      sock.on('data', () => sock.write(`${JSON.stringify({ daemon: 'denied' })}\n`))
      sock.on('end', () => { seen.closedByHub++; sock.end() }); sock.on('error', () => {})
    })
    await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
    return { seen, server, port: (server.address() as AddressInfo).port }
  }
  function workers(envs: object[], logs: any[]) {
    const dir = mkdtempSync(join(tmpdir(), 'sa-dw-')); made.push({ dir, child: spawn('true') })
    const life = new AbortController(); stops.push(() => life.abort())
    return new DaemonWorkers({ stateDir: dir, lifetime: life.signal, environments: () => envs, log: (e: object) => logs.push(e) } as never)
  }
  const stops: (() => void)[] = []
  afterEach(() => { for (const stop of stops.splice(0)) stop() })
  it('opens no connection while its token file is missing, and closes one the daemon refuses', async () => {
    const { seen, server, port } = await denyingPort()
    try {
      const dir = mkdtempSync(join(tmpdir(), 'sa-tok-')); made.push({ dir, child: spawn('true') })
      const env = { id: 'vmx', dsh: { port, tokenFile: join(dir, 'token') }, transport: { kind: 'truebot', box: 'vmx' } }
      const logs: any[] = []; workers([env], logs).follow(env as never)
      await sleep(1500)
      expect(logs.some(e => e.event === 'daemon-connect-failed' && /ENOENT/.test(e.error))).toBe(true)
      expect(seen.opened).toBe(0)
      writeFileSync(join(dir, 'token'), 'wrong\n')
      for (let i = 0; i < 40 && !seen.closedByHub; i++) await sleep(100)
      expect(seen.opened).toBeGreaterThan(0)
      expect(seen.closedByHub).toBe(seen.opened)
    } finally { server.close() }
  })
  it('stops reconnecting to a VM that left the environments or was forgotten (its old port may be another box\'s)', async () => {
    const { seen, server, port } = await denyingPort()
    const dir = mkdtempSync(join(tmpdir(), 'sa-tok-')); made.push({ dir, child: spawn('true') }); writeFileSync(join(dir, 'token'), 'wrong\n')
    try {
      const env = { id: 'gone', dsh: { port, tokenFile: join(dir, 'token') }, transport: { kind: 'truebot', box: 'gone' } }
      const envs: object[] = [env], logs: any[] = []
      const dw = workers(envs, logs); dw.follow(env as never)
      for (let i = 0; i < 40 && !seen.opened; i++) await sleep(100)
      envs.length = 0
      for (let i = 0; i < 300 && !logs.some(e => e.event === 'daemon-forgotten'); i++) await sleep(100)
      expect(logs.some(e => e.event === 'daemon-forgotten' && e.environment === 'gone')).toBe(true)
      const after = seen.opened; await sleep(2500); expect(seen.opened).toBe(after)
      envs.push(env); dw.follow(env as never)
      for (let i = 0; i < 40 && seen.opened === after; i++) await sleep(100)
      dw.forget('gone')
      const forgotten = seen.opened; await sleep(9000); expect(seen.opened - forgotten).toBeLessThanOrEqual(1)
    } finally { server.close() }
  }, 60_000)
  it('keeps a VM it follows before its saved settings show it (a VM just made), when it shows up within the grace', async () => {
    const { seen, server, port } = await denyingPort()
    const dir = mkdtempSync(join(tmpdir(), 'sa-tok-')); made.push({ dir, child: spawn('true') }); writeFileSync(join(dir, 'token'), 'wrong\n')
    try {
      const env = { id: 'fresh', dsh: { port, tokenFile: join(dir, 'token') }, transport: { kind: 'truebot', box: 'fresh' } }
      const envs: object[] = [], logs: any[] = []
      workers(envs, logs).follow(env as never)
      await sleep(3000); envs.push(env)
      const before = seen.opened; await sleep(16000)
      expect(logs.some(e => e.event === 'daemon-forgotten')).toBe(false)
      expect(seen.opened).toBeGreaterThan(before)
    } finally { server.close() }
  }, 30_000)
})
describe('a VM Session\'s step events (11-18)', () => {
  it('go to the mirror of the Session they name (_dsh_superagent/event), by this host\'s Session id; another VM\'s or Session\'s do not', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-dw-')); made.push({ dir, child: spawn('true') })
    writeFileSync(join(dir, 'daemon-sessions.json'), JSON.stringify({ 'm1/worker-t1': { acp: 'acp-1', cwd: '/w', ticketId: 't1', role: 'worker', key: 'k' } }))
    const got: unknown[][] = []
    const life = new AbortController()
    const workers = new DaemonWorkers({ stateDir: dir, lifetime: life.signal, environments: () => [], log: () => {},
      mirror: { started() {}, ended() {}, event: (...args: unknown[]) => { got.push(args) } } } as never)
    const link = { env: { id: 'm1' }, jobs: { update() {} }, turns: new Map(), pending: new Map() }
    const data = { callId: 'c1', name: 'bash', arguments: '{}' }
    ;(workers as any).receive(link, { jsonrpc: '2.0', method: '_dsh_superagent/event', params: { sessionId: 'acp-1', type: 'tool/call', data } })
    ;(workers as any).receive(link, { jsonrpc: '2.0', method: '_dsh_superagent/event', params: { sessionId: 'acp-other', type: 'tool/call', data } })
    ;(workers as any).receive({ ...link, env: { id: 'm2' } }, { jsonrpc: '2.0', method: '_dsh_superagent/event', params: { sessionId: 'acp-1', type: 'tool/call', data } })
    life.abort()
    expect(got).toEqual([['m1', 'worker-t1', 'tool/call', data]])
    expect(readFileSync(join(dir, 'daemon-events', 'm1', 'worker-t1.ndjson'), 'utf8')).toMatch(/"event":"tool\/call"/)
  })
})

describe('a VM whose box was deleted outside the hub', () => {
  it('is dropped once truebot answers 404 for its box: gone is called once, nothing reconnects, the failure is not logged again and again', async () => {
    const asked: string[] = []
    const truebot = createServer((req, res) => { asked.push(`${req.method} ${req.url}`); res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"no such box"}') })
    await new Promise<void>(ok => truebot.listen(0, '127.0.0.1', ok))
    const { seen, server, port } = await (async () => {
      const seen = { opened: 0 }
      const server = createNetServer(sock => { seen.opened++; sock.destroy() })
      await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
      return { seen, server, port: (server.address() as AddressInfo).port }
    })()
    const dir = mkdtempSync(join(tmpdir(), 'sa-gone-')); made.push({ dir, child: spawn('true') })
    writeFileSync(join(dir, 'admin'), 'admin-token\n'); writeFileSync(join(dir, 'token'), 'daemon-token\n')
    try {
      const env = { id: 'vmg', dsh: { port, tokenFile: join(dir, 'token') },
        transport: { kind: 'truebot', url: `http://127.0.0.1:${(truebot.address() as AddressInfo).port}`, tokenFile: join(dir, 'admin'), box: 'vmg' } }
      const logs: any[] = [], gone: string[] = [], life = new AbortController()
      const dw = new DaemonWorkers({ stateDir: dir, lifetime: life.signal, environments: () => [env], log: (e: object) => logs.push(e), gone: (e: { id: string }, reason: string) => gone.push(`${e.id}: ${reason}`) } as never)
      dw.follow(env as never)
      for (let i = 0; i < 50 && !gone.length; i++) await sleep(100)
      expect(gone).toEqual(['vmg: box vmg is not in truebot (404)'])
      expect(logs.filter(e => e.event === 'vm-gone')).toHaveLength(1)
      expect(asked).toContain('GET /v1/boxes/vmg')
      const opened = seen.opened; await sleep(3000)
      expect(seen.opened).toBe(opened)
      expect(logs.filter(e => e.event === 'daemon-connect-failed').length).toBeLessThanOrEqual(2)
      life.abort()
    } finally { server.close(); truebot.close() }
  }, 20_000)
})

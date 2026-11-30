// dsh-superagent VM daemon. The box runs it as its entry command.
// No dependencies. It runs from the bundle installed in the box.
//
//   node daemon.mjs --port 3082 --token-hash <file> --profile acp [--mcp-port 3083]
//
// - Listens on 0.0.0.0:<port> for the hub, which reaches it only through the gateway's forward of 127.0.0.1:310x (boxes are
//   isolated from one another). The first line of a connection must be {"auth":"<token>"} within 5 s; its sha256 must equal
//   the file's, else {"daemon":"denied"} and the connection closes. Nothing else is read before that. One hub at a time: a
//   newer authenticated connection replaces the older one.
// - Runs one resident `dsh --profile <profile>` (ACP, JSON-RPC over stdio) and restarts it when it exits. Lines with
//   "jsonrpc" pass straight through both ways. Lines the process writes while no hub is attached are kept (up to 5000) and
//   replayed to the next hub, so a reply to a request sent before a disconnect still arrives.
// - Serves MCP over HTTP on 127.0.0.1:<mcp-port>/mcp/<key> for the box's own ACP sessions: each request is sent to the hub
//   as {"daemon":"mcp", id, key, body} and answered with the hub's {"daemon":"mcp-answer", id, body}. So a worker's
//   orchestrator_* tools run on the hub with the hub's answer, while nothing in the box connects to the hub.
// - {"daemon":"status"} from the hub is answered with this daemon's boot id, the dsh process, and memory.
import { createServer } from 'node:net'
import { createServer as createHttp } from 'node:http'
import { spawn } from 'node:child_process'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync, appendFileSync } from 'node:fs'

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback }
const BOX = arg('box'), GATEWAY = arg('gateway', 'http://172.30.0.1:3427')
const PORT = Number(arg('port', '3082')), MCP_PORT = Number(arg('mcp-port', '3083')), PROFILE = arg('profile', 'acp'), HASH = arg('token-hash')
const HOME = process.env.HOME ?? '/tmp', BOOT = randomUUID(), LOG = `${HOME}/.superagent/daemon.log`
const DSH = process.env.DSH_BIN ?? '/usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js'
const versionOf = file => { try { return String(JSON.parse(readFileSync(file, 'utf8')).version) } catch { return null } }
// What this daemon runs: the DSH of the box's runtime, and the release it comes from (read once: a restart loads a new one).
const RUNS = { dsh: versionOf(DSH.replace(/lib\/bin\.js$/, 'package.json')), superagent: versionOf(new URL('../package.json', import.meta.url)) }
const log = line => { try { appendFileSync(LOG, `${new Date().toISOString()} ${BOOT.slice(0, 8)} ${line}\n`) } catch {} }
if (!HASH) { console.error('daemon: --token-hash is required'); process.exit(2) }
const want = () => Buffer.from(readFileSync(HASH, 'utf8').trim(), 'hex')

let child = null, starts = 0, hub = null, backlog = []
const toHub = line => { if (hub) hub.write(line + '\n'); else { backlog.push(line); if (backlog.length > 5000) backlog.shift() } }
const frame = value => toHub(JSON.stringify({ daemon: value.daemon, ...value }))
const pendingIpc = new Map()
function finishIpc(id, result) {
  const pending = pendingIpc.get(id)
  if (!pending) return
  pendingIpc.delete(id)
  clearTimeout(pending.timer)
  frame({ daemon: `${pending.kind}-answer`, id, ...result })
}

function ipcFailure(kind, reason) {
  return { ...(kind === 'policy' ? { applied: false } : { delivered: false }), reason }
}

function startChild() {
  starts++
  const me = spawn(process.execPath, [DSH, '--profile', PROFILE], { cwd: `${HOME}/work`, env: { ...process.env, HOME }, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] })
  child = me
  log(`dsh pid ${me.pid} (start ${starts})`)
  let out = ''
  me.stdout.on('data', d => { out += d; let i; while ((i = out.indexOf('\n')) >= 0) { const line = out.slice(0, i); out = out.slice(i + 1); if (line.trim()) toHub(line) } })
  me.stderr.on('data', d => { try { appendFileSync(`${HOME}/.superagent/dsh-${PROFILE}.stderr`, d) } catch {} })
  const clearIpc = () => {
    for (const [id, pending] of pendingIpc) if (pending.child === me) finishIpc(id, ipcFailure(pending.kind, 'child-exited'))
  }
  me.on('message', message => {
    if (!message || typeof message !== 'object') return
    const { type, id, delivered, duplicate, applied, reason } = message
    const pending = pendingIpc.get(id)
    if (pending?.child !== me || type !== `dsh-superagent:${pending.kind}-result`) return
    finishIpc(id, pending.kind === 'policy' ? { applied, reason } : { delivered, duplicate, reason })
  })
  me.on('disconnect', clearIpc)
  me.on('error', clearIpc)
  me.on('exit', (code, signal) => {
    clearIpc()
    log(`dsh pid ${me.pid} exited ${code ?? signal}`)
    if (child === me) child = null
    frame({ daemon: 'child-exit', code, signal, starts })
    setTimeout(() => { if (!child) startChild() }, 1000)
  })
}

// ── the hub's connection ─────────────────────────────────────────────────────────────────────────────────────────────────
const pendingMcp = new Map()
function fromHub(line) {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.jsonrpc) { if (child) child.stdin.write(line + '\n'); else frame({ daemon: 'no-process', id: m.id ?? null }); return }
  if (m.daemon === 'steer' || m.daemon === 'policy') {
    const { daemon: kind, id, sessionId, requestId, text, deny, reason } = m
    if (typeof id !== 'string' || typeof sessionId !== 'string' || pendingIpc.has(id)) return
    if (kind === 'steer' ? typeof requestId !== 'string' || typeof text !== 'string'
      : !Array.isArray(deny) || !deny.every(name => typeof name === 'string') || (reason !== undefined && typeof reason !== 'string')) return
    const target = child
    if (!target?.connected) { frame({ daemon: `${kind}-answer`, id, ...ipcFailure(kind, 'unavailable') }); return }
    const timer = setTimeout(() => finishIpc(id, ipcFailure(kind, 'timeout')), 10_000)
    pendingIpc.set(id, { kind, child: target, timer })
    const payload = kind === 'policy' ? { deny, reason } : { requestId, text }
    target.send({ type: `dsh-superagent:${kind}`, id, sessionId, ...payload }, error => {
      if (error && pendingIpc.get(id)?.timer === timer) finishIpc(id, ipcFailure(kind, 'child-exited'))
    })
    return
  }
  if (m.daemon === 'mcp-answer') { const p = pendingMcp.get(m.id); if (p) { pendingMcp.delete(m.id); p(m) } return }
  if (m.daemon === 'gh') {
    // Only `gh pr list …`: the hub follows a ticket's PR through the VM's gh (the gateway injects the token; the hub has none).
    const args = Array.isArray(m.args) ? m.args.map(String) : []
    if (args[0] !== 'pr' || args[1] !== 'list') { frame({ daemon: 'gh', id: m.id, ok: false, stderr: 'only gh pr list' }); return }
    const gh = spawn(process.env.GH_BIN || '/usr/local/bin/gh', args, { env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 })
    let stdout = '', stderr = ''
    gh.stdout.on('data', d => { stdout += d }); gh.stderr.on('data', d => { stderr += d })
    gh.on('error', error => frame({ daemon: 'gh', id: m.id, ok: false, stderr: String(error) }))
    gh.on('close', code => frame({ daemon: 'gh', id: m.id, ok: code === 0, stdout: stdout.slice(0, 1 << 20), stderr: stderr.slice(0, 4000) }))
    return
  }
  if (m.daemon === 'status') {
    let memory = null
    try { const info = readFileSync('/proc/meminfo', 'utf8'); const kb = k => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(info)?.[1] ?? NaN) * 1024
      memory = { usedBytes: kb('MemTotal') - kb('MemAvailable'), totalBytes: kb('MemTotal') } } catch {}
    let rss = null
    try { if (child?.pid) rss = Number(/^VmRSS:\s+(\d+)/m.exec(readFileSync(`/proc/${child.pid}/status`, 'utf8'))?.[1]) * 1024 } catch {}
    frame({ daemon: 'status', id: m.id, boot: BOOT, running: RUNS, starts, pid: child?.pid ?? null, memory, rssBytes: rss, daemonRssBytes: process.memoryUsage().rss })
  }
}
function serve(sock) {
  let authed = false, buf = ''
  const peer = `${sock.remoteAddress}:${sock.remotePort}`
  const timer = setTimeout(() => { if (!authed) { log(`no auth from ${peer} in 5 s`); sock.destroy() } }, 5000)
  sock.setNoDelay?.(true)
  sock.on('data', d => {
    buf += d
    if (!authed && buf.length > 4096 && !buf.includes('\n')) { sock.destroy(); return }
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1)
      if (!authed) {
        let ok = false
        try { const got = createHash('sha256').update(String(JSON.parse(line).auth ?? '')).digest(); const w = want(); ok = got.length === w.length && timingSafeEqual(got, w) } catch {}
        if (!ok) { log(`denied ${peer}`); sock.end(JSON.stringify({ daemon: 'denied' }) + '\n'); buf = ''; return }
        authed = true; clearTimeout(timer)
        if (hub && hub !== sock) hub.end(JSON.stringify({ daemon: 'replaced' }) + '\n')
        hub = sock
        const replay = backlog; backlog = []
        sock.write(JSON.stringify({ daemon: 'ready', boot: BOOT, starts, pid: child?.pid ?? null, profile: PROFILE, replayed: replay.length, capabilities: { steer: true, policy: true } }) + '\n')
        for (const l of replay) sock.write(l + '\n')
        log(`hub ${peer} attached, replayed ${replay.length}`)
        continue
      }
      fromHub(line)
    }
  })
  sock.on('close', () => { clearTimeout(timer); if (hub === sock) { hub = null; log(`hub ${peer} detached`) } })
  sock.on('error', () => {})
}
createServer(serve).listen(PORT, '0.0.0.0', () => { log(`listening on ${PORT}; mcp on 127.0.0.1:${MCP_PORT}`); if (BOX) void claim() })
// The box publishes its own port through the gateway's control route (it holds the control grant): the hub needs no exec.
async function claim() {
  for (let i = 0; i < 24; i++) {
    try {
      const res = await fetch(`${GATEWAY}/control/boxes/${BOX}/ports`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ port: PORT }) })
      const text = await res.text(); log(`port claim ${res.status} ${text.slice(0, 200)}`); if (res.ok) return
    } catch (error) { log(`port claim failed: ${error}`) }
    await new Promise(resolve => setTimeout(resolve, 5000))
  }
}

// ── MCP over HTTP for the box's own sessions, answered by the hub ──────────────────────────────────────────────────────
const mcpServer = createHttp((req, res) => {
  const key = /^\/mcp\/([A-Za-z0-9_-]{8,128})$/.exec(new URL(req.url ?? '/', 'http://x').pathname)?.[1]
  if (!key) { res.writeHead(404); res.end(); return }
  if (req.method === 'DELETE') { res.writeHead(200); res.end(); return }
  if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
  let body = ''
  req.on('data', d => { body += d; if (body.length > 4 << 20) req.destroy() })
  req.on('end', () => {
    let message; try { message = JSON.parse(body) } catch { res.writeHead(400); res.end(); return }
    // Notifications and responses need no answer.
    if (Array.isArray(message) || message.id === undefined || message.id === null) { res.writeHead(202); res.end(); return }
    const id = randomUUID()
    const timer = setTimeout(() => { if (pendingMcp.delete(id)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32001, message: 'the hub did not answer in 20 minutes' } })) } }, 20 * 60_000)
    pendingMcp.set(id, answer => {
      clearTimeout(timer)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...answer.body?.error ? { error: answer.body.error } : { result: answer.body?.result ?? {} } }))
    })
    frame({ daemon: 'mcp', id, key, body: message })
  })
})
// Wait for the loopback MCP port to be released when restarting.
mcpServer.on('error', error => { log(`mcp listen: ${error.code ?? error}`); if (error.code === 'EADDRINUSE') setTimeout(() => mcpServer.listen(MCP_PORT, '127.0.0.1'), 500) })
mcpServer.listen(MCP_PORT, '127.0.0.1')

startChild()
process.on('SIGTERM', () => { child?.kill('SIGTERM'); setTimeout(() => process.exit(0), 3000) })

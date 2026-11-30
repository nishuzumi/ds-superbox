/**
 * Workers in a minimal VM (prototype, 11-13 17:3x): the VM runs only daemon/daemon.mjs, a resident `dsh --profile acp`
 * behind a token-checked TCP stream to the VM's published loopback port.
 *   - ACP JSON-RPC (dsh-acp, ACP v1): session/new, session/resume, session/prompt, session/cancel; session/update notifications;
 *     session/request_permission answered with the first allow option (the worker runs danger-full-access in its VM).
 *   - the daemon's MCP relay: the worker Session's MCP server "hub" is http://127.0.0.1:3083/mcp/<key> in the VM, whose
 *     requests the daemon forwards here; tools/call runs this host's worker tool for the key's ticket, as a local worker's
 *     call would, so orchestrator_report gets the hub's real answer (a refused report says why).
 *   - the ACP extension notification `_dsh_superagent/event` (src/vm-env.ts): the VM Session's step events, for its mirror.
 *   - status frames (boot id, dsh process, memory) every 10 s; 25 s of silence drops the stream and reconnects.
 * A new daemon boot or a restarted dsh process is a restart: the Sessions are resumed (session/resume) before their next use,
 * and DshExecutor.boxRestarted resumes the running tickets. ACP Session ids are the VM's; this host maps its own Session ids
 * (worker-<ticket>, review-…) to them in <stateDir>/daemon-sessions.json, with each worker Session's MCP key.
 */
import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { messageId } from '../app/delivery.ts'
import { watchdogMessage } from '../app/watchdog.ts'
import { liveTicket, ticketStage, type Ticket } from '../core/index.ts'
import type { Environment } from '../policy.ts'
import { boxPulls, type BoxPull } from '../app/box-github.ts'
import { parseReviewVerdict } from '../app/review-gate.ts'
import type { BoxVerdict, BoxWorkersHost } from './box-workers.ts'
import { EVENT_NOTIFICATION } from '../vm-env.ts'
import { teamSkill } from '../app/skill-files.ts'
import type { Tool } from '../app/tools/tool.ts'
import { mirrorId, mirrorSessionTitle, truncateMirrorTitle } from './vm-mirror.ts'

export const DAEMON_MCP_PORT = 3083
const HEARTBEAT_MS = 10_000, SILENT_MS = 25_000
/** How long a VM's stream stays down before its tickets show it as unreachable. */
export const DAEMON_UNREACHABLE_MS = 10_000
/** How long a followed VM must be missing from the environments before its stream is given up. */
export const MISSING_MS = 15_000

export interface DaemonStream { readonly stream: Duplex; close(): void }
/** Connects to a VM's published daemon port on loopback. */
export function openStream(env: Environment, signal: AbortSignal): Promise<DaemonStream> {
  if (!env.dsh) return Promise.reject(new Error(`environment ${env.id} has no daemon`))
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port: env.dsh!.port, signal })
    socket.setNoDelay(true)
    socket.once('connect', () => resolve({ stream: socket, close: () => socket.destroy() }))
    socket.once('error', reject)
  })
}

interface SessionPolicy { deny: string[]; reason?: string }
interface Mapped {
  acp: string; cwd: string; key?: string; ticketId: string; role: 'worker' | 'reviewer' | 'teammate'
  roleId?: string; team?: boolean; parentSessionId?: string; policy?: SessionPolicy; audit?: boolean; failed?: boolean
  description?: string
}
const NO_DELEGATION = ['subagent', 'subagent_fork', 'workflow', 'send_message', 'list_agents', 'interrupt_agent']
const NO_WRITE = ['write', 'edit', ...NO_DELEGATION]
interface Pending { ok(value: any): void; no(error: Error): void; method: string; frame?: object; tries?: number }
interface SteerAnswer { delivered: boolean; duplicate?: boolean; reason?: string }
/** How long a request waits, resent each second, for a VM's dsh process the daemon is starting again (11-17). */
export const NO_PROCESS_TRIES = 20
interface Turn { text: string; closing?: string; tools: number; listeners: ((update: any) => void)[] }
interface TurnResult { stop: string; text: string; tools: number; jobs: number }

/**
 * The shell jobs a VM's Sessions left running, read from their ACP stream (11-17): DSH's bash answers a background start
 * with "started background job <id>", and job_output answers with a "[status: …]" line; a job whose read says anything but
 * running, or that was killed, is gone. A turn that ends while its Session still has jobs is not an end there: DSH wakes
 * the worker when they end (BoxWorkers counts them the same way from the box's own DSH). A restarted dsh process has none.
 */
export class JobTracker {
  private readonly calls = new Map<string, { name: string; job?: string }>()
  private readonly jobs = new Map<string, Set<string>>()
  update(acp: string, update: any): void {
    const kind = String(update?.sessionUpdate ?? ''), id = String(update?.toolCallId ?? '')
    if (kind === 'tool_call') this.calls.set(id, { name: String(update.title ?? update.kind ?? ''), ...update.rawInput?.job_id ? { job: String(update.rawInput.job_id) } : {} })
    if (kind !== 'tool_call_update') return
    const call = this.calls.get(id)
    if (call && !call.job && update.rawInput?.job_id) call.job = String(update.rawInput.job_id)
    if (update.status !== 'completed' && update.status !== 'failed') return
    this.calls.delete(id)
    const text = ((update.content ?? []) as any[]).map(item => item?.content?.type === 'text' ? String(item.content.text) : '').join('\n')
    const set = this.jobs.get(acp) ?? new Set<string>()
    const started = /started background job (\S+)/.exec(text)?.[1]
    if (started && update.status === 'completed') set.add(started)
    if (call?.job && (call.name === 'job_kill' || (call.name === 'job_output' && !/\[status: running/.test(text)))) set.delete(call.job)
    if (set.size) this.jobs.set(acp, set); else this.jobs.delete(acp)
  }
  count(acp: string): number { return this.jobs.get(acp)?.size ?? 0 }
  get active(): boolean { return this.jobs.size > 0 }
  clearSession(acp: string): void { this.jobs.delete(acp) }
  clear(): void { this.jobs.clear(); this.calls.clear() }
}

/** One VM's link: its stream, the requests in flight, the Sessions loaded in its current dsh process. */
class Link {
  stream?: DaemonStream
  boot?: string; starts?: number
  capabilities?: { steer?: boolean; policy?: boolean }
  readonly policyPending = new Map<string, (applied: boolean, reason?: string) => void>()
  readonly activePeers = new Set<string>()
  readonly teamWaiters = new Map<string, Set<() => void>>()
  readonly cancelledTeams = new Set<string>()
  readonly steerPending = new Map<string, (answer: SteerAnswer) => void>()
  readonly pending = new Map<string | number, Pending>()
  readonly loaded = new Set<string>()
  readonly queues = new Map<string, Promise<unknown>>()
  readonly turns = new Map<string, Turn>()
  readonly cancelGeneration = new Map<string, number>()
  readonly staleJobs = new Set<string>()
  readonly nativeTelemetry = new Set<string>()
  readonly jobs = new JobTracker()
  readonly statusWaiters = new Map<string, (value: any) => void>()
  readonly ghWaiters = new Map<string, (value: any) => void>()
  lastData = 0
  down?: string
  connected?: Promise<void>
  reload?: Promise<void>
  reloadExited?: () => void
  activating = 0
  lastError?: string; repeats = 0; missingSince?: number
  constructor(public env: Environment) {}
}

/** Runs worker and reviewer sessions through each VM's ACP daemon. */
export class DaemonWorkers {
  private readonly links = new Map<string, Link>()
  private seq = 0
  private map: Record<string, Mapped>
  private readonly file: string
  constructor(private readonly host: BoxWorkersHost) {
    this.file = join(host.stateDir, 'daemon-sessions.json')
    try { this.map = JSON.parse(readFileSync(this.file, 'utf8')) } catch { this.map = {} }
  }
  private save(): void {
    const initialized = Object.fromEntries(Object.entries(this.map).filter(([, session]) => session.acp))
    writeFileSync(this.file, JSON.stringify(initialized, null, 1), { mode: 0o600 })
  }
  private mapKey(env: Environment, sessionId: string): string { return `${env.id}/${sessionId}` }
  hasSession(env: Environment, sessionId: string): boolean { return Boolean(this.map[this.mapKey(env, sessionId)]) }
  canSteer(env: Environment): boolean {
    const link = this.links.get(env.id)
    return Boolean(link?.stream && link.capabilities?.steer === true)
  }
  /** The ACP events of one of this host's Sessions in a VM, as they came: <stateDir>/daemon-events/<env>/<session>.ndjson. */
  eventsFile(envId: string, sessionId: string): string { return join(this.host.stateDir, 'daemon-events', envId, `${sessionId}.ndjson`) }
  private link(env: Environment): Link {
    let link = this.links.get(env.id)
    if (!link) { link = new Link(env); this.links.set(env.id, link); this.keep(link) } else link.env = env
    return link
  }
  down(id: string): string | undefined { return this.links.get(id)?.down }
  /** Holds new ACP requests while a profile reload is in flight. Existing turns and shell jobs take precedence. */
  async reloadWhenIdle(id: string, restart: () => Promise<boolean>): Promise<boolean> {
    const link = this.links.get(id)
    if (!link?.stream || link.reload || link.turns.size || link.pending.size || link.jobs.active || link.activating || link.activePeers.size) return false
    const exit = Promise.withResolvers<boolean>()
    const signal = AbortSignal.any([AbortSignal.timeout(15_000), this.host.lifetime])
    const timedOut = () => exit.resolve(false)
    signal.addEventListener('abort', timedOut, { once: true })
    link.reloadExited = () => exit.resolve(true)
    const reload = link.reload = Promise.resolve().then(async () => {
      this.host.lifetime.throwIfAborted()
      if (await restart() && !await exit.promise) throw new Error('ACP process exit was not confirmed')
    })
    try { await reload; return true }
    finally {
      link.reload = undefined
      link.reloadExited = undefined
      signal.removeEventListener('abort', timedOut)
    }
  }
  follow(env: Environment): void { this.link(env) }
  /** Stops the stream to a VM that is gone: its loop ends, nothing reconnects to its old port (which another box may get). */
  forget(id: string): void {
    const link = this.links.get(id)
    this.links.delete(id)
    link?.stream?.close()
    const keys = Object.keys(this.map).filter(key => key.startsWith(`${id}/`))
    if (!keys.length) return
    for (const key of keys) delete this.map[key]
    this.save()
  }
  start(): () => void { for (const env of this.host.environments()) if (env.dsh) this.link(env); return () => { for (const l of this.links.values()) l.stream?.close(); this.links.clear() } }

  // ── the stream ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Keeps one VM's stream up: connects, authenticates, reconnects with backoff, marks the VM unreachable after a while. */
  private keep(link: Link): void {
    void (async () => {
      let delay = 1000, failingSince: number | undefined
      while (this.links.get(link.env.id) === link && !this.host.lifetime.aborted) {
        // A VM no longer among the environments (removed in the settings; a VM this hub deletes is forgotten at once) is not
        // reconnected to. It must stay missing for MISSING_MS: a VM just made is followed before the saved settings apply.
        if (this.host.environments().some(env => env.id === link.env.id)) link.missingSince = undefined
        else if (Date.now() - (link.missingSince ??= Date.now()) >= MISSING_MS) { this.links.delete(link.env.id); this.host.log({ event: 'daemon-forgotten', environment: link.env.id }); break }
        try {
          await this.connectOnce(link)
          if (link.down) { this.host.log({ event: 'box-reachable', environment: link.env.id, down: link.down }); this.host.reachable?.(link.env, link.down); link.down = undefined }
          failingSince = undefined; delay = 1000
          await new Promise<void>(resolve => link.stream!.stream.once('close', () => resolve()))
          this.host.log({ event: 'daemon-disconnected', environment: link.env.id })
        } catch (error) {
          if (this.host.lifetime.aborted) break
          // The same failure is logged once, then every 30th time (a VM that stays away must not flood the log).
          const text = String(error).slice(0, 200)
          if (text !== link.lastError || ++link.repeats % 30 === 0) this.host.log({ event: 'daemon-connect-failed', environment: link.env.id, error: text, ...text === link.lastError ? { repeats: link.repeats } : {} })
          if (text !== link.lastError) { link.lastError = text; link.repeats = 0 }
          // A box deleted outside this hub (truebot answers 404): its registration is dropped and nothing reconnects.
          const gone = await this.boxGone(link.env).catch(() => undefined)
          if (gone) {
            this.links.delete(link.env.id)
            this.host.log({ event: 'vm-gone', environment: link.env.id, reason: gone })
            this.host.gone?.(link.env, gone)
            break
          }
          failingSince ??= Date.now()
          if (!link.down && Date.now() - failingSince >= DAEMON_UNREACHABLE_MS) {
            link.down = new Date(failingSince).toISOString()
            this.host.log({ event: 'box-unreachable', environment: link.env.id, since: link.down })
            this.host.unreachable?.(link.env, link.down, String(error).slice(0, 200))
          }
          await new Promise(resolve => setTimeout(resolve, delay)); delay = Math.min(delay * 2, 8000)
        }
      }
    })()
  }
  private lastGoneCheck = new Map<string, number>()
  /**
   * Whether a truebot VM's box is gone: truebot answers 404 for it (at most one check every 30 s per VM). Only a definite 404
   * counts: truebot down or slow, or an ssh machine, is never taken as gone.
   */
  private async boxGone(env: Environment): Promise<string | undefined> {
    const t = env.transport as { kind: string; url?: string; tokenFile?: string; box?: string }
    if (t.kind !== 'truebot' || !t.tokenFile || !t.box) return undefined
    if (Date.now() - (this.lastGoneCheck.get(env.id) ?? 0) < 30_000) return undefined
    this.lastGoneCheck.set(env.id, Date.now())
    const res = await fetch(new URL(`/v1/boxes/${t.box}`, t.url ?? 'http://127.0.0.1:3200'), { headers: { authorization: `Bearer ${readFileSync(t.tokenFile, 'utf8').trim()}` }, signal: AbortSignal.timeout(10_000) })
    return res.status === 404 ? `box ${t.box} is not in truebot (404)` : undefined
  }
  private async connectOnce(link: Link): Promise<void> {
    const env = link.env
    // The token first: a stream opened and then left on an error stays half open at the other end (seen 11-13 on sshd).
    const token = readFileSync(env.dsh!.tokenFile, 'utf8').trim()
    const opened = await openStream(env, this.host.lifetime)
    let buf = ''
    const ready = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the daemon did not answer the token in 10 s')), 10_000)
      opened.stream.on('data', (chunk: Buffer) => {
        link.lastData = Date.now()
        buf += chunk.toString('utf8'); let i
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1)
          let m: any; try { m = JSON.parse(line) } catch { continue }
          if (m.daemon === 'ready') { clearTimeout(timer); resolve(m); continue }
          if (m.daemon === 'denied') { clearTimeout(timer); reject(new Error('the daemon refused this host\'s token')); continue }
          this.receive(link, m)
        }
      })
      opened.stream.once('close', () => { clearTimeout(timer); reject(new Error('the daemon closed the stream')) })
      opened.stream.on('error', () => {})
    })
    let hello: any
    try {
      opened.stream.write(`${JSON.stringify({ auth: token })}\n`)
      hello = await ready
    } catch (error) { opened.close(); throw error }
    link.stream = opened
    link.capabilities = { steer: hello.capabilities?.steer === true, policy: hello.capabilities?.policy === true }
    const restarted = link.boot !== undefined && (link.boot !== hello.boot || link.starts !== hello.starts)
    if (link.boot !== hello.boot) for (const [id, p] of link.pending) { link.pending.delete(id); p.no(new Error(`${p.method}: the VM's daemon restarted`)) }
    if (link.boot !== hello.boot || link.starts !== hello.starts) { link.loaded.clear(); link.jobs.clear(); link.nativeTelemetry.clear() }
    link.boot = hello.boot; link.starts = hello.starts
    const planned = restarted && Boolean(link.reloadExited)
    if (restarted) link.reloadExited?.()
    this.host.log({ event: 'daemon-connected', environment: env.id, boot: hello.boot, starts: hello.starts, replayed: hello.replayed })
    if (planned) this.host.log({ event: 'daemon-reloaded', environment: env.id, boot: `${hello.boot}:${hello.starts}` })
    else if (restarted) { this.host.log({ event: 'box-restarted', environment: env.id, boot: `${hello.boot}:${hello.starts}` }); this.host.restarted(env, `${hello.boot}:${hello.starts}`) }
    // Heartbeat: a status request every HEARTBEAT_MS; SILENT_MS without any data drops the stream (the loop reconnects).
    const beat = setInterval(() => {
      if (link.stream !== opened) { clearInterval(beat); return }
      if (Date.now() - link.lastData > SILENT_MS) { clearInterval(beat); opened.close(); return }
      this.write(link, { daemon: 'status', id: `hb-${++this.seq}` })
    }, HEARTBEAT_MS)
    opened.stream.once('close', () => {
      clearInterval(beat)
      if (link.stream !== opened) return
      link.stream = undefined
      for (const finish of link.steerPending.values()) finish({ delivered: false, reason: 'disconnected' })
      for (const finish of link.policyPending.values()) finish(false, 'disconnected')
    })
  }
  private write(link: Link, value: object): void {
    if (!link.stream) throw new Error(`VM ${link.env.id} is not connected`)
    link.stream.stream.write(`${JSON.stringify(value)}\n`)
  }
  private async connected(env: Environment, waitMs = 30_000): Promise<Link> {
    const link = this.link(env)
    for (const until = Date.now() + waitMs; !link.stream; ) {
      if (Date.now() > until) throw new Error(`VM ${env.id} is not reachable${link.down ? ` (since ${link.down})` : ''}`)
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    return link
  }
  private rpc(link: Link, method: string, params: object, timeoutMs = 120_000): Promise<any> {
    if (link.reload) return link.reload.catch(() => {}).then(() => this.rpc(link, method, params, timeoutMs))
    const id = `h${Date.now().toString(36)}-${++this.seq}`
    return new Promise((ok, no) => {
      const timer = setTimeout(() => { if (link.pending.delete(id)) no(new Error(`${method} on ${link.env.id} took more than ${timeoutMs} ms`)) }, timeoutMs)
      const frame = { jsonrpc: '2.0', id, method, params }
      link.pending.set(id, { ok: v => { clearTimeout(timer); ok(v) }, no: e => { clearTimeout(timer); no(e) }, method, frame })
      try { this.write(link, frame) } catch (error) { link.pending.delete(id); clearTimeout(timer); no(error as Error) }
    })
  }
  /** One line from a VM's daemon. */
  private receive(link: Link, m: any): void {
    if (m.daemon === 'steer-answer') {
      link.steerPending.get(m.id)?.({ delivered: m.delivered === true, duplicate: m.duplicate === true, reason: typeof m.reason === 'string' ? m.reason : undefined })
      return
    }
    if (m.daemon === 'policy-answer') {
      link.policyPending.get(m.id)?.(m.applied === true, typeof m.reason === 'string' ? m.reason : undefined)
      return
    }
    if (m.daemon === 'status') { const w = link.statusWaiters.get(m.id); if (w) { link.statusWaiters.delete(m.id); w(m) } return }
    // A request that came while the VM's dsh process was down (it exited; the daemon starts a new one within a second): sent
    // again each second, as the resume after a restart is sent at once; without this it waited for its timeout and failed.
    if (m.daemon === 'no-process') {
      const p = m.id === null || m.id === undefined ? undefined : link.pending.get(m.id)
      if (!p?.frame) return
      if ((p.tries = (p.tries ?? 0) + 1) > NO_PROCESS_TRIES) { link.pending.delete(m.id); p.no(new Error(`${p.method}: the VM's dsh process did not come back in ${NO_PROCESS_TRIES} s`)); return }
      setTimeout(() => { if (link.pending.get(m.id) === p) try { this.write(link, p.frame!) } catch { /* the stream reconnects; the request times out */ } }, 1000).unref?.()
      return
    }
    if (m.daemon === 'gh') { const w = link.ghWaiters.get(m.id); if (w) { link.ghWaiters.delete(m.id); w(m) } return }
    if (m.daemon === 'child-exit') {
      // The VM's dsh process ended; the daemon starts a new one: Sessions must be resumed, requests in flight are gone.
      link.loaded.clear(); link.jobs.clear(); link.nativeTelemetry.clear()
      for (const [id, p] of link.pending) { link.pending.delete(id); p.no(new Error(`${p.method}: the VM's dsh process exited`)) }
      this.host.log({ event: 'daemon-child-exit', environment: link.env.id, code: m.code, signal: m.signal })
      link.starts = (link.starts ?? 0) + 1
      const planned = Boolean(link.reloadExited)
      link.reloadExited?.()
      if (planned) this.host.log({ event: 'daemon-reloaded', environment: link.env.id, boot: `${link.boot}:${link.starts}` })
      else this.host.restarted(link.env, `${link.boot}:${link.starts}`)
      return
    }
    if (m.daemon === 'mcp') { void this.mcp(link, m); return }
    if (m.daemon) return
    if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) {
      const p = link.pending.get(m.id)
      if (p) { link.pending.delete(m.id); m.error ? p.no(new Error(`${p.method}: ${m.error.message}${m.error.data ? ` ${JSON.stringify(m.error.data).slice(0, 300)}` : ''}`)) : p.ok(m.result) }
      return
    }
    if (m.id !== undefined && m.method === 'session/request_permission') {
      const options = (m.params?.options ?? []) as { optionId: string; kind?: string }[]
      const pick = options.find(o => /^allow/.test(o.kind ?? '')) ?? options[0]
      try { this.write(link, { jsonrpc: '2.0', id: m.id, result: { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } } }) } catch { /* reconnects */ }
      return
    }
    if (m.id !== undefined && m.method) { try { this.write(link, { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `${m.method} is not offered by this client` } }) } catch { /* */ } return }
    if (m.method === 'session/update') {
      const acp = String(m.params?.sessionId ?? ''), update = m.params?.update
      const mapped = Object.entries(this.map).find(([key, value]) => key.startsWith(`${link.env.id}/`) && value.acp === acp)
      if (mapped) {
        const sessionId = mapped[0].slice(link.env.id.length + 1)
        try { const file = this.eventsFile(link.env.id, sessionId); mkdirSync(join(file, '..'), { recursive: true }); appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), update })}\n`) } catch { /* */ }
      }
      if (update) link.jobs.update(acp, update)
      if (mapped?.[1].role === 'worker' && update && this.host.telemetry) {
        const { ticketId } = mapped[1], jobs = link.jobs.count(acp)
        const callId = update.toolCallId
        if (!link.nativeTelemetry.has(acp) && typeof callId === 'string' && update.sessionUpdate === 'tool_call') {
          this.host.telemetry(ticketId, 'tool/call', { callId, name: String(update.title ?? update.kind ?? 'tool'), arguments: update.rawInput ?? {} }, jobs)
        } else if (!link.nativeTelemetry.has(acp) && typeof callId === 'string' && update.sessionUpdate === 'tool_call_update'
          && (update.status === 'completed' || update.status === 'failed')) {
          const content: { content?: { type?: string; text?: unknown } }[] = Array.isArray(update.content) ? update.content : []
          const text = content.map(item => item?.content?.type === 'text' ? String(item.content.text) : '').join('\n')
          this.host.telemetry(ticketId, 'tool/result', { callId, text, isError: update.status === 'failed' }, jobs)
        } else this.host.telemetry(ticketId, 'activity', undefined, jobs)
      }
      const turn = link.turns.get(acp)
      if (turn && update) {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') turn.text += update.content.text
        if (update.sessionUpdate === 'tool_call') turn.tools++
        for (const listener of turn.listeners) listener(update)
      }
      return
    }
    // A step event of the VM's Session, from its dsh-superagent/vm-env (src/vm-env.ts): the mirror writes it now.
    if (m.method === EVENT_NOTIFICATION) {
      const acp = String(m.params?.sessionId ?? '')
      const mapped = Object.entries(this.map).find(([key, value]) => key.startsWith(`${link.env.id}/`) && value.acp === acp)
      if (!mapped) return
      const sessionId = mapped[0].slice(link.env.id.length + 1)
      try { const file = this.eventsFile(link.env.id, sessionId); mkdirSync(join(file, '..'), { recursive: true }); appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), event: String(m.params?.type ?? '') })}\n`) } catch { /* */ }
      this.host.mirror?.event(link.env.id, sessionId, m.params?.type, m.params?.data)
      const turn = link.turns.get(acp)
      if (turn && mapped[1].role === 'teammate' && m.params?.type === 'assistant/message') {
        const blocks: { type: string; text?: string }[] = Array.isArray(m.params.data?.content) ? m.params.data.content : []
        turn.closing = blocks.some(block => block.type === 'tool-call') ? '' : blocks.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
      }
      if (mapped[1].role !== 'reviewer' && this.host.telemetry) {
        link.nativeTelemetry.add(acp)
        const { type, data } = m.params
        this.host.telemetry(mapped[1].ticketId, type, type === 'assistant/message'
          ? watchdogMessage(Array.isArray(data?.content) ? data.content : []) : data, link.jobs.count(acp))
      }
    }
  }

  // ── MCP: the worker's orchestrator_* tools, answered here ─────────────────────────────────────────────────────────────
  private async mcp(link: Link, frame: { id: string; key: string; body: any }): Promise<void> {
    const body = frame.body ?? {}
    const answer = (value: object) => { try { this.write(link, { daemon: 'mcp-answer', id: frame.id, body: value }) } catch { /* */ } }
    const entry = Object.entries(this.map).find(([key, value]) => key.startsWith(`${link.env.id}/`) && value.key === frame.key)?.[1]
    if (!entry) { answer({ error: { code: -32002, message: 'unknown MCP key' } }); return }
    const ticket = this.host.ticket(entry.ticketId)
    if (!ticket || ticket.execution?.environment !== link.env.id) { answer({ error: { code: -32002, message: `ticket ${entry.ticketId} is not a ticket of ${link.env.id}` } }); return }
    const base = this.host.tools(ticket)
    const tools = entry.role === 'teammate' ? base.filter(tool => tool.name === 'memory_recall') : [...base]
    if (entry.team && this.host.dispatch) tools.push(...this.teamTools(link, ticket, entry))
    if (body.method === 'initialize') { answer({ result: { protocolVersion: body.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'dsh-superagent-hub', version: '1' } } }); return }
    if (body.method === 'ping') { answer({ result: {} }); return }
    if (body.method === 'tools/list') { answer({ result: { tools: tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: z.toJSONSchema(tool.schema) })) } }); return }
    if (body.method !== 'tools/call') { answer({ error: { code: -32601, message: `${body.method} is not supported` } }); return }
    const started = Date.now(), name = String(body.params?.name ?? '')
    if (entry.team && name === 'orchestrator_report' && body.params?.arguments?.state === 'ready' && this.peersActive(link, `worker-${ticket.id}`)) {
      answer({ result: { content: [{ type: 'text', text: 'Wait for all teammates to finish before reporting ready.' }], isError: true } })
      return
    }
    let ok = true, text: string
    try {
      const tool = tools.find(item => item.name === name)
      if (!tool) throw new Error(`no tool ${name} for this ticket`)
      if (!liveTicket(ticket) && name !== 'orchestrator_read' && name !== 'memory_recall') throw new Error('Ticket ended; new work needs a new authorized ticket')
      const value = await tool.execute(tool.schema.parse(body.params?.arguments ?? {}), AbortSignal.any([this.host.lifetime, AbortSignal.timeout(20 * 60_000)]))
      text = typeof value === 'string' ? value : JSON.stringify(value ?? null)
    } catch (error) { ok = false; text = error instanceof Error ? error.message : String(error) }
    this.host.log({ event: 'relay', environment: link.env.id, ticket: ticket.id, tool: name, ok, ms: Date.now() - started, ...ok ? {} : { error: text.slice(0, 300) } })
    answer({ result: { content: [{ type: 'text', text }], isError: !ok } })
  }

  private policy(link: Link, sessionId: string, policy: SessionPolicy): Promise<void> {
    if (!link.capabilities?.policy) throw new Error(`VM ${link.env.id} does not support tool policies`)
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const id = `policy-${++this.seq}`
    const finish = (applied: boolean, reason?: string) => {
      if (!link.policyPending.delete(id)) return
      clearTimeout(timer)
      if (applied) resolve()
      else reject(new Error(`Could not set tool policy on ${link.env.id}: ${reason ?? 'rejected'}`))
    }
    const timer = setTimeout(() => finish(false, 'timeout'), 10_000)
    link.policyPending.set(id, finish)
    try { this.write(link, { daemon: 'policy', id, sessionId, ...policy }) }
    catch { finish(false, 'disconnected') }
    return promise
  }

  private peers(link: Link, parent: string) {
    const prefix = `${link.env.id}/`
    return Object.entries(this.map).filter(([id, member]) => id.startsWith(prefix) && member.parentSessionId === parent)
      .map(([id, member]) => [id.slice(prefix.length), member] as const)
  }

  private peersActive(link: Link, parent: string) {
    return this.peers(link, parent).some(([id, member]) => link.activePeers.has(id) || link.jobs.count(member.acp))
  }

  private teamChanged(link: Link, parent: string) {
    for (const wake of link.teamWaiters.get(parent) ?? []) wake()
  }

  private async taskState(link: Link, ticket: Ticket, role: string, status: 'pending' | 'in_progress' | 'completed' | 'deleted', owner?: string) {
    const step = this.host.dispatch?.state(ticket.id)?.plan?.steps.find(step => step.role === role)
    await this.host.mirror?.teamTask?.(link.env.id, `worker-${ticket.id}`, {
      id: role, subject: role, description: step?.task ?? '', status, ...(owner ? { ownerId: mirrorId(link.env.id, owner) } : {}),
    })
  }

  private teamTools(link: Link, ticket: Ticket, entry: Mapped): Tool[] {
    // Keep each handler tied to its schema without importing the app's resource graph into the transport.
    const tool = <S extends z.ZodType>(definition: Tool<S>): Tool => definition as unknown as Tool
    const dispatch = this.host.dispatch!, parent = `worker-${ticket.id}`
    const sender = entry.roleId ?? 'lead', textSchema = z.string().trim().min(1)
    const peer = (name: string) => {
      const found = this.peers(link, parent).find(([, member]) => member.roleId === name)
      if (!found || !found[1].acp) throw new Error(`Teammate ${name} is unavailable`)
      return found
    }
    const tools = [
      tool({ name: 'list_agents', description: 'List the Team Lead and teammates with their current states.', schema: z.object({}).strict(),
        execute: async () => {
          const lead = this.map[this.mapKey(link.env, parent)]
          return [{ target: 'lead', role: 'lead', status: lead && link.turns.has(lead.acp) ? 'running' : 'inactive', diagnostics: [] },
            ...this.peers(link, parent).map(([id, member]) => ({ target: member.roleId, role: 'teammate',
              description: member.description, provider: 'spawn', context: 'fresh', diagnostics: [],
              status: link.activePeers.has(id) ? 'running' : member.failed ? 'failed' : 'inactive' }))]
        } }),
      tool({ name: 'send_message', description: 'Send a message to the Team Lead or a teammate.',
        schema: z.object({ target: textSchema, message: textSchema }).strict(), execute: async ({ target, message }) => {
          if (target === sender) throw new Error('Choose a different team member')
          if (link.cancelledTeams.has(parent)) throw new Error('The team was cancelled')
          if (entry.role === 'worker') {
            const refusal = dispatch.workerGuard(ticket.id, { name: 'send_message', arguments: { target, message } })
            if (refusal) throw new Error(refusal)
          }
          const text = `Team message from ${sender}:\n${message}`
          const requestId = `team-${randomBytes(12).toString('hex')}`
          if (target === 'lead') await this.prompt(link.env, parent, requestId, text, 'steer')
          else {
            const [id, member] = peer(target)
            if (link.turns.has(member.acp)) {
              const answer = await this.steer(link, member.acp, requestId, text)
              if (!answer.delivered) throw new Error(`Message not delivered to ${target}: ${answer.reason}`)
              this.host.mirror?.user?.(link.env.id, id, text, messageId(requestId))
            } else {
              if (link.activePeers.has(id)) throw new Error(`Teammate ${target} is starting or settling`)
              await this.startPeer(link, ticket, id, target, text)
            }
          }
          this.teamChanged(link, parent)
          return { sent: true }
        } }),
    ]
    if (entry.audit) tools.push(tool({ name: 'audit_verdict', description: 'Record the independent verdict on the current worktree.',
      schema: z.object({ passed: z.boolean(), problems: z.array(z.string().trim().min(1).max(800)).max(20).default([]) }).strict(), execute: async (args, signal) =>
        dispatch.recordRemoteAuditVerdict(ticket.id, `role-${ticket.id}-${sender}`, args, () => this.host.treeOf!(ticket, signal), signal) }))
    if (entry.role !== 'worker') return tools

    const [plan] = dispatch.workerTools(ticket.id)
    tools.push({ ...plan!, execute: async (args, signal) => {
      const previous = dispatch.state(ticket.id)?.plan?.steps ?? []
      const result = await plan!.execute(args, signal)
      const state = dispatch.state(ticket.id)!, steps = state.plan!.steps
      if (steps.some(step => state.roster.some(role => role.write && role.id === step.role))) {
        entry.policy = { deny: NO_WRITE, reason: 'The Team Lead delegates file changes to teammates after planning.' }
        this.save()
        try { await this.policy(link, entry.acp, entry.policy) }
        catch (error) {
          link.loaded.delete(entry.acp)
          await this.cancel(link.env, parent, true)
          throw error
        }
      }
      for (const step of previous) if (!steps.some(current => current.role === step.role)) await this.taskState(link, ticket, step.role, 'deleted')
      for (const step of steps) {
        if (!dispatch.state(ticket.id)?.agents[step.role]) await this.taskState(link, ticket, step.role, 'pending')
      }
      this.teamChanged(link, parent)
      return result
    } }, tool({ name: 'spawn_teammate', description: 'Start a planned role as an asynchronous teammate.',
      schema: z.object({ name: textSchema, description: textSchema.max(200), prompt: textSchema, context: z.enum(['fresh', 'fork']).default('fresh') }).strict(),
      execute: async ({ name, description, prompt, context }) => {
        if (link.cancelledTeams.has(parent)) throw new Error('The team was cancelled')
        const id = `role-${ticket.id}-${name}`
        const role = dispatch.registerRemoteTeammate(ticket.id, name, id, context)
        link.activePeers.add(id)
        try {
          await this.session(link.env, id, ticket, 'teammate', { team: true, parentSessionId: parent, roleId: name, audit: !role.write,
            policy: { deny: role.write ? NO_DELEGATION : NO_WRITE }, description })
          await this.host.mirror?.childAgent?.(link.env.id, parent, id, name, description)
        } catch (error) {
          link.activePeers.delete(id)
          const mapped = this.map[this.mapKey(link.env, id)]
          if (mapped) { mapped.failed = true; this.save() }
          this.teamChanged(link, parent)
          throw error
        }
        const current = this.host.ticket(ticket.id) ?? ticket
        const memory = this.host.roleMemories?.(current)[name] ?? ''
        const request = role.write ? '' : `\nAudit the complete change against the original request. Record your verdict using mcp__hub__audit_verdict.\n<request>\n${this.host.requestText?.(ticket) ?? ticket.title}\n</request>`
        const text = `You are teammate ${name}. Your Team Lead is "lead".\n${role.persona}\nResponsibility: ${role.duty}.${request}\nWork in the current ticket branch. ${role.write ? 'Verify and commit your changes.' : 'Leave the worktree unchanged.'}\n`
          + `If blocked, use mcp__hub__send_message with target "lead". Your closing message reaches the Lead automatically.\n${memory}\n\n${prompt}`
        await this.startPeer(link, ticket, id, name, text)
        return { member: { target: name, role: 'teammate', description, provider: 'spawn', context: 'fresh', status: 'running', diagnostics: [] } }
      } }), tool({ name: 'wait_agent', description: 'Wait for a teammate state, message, or task change. Long waits return after 45 seconds with timedOut: true. Call again to keep waiting.',
      schema: z.object({ timeout_ms: z.number().int().min(1).max(600_000).default(60_000) }).strict(),
      execute: async ({ timeout_ms }, signal) => {
        if (!this.peersActive(link, parent)) return { timedOut: false, noProgress: { reason: 'no-active-peer', message: 'No teammate is running.' } }
        const waiters = link.teamWaiters.get(parent) ?? new Set<() => void>()
        link.teamWaiters.set(parent, waiters)
        const { promise, resolve } = Promise.withResolvers<void>()
        const wait = new AbortController()
        waiters.add(resolve)
        try { return { timedOut: await Promise.race([promise.then(() => false), delay(Math.min(timeout_ms, 45_000), true, { signal: AbortSignal.any([signal, wait.signal]) })]) } }
        finally { wait.abort(); waiters.delete(resolve); if (!waiters.size) link.teamWaiters.delete(parent) }
      } }), tool({ name: 'interrupt_agent', description: 'Interrupt a teammate’s current turn.',
      schema: z.object({ target: textSchema }).strict(), execute: async ({ target }) => {
        const [id] = peer(target)
        await this.cancel(link.env, id, true)
        return { interrupted: true }
      } }))
    return tools
  }

  private async startPeer(link: Link, ticket: Ticket, id: string, role: string, text: string) {
    const parent = `worker-${ticket.id}`, mapped = this.map[this.mapKey(link.env, id)]!
    const generation = link.cancelGeneration.get(mapped.acp)
    link.activePeers.add(id)
    try {
      const { acp } = await this.session(link.env, id, ticket, 'teammate')
      if (mapped.audit) {
        const signal = AbortSignal.any([this.host.lifetime, AbortSignal.timeout(30_000)])
        await this.host.dispatch!.beginRemoteAudit(ticket.id, id, () => this.host.treeOf!(ticket, signal))
      }
      if (link.cancelledTeams.has(parent) || link.cancelGeneration.get(acp) !== generation) throw new Error(`Teammate ${role} was cancelled`)
      await this.taskState(link, ticket, role, 'in_progress', id)
      if (link.cancelledTeams.has(parent) || link.cancelGeneration.get(acp) !== generation) {
        await this.taskState(link, ticket, role, 'pending', id)
        throw new Error(`Teammate ${role} was cancelled`)
      }
      const run = this.turn(link, acp, text, { sessionId: id, title: role, ticketId: ticket.id })
      void this.settlePeer(link, ticket, id, role, run).catch(error => this.host.log({ event: 'team-turn-failed', session: id, error: String(error) }))
    } catch (error) {
      link.activePeers.delete(id)
      mapped.failed = true
      this.save()
      throw error
    } finally { this.teamChanged(link, parent) }
  }

  private async settlePeer(link: Link, ticket: Ticket, id: string, role: string, run: Promise<TurnResult>) {
    const parent = `worker-${ticket.id}`, mapped = this.map[this.mapKey(link.env, id)]!
    let stop = 'error'
    let interrupted = false
    try {
      const result = await run.catch(error => {
        interrupted = this.host.lifetime.aborted || /restarted|exited|not connected/.test(String(error))
        return { stop: 'error', text: String(error) }
      })
      stop = result.stop
      if (stop !== 'end_turn') link.jobs.clearSession(mapped.acp)
      await this.taskState(link, ticket, role, stop === 'end_turn' ? 'completed' : 'pending', id)
      if (interrupted || this.host.lifetime.aborted || link.cancelledTeams.has(parent) || stop === 'watchdog-skipped') return
      const outcome = stop === 'end_turn' ? 'finished and will do no further work unless you send it more.'
        : stop === 'cancelled' ? 'was stopped before it finished.' : stop === 'refusal' ? 'declined the task.'
        : `ended abnormally (${stop}) before it finished.`
      const settlement = `Background subagent ${role} ${outcome}\n\n`
        + (result.text ? `Its closing message:\n${result.text}` : 'It left no closing message.')
      await this.prompt(link.env, parent, `team-settled-${randomBytes(12).toString('hex')}`, settlement, 'steer')
    } finally {
      link.activePeers.delete(id)
      if (!interrupted && !this.host.lifetime.aborted) mapped.failed = stop !== 'end_turn'
      this.save()
      this.teamChanged(link, parent)
    }
  }

  // ── Sessions ────────────────────────────────────────────────────────────────────────────────────────────────────────
  /** The VM's ACP Session for one of this host's Session ids: made on first use, resumed in a new dsh process. */
  private async session(env: Environment, sessionId: string, ticket: Ticket, role: Mapped['role'],
    attributes: Partial<Mapped> = {}): Promise<{ link: Link; acp: string; fresh: boolean }> {
    const link = await this.connected(env)
    while (link.reload) await link.reload.catch(() => {})
    const key = this.mapKey(env, sessionId)
    const mcp = (k?: string) => k ? [{ type: 'http', name: 'hub', url: `http://127.0.0.1:${DAEMON_MCP_PORT}/mcp/${k}`, headers: [] }] : []
    const known = this.map[key]
    if (known) {
      if (!known.acp) throw new Error(`Session ${sessionId} is still provisioning`)
      if (attributes.policy && !known.policy) { Object.assign(known, attributes); this.save(); link.loaded.delete(known.acp) }
      if (!link.loaded.has(known.acp)) {
        // A Session still live in the VM's dsh process (this host restarted, the VM did not) is refused as "already active": it is loaded.
        if (known.policy) await this.policy(link, known.acp, known.policy)
        await this.rpc(link, 'session/resume', { sessionId: known.acp, cwd: known.cwd, mcpServers: mcp(known.key) })
          .catch((error: unknown) => { if (!/already active/.test(String(error))) throw error })
        link.loaded.add(known.acp)
        this.host.log({ event: 'daemon-resumed', environment: env.id, sessionId, acp: known.acp })
      }
      return { link, acp: known.acp, fresh: false }
    }
    const k = role !== 'reviewer' ? randomBytes(18).toString('base64url') : undefined
    const cwd = ticket.execution!.directory
    // A new worker Session registers its key first, so the MCP server's start (tools/list) finds it.
    const pending: Mapped = { ...attributes, acp: '', cwd, ticketId: ticket.id, role, ...k ? { key: k } : {} }
    this.map[key] = pending
    try {
      const created = await this.rpc(link, 'session/new', { cwd, mcpServers: mcp(k) })
      const acp = String(created.sessionId)
      if (pending.policy) await this.policy(link, acp, pending.policy)
      pending.acp = acp
    } catch (error) { delete this.map[key]; throw error }
    this.save()
    link.loaded.add(pending.acp)
    return { link, acp: pending.acp, fresh: true }
  }
  /** One turn in a Session, after the turns queued before it; resolves with what the agent said. */
  private turn(link: Link, acp: string, text: string, view: { sessionId: string; title: string; ticketId?: string }): Promise<{ stop: string; text: string; tools: number; jobs: number }> {
    const generation = link.cancelGeneration.get(acp)
    link.activating++
    let activated = false
    const release = () => { if (!activated) { activated = true; link.activating = Math.max(0, link.activating - 1) } }
    const run = (link.queues.get(acp) ?? Promise.resolve()).catch(() => {}).then(async () => {
      try {
        while (link.reload) await link.reload.catch(() => {})
        if (link.cancelGeneration.get(acp) !== generation) return { stop: 'watchdog-skipped', text: '', tools: 0, jobs: 0 }
        if (view.ticketId) {
          const current = this.host.ticket(view.ticketId)
          if (!current || !liveTicket(current) || (text.startsWith('[Watchdog 纠偏]') && ticketStage(current).stage !== 'working')) {
            return { stop: 'watchdog-skipped', text: '', tools: 0, jobs: 0 }
          }
        }
        if (!link.loaded.has(acp)) {
          const known = this.map[this.mapKey(link.env, view.sessionId)]
          if (known && known.acp === acp) {
            const mcp = known.key ? [{ type: 'http', name: 'hub', url: `http://127.0.0.1:${DAEMON_MCP_PORT}/mcp/${known.key}`, headers: [] }] : []
            if (known.policy) await this.policy(link, acp, known.policy)
            await this.rpc(link, 'session/resume', { sessionId: known.acp, cwd: known.cwd, mcpServers: mcp })
              .catch((error: unknown) => { if (!/already active/.test(String(error))) throw error })
            link.loaded.add(acp)
            this.host.log({ event: 'daemon-resumed', environment: link.env.id, sessionId: view.sessionId, acp })
          }
        }
        if (link.staleJobs.delete(acp)) link.jobs.clearSession(acp)
        const turn: Turn = { text: '', tools: 0, listeners: [] }
        link.turns.set(acp, turn)
        release()
        const model = this.host.model?.() ?? { provider: 'vm', model: link.env.id }
        this.host.mirror?.started(link.env.id, view.sessionId, view.title, text, model)
        let stop = 'error'
        try {
          const r = await this.rpc(link, 'session/prompt', { sessionId: acp, prompt: [{ type: 'text', text }] }, 3 * 3600_000)
          stop = String(r?.stopReason ?? '')
          return { stop, text: turn.closing ?? turn.text, tools: turn.tools, jobs: link.jobs.count(acp) }
        }
        finally { if (link.turns.get(acp) === turn) link.turns.delete(acp); this.host.mirror?.ended(link.env.id, view.sessionId, stop) }
      } finally { release() }
    })
    link.queues.set(acp, run)
    return run
  }
  /** Creates the ticket's worker Session in the VM and queues its first message (its system text first: ACP has no system field). */
  async launch(env: Environment, ticket: Ticket, sessionId: string, requestId: string, text: string): Promise<void> {
    this.links.get(env.id)?.cancelledTeams.delete(sessionId)
    if (!this.host.dispatch) throw new Error('Minimal ACP team dispatch is unavailable')
    const { fresh } = await this.session(env, sessionId, ticket, 'worker', {
      team: true, policy: { deny: NO_DELEGATION },
    })
    const system = fresh ? `${this.host.system(ticket)}\n\nThe ${teamSkill.name} skill is provided below. Use these instructions directly. All team and orchestrator tools use the mcp__hub__ prefix: orchestrator_plan, orchestrator_report, orchestrator_read, orchestrator_preview_port, memory_recall, spawn_teammate, send_message, list_agents, wait_agent, interrupt_agent.\n\n${teamSkill.content}\n\n---\n\n` : ''
    await this.prompt(env, sessionId, requestId, system + text, 'queue')
    this.host.log({ event: 'launch', ticket: ticket.id, environment: env.id, sessionId, protocol: 'acp', tools: this.host.tools(ticket).map(tool => tool.name) })
  }
  /** Messages sent, by request id; a repeat waits for the first instead of sending again, and one that failed may be sent again. */
  private readonly sent = new Map<string, Promise<void>>()
  /** Delivers a message to the current ACP turn when supported, or queues it for the next turn. */
  async prompt(env: Environment, sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' = 'queue'): Promise<void> {
    const earlier = this.sent.get(requestId)
    if (earlier) return earlier
    const sending = this.send(env, sessionId, requestId, text, mode)
    this.sent.set(requestId, sending)
    sending.catch(() => { if (this.sent.get(requestId) === sending) this.sent.delete(requestId) })
    return sending
  }
  private steer(link: Link, sessionId: string, requestId: string, text: string): Promise<SteerAnswer> {
    const id = `steer-${randomBytes(12).toString('hex')}`
    const lifetime = this.host.lifetime
    lifetime.throwIfAborted()
    const { promise, resolve } = Promise.withResolvers<SteerAnswer>()
    const finish = (answer: SteerAnswer) => {
      if (!link.steerPending.delete(id)) return
      clearTimeout(timer)
      lifetime.removeEventListener('abort', abort)
      resolve(answer)
    }
    const abort = () => finish({ delivered: false, reason: 'closed' })
    const timer = setTimeout(() => finish({ delivered: false, reason: 'timeout' }), 10_000)
    link.steerPending.set(id, finish)
    lifetime.addEventListener('abort', abort, { once: true })
    try { this.write(link, { daemon: 'steer', id, sessionId, requestId, text }) }
    catch { finish({ delivered: false, reason: 'disconnected' }) }
    return promise
  }
  private async send(env: Environment, sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer'): Promise<void> {
    if (!requestId.startsWith('team-')) this.links.get(env.id)?.cancelledTeams.delete(sessionId)
    const ticketId = /^worker-(.+)$/.exec(sessionId)?.[1]
    const ticket = ticketId ? this.host.ticket(ticketId) : undefined
    if (!ticket) throw new Error(`no ticket for Session ${sessionId}`)
    const activeLink = this.links.get(env.id)
    const activeSession = this.map[this.mapKey(env, sessionId)]?.acp
    const activeTurn = activeSession ? activeLink?.turns.get(activeSession) : undefined
    if (mode === 'steer' && activeLink?.capabilities?.steer && activeSession && activeTurn) {
      const { boot, starts } = activeLink
      let answer = await this.steer(activeLink, activeSession, requestId, text)
      let turnEnded = false
      if (!answer.delivered && (answer.reason === 'disconnected' || answer.reason === 'timeout')) {
        const next = await this.connected(env)
        turnEnded = next.boot !== boot || next.starts !== starts || next.turns.get(activeSession) !== activeTurn
        if (!turnEnded) answer = await this.steer(next, activeSession, requestId, text)
      }
      this.host.lifetime.throwIfAborted()
      if (answer.delivered) {
        this.host.log({ event: 'daemon-steered', environment: env.id, sessionId, requestId, duplicate: answer.duplicate })
        this.host.mirror?.user?.(env.id, sessionId, text, messageId(requestId))
        return
      }
      if (!turnEnded && !['idle', 'not-loaded', 'unavailable', 'child-exited'].includes(answer.reason ?? '')) {
        throw new Error(`Could not confirm steer delivery to VM ${env.id}: ${answer.reason ?? 'unknown result'}`)
      }
      this.host.log({ event: 'daemon-steer-fallback', environment: env.id, sessionId, requestId, reason: answer.reason })
    }
    const { link, acp } = await this.session(env, sessionId, ticket, 'worker')
    const run = this.turn(link, acp, text, { sessionId, title: mirrorSessionTitle(ticket), ticketId: ticket.id })
    void run.then(
      r => {
        if (r.stop === 'watchdog-skipped') { this.sent.delete(requestId); return }
        this.host.log({ event: 'idle', environment: env.id, sessionId, ended: r.stop, tools: r.tools, jobs: r.jobs, said: r.text.slice(0, 120) })
        const latest = this.host.ticket(ticket.id)
        const queued = link.queues.get(acp) !== run
        if (queued && r.stop !== 'refusal' && latest && liveTicket(latest) && ticketStage(latest).stage === 'working') return
        if (this.peersActive(link, sessionId)) return
        this.host.idle(ticket.id, r.text, r.jobs, r.stop === 'refusal' ? 'the model refused' : undefined)
      },
      (error: unknown) => {
        // A daemon or dsh process that restarted mid-turn: the ticket's worker is resumed by boxRestarted, not failed.
        if (/restarted|exited|not connected/.test(String(error))) { this.sent.delete(requestId); this.host.log({ event: 'turn-cut', environment: env.id, sessionId, error: String(error).slice(0, 200) }); return }
        this.host.log({ event: 'idle', environment: env.id, sessionId, ended: 'error', error: String(error).slice(0, 200) })
        if (!this.peersActive(link, sessionId)) this.host.idle(ticket.id, '', 0, String(error))
      })
  }
  async cancel(env: Environment, sessionId: string, watchdog = false): Promise<void> {
    const teamLink = this.links.get(env.id)
    if (teamLink && sessionId.startsWith('worker-')) {
      teamLink.cancelledTeams.add(sessionId)
      await Promise.all(this.peers(teamLink, sessionId).filter(([id, member]) => teamLink.activePeers.has(id) || teamLink.jobs.count(member.acp))
        .map(([id]) => this.cancel(env, id, true)))
    }
    const known = this.map[this.mapKey(env, sessionId)], link = this.links.get(env.id)
    if (known && link && (watchdog || known.role === 'teammate')) {
      link.cancelGeneration.set(known.acp, (link.cancelGeneration.get(known.acp) ?? 0) + 1)
      link.staleJobs.add(known.acp)
      link.jobs.clearSession(known.acp)
      if (known.parentSessionId) this.teamChanged(link, known.parentSessionId)
    }
    if (!known || !link?.stream) return
    try { this.write(link, { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: known.acp } }) } catch (error) { this.host.log({ event: 'cancel-failed', sessionId, error: String(error) }) }
  }
  inspectSession(env: Environment, sessionId: string): { idle: boolean; jobs: number } | undefined {
    const known = this.map[this.mapKey(env, sessionId)], link = this.links.get(env.id)
    if (!known || !link?.stream || link.down || !link.loaded.has(known.acp)) return undefined
    return { idle: !link.turns.has(known.acp) && !this.peersActive(link, sessionId), jobs: link.jobs.count(known.acp) }
  }

  async waitTurnSettled(env: Environment, sessionId: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline && !this.host.lifetime.aborted) {
      const state = this.inspectSession(env, sessionId)
      if (!state) return false
      if (state.idle && state.jobs === 0) return true
      await delay(100)
    }
    return false
  }
  /** The final review: a fresh ACP Session in the VM, in the ticket directory, with no hub tools; its last message ends with the verdict. */
  async review(env: Environment, ticket: Ticket, requested: string, prompt: string, signal: AbortSignal): Promise<BoxVerdict> {
    const sessionId = `${requested}-${Date.now().toString(36)}`
    const { link, acp } = await this.session(env, sessionId, ticket, 'reviewer')
    const abort = () => { void this.cancel(env, sessionId) }
    signal.addEventListener('abort', abort, { once: true })
    try {
      const r = await Promise.race([this.turn(link, acp, prompt, { sessionId, title: truncateMirrorTitle(`收尾检查 ${mirrorSessionTitle(ticket)}`) }), new Promise<never>((_, no) => setTimeout(() => no(new Error('the reviewer took more than 15 minutes')), 15 * 60_000))])
      if (signal.aborted) throw new Error('the review was cancelled')
      const value = parseReviewVerdict(r.text)
      this.host.log({ event: 'review', environment: env.id, ticket: ticket.id, sessionId, verdict: value.verdict, tools: r.tools })
      return value
    } finally { signal.removeEventListener('abort', abort) }
  }
  /** The VM's daemon's account of itself. */
  async status(env: Environment): Promise<{ boot: string; memory: { usedBytes: number; totalBytes: number } | null; rssBytes: number; running?: { dsh: string | null; superagent: string | null } }> {
    const link = await this.connected(env, 5_000), id = `st-${++this.seq}`
    const value = await new Promise<any>((ok, no) => { const timer = setTimeout(() => { link.statusWaiters.delete(id); no(new Error('no status in 10 s')) }, 10_000); link.statusWaiters.set(id, v => { clearTimeout(timer); ok(v) }); this.write(link, { daemon: 'status', id }) })
    return { boot: value.boot, memory: value.memory, rssBytes: value.rssBytes ?? 0, running: { dsh: value.running?.dsh ?? null, superagent: value.running?.superagent ?? null } }
  }
  /** The PRs of `head`, read by the VM's gh (the daemon's gh frame: `gh pr list` only); the gateway injects the token, this host has none. */
  async pulls(env: Environment, head: string): Promise<BoxPull[]> {
    if (!env.github) return []
    const link = await this.connected(env, 10_000)
    const run = (args: string[]) => new Promise<string>((ok, no) => {
      const id = `gh-${++this.seq}`
      const timer = setTimeout(() => { link.ghWaiters.delete(id); no(new Error(`gh in ${env.id} did not answer in 45 s`)) }, 45_000)
      link.ghWaiters.set(id, value => { clearTimeout(timer); value.ok ? ok(String(value.stdout ?? '')) : no(new Error(`gh in ${env.id}: ${String(value.stderr ?? '').slice(0, 300)}`)) })
      this.write(link, { daemon: 'gh', id, args })
    })
    return boxPulls({ repository: env.github.repository, head }, run)
  }
}

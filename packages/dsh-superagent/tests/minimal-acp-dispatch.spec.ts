import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo, type Socket } from 'node:net'
import { Dispatch } from '../src/app/dispatch.ts'
import { BoxWorkers } from '../src/executor/box-workers.ts'
import { EnvironmentSchema } from '../src/policy.ts'
import type { Ticket } from '../src/core/index.ts'
import { homedir, tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type * as PromiseTimers from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { listenForPolicy } from '../src/vm-env.ts'
import { mirrorId, VmMirror } from '../src/executor/vm-mirror.ts'
import { Context } from '@deepseek-ai/cordis'
import { feishu, startRuntime } from './fixtures/host.ts'

vi.mock('node:timers/promises', async importOriginal => {
  const timers = await importOriginal<typeof PromiseTimers>()
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) }
})

it.each([
  { agentTeams: false, preset: 'dsh-superagent-worker', skill: 'dsh-superagent-workflow' },
  { agentTeams: true, preset: 'dsh-superagent-worker-team', skill: 'dsh-superagent-team' },
])('starts and launches a local worker with $preset when Agent Teams is $agentTeams', async ({ agentTeams, preset, skill }) => {
  const host = await startRuntime(undefined, { agentTeams })
  try {
    expect(host.runtime.setup.configured()).toBe(true)
    const settings = await host.api('GET', 'settings')
    expect(settings).toMatchObject({ status: 200, body: { environment: { mode: 'local' } } })
    expect(settings.body.environment).not.toHaveProperty('agentTeamInstalled')

    const { sessionId } = await host.acceptedTicket(feishu('1', '@bot 修复回归'))
    expect(host.controller.create).toHaveBeenCalledWith(expect.objectContaining({ sessionId, agentPreset: preset }))
    const agent = host.ctx.agents.get(sessionId as SessionId)!
    expect(agent.ctx.skills.register).toHaveBeenCalledWith(expect.objectContaining({ name: skill }))
    expect(host.tools.get(sessionId)?.has('orchestrator_plan')).toBe(agentTeams)
  } finally { await host.stop() }
})

it('rejects disabling dispatch without changing the executor settings', async () => {
  const host = await startRuntime()
  try {
    const { runtime } = host
    const executor = runtime.store.settings().executor
    const revision = runtime.store.blockRevision('executor')
    await expect(runtime.settings.save('executor', { ...executor, dispatch: false }, revision, 'panel'))
      .rejects.toMatchObject({ code: 'dispatchMandatory', missing: false })
    expect(await host.api('PUT', 'settings/executor', { value: { ...executor, dispatch: false }, revision }))
      .toMatchObject({ status: 400, body: { code: 'dispatchMandatory' } })
    expect(runtime.store.blockRevision('executor')).toBe(revision)
    expect(runtime.dispatch.enabled()).toBe(true)
    expect(await host.api('GET', 'agents')).toMatchObject({ status: 200, body: { dispatchEnabled: true } })
    expect(executor.dispatch).toBe(true)
    expect(await host.api('PUT', 'settings/executor', { value: { ...executor, maxWorkers: 2 }, revision })).toMatchObject({ status: 200 })
    expect(runtime.store.settings().executor).toMatchObject({ dispatch: true, maxWorkers: 2 })
  } finally { await host.stop() }
})

it('updates loaded tool guards, attaches rules to future agents and cleans up on disposal', () => {
  type Guard = (execution: { name: string }) => string | undefined
  const agent = (id: string) => {
    const guards = new Set<Guard>()
    return { id, guards, status: 'idle', ctx: { tools: { guard: (guard: Guard) => {
      guards.add(guard)
      return () => { guards.delete(guard) }
    } } } }
  }
  const live = agent('live'), future = agent('future')
  const events = new Map<string, (event?: unknown) => void>()
  const ctx = {
    agents: { get: (id: string) => id === live.id ? live : undefined },
    on: (name: string, listener: (event?: unknown) => void) => { events.set(name, listener) },
  }
  const answer = vi.fn()
  vi.stubGlobal('process', Object.assign(Object.create(process), { send: answer, connected: true }))
  const send = (sessionId: string, deny: string[]) => process.emit('message', { type: 'dsh-superagent:policy', id: sessionId, sessionId, deny }, undefined)
  try {
    listenForPolicy(ctx as never)
    send('live', ['write'])
    expect([...live.guards][0]?.({ name: 'write' })).toMatch(/disabled/)
    send('live', ['edit'])
    expect([...live.guards][0]?.({ name: 'write' })).toBeUndefined()
    expect([...live.guards][0]?.({ name: 'edit' })).toMatch(/disabled/)
    send('live', ['write', 'edit', 'subagent_fork', 'send_message'])
    const child = { ...agent('child'), session: { header: { parentSession: live.id } } }
    events.get('agent/created')?.({ agent: child })
    for (const name of ['write', 'edit', 'subagent_fork', 'send_message']) {
      expect([...live.guards][0]?.({ name })).toMatch(/disabled/)
      expect([...child.guards][0]?.({ name })).toMatch(/disabled/)
    }
    send('future', ['subagent'])
    expect(answer).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'future', applied: true }), expect.any(Function))
    events.get('agent/created')?.({ agent: future })
    expect([...future.guards][0]?.({ name: 'subagent' })).toMatch(/disabled/)
    events.get('agent/disposed')?.({ agent: future })
    events.get('agent/created')?.({ agent: future })
    expect(future.guards.size).toBe(0)
  } finally {
    events.get('dispose')?.()
    vi.unstubAllGlobals()
  }
  expect(live.guards.size).toBe(0)
})

it('persists continuable child lineage and contiguous team task revisions across mirror instances', async () => {
  const parentSessionId = `worker-${'a'.repeat(32)}`, childSessionId = `role-${'a'.repeat(32)}-audit`
  const parentId = mirrorId('box', parentSessionId), childId = mirrorId('box', childSessionId)
  const createSession = (header: Record<string, unknown>) => {
    const events: { type: string; data: object }[] = []
    return { header: { cwd: '/mirror', createdAt: Date.now(), ...header }, events,
      snapshotEvents: () => [...events], append: (type: string, data: object) => ({ seq: events.push({ type, data }) - 1 }) }
  }
  const child = createSession({}), parent = createSession({})
  const flush = vi.fn(async () => {})
  const create = vi.fn(async ({ meta }: { meta: object }) => {
    Object.assign(child.header, meta)
    return { agent: { session: child, status: 'idle' } }
  })
  const host = { context: {
    agents: { get: () => undefined, resume: async () => { throw new Error('missing child') }, create },
    sessionController: { resolveAgent: async () => ({ agent: { session: parent, status: 'idle' } }) },
    sessionPersistence: { flush },
  }, log: vi.fn() } as never
  const mirror = new VmMirror(host)
  await mirror.childAgent('box', parentSessionId, childSessionId, 'audit', 'Review the work')
  await mirror.childAgent('box', parentSessionId, childSessionId, 'audit', 'Review the work')
  expect(create).toHaveBeenCalledTimes(1)
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ sessionId: childId,
    meta: expect.objectContaining({ parentSession: parentId, origin: 'subagent', delegationDepth: 1 }) }))
  expect(child.events).toContainEqual({ type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'audit' } })
  expect(parent.events.filter(event => event.type === 'team/member').map(event => event.data)).toEqual(['provisioning', 'active'].map(phase => ({
    version: 2, teamId: parentId, member: { id: childId, name: 'audit', description: 'Review the work', provider: 'spawn', context: 'fresh', phase },
  })))
  expect(parent.events.filter(event => event.type === 'subagent/catalog')).toHaveLength(1)
  const task = { id: 'audit', subject: 'Audit', description: 'Review the work' }
  await mirror.teamTask('box', parentSessionId, { ...task, status: 'pending' })
  await new VmMirror(host).teamTask('box', parentSessionId, { ...task, status: 'in_progress', ownerId: childId })
  expect(parent.events.filter(event => event.type === 'team/task').map(event => event.data)).toEqual([
    { version: 2, teamId: parentId, task: { ...task, status: 'pending', revision: 1, blockedBy: [], writeScopes: [] } },
    { version: 2, teamId: parentId, task: { ...task, status: 'in_progress', ownerId: childId, revision: 2, blockedBy: [], writeScopes: [] } },
  ])
  expect(flush).toHaveBeenCalledTimes(3)

  // The optional DSH app installation supplies the actual projection used by the native UI.
  const dshRequire = createRequire(join(process.env.DSH_RC5_ROOT ?? join(homedir(), 'dsh-rc5'), 'package.json'))
  let installed: string | undefined
  try { installed = dshRequire.resolve('@deepseek-ai/dsh-experimental-agent-team') } catch { /* bare checkout */ }
  if (installed) {
    type Projection = { init(header: { id: string }): unknown; apply(state: unknown, event: { type: string; data: object }): unknown }
    const { TeamService } = await import(pathToFileURL(installed).href) as { TeamService: new (ctx: Context) => unknown }
    const ctx = new Context()
    const registered = Promise.withResolvers<Projection>()
    ctx.reflect.provide('sessionProjections', { register: (projection: Projection) => { registered.resolve(projection); return () => {} } })
    ctx.reflect.provide('agents', { list: () => [] })
    new TeamService(ctx)
    const projection = await registered.promise
    const state = parent.events.reduce((state, event) => projection.apply(state, event), projection.init({ id: parentId }))
    expect(state).toMatchObject({ members: [{ id: childId, phase: 'active' }], tasks: [{ id: 'audit', revision: 2, status: 'in_progress' }] })
    expect(state).not.toHaveProperty('failure')
    const path = join(dshRequire.resolve('@deepseek-ai/dsh-subagent/package.json'), '../lib/types/projection.js')
    const { subagentIdentityProjectionDefinition: identity } = await import(pathToFileURL(path).href) as {
      subagentIdentityProjectionDefinition: Projection & { wire: { view(state: unknown): unknown } }
    }
    const childState = child.events.reduce((state, event) => identity.apply(state, event), identity.init({ id: childId }))
    expect(identity.wire.view(childState)).toMatchObject({ mode: 'continuable' })
  }
})

it('dispatches ACP teammates asynchronously, gates on an independent re-audit and cancels the team', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'acp-dispatch-'))
  const tokenFile = join(stateDir, 'token')
  writeFileSync(tokenFile, 'test-token')
  const stop = new AbortController()
  type Frame = { auth?: string; daemon?: string; method?: string; id: string; sessionId?: string; deny: string[]; text: string;
    params: { sessionId: string; mcpServers: { url: string }[]; prompt: { text: string }[] };
    body: { result: { isError: boolean; content: { text: string }[] } } }
  const frames: Frame[] = [], keys = new Map<string, string>()
  const ready = Promise.withResolvers<Socket>()
  let nextSession = 0
  let rejectInitialPolicy = true
  const answer = (socket: Socket, value: object) => socket.write(`${JSON.stringify(value)}\n`)
  const server = createServer(socket => {
    let buffer = ''
    socket.on('data', chunk => {
      buffer += String(chunk)
      for (let nl; (nl = buffer.indexOf('\n')) >= 0;) {
        const frame = JSON.parse(buffer.slice(0, nl))
        buffer = buffer.slice(nl + 1)
        frames.push(frame)
        if (frame.auth) {
          answer(socket, { daemon: 'ready', boot: 'boot', starts: 1, capabilities: { steer: true, policy: true } })
          ready.resolve(socket)
        } else if (frame.daemon === 'policy') {
          const applied = !rejectInitialPolicy
          rejectInitialPolicy = false
          answer(socket, { daemon: 'policy-answer', id: frame.id, applied, ...(applied ? {} : { reason: 'test rejection' }) })
        }
        else if (frame.daemon === 'steer') answer(socket, { daemon: 'steer-answer', id: frame.id, delivered: true })
        else if (frame.method === 'session/new') {
          const sessionId = rejectInitialPolicy ? 'acp-unseeded' : `acp-${++nextSession}`
          keys.set(sessionId, frame.params.mcpServers[0].url.split('/').at(-1))
          answer(socket, { jsonrpc: '2.0', id: frame.id, result: { sessionId } })
        } else if (frame.method === 'initialize' || frame.method === 'session/resume') {
          answer(socket, { jsonrpc: '2.0', id: frame.id, result: {} })
        }
      }
    })
  })
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  const env = EnvironmentSchema.parse({ id: 'box', root: '/test', transport: { kind: 'truebot', box: 'box' },
    dsh: { port: (server.address() as AddressInfo).port, tokenFile }, match: { tag: 'box' }, repo: { path: '/test/repo.git' } })
  const ticket = { id: 'a'.repeat(32), title: 'Build calculator', mandate: { scope: 'Build a calculator' }, inputs: [],
    execution: { name: 'work', directory: '/test/work', environment: env.id, base: 'abc' },
    assignments: [{ id: 'a1', state: 'running', startedAt: new Date().toISOString() }] } as unknown as Ticket
  const values = new Map<string, unknown>()
  const store = { get: (key: string) => structuredClone(values.get(key)), set: (key: string, value: unknown) => { values.set(key, structuredClone(value)) },
    tickets: { get: () => ticket } }
  let digest = 'initial'
  const treeOf = async () => ({ size: { lines: 25, files: 2, base: 'abc' }, digest, branch: 'work', dirty: false })
  const context = { get: () => undefined, logger: { warn: vi.fn() } } as never
  const dispatch = new Dispatch({ context, store: store as never }, treeOf)
  const idle = vi.fn(), system = vi.fn(() => 'Lead instructions')
  const childAgent = vi.fn(async () => {}), teamTask = vi.fn(async () => {})
  const boxes = new BoxWorkers({ context, dispatch, treeOf, lifetime: stop.signal, stateDir, environments: () => [env],
    ticket: id => id === ticket.id ? ticket : undefined,
    tools: () => [{ name: 'orchestrator_report', description: 'Report the ticket result', schema: z.object({ state: z.literal('ready') }),
      execute: async () => ({ recorded: true }) }], system, idle, restarted: vi.fn(), log: vi.fn(),
    requestText: () => 'Original human request',
    mirror: { started: vi.fn(), ended: vi.fn(), event: vi.fn(), childAgent, teamTask } })
  const lead = `worker-${ticket.id}`
  let socket: Socket | undefined
  try {
    const rejected = boxes.launch(env, ticket, lead, 'first', 'Original human request')
    await expect(rejected).rejects.toThrow(/test rejection/)
    socket = await ready.promise
    expect(frames.some(frame => frame.method === 'session/prompt')).toBe(false)
    await boxes.launch(env, ticket, lead, 'first', 'Original human request')
    socket = await ready.promise
    const findFrame = (predicate: (frame: Frame) => boolean) => vi.waitFor(() => {
      const frame = frames.find(predicate)
      expect(frame).toBeDefined()
      return frame!
    })
    let request = 0
    const invoke = async (sessionId: string, name: string, args: object = {}) => {
      const id = `tool-${++request}`
      answer(socket!, { daemon: 'mcp', id, key: keys.get(sessionId), body: { method: 'tools/call', params: { name, arguments: args } } })
      const frame = await findFrame(frame => frame.daemon === 'mcp-answer' && frame.id === id)
      const result = frame.body.result
      const text = result.content[0]!.text
      return result.isError ? text : JSON.parse(text)
    }
    const finish = (turn: Frame, text: string, stopReason = 'end_turn') => {
      answer(socket!, { jsonrpc: '2.0', method: 'session/update', params: { sessionId: turn.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
      answer(socket!, { jsonrpc: '2.0', id: turn.id, result: { stopReason } })
    }
    const leadTurn = await findFrame(frame => frame.method === 'session/prompt' && frame.params.sessionId === 'acp-1')
    expect(leadTurn.params.prompt[0]!.text).toContain('Lead instructions')
    expect(leadTurn.params.prompt[0]!.text).toContain('dsh-superagent-team skill is provided below')
    expect(await invoke('acp-1', 'wait_agent')).toMatchObject({ timedOut: false, noProgress: { reason: 'no-active-peer' } })
    expect(await invoke('acp-1', 'orchestrator_plan', { steps: [
      { role: 'frontend', task: 'Build UI' }, { role: 'backend', task: 'Build logic' }, { role: 'audit', task: 'Review the result' },
    ] })).toMatchObject({ recorded: true })
    await findFrame(frame => frame.daemon === 'policy' && frame.sessionId === 'acp-1' && frame.deny.includes('write') && frame.deny.includes('edit'))
    for (const name of ['frontend', 'backend']) {
      expect(await invoke('acp-1', 'spawn_teammate', { name, description: name, prompt: `Do ${name}` })).toMatchObject({ member: { target: name, status: 'running' } })
    }
    const first = await findFrame(frame => frame.method === 'session/prompt' && frame.params.sessionId === 'acp-2')
    expect(await invoke('acp-1', 'list_agents')).toMatchObject([
      { target: 'lead', status: 'running' }, { target: 'frontend', status: 'running' }, { target: 'backend', status: 'running' },
    ])
    await vi.mocked(delay).withImplementation((ms, value) => {
      expect(ms).toBe(45_000)
      return Promise.resolve(value)
    }, async () => {
      expect(await invoke('acp-1', 'wait_agent', { timeout_ms: 300_000 })).toEqual({ timedOut: true })
    })
    expect(await invoke('acp-2', 'audit_verdict', { passed: true, problems: [] })).toMatch(/no tool audit_verdict/)
    const second = await findFrame(frame => frame.method === 'session/prompt' && frame.params.sessionId === 'acp-3')
    finish(leadTurn, 'Waiting on the team')
    expect(boxes.inspectSession(env, lead)?.idle).toBe(false)
    answer(socket, { jsonrpc: '2.0', method: '_dsh_superagent/event', params: { sessionId: 'acp-2', type: 'assistant/message',
      data: { content: [{ type: 'text', text: 'Finished the UI' }] } } })
    finish(first, 'Earlier streamed narration')
    const wake = await findFrame(frame => frame.method === 'session/prompt' && frame.params.sessionId === 'acp-1' && frame.id !== leadTurn.id)
    expect(wake.params.prompt[0]!.text).toContain('Its closing message:\nFinished the UI')
    expect(idle).not.toHaveBeenCalled()
    finish(second, 'Finished the logic')
    await findFrame(frame => frame.daemon === 'steer' && frame.text.includes('Finished the logic'))
    expect(await invoke('acp-1', 'spawn_teammate', { name: 'audit', description: 'Review', prompt: 'Check the branch' })).toMatchObject({ member: { target: 'audit' } })
    const audit = await findFrame(frame => frame.method === 'session/prompt' && frame.params.sessionId === 'acp-4')
    expect(audit.params.prompt[0]!.text).toContain('<request>\nOriginal human request\n</request>')
    for (const teammate of [first, second, audit]) {
      expect(teammate.params.prompt[0]!.text).not.toContain('VM Management → Secrets')
    }
    digest = 'modified-by-audit'
    expect(await invoke('acp-4', 'audit_verdict', { passed: true, problems: [] })).toMatch(/files of the ticket changed/)
    digest = 'initial'
    expect(await invoke('acp-4', 'audit_verdict', { passed: false, problems: ['Missing test'] })).toMatchObject({ recorded: true, passed: false })
    finish(audit, 'Missing test')
    await findFrame(frame => frame.daemon === 'steer' && frame.text.includes('Missing test'))
    expect(await boxes.dispatchGate(ticket, stop.signal)).toMatchObject({ by: 'audit-failed' })
    expect(await invoke('acp-1', 'send_message', { target: 'frontend', message: 'Add tests' })).toEqual({ sent: true })
    const fix = await findFrame(frame => frame.method === 'session/prompt' && frame.params.sessionId === 'acp-2' && frame.id !== first.id)
    expect(fix.params.prompt[0]!.text).not.toContain('VM Management → Secrets')
    digest = 'fixed'
    finish(fix, 'Tests added')
    await findFrame(frame => frame.daemon === 'steer' && frame.text.includes('Tests added'))
    expect(await invoke('acp-1', 'send_message', { target: 'audit', message: 'Re-audit' })).toEqual({ sent: true })
    const recheck = await findFrame(frame => frame.method === 'session/prompt' && frame.params.sessionId === 'acp-4' && frame.id !== audit.id)
    expect(recheck.params.prompt[0]!.text).not.toContain('VM Management → Secrets')
    expect(await invoke('acp-4', 'audit_verdict', { passed: true })).toMatchObject({ recorded: true, passed: true })
    finish(recheck, 'Passed')
    await findFrame(frame => frame.daemon === 'steer' && frame.text.includes('Passed'))
    expect(await boxes.dispatchGate(ticket, stop.signal)).toEqual({ by: 'audit' })
    expect(childAgent).toHaveBeenCalledTimes(3)
    const beforeRestart = frames.filter(frame => frame.daemon === 'steer').length
    expect(await invoke('acp-1', 'send_message', { target: 'audit', message: 'Check again' })).toEqual({ sent: true })
    const interrupted = await findFrame(frame => frame.method === 'session/prompt' && frame.params.sessionId === 'acp-4' && frame.id !== audit.id && frame.id !== recheck.id)
    answer(socket, { jsonrpc: '2.0', id: interrupted.id, error: { message: 'the VM process exited' } })
    await vi.waitFor(async () => {
      expect(await invoke('acp-1', 'list_agents')).toContainEqual(expect.objectContaining({ target: 'audit', status: 'inactive' }))
    })
    expect(frames.filter(frame => frame.daemon === 'steer')).toHaveLength(beforeRestart)
    expect(await invoke('acp-1', 'send_message', { target: 'frontend', message: 'More UI work' })).toEqual({ sent: true })
    expect(await invoke('acp-1', 'send_message', { target: 'backend', message: 'More backend work' })).toEqual({ sent: true })
    const finalUi = await findFrame(frame => frame.method === 'session/prompt' && frame.params.sessionId === 'acp-2' && frame.id !== first.id && frame.id !== fix.id)
    const finalBackend = await findFrame(frame => frame.method === 'session/prompt' && frame.params.sessionId === 'acp-3' && frame.id !== second.id)
    for (const sessionId of ['acp-2', 'acp-3']) {
      answer(socket, { jsonrpc: '2.0', method: 'session/update', params: { sessionId,
        update: { sessionUpdate: 'tool_call_update', status: 'completed', content: [{ content: { type: 'text', text: 'started background job test' } }] } } })
    }
    expect(await invoke('acp-1', 'orchestrator_report', { state: 'ready' })).toMatch(/Wait for all teammates/)
    expect(await invoke('acp-1', 'interrupt_agent', { target: 'frontend' })).toEqual({ interrupted: true })
    await boxes.cancel(env, lead, true)
    await findFrame(frame => frame.method === 'session/cancel' && frame.params.sessionId === 'acp-2')
    await findFrame(frame => frame.method === 'session/cancel' && frame.params.sessionId === 'acp-3')
    finish(finalUi, '', 'cancelled')
    finish(finalBackend, '', 'cancelled')
    await vi.waitFor(async () => {
      expect(await invoke('acp-1', 'wait_agent', { timeout_ms: 10 })).toMatchObject({ noProgress: { reason: 'no-active-peer' } })
    })
    expect(await invoke('acp-1', 'orchestrator_report', { state: 'ready' })).toEqual({ recorded: true })
    finish(wake, '', 'cancelled')
    expect(await boxes.waitTurnSettled(env, lead, 2000)).toBe(true)
    expect(idle).toHaveBeenCalled()
  } finally {
    stop.abort()
    socket?.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(stateDir, { recursive: true, force: true })
  }
})

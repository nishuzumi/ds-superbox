/** Role dispatch through DSH's Agent Teams: the Lead's plan tool and guard, a teammate's role, the audit verdict and the report gate. */
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Ticket } from '../src/core/index.ts'
import { Dispatch, MAX_REFUSALS, MAX_RETURNS, TEAM_WORKER_PRESET, teamWorker, type DispatchHost, type DispatchState } from '../src/app/dispatch.ts'
import { AgentRegistry } from '../src/app/agents.ts'
import { AgentMemoryStore } from '../src/app/memory.ts'
import { Store } from '../src/app/store.ts'
import { defaultRoles, parseRole } from '../src/app/roles.ts'
import { ExecutorConfigSchema } from '../src/policy.ts'

const T = 't'.repeat(32)
function setup(options: { dispatch?: boolean; auditGate?: DispatchHost['auditGate']; roster?: DispatchHost['roster']; repository?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-')), work = join(dir, 'state', 'work', 'ticket-1')
  mkdirSync(work, { recursive: true })
  const kv = new Map<string, unknown>()
  const ticket = { id: T, title: 'calc', mandate: { scope: 'a calculator' }, execution: { name: 'ticket-1', directory: work, assignment: '', repository: options.repository },
    assignments: [{ id: 'a1', state: 'running', startedAt: new Date(0).toISOString() }], inputs: [] as unknown[] } as unknown as Ticket
  /** The Lead's log: the person's request, then the Team's member records DSH writes as teammates are created. */
  const events: unknown[] = [{ type: 'user/message', data: { message: { source: { kind: 'dsh-superagent' }, content: [{ type: 'text', text: '做一个计算器，1/0 要报错' }] } } }]
  const worker = { id: `worker-${T}`, status: 'running', session: { header: { agentPreset: TEAM_WORKER_PRESET }, snapshotEvents: () => events } }
  const live = new Map<string, unknown>([[worker.id, worker]])
  const ctx = { logger: { warn: () => {} }, agents: { get: (id: string) => live.get(id) }, get: () => undefined } as unknown as Context
  const store = { get: (key: string) => kv.get(key), set: (key: string, value: unknown) => { kv.set(key, structuredClone(value)) }, keys: (family: { prefix: string }) => [...kv.keys()].filter(key => key.startsWith(family.prefix)),
    tickets: { get: (id: string) => id === T ? ticket : undefined }, settings: () => ({ executor: ExecutorConfigSchema.parse(options.dispatch === false ? {} : { dispatch: true }) }) }
  const tree = { lines: 2, files: 1, base: 'abc1234', digest: 'd0', changed: [{ path: 'demo.html', added: 2, removed: 0 }] }
  const dispatch = new Dispatch({ context: ctx, store: store as never, roster: options.roster, auditGate: options.auditGate }, async () => {
    const { digest, ...size } = tree
    return { size, digest }
  })
  const tools = Object.fromEntries(dispatch.workerTools(T).map(tool => [tool.name, tool]))
  const call = (name: string, args: unknown) => tools[name]!.execute(tools[name]!.schema.parse(args), AbortSignal.timeout(5000)) as Promise<any>
  const guard = (name: string, args: unknown = {}) => dispatch.workerGuard(T, { name, arguments: args })
  const state = () => dispatch.state(T) as DispatchState
  // The decision log is appended without being awaited, so a reader gives it a moment.
  const log = async (): Promise<any[]> => { await new Promise(resolve => setTimeout(resolve, 40)); try { return readFileSync(join(dir, 'state', 'dispatch.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) } catch { return [] } }
  /** The Lead starts a teammate: its guard lets it, DSH records the member and creates the agent, which becomes its role. */
  const spawn = (role: string, id = `tm-${role}`) => {
    const refused = guard('spawn_teammate', { name: role, description: role, prompt: 'x' })
    if (refused) throw new Error(refused)
    events.push({ type: 'team/member', data: { version: 2, member: { id, name: role, phase: 'provisioning' } } })
    const found = dispatch.teammate({ id, session: { header: { parentSession: worker.id } } } as unknown as Agent)
    if (!found) throw new Error(`${id} is no role`)
    return id
  }
  return { dispatch, call, guard, state, ticket, tree, worker, events, log, spawn }
}
type Setup = ReturnType<typeof setup>
const PLAN = { steps: [{ role: 'frontend', task: '做计算器页面' }, { role: 'audit', task: '检查整个改动' }] }
/** A teammate as DSH hands it to `applyRole`: records what is registered on it. */
function teammateAgent(s: Setup, role: string) {
  const id = s.state().agents[role]!.agent
  const registered = { sections: [] as { text(): string }[], restrict: [] as string[][], guards: [] as ((execution: { name: string; arguments: unknown }) => string | undefined)[], tools: new Map<string, { execute(args: unknown, execution: { signal: AbortSignal }): Promise<any> }>() }
  const known = new Set(['read', 'write', 'edit', 'glob', 'grep', 'bash', 'skill', 'todo_write', 'send_message', 'list_agents', 'wait_agent', 'web_search'])
  const agent = { id, session: { snapshotEvents: () => [], header: { parentSession: s.worker.id } }, ctx: {
    scope: {}, systemPrompt: { section: (section: { text(): string }) => { registered.sections.push(section); return () => {} } },
    tools: { get: (name: string) => known.has(name) ? {} : undefined, restrict: (filter: { allow: string[] }) => { registered.restrict.push(filter.allow); return () => {} },
      guard: (guard: never) => { registered.guards.push(guard); return () => {} }, register: (tool: { name: string }) => { registered.tools.set(tool.name, tool as never); return () => {} } } } }
  return { agent: agent as unknown as Agent, registered, id }
}
const WORK = ['read', 'write', 'edit', 'glob', 'grep', 'bash', 'skill', 'todo_write', 'subagent', 'send_message', 'list_agents', 'workflow', 'spawn_teammate', 'wait_agent', 'web_search']
async function applied(s: Setup, role: string) {
  const made = teammateAgent(s, role)
  await s.dispatch.applyRole(made.agent, s.dispatch.roleOf(made.id)!, WORK)
  const guard = (name: string, args: unknown = {}) => made.registered.guards.map(item => item({ name, arguments: args })).find(Boolean)
  return { ...made, guard }
}

it('reads a role file: its header, whether it writes, its persona; the packaged roster has roles that write and one that audits', () => {
  expect(parseRole('qa', '---\nname: 测试\nduty: 跑用例\nwrite: false\n---\n\nYou test.\n')).toEqual({ id: 'qa', name: '测试', duty: '跑用例', write: false, persona: 'You test.' })
  expect(() => parseRole('QA', '---\nname: x\nduty: y\nwrite: true\n---\nz')).toThrow(/Invalid role id/)
  expect(() => parseRole('qa', 'no header')).toThrow(/header/)
  expect(() => parseRole('qa', '---\nname: x\nduty: y\nwrite: maybe\n---\nz')).toThrow(/write is true or false/)
  expect(() => parseRole('qa', '---\nname: x\nduty: y\nwrite: true\n---\n\n')).toThrow(/persona/)
  expect(defaultRoles().map(role => [role.id, role.name, role.write])).toEqual([['audit', '审计', false], ['backend', '后端', true], ['frontend', '前端', true]])
})

it('requires dispatch and recognizes team worker sessions', () => {
  expect(ExecutorConfigSchema.parse({})).toEqual(expect.objectContaining({ dispatch: true, acceptance: false }))
  expect(setup({ dispatch: false }).dispatch.enabled()).toBe(true)
  expect(setup().dispatch.enabled()).toBe(true)
  expect(teamWorker({ session: { header: { agentPreset: TEAM_WORKER_PRESET } } } as never)).toBe(true)
  expect(teamWorker({ session: { header: { agentPreset: 'dsh-superagent-worker' } } } as never)).toBe(false)
})

it('records a plan checked against the roster: unknown roles, a role twice and a plan without an audit are refused', async () => {
  const s = setup()
  await expect(s.call('orchestrator_plan', { steps: [{ role: 'designer', task: 'x' }, { role: 'audit', task: 'y' }] })).rejects.toThrow(/designer is not a role of this workspace.*frontend \(前端/s)
  await expect(s.call('orchestrator_plan', { steps: [{ role: 'frontend', task: 'x' }, { role: 'frontend', task: 'y' }, { role: 'audit', task: 'z' }] })).rejects.toThrow(/appears once/)
  await expect(s.call('orchestrator_plan', { steps: [{ role: 'frontend', task: 'x' }] })).rejects.toThrow(/needs an audit step \(audit\)/)
  const plan = await s.call('orchestrator_plan', { steps: [{ role: 'frontend', task: '做计算器页面', helpers: 2 }, { role: 'audit', task: '检查整个改动' }] })
  expect(plan).toMatchObject({ recorded: true, revision: 1, steps: [{ role: 'frontend', name: '前端', agent: null }, { role: 'audit', name: '审计' }], next: expect.stringMatching(/spawn_teammate.*no longer change files/s) })
  // A helper count from an older habit is dropped: teammates start no agents.
  expect(s.state().plan!.steps).toEqual(PLAN.steps)
  // A new plan replaces the old one and may not drop a role that already works.
  s.spawn('frontend')
  await expect(s.call('orchestrator_plan', { steps: [{ role: 'backend', task: 'x' }, { role: 'audit', task: 'y' }] })).rejects.toThrow(/frontend already works on this ticket/)
  expect((await s.call('orchestrator_plan', { steps: [{ role: 'frontend', task: 'x' }, { role: 'backend', task: 'b' }, { role: 'audit', task: 'y' }] })).revision).toBe(2)
  expect((await s.log()).filter(line => line.kind === 'plan').map(line => line.revision)).toEqual([1, 2])
})

it('plans and spawns scoped roles only for the ticket repository and rejects an old plan after the role disappears', async () => {
  const roles = defaultRoles()
  const frontend = roles.find(role => role.id === 'frontend')!
  let enabled = true
  const roster = (repo?: string) => repo === 'acme/alpha' && enabled ? [...roles, { ...frontend, id: 'quant', name: 'Quant' }] : roles
  const alpha = setup({ roster, repository: 'acme/alpha' })
  const beta = setup({ roster, repository: 'acme/beta' })
  const plan = { steps: [{ role: 'quant', task: 'Check calculations' }, PLAN.steps[1]!] }
  await alpha.call('orchestrator_plan', plan)
  await expect(beta.call('orchestrator_plan', plan)).rejects.toThrow(/quant/)
  expect(alpha.guard('spawn_teammate', { name: 'quant' })).toBeUndefined()
  enabled = false
  expect(alpha.guard('spawn_teammate', { name: 'quant' })).toContain('no longer available')
})

it('rejects planning and spawning a disabled global role only in the affected repository', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-roster-'))
  const store = new Store(join(dir, 'db'))
  try {
    const registry = new AgentRegistry({ store, memory: new AgentMemoryStore(dir, store.db) })
    const roster = registry.roster.bind(registry)
    const a = setup({ roster, repository: 'acme/a' })
    const b = setup({ roster, repository: 'acme/b' })
    await a.call('orchestrator_plan', PLAN)
    registry.setRepositoryRoleEnabled('acme/a', 'frontend', false)
    await expect(a.call('orchestrator_plan', PLAN)).rejects.toThrow(/frontend is not a role of this workspace/)
    expect(a.guard('spawn_teammate', { name: 'frontend' })).toContain('no longer available')
    await b.call('orchestrator_plan', PLAN)
    expect(b.guard('spawn_teammate', { name: 'frontend' })).toBeUndefined()
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('lets the Lead start teammates only for roles of its plan, by role id and fresh; DSH\'s member record makes each its role', async () => {
  const s = setup()
  expect(s.guard('spawn_teammate', { name: 'frontend', prompt: 'x' })).toMatch(/record the plan with orchestrator_plan first/)
  await s.call('orchestrator_plan', PLAN)
  expect(s.guard('spawn_teammate', { name: 'reviewer', prompt: 'x' })).toMatch(/role id of your plan \(frontend, audit\)/)
  expect(s.guard('spawn_teammate', { name: 'frontend', prompt: 'x', context: 'fork' })).toMatch(/fresh/)
  const front = s.spawn('frontend')
  expect(s.state().agents.frontend?.agent).toBe(front)
  expect(s.dispatch.roleOf(front)).toMatchObject({ role: { id: 'frontend', write: true } })
  expect(s.dispatch.roleOf('someone-else')).toBeUndefined()
  // Both are logged; the log is appended without waiting, so their order on disk is not fixed.
  expect((await s.log()).filter(line => line.kind === 'spawn-asked' || line.kind === 'spawn').map(line => `${line.kind} ${line.role}`).sort()).toEqual(['spawn frontend', 'spawn-asked frontend'])
  // A teammate named otherwise, or a child of a worker that does not lead a team, is no role.
  s.events.push({ type: 'team/member', data: { member: { id: 'tm-x', name: 'helper' } } })
  expect(s.dispatch.teammate({ id: 'tm-x', session: { header: { parentSession: s.worker.id } } } as unknown as Agent)).toBeUndefined()
  s.worker.session.header = { agentPreset: 'dsh-superagent-worker' }
  expect(s.dispatch.teammate({ id: front, session: { header: { parentSession: s.worker.id } } } as unknown as Agent)).toBeUndefined()
})

it('guards the Lead: no write or edit once its plan holds a writing role; messages go through and are logged', async () => {
  const s = setup()
  // Before a plan the worker does a small ticket itself.
  expect(s.guard('write')).toBeUndefined()
  expect(s.guard('bash')).toBeUndefined()
  await s.call('orchestrator_plan', PLAN)
  expect(s.guard('write')).toMatch(/you do not change files yourself/)
  expect(s.guard('edit')).toMatch(/you do not change files yourself/)
  expect(s.guard('read')).toBeUndefined()
  s.spawn('frontend')
  expect(s.guard('send_message', { target: 'frontend', message: '修一下' })).toBeUndefined()
  expect(s.guard('wait_agent', { timeout_ms: 60000 })).toBeUndefined()
  expect((await s.log()).filter(line => line.kind === 'send')).toMatchObject([{ role: 'frontend', message: '修一下' }])
})

it('leaves the Lead its write tools when its plan holds only the audit (it wrote the change itself)', async () => {
  const s = setup()
  await s.call('orchestrator_plan', { steps: [{ role: 'audit', task: '检查我做的改动' }] })
  expect(s.guard('edit')).toBeUndefined()
})

it('makes a teammate its role: a writer keeps write and the Team messages, starts no agent, and hands back with its closing message', async () => {
  const s = setup()
  await s.call('orchestrator_plan', PLAN)
  s.spawn('frontend')
  const front = await applied(s, 'frontend')
  expect(front.registered.restrict[0]).toEqual(['read', 'write', 'edit', 'glob', 'grep', 'bash', 'skill', 'todo_write', 'send_message', 'list_agents', 'wait_agent', 'web_search'])
  expect(front.registered.tools.has('audit_verdict')).toBe(false)
  const text = front.registered.sections[0]!.text()
  expect(text).toContain('[dsh-superagent role: 前端 (frontend)]')
  expect(text).toMatch(/teammate of the Team Lead.*closing message reaches the Lead by itself.*never send it with send_message as well/s)
  expect(text).not.toContain('<request>')
  expect(front.guard('subagent')).toMatch(/not used by a teammate/)
  expect(front.guard('workflow')).toMatch(/not used by a teammate/)
  expect(front.guard('bash')).toBeUndefined()
  expect(front.guard('send_message', { target: 'lead', message: '要用哪个颜色？' })).toBeUndefined()
})

it('makes an audit teammate read only: no write or edit, the person\'s own words, and audit_verdict', async () => {
  const s = setup()
  await s.call('orchestrator_plan', PLAN)
  s.spawn('frontend'); s.spawn('audit')
  const audit = await applied(s, 'audit')
  expect(audit.registered.restrict[0]).toEqual(['read', 'glob', 'grep', 'bash', 'skill', 'todo_write', 'send_message', 'list_agents', 'wait_agent', 'web_search'])
  const text = audit.registered.sections[0]!.text()
  expect(text).toContain('<request>\n做一个计算器，1/0 要报错\n</request>')
  expect(text).toContain('commit abc1234')
  expect(audit.registered.tools.has('audit_verdict')).toBe(true)
})

async function audited(s: Setup) {
  await s.call('orchestrator_plan', PLAN)
  const front = s.spawn('frontend'), audit = s.spawn('audit')
  const made = await applied(s, 'audit')
  const verdict = (args: unknown) => made.registered.tools.get('audit_verdict')!.execute(args, { signal: AbortSignal.timeout(5000) })
  return { front, audit, verdict }
}
const signal = () => AbortSignal.timeout(5000)

it('gates a ready report of a planned ticket on a passed audit of exactly the change the tree holds', async () => {
  const auditGate = vi.fn(async () => ({ decision: 'skip_audit', reason: 'A prototype.' } as const))
  const s = setup({ auditGate })
  s.tree.lines = 400
  const a = await audited(s)
  expect(await s.dispatch.gate(s.ticket, signal())).toMatchObject({ by: 'no-audit', refused: expect.stringContaining('send_message to your teammate audit') })
  await expect(a.verdict({ passed: true, problems: ['x'] })).rejects.toThrow(/passed true has no problems/)
  await expect(a.verdict({ passed: false })).rejects.toThrow(/needs each problem/)
  expect(await a.verdict({ passed: false, problems: ['1+1 得 12，应为 2'] })).toMatchObject({ recorded: true, passed: false })
  const failed = await s.dispatch.gate(s.ticket, signal())
  expect(failed).toMatchObject({ by: 'audit-failed' })
  expect(failed.refused).toMatch(/- 1\+1 得 12，应为 2\n.*teammate responsible/s)
  // Fixed (the tree changed), audited again and passed: the report goes through.
  s.tree.digest = 'd1'
  await a.verdict({ passed: true })
  expect(await s.dispatch.gate(s.ticket, signal())).toEqual({ by: 'audit' })
  // A file changed after the pass: the verdict no longer covers the change.
  s.tree.digest = 'd2'
  expect(await s.dispatch.gate(s.ticket, signal())).toMatchObject({ by: 'audit-stale', refused: expect.stringContaining('files changed after the audit passed') })
  expect((await s.log()).filter(line => line.kind === 'gate').map(line => [line.by, line.refused])).toEqual([['no-audit', true], ['audit-failed', true], ['audit', false], ['audit-stale', true]])
  expect(auditGate).not.toHaveBeenCalled()
})

it('gates a ticket without a plan on its size: small passes, anything else is told to start the audit as a teammate', async () => {
  const s = setup()
  expect(await s.dispatch.gate(s.ticket, signal())).toEqual({ by: 'fast-pass' })
  s.tree.lines = 21
  const refused = await s.dispatch.gate(s.ticket, signal())
  expect(refused).toMatchObject({ by: 'no-audit' })
  expect(refused.refused).toMatch(/changes 21 lines in 1 files against abc1234.*orchestrator_plan that holds the audit role \(audit\).*spawn_teammate/s)
  s.tree.lines = 2; s.tree.files = 2
  expect((await s.dispatch.gate(s.ticket, signal())).by).toBe('no-audit')
  // A directory it cannot read lets the report through, as the final review does.
  const gone = { ...s.ticket, execution: { ...s.ticket.execution!, directory: '/nonexistent/dir' } } as Ticket
  expect(await s.dispatch.gate(gone, signal())).toEqual({ by: 'unreadable' })
})

it('skips the model for small changes and logs a semantic fast pass for a larger draft', async () => {
  const auditGate = vi.fn<NonNullable<DispatchHost['auditGate']>>(async () => ({ decision: 'skip_audit', reason: 'A prototype.' }))
  const s = setup({ auditGate })
  s.tree.lines = 20
  expect(await s.dispatch.gate(s.ticket, signal())).toEqual({ by: 'fast-pass' })
  expect(auditGate).not.toHaveBeenCalled()

  s.tree.lines = 21
  s.tree.changed[0]!.added = 21
  expect(await s.dispatch.gate(s.ticket, signal())).toEqual({ by: 'fast-pass' })
  expect(auditGate).toHaveBeenCalledWith(s.ticket, { size: { lines: 21, files: 1, base: 'abc1234', changed: s.tree.changed }, digest: 'd0' }, expect.any(AbortSignal))
  await vi.waitFor(async () => expect(await s.log()).toContainEqual(expect.objectContaining({
    kind: 'gate', by: 'fast-pass', semantic: true, reason: 'A prototype.',
  })))
  s.tree.files = 51
  auditGate.mockClear()
  expect(await s.dispatch.gate(s.ticket, signal())).toMatchObject({ by: 'no-audit' })
  expect(auditGate).not.toHaveBeenCalled()
})

it('refuses a blocked unplanned ticket without invoking auditGate or fast-pass', async () => {
  const auditGate = vi.fn<NonNullable<DispatchHost['auditGate']>>().mockResolvedValue({ decision: 'skip_audit', reason: 'Draft.' })
  const s = setup({ auditGate })
  for (let n = 0; n < MAX_REFUSALS; n++) s.guard('spawn_teammate', { name: 'frontend', prompt: 'x' })
  expect(s.state().blocked).toMatch(/5 calls in a row/)
  s.tree.lines = 10
  s.tree.files = 1
  expect(await s.dispatch.gate(s.ticket, signal())).toMatchObject({ by: 'blocked' })
  s.tree.lines = 500
  expect(await s.dispatch.gate(s.ticket, signal())).toMatchObject({ by: 'blocked' })
  expect(auditGate).not.toHaveBeenCalled()
  // Once a person's message lifts the block and fast-pass settles, the cleared block stays persisted.
  ;(s.ticket.inputs as unknown[]).push({ id: 'i-lift', kind: 'trigger', triggerId: 'x', human: true, at: new Date(Date.now() + 1000).toISOString() })
  s.tree.lines = 10
  expect(await s.dispatch.gate(s.ticket, signal())).toEqual({ by: 'fast-pass' })
  expect(s.state().blocked).toBeUndefined()
  expect(await s.dispatch.gate(s.ticket, signal())).toEqual({ by: 'fast-pass' })
})

it.each(['require_audit', 'invalid', 'unavailable', 'error'] as const)('refuses a large unplanned change when classification is %s', async outcome => {
  const auditGate: DispatchHost['auditGate'] = async () => {
    if (outcome === 'error') throw new Error('model failed')
    if (outcome === 'unavailable') return undefined
    return { decision: outcome as 'require_audit', reason: 'Production work.' }
  }
  const s = setup({ auditGate })
  s.tree.lines = 21
  expect(await s.dispatch.gate(s.ticket, signal())).toMatchObject({ by: 'no-audit', refused: expect.stringContaining('no audit checked it') })
})

it('refuses a large unplanned change when the model ignores the 25-second deadline', async () => {
  const deadline = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
  const started = Promise.withResolvers<AbortSignal>()
  const s = setup({ auditGate: async (_ticket, _tree, modelSignal) => {
    started.resolve(modelSignal)
    return new Promise(() => {})
  } })
  s.tree.lines = 21
  try {
    const { digest, ...size } = s.tree
    const gate = s.dispatch.gateWithTree(s.ticket, { size, digest }, new AbortController().signal)
    const modelSignal = await started.promise
    expect(timeout).toHaveBeenCalledWith(25_000)
    deadline.abort(new DOMException('Timed out', 'TimeoutError'))
    expect(modelSignal.aborted).toBe(true)
    expect(await gate).toMatchObject({ by: 'no-audit' })
  } finally { timeout.mockRestore() }
})

it('refuses a verdict when files changed while the audit ran', async () => {
  const s = setup()
  const a = await audited(s)
  s.dispatch.auditBegins(a.audit)
  await Promise.resolve()
  s.tree.digest = 'touched'
  await expect(a.verdict({ passed: true })).rejects.toThrow(/files of the ticket changed while you audited/)
  expect(s.state().audits).toHaveLength(0)
  // It checks the change as it stands now and gives its verdict again.
  expect(await a.verdict({ passed: true })).toMatchObject({ recorded: true })
  expect(s.state().audits.map(audit => audit.digest)).toEqual(['touched'])
})

it(`blocks the ticket when the audit still does not pass after ${MAX_RETURNS} returns: no teammate, no message, no ready; a person's message lifts it`, async () => {
  const s = setup()
  const a = await audited(s)
  for (let n = 1; n <= MAX_RETURNS; n++) {
    await a.verdict({ passed: false, problems: [`problem ${n}`] })
    expect(s.state().blocked).toBeUndefined()
    expect(s.guard('send_message', { target: 'frontend', message: 'fix' })).toBeUndefined()
  }
  await a.verdict({ passed: false, problems: ['still wrong'] })
  expect(s.state()).toMatchObject({ failed: MAX_RETURNS + 1, blocked: `the audit did not pass ${MAX_RETURNS + 1} times` })
  expect(s.guard('send_message', { target: 'frontend', message: 'fix' })).toMatch(/Dispatching has stopped.*orchestrator_report with state blocked/s)
  expect(s.guard('spawn_teammate', { name: 'backend', prompt: 'x' })).toMatch(/Dispatching has stopped/)
  await expect(s.call('orchestrator_plan', PLAN)).rejects.toThrow(/Dispatching has stopped/)
  expect(await s.dispatch.gate(s.ticket, signal())).toMatchObject({ by: 'blocked' })
  // The person says what to do: a new round, the counts start again.
  ;(s.ticket.inputs as unknown[]).push({ id: 'i1', kind: 'trigger', triggerId: 'x', human: true, at: new Date(Date.now() + 1000).toISOString() })
  expect(s.guard('send_message', { target: 'frontend', message: '按用户说的改' })).toBeUndefined()
  await a.verdict({ passed: false, problems: ['one more'] })
  expect(s.state()).toMatchObject({ failed: 1 })
  expect(s.state().blocked).toBeUndefined()
})

it(`blocks the ticket after ${MAX_REFUSALS} refusals in a row; an accepted call starts the count again`, async () => {
  const s = setup()
  for (let n = 1; n < MAX_REFUSALS; n++) expect(s.guard('spawn_teammate', { name: 'frontend', prompt: 'x' })).not.toMatch(/Dispatching has stopped/)
  expect(s.state().refusals).toBe(MAX_REFUSALS - 1)
  await s.call('orchestrator_plan', PLAN)
  expect(s.state().refusals).toBe(0)
  for (let n = 1; n < MAX_REFUSALS; n++) s.guard('write')
  expect(s.state().blocked).toBeUndefined()
  expect(s.guard('write')).toMatch(/you do not change files yourself.*\nDispatching has stopped on this ticket: 5 calls in a row were refused/s)
  expect((await s.log()).filter(line => line.kind === 'refused').at(-1)).toMatchObject({ what: 'write', refusals: MAX_REFUSALS, blocked: '5 calls in a row were refused' })
})

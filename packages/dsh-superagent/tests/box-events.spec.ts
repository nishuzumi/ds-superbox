/** A VM that stops answering or restarts (11-13 17:08): tickets that wait for a person keep their stage; running ones are marked or resumed. */
import { expect, it, vi } from 'vitest'
import { key, type Ticket } from '../src/core/index.ts'
import { DshExecutor, type ExecutorHost } from '../src/executor/dsh.ts'
import { Later } from '../src/app/effects.ts'
import { EnvironmentSchema, SettingsSchema } from '../src/policy.ts'

const ticket = (id: string, report: string): Ticket => ({ id, inputs: [], execution: { environment: 'vm1', name: `n-${id}`, directory: `/w/n-${id}`, assignment: '' },
  assignments: [{ id: `a-${id}`, state: 'running', startedAt: 'x', report: { state: report, summary: `was ${report}`, at: '2026-11-13T00:00:00.000Z' } }] }) as unknown as Ticket
function executor(tickets: Ticket[]) {
  const reports: [string, string][] = [], prompts: string[] = []
  const host = {
    context: { agents: { get: () => undefined }, logger: { info() {}, warn() {} } },
    engine: { report: (id: string, report: { state: string }) => { reports.push([id, report.state]); return tickets.find(t => t.id === id) } },
    store: { tickets: { get: (id: string) => tickets.find(t => t.id === id), open: () => tickets, list: () => tickets }, settings: () => ({ executor: { maxWorkers: 1 } }), atomic: (f: () => unknown) => f() },
    boxes: { prompt: (_env: unknown, session: string) => { prompts.push(session); return Promise.resolve() } },
    effects: { handle: () => {} }, lifetime: new AbortController().signal,
  } as unknown as ExecutorHost
  return { exec: new DshExecutor(host), reports, prompts }
}
const env = { id: 'vm1' } as never

it('leaves a ticket waiting for acceptance alone when its VM stops answering, and marks a working one', () => {
  const { exec, reports } = executor([ticket('ready1', 'ready'), ticket('work1', 'progress')])
  exec.boxUnreachable(env, '2026-11-13T09:08:25Z', 'other side closed')
  expect(reports).toEqual([['work1', 'progress']])
})
it('resumes only the working tickets of a restarted VM, not those waiting for acceptance', () => {
  const { exec, prompts } = executor([ticket('ready1', 'ready'), ticket('work1', 'progress'), ticket('block1', 'blocked')])
  exec.boxRestarted(env, 'boot-2')
  expect(prompts).toEqual(['worker-work1'])
})
it('also resumes a ticket waiting for acceptance whose worker was given a follow-up after its report (11-17: a dsh kill lost its shell job)', () => {
  const asked = ticket('asked1', 'ready'), old = ticket('old1', 'ready')
  ;(asked.assignments[0] as { deliveredAt?: string }).deliveredAt = '2026-11-13T00:05:00.000Z'
  ;(old.assignments[0] as { deliveredAt?: string }).deliveredAt = '2026-11-12T23:59:00.000Z'
  const { exec, prompts } = executor([asked, old, ticket('ready1', 'ready')])
  exec.boxRestarted(env, 'boot-3')
  expect(prompts).toEqual(['worker-asked1'])
})

it('launches a missing ACP session with the full context and sends incremental assignments to an existing session', async () => {
  let launchHandler: ((payload: { ticketId: string; assignmentId: string }) => Promise<void>) | undefined
  let sessionExists = false
  const launched: Array<{ sessionId: string; requestId: string; text: string }> = []
  const prompted: Array<{ sessionId: string; requestId: string; text: string; mode: string }> = []
  const started: Array<[string, string]> = []

  const boxEnv = {
    id: 'vm1',
    root: '/home/ubuntu/workspace',
    maxWorkers: 2,
    dsh: { port: 3101, tokenFile: '/tmp/token' },
  }
  const resumedTicket = {
    id: 'bf06ddfec3c9fbce30d3c4a057f40958',
    title: 'Add dark mode toggle',
    origin: { triggerId: 'trig-1', triggerIds: ['trig-1'] },
    inputs: [],
    undelivered: [],
    execution: {
      environment: 'vm1',
      name: 'dark-mode-bf06ddfec3c9',
      directory: '/home/ubuntu/workspace/dark-mode-bf06ddfec3c9',
      assignment: 'Implement toggle in navbar',
    },
    assignments: [
      { id: 'a1', state: 'ended', startedAt: '2026-11-16T10:00:00.000Z', endedAt: '2026-11-16T10:05:00.000Z', endedReason: 'completed' },
      { id: 'a2', state: 'pending' },
    ],
  } as unknown as Ticket

  const trigger = {
    id: 'trig-1',
    source: 'local',
    actor: { id: 'owner' },
    threads: [{ source: 'local', id: 'th-1' }],
    at: '2026-11-16T09:59:00.000Z',
    text: 'Please add dark mode toggle to the header.',
  }

  const host = {
    context: { agents: { get: () => undefined }, logger: { info() {}, warn() {} } },
    engine: {
      assignmentStarted: (tid: string, aid: string) => { started.push([tid, aid]) },
      report: () => resumedTicket,
    },
    store: {
      tickets: { get: () => resumedTicket, open: () => [resumedTicket], list: () => [resumedTicket], save: () => {} },
      triggers: { get: (id: string) => id === 'trig-1' ? trigger : undefined },
      settings: () => ({ sources: {}, executor: { maxWorkers: 2, environments: [boxEnv] } }),
      atomic: (f: () => unknown) => f(),
    },
    remote: {
      require: () => boxEnv,
      environment: () => boxEnv,
      environments: () => [boxEnv],
      sync: async () => {},
      exists: async () => true,
    },
    boxes: {
      down: () => undefined,
      hasSession: async () => sessionExists,
      launch: async (_env: unknown, _t: unknown, sessionId: string, requestId: string, text: string) => {
        launched.push({ sessionId, requestId, text })
      },
      prompt: async (_env: unknown, sessionId: string, requestId: string, text: string, mode: string) => {
        prompted.push({ sessionId, requestId, text, mode })
      },
    },
    sessions: { relay: () => {} },
    closing: () => false,
    paused: () => false,
    environment: () => [],
    sourceLink: async () => ({}),
    repliedTo: () => undefined,
    effects: {
      handle: (name: string, fn: any) => {
        if (name === 'launch') launchHandler = fn
      },
    },
    lifetime: new AbortController().signal,
  } as unknown as ExecutorHost

  new DshExecutor(host)
  expect(launchHandler).toBeTypeOf('function')

  // Case 1: VM was recreated clean (`hasSession === false`) -> falls back to `boxes.launch` with full initial payload!
  await launchHandler!({ ticketId: resumedTicket.id, assignmentId: 'a2' })
  expect(launched).toHaveLength(1)
  expect(prompted).toHaveLength(0)
  expect(launched[0]!.sessionId).toBe(`worker-${resumedTicket.id}`)
  expect(launched[0]!.requestId).toBe(key(`assignment:${resumedTicket.id}:a2`))
  const fullPayload = JSON.parse(launched[0]!.text)
  expect(fullPayload).toMatchObject({
    ticket_id: resumedTicket.id,
    title: 'Add dark mode toggle',
    assignment: 'Implement toggle in navbar',
    trigger: expect.objectContaining({ trigger_id: 'trig-1', text: 'Please add dark mode toggle to the header.' }),
  })
  expect(started).toEqual([[resumedTicket.id, 'a2']])

  // A mapped session receives only the incremental assignment.
  launched.length = 0
  started.length = 0
  sessionExists = true
  await launchHandler!({ ticketId: resumedTicket.id, assignmentId: 'a2' })
  expect(launched).toHaveLength(0)
  expect(prompted).toHaveLength(1)
  expect(JSON.parse(prompted[0]!.text)).toEqual({
    ticket_id: resumedTicket.id,
    assignment: 2,
  })
  expect(started).toEqual([[resumedTicket.id, 'a2']])
})

it('reserves repository capacity during creation and launches the queued ticket after capacity is free', async () => {
  const lifetime = new AbortController()
  const repository = 'Acme/Widgets'
  const settings = SettingsSchema.parse({ executor: { environments: [] }, sources: { github: { enabled: true,
    config: { repositories: [{ repository, vmMode: 'per-ticket', ephemeralMax: 1 }] } } } })
  const envs = settings.executor.environments!
  const records = new Map<string, Ticket>()
  const origin = { triggerId: 'github-trigger', triggerIds: ['github-trigger'] }
  const trigger = { id: origin.triggerId, source: 'github', actor: { id: 'owner' }, at: '2026-01-01', text: 'Fix docs',
    threads: [{ source: 'github', id: 'acme/widgets#1' }], meta: { repository: '' } }
  const provisioning = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const create = vi.fn(async ({ ticketId, template }: { ticketId: string; template: string }) => {
    entered.resolve()
    await provisioning.promise
    const env = EnvironmentSchema.parse({ id: `eph-${ticketId}`, root: '/home/ubuntu/workspace', transport: { kind: 'truebot' },
      repo: { path: '/r/docs.git' }, match: { tag: `eph-${ticketId}` }, dsh: { port: 3100, tokenFile: '/tokens/vm' }, maxWorkers: 1,
      ephemeral: { ticketId, repository, template, createdAt: '2026-01-01' } })
    envs.push(env)
    return env
  })
  const launched = vi.fn(async () => {})
  let launch: (payload: { ticketId: string; assignmentId: string }) => Promise<void> = async () => { throw new Error('Missing launch handler') }
  let deliver: (payload: { ticketId: string }) => Promise<void> = async () => { throw new Error('Missing delivery handler') }
  const executor = new DshExecutor({
    context: { agents: { get: () => undefined } }, machine: { stateDir: '/state' },
    store: { settings: () => settings, tickets: { get: (id: string) => records.get(id), open: () => [...records.values()],
      save: (item: Ticket) => { records.set(item.id, item) } }, triggers: { get: () => trigger }, atomic: (f: () => unknown) => f() },
    engine: { assignmentStarted: () => {}, report: (_id: string, report: { summary: string }) => { throw new Error(report.summary) },
      inputsDelivered: (id: string) => { records.get(id)!.undelivered = [] } },
    effects: { handle: (kind: string, fn: typeof launch) => { if (kind === 'launch') launch = fn; if (kind === 'delivery') deliver = fn as typeof deliver } },
    remote: { require: (item: Ticket) => envs.find(env => env.id === item.execution?.environment),
      environment: (id?: string) => envs.find(env => env.id === id), environments: () => envs, exists: async () => true,
      choose: () => ({ error: 'No matching shared VM' }) },
    vmHost: { createEphemeralForTicket: create, ephemeralState: async () => 'running' },
    boxes: { launch: launched, down: () => undefined },
    closing: () => false, paused: () => false, sourceLink: async () => ({}), repliedTo: () => undefined, lifetime: lifetime.signal,
  } as unknown as ExecutorHost)
  const prepare = (id: string) => executor.prepare({ id, title: 'Fix docs', origin, mandate: { strength: 'explicit', basis: {} },
    assignments: [{ id: `a-${id}`, state: 'pending' }], inputs: [], undelivered: [] } as unknown as Ticket,
    { kind: 'accept', name: 'fix-docs' } as never)
  try {
    records.set('one', prepare('one'))
    records.set('two', prepare('two'))
    trigger.meta.repository = 'unknown/repository'
    expect(prepare('unmatched').execution).toMatchObject({ directory: '', environmentError: 'No matching shared VM' })
    trigger.meta.repository = ''
    expect(records.get('one')?.execution).toMatchObject({ ephemeral: { repository, template: 'sa-repo:0' } })
    const first = launch({ ticketId: 'one', assignmentId: 'a-one' })
    await entered.promise
    try {
      await expect(launch({ ticketId: 'two', assignmentId: 'a-two' })).rejects.toBeInstanceOf(Later)
      expect(create).toHaveBeenCalledTimes(1)
    } finally { provisioning.resolve(); await first }
    expect(launched).toHaveBeenCalledTimes(1)
    records.delete('one')
    envs.pop()
    await launch({ ticketId: 'two', assignmentId: 'a-two' })
    expect(records.get('two')?.execution?.environment).toBe('eph-two')
    expect(launched).toHaveBeenCalledTimes(2)
    expect(executor.environmentLoad()).toEqual([])
    expect(executor.environmentLoad(true).map(env => env.id)).toEqual(['eph-two'])
    const active = records.get('two')!
    active.assignments[0]!.state = 'running'
    active.execution!.assignment = 'Update the documentation'
    active.inputs = [{ id: 'follow-up', kind: 'text', text: 'Include an example' }] as Ticket['inputs']
    active.undelivered = ['follow-up']
    active.execution!.environment = 'eph-missing'
    envs.pop()
    await deliver({ ticketId: 'two' })
    expect(launched).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'eph-two' }), expect.anything(), 'worker-two', key('follow-up'), expect.any(String))
    const payload = JSON.parse((launched.mock.lastCall as unknown as unknown[])[4] as string)
    expect(payload).toMatchObject({ title: 'Fix docs', assignment: 'Update the documentation', trigger: { text: 'Fix docs' }, follow_up: 'Include an example' })
    expect(records.get('two')!.undelivered).toEqual([])
  } finally { lifetime.abort() }
})

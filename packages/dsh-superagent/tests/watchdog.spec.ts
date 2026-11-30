import { afterEach, expect, it, vi } from 'vitest'
import { redactWatchdogText, Watchdog, watchdogMessage, type WatchdogEvent, type WatchdogMode, type WatchdogRequest } from '../src/app/watchdog.ts'
import { WatchdogJudge } from '../src/app/watchdog-judge.ts'
import type { WatchdogOptions } from '../src/app/watchdog.ts'
import { watchdogTicketView } from '../src/app/views/tickets.ts'
import { policyHistory } from '../src/app/settings-history.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { DaemonWorkers, JobTracker } from '../src/executor/daemon-workers.ts'
import { DshExecutor, type ExecutorHost } from '../src/executor/dsh.ts'
import { SettingsSchema } from '../src/policy.ts'
import type { Ticket, WorkerReport } from '../src/core/index.ts'
import type { Key } from '../src/kv.ts'

function probe(options: WatchdogOptions = { progressSteps: Infinity, progressMs: Infinity }) {
  const requests: WatchdogRequest[] = []
  let time = 0, sequence = 0
  const watchdog = new Watchdog(request => requests.push(request), { ...options, now: () => time })
  watchdog.markResumed('ticket', 'assignment')
  return { watchdog, requests, at: (ms: number) => { time = ms },
    call(name: string, args: unknown, error?: string) {
      const callId = String(++sequence)
      watchdog.update('ticket', 'assignment', 'tool/call', { callId, name, arguments: args })
      watchdog.update('ticket', 'assignment', 'tool/result', { callId, isError: error !== undefined, text: error })
    },
  }
}

it.each([[0, 600_000], [1, 1_200_000]])('detects silence with %i background jobs at %ims', (jobs, limit) => {
  const { watchdog, requests, at } = probe()
  at(limit - 1)
  watchdog.check('ticket', 'assignment', jobs)
  expect(requests).toEqual([])
  at(limit)
  watchdog.check('ticket', 'assignment', jobs)
  watchdog.check('ticket', 'assignment', jobs)
  expect(requests).toMatchObject([{ signal: 'stalled', evidence: { silentSeconds: limit / 1000 } }])
})

it('counts equivalent consecutive failures and resets after a success', () => {
  const { requests, call } = probe()
  for (let i = 0; i < 3; i++) call('bash', { i }, 'command failed')
  call('read', { path: 'README' })
  for (let i = 0; i < 3; i++) call('bash', { i: i + 3 }, 'command failed')
  expect(requests).toEqual([])
  call('bash', {}, '  command\nfailed ')
  expect(requests).toMatchObject([{ signal: 'tool_error_streak', evidence: { tool: 'bash', repeatCount: 4 } }])
})

it('detects repeated calls with recursively reordered arguments', () => {
  const { call, requests } = probe()
  for (let i = 0; i < 5; i++) call('bash', i % 2 ? '{"a":[{"x":2,"y":3}],"b":1}' : { b: 1, a: [{ y: 3, x: 2 }] })
  expect(requests).toMatchObject([{ signal: 'repeat_loop', evidence: { tool: 'bash', repeatCount: 5 } }])
})

it('detects repeated edits to two files since the last successful verification', () => {
  const { call, requests } = probe()
  for (let i = 0; i < 4; i++) call('edit', { path: 'a', i })
  call('bash', { command: 'pnpm test' })
  for (let i = 0; i < 4; i++) call('write', { path: i % 2 ? './a' : 'b', i })
  expect(requests).toEqual([])
  call('edit', { path: 'a', i: 5 })
  expect(requests).toMatchObject([{ signal: 'repeat_loop', evidence: { repeatCount: 5 } }])
})

it('detects three alternating pairs of calls', () => {
  const { call, requests } = probe()
  for (let i = 0; i < 6; i++) call('bash', { command: i % 2 ? 'first' : 'second' })
  expect(requests).toMatchObject([{ signal: 'repeat_loop', evidence: { repeatCount: 6 } }])
})

it.each(['job_output', 'job_list', 'wait_agent', 'orchestrator_read', 'memory_recall'])('exempts polling with %s', name => {
  const { call, requests } = probe()
  for (let i = 0; i < 30; i++) call(name, {})
  expect(requests).toEqual([])
})

it('clears the call window, step count and old request on resume', () => {
  const { watchdog, requests, call } = probe()
  for (let i = 0; i < 81; i++) watchdog.update('ticket', 'assignment', 'step/start', {})
  expect(requests).toMatchObject([{ signal: 'step_limit', evidence: { steps: 80 } }])
  for (let i = 0; i < 4; i++) call('bash', {})
  watchdog.markResumed('ticket', 'assignment')
  expect(watchdog.current(requests[0]!)).toBe(false)
  for (let i = 0; i < 79; i++) watchdog.update('ticket', 'assignment', 'step/start', {})
  call('bash', {})
  expect(requests).toHaveLength(1)
  watchdog.update('ticket', 'assignment', 'step/start', {})
  expect(requests.map(request => request.signal)).toEqual(['step_limit', 'step_limit'])
})

it('defaults old settings to observe and accepts all three modes', () => {
  expect(SettingsSchema.parse({ executor: { maxWorkers: 2 } }).executor.watchdogMode).toBe('observe')
  for (const watchdogMode of ['off', 'observe', 'auto']) expect(SettingsSchema.parse({ executor: { watchdogMode } }).executor.watchdogMode).toBe(watchdogMode)
})

function vmWorker(mode: WatchdogMode, { down = false, idle = false, confirmed = true, timeoutMs = 100, canSteer = false,
  modelCall, options }: { down?: boolean; idle?: boolean; confirmed?: boolean; timeoutMs?: number; canSteer?: boolean;
    modelCall?: (system: string, prompt: string, signal: AbortSignal) => Promise<string>; options?: WatchdogOptions } = {}) {
  const env = { id: 'vm', dsh: { port: 3101, tokenFile: '/tmp/test-token' } }
  const ticket = { id: 'ticket', title: 'Example', origin: { triggerId: 'origin' }, mandate: { scope: {}, actor: { source: 'local' } }, channels: [],
    createdAt: '2026-11-23T00:00:00Z', updatedAt: '2026-11-23T00:00:00Z', execution: { environment: env.id },
    inputs: [], undelivered: [], assignments: [{ id: 'assignment', startedAt: '2026-11-23T00:00:00Z', state: 'running' }] } as unknown as Ticket
  const settings = SettingsSchema.parse({ executor: { watchdogMode: mode } })
  const records = new Map<string, unknown>()
  const get = <V>(key: Key<V>) => records.get(key) as V | undefined
  const handlers = new Map<string, (payload: { ticketId: string }) => Promise<void>>()
  const stop = Promise.withResolvers<boolean>()
  const boxes = { down: () => down ? 'down' : undefined, inspectSession: vi.fn(async () => ({ idle, jobs: 0 })),
    cancel: vi.fn(async () => {}), waitTurnSettled: vi.fn(() => stop.promise), canSteer: () => canSteer, prompt: vi.fn(async () => {}) }
  const report = vi.fn((_id: string, next: WorkerReport) => {
    ticket.assignments[0]!.report = { state: next.state, summary: next.summary, at: new Date().toISOString() }
    return ticket
  })
  const turnEnded = vi.fn()
  const assignmentInterrupted = vi.fn()
  const relay = vi.fn()
  const health = vi.fn()
  const watchdogJudge = modelCall && new WatchdogJudge({ context: {} as never, store: {
    get, settings: () => settings, triggers: { get: () => undefined } as never,
  }, modelCall })
  const executor = new DshExecutor({
    context: { on: () => () => {}, agents: new Map() }, boxes, remote: { environment: () => env, resultStands: async () => undefined },
    watchdogJudge,
    closing: () => false, paused: () => false, lifetime: new AbortController().signal,
    engine: { report, turnEnded, assignmentInterrupted }, sessions: { relay }, health: { get: () => undefined, set: health },
    store: { tickets: { open: () => [ticket], get: () => ticket, list: () => [ticket] }, settings: () => settings, get,
      set: (key: string, value: unknown) => records.set(key, value), atomic: (fn: () => unknown) => fn() },
    effects: { handle: (name: string, fn: never) => handlers.set(name, fn) },
  } as unknown as ExecutorHost, { stallMs: 10, stopTimeoutMs: timeoutMs, ...options })
  executor.install()
  return { executor, boxes, report, turnEnded, assignmentInterrupted, relay, health, ticket, view: () => watchdogTicketView({ get }, ticket),
    delivery: () => handlers.get('delivery')!({ ticketId: ticket.id }), finish: () => stop.resolve(confirmed),
    steps: (count = 80) => { for (let i = 0; i < count; i++) executor.watchdogEvent(ticket.id, 'step/start', {}) },
  }
}

it('retains ten records and clears the active badge when the VM resumes the assignment', async () => {
  vi.useFakeTimers()
  const vm = vmWorker('observe')
  try {
    let first: WatchdogEvent | undefined
    for (let round = 0; round < 11; round++) {
      vm.steps()
      await vi.advanceTimersByTimeAsync(0)
      expect(vm.view()?.active?.signal).toBe('step_limit')
      first ??= vm.view()?.events[0]
      vm.executor.boxRestarted({ id: 'vm' } as never, `boot-${round}`)
      expect(vm.view()?.active).toBeUndefined()
    }
    expect(vm.view()?.events).toHaveLength(10)
    expect(vm.view()?.events).not.toContainEqual(first)
  } finally { vm.executor.dispose() }
})

afterEach(() => vi.useRealTimers())

it.each(['off', 'observe'] as const)('%s does not cancel, and only observe records a badge', async mode => {
  vi.useFakeTimers()
  const vm = vmWorker(mode)
  try {
    expect(vm.view()).toBeUndefined()
    vm.steps()
    await vi.advanceTimersByTimeAsync(0)
    expect(vm.boxes.cancel).not.toHaveBeenCalled()
    expect(vm.report).not.toHaveBeenCalled()
    expect(vm.relay).not.toHaveBeenCalled()
    if (mode === 'off') expect(vm.view()).toBeUndefined()
    else expect(vm.view()).toMatchObject({ active: { action: 'observed', signal: 'step_limit' }, events: [{ evidence: { steps: 80 } }] })
  } finally { vm.executor.dispose() }
})

it.each([true, false])('fences input delivery and reports blocked, with stop confirmation %s', async confirmed => {
  vi.useFakeTimers()
  const vm = vmWorker('auto', { confirmed })
  try {
    vm.steps()
    await vi.advanceTimersByTimeAsync(0)
    expect(vm.boxes.cancel).toHaveBeenCalledOnce()
    await expect(vm.delivery()).rejects.toThrow('Watchdog is stopping')
    expect(vm.report).not.toHaveBeenCalled()
    if (confirmed) vm.finish()
    await vi.advanceTimersByTimeAsync(100)
    expect(vm.report).toHaveBeenCalledOnce()
    expect(vm.relay).toHaveBeenCalledOnce()
    expect(vm.report).toHaveBeenCalledWith('ticket', expect.objectContaining({ state: 'blocked' }))
    expect(vm.view()?.events).toMatchObject([{ action: confirmed ? 'circuit_broken' : 'stop_unconfirmed', evidence: { stopConfirmed: confirmed } }])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(vm.boxes.prompt).not.toHaveBeenCalled()
    expect(vm.boxes.cancel).toHaveBeenCalledOnce()
  } finally { vm.executor.dispose() }
})

it.each([true, false])('checks remote silence with VM down = %s', async down => {
  vi.useFakeTimers()
  const vm = vmWorker('auto', { down, idle: true })
  try {
    vm.executor.watchdogEvent('ticket', 'step/start', {})
    await vi.advanceTimersByTimeAsync(30_000)
    expect(vm.boxes.inspectSession).toHaveBeenCalledTimes(down ? 0 : 1)
    expect(vm.turnEnded).toHaveBeenCalledTimes(down ? 0 : 1)
    expect(vm.boxes.cancel).not.toHaveBeenCalled()
    expect(vm.view()).toBeUndefined()
  } finally { vm.executor.dispose() }
})

it('does not false-trigger repeat_loop on normal TDD edit-test cycles and keeps polling tools from evicting loop history', () => {
  const { call, requests } = probe()
  for (let i = 0; i < 6; i++) {
    call('edit', { path: `src/file-${i}.ts`, content: `v${i}` })
    call('bash', { command: 'pnpm test' })
  }
  expect(requests).toEqual([])
  // Interleaving >20 polling calls must not evict non-polling repeat history.
  for (let i = 0; i < 4; i++) {
    call('bash', { command: 'git status' })
    for (let j = 0; j < 6; j++) call('job_output', { job_id: 'j1' })
  }
  call('bash', { command: 'git status' })
  expect(requests).toMatchObject([{ signal: 'repeat_loop', evidence: { tool: 'bash', repeatCount: 5 } }])
})

it.each(['mcp__hub__orchestrator_read', 'mcp__hub__memory_recall', 'list_agents', 'team_task_list', 'team_task_get'])('exempts prefixed and team polling tool %s', name => {
  const { call, requests } = probe()
  for (let i = 0; i < 10; i++) call(name, {})
  expect(requests).toEqual([])
})

it('extends stall grace while orchestrator_report final review or subagent wait is in flight', () => {
  const { watchdog, requests, at } = probe()
  watchdog.update('ticket', 'assignment', 'tool/call', { callId: 'r1', name: 'mcp__hub__orchestrator_report', arguments: { state: 'ready' } })
  at(1_200_000)
  watchdog.check('ticket', 'assignment', 0)
  expect(requests).toEqual([])
  at(1_500_000)
  watchdog.check('ticket', 'assignment', 0)
  expect(requests).toMatchObject([{ signal: 'stalled' }])

  watchdog.markResumed('ticket', 'assignment')
  watchdog.update('ticket', 'assignment', 'tool/call', { callId: 's1', name: 'wait_agent', arguments: {} })
  at(1_500_000 + 600_000)
  watchdog.check('ticket', 'assignment', 0)
  expect(requests).toHaveLength(1)
  at(1_500_000 + 1_200_000)
  watchdog.check('ticket', 'assignment', 0)
  expect(requests).toHaveLength(2)
})

it('recognizes extended verification commands including npm test:unit, eslint and pwsh', () => {
  const { call, requests } = probe()
  for (let i = 0; i < 4; i++) call('edit', { path: 'a.ts', i })
  call('bash', { command: '(cd pkg && npm run test:unit); echo done' })
  for (let i = 0; i < 4; i++) call('edit', { path: 'a.ts', i: i + 10 })
  call('pwsh', { command: './node_modules/.bin/eslint src/' })
  for (let i = 0; i < 4; i++) call('edit', { path: 'a.ts', i: i + 20 })
  expect(requests).toEqual([])
})

it('clears per-session JobTracker counts cleanly on clearSession', () => {
  const tracker = new JobTracker()
  tracker.update('acp-1', { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'bash' })
  tracker.update('acp-1', { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [{ content: { type: 'text', text: 'started background job j42' } }] })
  expect(tracker.count('acp-1')).toBe(1)
  tracker.clearSession('acp-1')
  expect(tracker.count('acp-1')).toBe(0)
})

it('records watchdogMode changes in settings history', () => {
  const afterAuto = SettingsSchema.parse({ executor: { watchdogMode: 'auto' } })
  const afterObserve = SettingsSchema.parse({ executor: { watchdogMode: 'observe' } })
  const registry = new SourceRegistry(() => afterAuto, new HealthBoard())
  const fakeStore = {
    get: () => 2,
    settingsHistory: () => [
      { revision: 2, savedAt: '2026-11-23T00:02:00Z', source: 'panel', block: 'executor', policyVersion: 'v1', policyChanged: false, notified: [], settings: afterAuto },
      { revision: 1, savedAt: '2026-11-23T00:01:00Z', source: 'panel', block: 'executor', policyVersion: 'v1', policyChanged: false, notified: [], settings: afterObserve },
    ],
    tickets: { get: () => undefined },
  }
  const history = policyHistory(fakeStore as never, registry, 'v1')
  expect(history.items[0]?.changes).toContainEqual({ code: 'watchdogMode', from: 'observe', to: 'auto' })
})

it('lifts watchdogFenced when a human sends a direct message in the local worker session', () => {
  const listeners = new Map<string, ((payload: any) => void)[]>()
  const ticket = { id: 'ticket', title: 'Local', origin: { triggerId: 'origin' }, mandate: { actor: { source: 'local' } }, channels: [],
    createdAt: '2026-11-23T00:00:00Z', updatedAt: '2026-11-23T00:00:00Z', inputs: [], undelivered: [],
    assignments: [{ id: 'assignment', startedAt: '2026-11-23T00:00:00Z', state: 'running',
      report: { state: 'blocked', summary: 'Watchdog: Worker activity timed out.', at: '2026-11-23T00:01:00.000Z' } }] } as unknown as Ticket
  const executor = new DshExecutor({
    context: {
      on: (event: string, fn: (payload: any) => void) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
        return () => {}
      },
      agents: new Map(),
    },
    closing: () => false, paused: () => false, lifetime: new AbortController().signal,
    engine: { report: vi.fn(), turnEnded: vi.fn() }, sessions: { relay: vi.fn() },
    health: { get: () => undefined, set: vi.fn() },
    store: { tickets: { open: () => [ticket], get: () => ticket }, settings: () => SettingsSchema.parse({}), get: () => undefined, set: vi.fn(), atomic: (fn: () => unknown) => fn() },
    effects: { handle: vi.fn() },
  } as unknown as ExecutorHost)
  executor.install()
  try {
    expect(executor.watchdogFenced(ticket)).toBe(true)
    for (const fn of listeners.get('agent/inbox/claimed') ?? []) {
      fn({ agent: { id: 'worker-ticket' }, message: { source: { kind: 'user' } } })
    }
    expect(executor.watchdogFenced(ticket)).toBe(false)
  } finally { executor.dispose() }
})

it.each(['steps', 'time'])('emits a checkpoint at the default %s threshold and advances it on clearance', kind => {
  const { watchdog, requests, at } = probe({})
  const step = () => watchdog.update('ticket', 'assignment', 'step/start', {})
  for (let i = 0; i < 24; i++) step()
  if (kind === 'time') {
    at(899_999)
    watchdog.update('ticket', 'assignment', 'activity', undefined)
    watchdog.check('ticket', 'assignment')
  }
  expect(requests).toEqual([])
  if (kind === 'time') { at(900_000); watchdog.check('ticket', 'assignment') }
  else step()
  expect(requests).toMatchObject([{ signal: 'progress_check' }])
  watchdog.acknowledgeOnTrack(requests[0]!)
  step()
  watchdog.check('ticket', 'assignment')
  expect(requests).toHaveLength(1)
})

it('applies the five-minute cooldown and four-call limit, with bounded redacted trace', () => {
  const { watchdog, requests, at, call } = probe({ progressSteps: 1 })
  for (let i = 0; i < 20; i++) watchdog.update('ticket', 'assignment', 'assistant/message', { text: 'x'.repeat(300) })
  call('bash', { command: `echo ${'ghp'}_fixture` }, `Bearer fixture sk-${'fixture'}`)
  watchdog.update('ticket', 'assignment', 'step/start', {})
  const request = requests[0]!
  expect(request.trace).toHaveLength(15)
  expect(request.trace.every(text => text.length <= 200)).toBe(true)
  expect(request.trace.slice(-2)).toEqual(['bash: echo [redacted]', 'bash error: [redacted] [redacted]'])
  for (let i = 0; i < 4; i++) {
    at(i * 300_000)
    expect(watchdog.canJudge(request)).toBe(true)
    watchdog.recordJudged(request)
    at(i * 300_000 + 299_999)
    expect(watchdog.canJudge(request)).toBe(false)
  }
  at(1_200_000)
  expect(watchdog.canJudge(request)).toBe(false)
})

it.each(['observe', 'auto'] as const)('records healthy assessments without a badge in %s', async mode => {
  vi.useFakeTimers()
  const modelCall = vi.fn(async () => JSON.stringify({ verdict: 'on_track', reason: '测试在正常推进。' }))
  const vm = vmWorker(mode, { modelCall })
  try {
    vm.steps(24)
    await vi.advanceTimersByTimeAsync(0)
    expect(modelCall).not.toHaveBeenCalled()
    vm.steps(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(vm.view()?.events).toMatchObject([{ action: 'on_track', reason: '测试在正常推进。', evidence: { semantic: true } }])
    expect(vm.view()?.active).toBeUndefined()
    expect(vm.boxes.cancel).not.toHaveBeenCalled()
    expect(vm.boxes.prompt).not.toHaveBeenCalled()
  } finally { vm.executor.dispose() }
})

const nudge = { verdict: 'nudge', reason: '工作方向偏离。', guidance: '回到请求范围。', question: '先处理哪个问题？' }

it.each([
  { mode: 'observe', delivery: undefined, canSteer: false },
  { mode: 'auto', delivery: 'queue', canSteer: false },
  { mode: 'auto', delivery: 'steer', canSteer: true },
] as const)('routes ACP nudge for $mode (delivery=$delivery)', async ({ mode, delivery, canSteer }) => {
  vi.useFakeTimers()
  const vm = vmWorker(mode, { canSteer, modelCall: async () => JSON.stringify(nudge), options: { progressSteps: 1 } })
  try {
    vm.steps(1)
    await vi.advanceTimersByTimeAsync(0)
    if (delivery) expect(vm.boxes.prompt).toHaveBeenCalledWith(expect.anything(), 'worker-ticket', expect.any(String), `[Watchdog 纠偏] ${nudge.guidance}`, delivery)
    else expect(vm.boxes.prompt).not.toHaveBeenCalled()
    expect(vm.view()?.active?.action).toBe(delivery ? 'nudged' : 'observed')
    expect(vm.boxes.cancel).not.toHaveBeenCalled()
  } finally { vm.executor.dispose() }
})

it.each(['third nudge', 'stalled minimal VM', 'explicit circuit break'])(
  'uses the confirmed stop path and writes the model report for %s', async scenario => {
    vi.useFakeTimers()
    const minimal = scenario === 'stalled minimal VM'
    const vm = vmWorker('auto', { modelCall: async () => JSON.stringify(scenario === 'explicit circuit break'
      ? { verdict: 'circuit_break', reason: nudge.reason, question: nudge.question } : nudge),
      options: { progressSteps: minimal ? Infinity : 1, judgeCooldownMs: 0 } })
    try {
      if (scenario === 'third nudge') {
        for (let i = 0; i < 2; i++) {
          vm.steps(1)
          await vi.advanceTimersByTimeAsync(0)
        }
      }
      vm.steps(1)
      await vi.advanceTimersByTimeAsync(minimal ? 30_000 : 0)
      expect(vm.boxes.prompt).toHaveBeenCalledTimes(scenario === 'third nudge' ? 2 : 0)
      expect(vm.boxes.cancel).toHaveBeenCalledOnce()
      expect(vm.report).not.toHaveBeenCalled()
      vm.finish()
      await vi.advanceTimersByTimeAsync(0)
      expect(vm.report).toHaveBeenCalledWith('ticket', { state: 'blocked', summary: nudge.reason, question: nudge.question })
      expect(vm.view()?.events.at(-1)).toMatchObject({ action: 'circuit_broken', evidence: { verdict: 'circuit_break', stopConfirmed: true } })
    } finally { vm.executor.dispose() }
  },
)

it('ignores model error at a checkpoint and falls back to V1 on a mechanical signal', async () => {
  vi.useFakeTimers()
  const vm = vmWorker('observe', { modelCall: async () => { throw new Error('offline') }, options: { progressSteps: 60, judgeCooldownMs: 0 } })
  try {
    vm.steps(60)
    await vi.advanceTimersByTimeAsync(0)
    expect(vm.view()).toBeUndefined()
    vm.steps(20)
    await vi.advanceTimersByTimeAsync(0)
    expect(vm.view()?.events).toMatchObject([{ action: 'observed', signal: 'step_limit', evidence: { fallback: true } }])
  } finally { vm.executor.dispose() }
})

it('releases an unresponsive model call after the 45 second deadline', async () => {
  vi.useFakeTimers()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), ms)
    return controller.signal
  })
  const modelCall = vi.fn(() => Promise.withResolvers<string>().promise)
  const vm = vmWorker('observe', { modelCall, options: { progressSteps: 1, stallMs: Infinity, judgeCooldownMs: 0 } })
  try {
    vm.steps(1)
    await vi.advanceTimersByTimeAsync(45_000)
    expect(timeout).toHaveBeenCalledWith(45_000)
    expect(vm.view()).toBeUndefined()
    vm.steps(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(modelCall).toHaveBeenCalledTimes(2)
  } finally { vm.executor.dispose(); timeout.mockRestore() }
})

it('fences semantic circuit_broken across watchdogFenced and resume, and notes unconfirmed stop in summary', async () => {
  vi.useFakeTimers()
  const vm = vmWorker('auto', {
    confirmed: false,
    modelCall: async () => JSON.stringify({ verdict: 'circuit_break', reason: '任务反复失败需要人工介入。', question: '请确认凭证？' }),
    options: { progressSteps: 1, judgeCooldownMs: 0 },
  })
  try {
    vm.steps(1)
    await vi.advanceTimersByTimeAsync(100)
    expect(vm.report).toHaveBeenCalledWith('ticket', expect.objectContaining({
      state: 'blocked',
      summary: expect.stringContaining('任务反复失败需要人工介入。'),
      question: '请确认凭证？',
    }))
    expect(vm.report.mock.calls[0]?.[1]?.summary).toContain('did not confirm it stopped in time')
    expect(vm.executor.watchdogFenced(vm.ticket)).toBe(true)
    vm.executor.resume()
    expect(vm.assignmentInterrupted).not.toHaveBeenCalled()
  } finally { vm.executor.dispose() }
})

it('falls back to V1 for mechanical signals after maxJudges is exhausted and does not block mechanical signals on progress cooldown', async () => {
  vi.useFakeTimers()
  const modelCall = vi.fn(async () => JSON.stringify({ verdict: 'on_track', reason: '正常推进中。' }))
  const vm = vmWorker('auto', {
    confirmed: true,
    modelCall,
    options: { progressSteps: 15, maxJudges: 4, judgeCooldownMs: 300_000, stallMs: Infinity },
  })
  try {
    // 4 progress checks spaced by cooldown exhaust maxJudges (4).
    for (let i = 0; i < 4; i++) {
      vm.steps(15)
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(300_000)
    }
    expect(modelCall).toHaveBeenCalledTimes(4)
    // Now step 80 triggers mechanical step_limit: must fall back to V1 circuit_break rather than silently dropping!
    vm.steps(20)
    await vi.advanceTimersByTimeAsync(0)
    expect(modelCall).toHaveBeenCalledTimes(4)
    expect(vm.boxes.cancel).toHaveBeenCalledOnce()
    vm.finish()
    await vi.advanceTimersByTimeAsync(100)
    expect(vm.view()?.events.at(-1)).toMatchObject({ action: 'circuit_broken', signal: 'step_limit', evidence: { fallback: true } })
  } finally { vm.executor.dispose() }
})

it('allows immediate semantic evaluation of a mechanical signal right after a progress_check and defers mechanical signals during in-flight judging', async () => {
  vi.useFakeTimers()
  const pending = Promise.withResolvers<string>()
  const modelCall = vi.fn()
    .mockImplementationOnce(() => pending.promise)
    .mockImplementationOnce(async () => JSON.stringify({ verdict: 'on_track', reason: '步数虽多但仍在有效推进。' }))
  const vm = vmWorker('observe', {
    modelCall,
    options: { progressSteps: 25, maxJudges: 4, judgeCooldownMs: 300_000, stallMs: Infinity },
  })
  try {
    // Trigger progress_check at step 25; leave judge in flight.
    vm.steps(25)
    await vi.advanceTimersByTimeAsync(0)
    expect(modelCall).toHaveBeenCalledTimes(1)
    // While judging is in flight, hit step_limit at step 80 -> should be deferred (not permanently locked in fired).
    vm.steps(55)
    await vi.advanceTimersByTimeAsync(0)
    expect(modelCall).toHaveBeenCalledTimes(1)
    // Resolve the first progress_check; immediately fire next step -> step_limit should re-fire and bypass progress cooldown.
    pending.resolve(JSON.stringify({ verdict: 'on_track', reason: '阶段正常。' }))
    await vi.advanceTimersByTimeAsync(0)
    vm.steps(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(modelCall).toHaveBeenCalledTimes(2)
    expect(vm.view()?.events.at(-1)).toMatchObject({ action: 'on_track', signal: 'step_limit', evidence: { semantic: true } })
  } finally { vm.executor.dispose() }
})

it('parses fenced JSON, extra fields, null/empty optionals, and redacts before 240-char truncation in WatchdogJudge', async () => {
  const secretReason = `${'说明'.repeat(100)} token ${'ghp'}_supersecret1234567890 ${'尾'.repeat(40)}`
  const judge = new WatchdogJudge({
    context: {} as never,
    store: { get: () => undefined, settings: () => SettingsSchema.parse({}), triggers: { get: () => undefined } as never },
    modelCall: async () => `说明如下：\n\`\`\`json\n${JSON.stringify({
      verdict: 'nudge',
      reason: secretReason,
      guidance: '   ',
      question: null,
      confidence: 0.9,
    })}\n\`\`\``,
  })
  const ticket = { id: 't1', title: 'T', origin: { triggerId: 'o' }, mandate: { scope: undefined, actor: { source: 'local' } }, inputs: [] } as unknown as Ticket
  const req = { ticketId: 't1', assignmentId: 'a1', watermark: 1, signal: 'progress_check', reason: 'r', evidence: {}, trace: [] } as WatchdogRequest
  const res = await judge.evaluate(ticket, req, 2)
  expect(res).toBeDefined()
  expect(res?.verdict).toBe('nudge')
  expect(res?.reason.length).toBeLessThanOrEqual(240)
  expect(res?.reason).toContain('[redacted]')
  expect(res?.reason).not.toContain('supersecret')
  expect(res?.guidance).toBeUndefined()
  expect(res?.question).toBeUndefined()
})

it('falls back to context.llm.listProviders and listModels when no explicit watchdog model is configured', async () => {
  const resolveCallConfig = vi.fn(async cfg => cfg)
  async function* fakeStream() {
    yield { type: 'text-delta', index: 0, text: JSON.stringify({ verdict: 'on_track', reason: '模型自动回退成功。' }) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const judge = new WatchdogJudge({
    context: {
      get: () => ({ describe: () => [] }),
      llm: {
        listProviders: () => [{ id: 'fallback-provider' }],
        listModels: async () => [{ id: 'fallback-model' }],
        resolveCallConfig,
        stream: vi.fn(() => fakeStream()),
      },
    } as never,
    store: { get: () => undefined, settings: () => SettingsSchema.parse({}), triggers: { get: () => undefined } as never },
  })
  const ticket = { id: 't1', title: 'T', origin: { triggerId: 'o' }, mandate: { scope: 'repo', actor: { source: 'local' } }, inputs: [] } as unknown as Ticket
  const req = { ticketId: 't1', assignmentId: 'a1', watermark: 1, signal: 'progress_check', reason: 'r', evidence: {}, trace: [] } as WatchdogRequest
  const res = await judge.evaluate(ticket, req, 2)
  expect(resolveCallConfig).toHaveBeenCalledWith({ provider: 'fallback-provider', model: 'fallback-model' })
  expect(res).toEqual({ verdict: 'on_track', reason: '模型自动回退成功。' })
})

it('advances stepLimit and resets error streak / repeat history on acknowledgeOnTrack, and re-arms stalled after real progress', () => {
  const { watchdog, requests, at, call } = probe({ progressSteps: Infinity, progressMs: Infinity, stallMs: 1000 })
  for (let i = 0; i < 80; i++) watchdog.update('ticket', 'assignment', 'step/start', {})
  expect(requests).toHaveLength(1)
  expect(requests[0]?.signal).toBe('step_limit')
  watchdog.acknowledgeOnTrack(requests[0]!)
  // Next 24 steps must NOT immediately re-fire step_limit; step 105 fires again.
  for (let i = 0; i < 24; i++) watchdog.update('ticket', 'assignment', 'step/start', {})
  expect(requests).toHaveLength(1)
  watchdog.update('ticket', 'assignment', 'step/start', {})
  expect(requests).toHaveLength(2)
  expect(requests[1]).toMatchObject({ signal: 'step_limit', evidence: { steps: 105 } })

  // Error streak cleared on acknowledgeOnTrack.
  for (let i = 0; i < 4; i++) call('bash', { i }, 'boom')
  expect(requests.at(-1)?.signal).toBe('tool_error_streak')
  watchdog.acknowledgeOnTrack(requests.at(-1)!)
  call('bash', { i: 99 }, 'boom')
  expect(requests.filter(r => r.signal === 'tool_error_streak')).toHaveLength(1)

  // Stalled re-arms after real progress.
  at(2000)
  watchdog.check('ticket', 'assignment', 0)
  expect(requests.filter(r => r.signal === 'stalled')).toHaveLength(1)
  at(2500)
  watchdog.update('ticket', 'assignment', 'step/start', {})
  at(4000)
  watchdog.check('ticket', 'assignment', 0)
  expect(requests.filter(r => r.signal === 'stalled')).toHaveLength(2)
})

it('handles nudge prompt errors cleanly: escalates mechanical signal to circuit_break, ignores progress_check error', async () => {
  vi.useFakeTimers()
  const vmMech = vmWorker('auto', {
    confirmed: true,
    modelCall: async () => JSON.stringify(nudge),
    options: { progressSteps: Infinity, judgeCooldownMs: 0 },
  })
  vmMech.boxes.prompt.mockRejectedValueOnce(new Error('box disconnected'))
  try {
    vmMech.steps(80)
    await vi.advanceTimersByTimeAsync(0)
    expect(vmMech.boxes.cancel).toHaveBeenCalledOnce()
    vmMech.finish()
    await vi.advanceTimersByTimeAsync(100)
    expect(vmMech.view()?.events.at(-1)?.action).toBe('circuit_broken')
    expect(vmMech.health).not.toHaveBeenCalled()
  } finally { vmMech.executor.dispose() }

  const vmProg = vmWorker('auto', {
    confirmed: true,
    modelCall: async () => JSON.stringify(nudge),
    options: { progressSteps: 1, judgeCooldownMs: 0 },
  })
  vmProg.boxes.prompt.mockRejectedValueOnce(new Error('box disconnected'))
  try {
    vmProg.steps(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(vmProg.boxes.cancel).not.toHaveBeenCalled()
    expect(vmProg.health).not.toHaveBeenCalled()
  } finally { vmProg.executor.dispose() }
})

it('redacts extended token patterns and redacts watchdogMessage before 200-char slicing', () => {
  const sample = [
    '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
    'xoxb-1234567890-abcdefghijkl',
    'AKIAIOSFODNN7EXAMPLE',
    'AIzaSyDummyKey1234567890123456789012345',
    'gho_abcdef1234567890',
    'https://alice:topsecretpass@github.com/org/repo',
    'api_key=supersecretvalue123456',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA',
  ].join(' ')
  const redacted = redactWatchdogText(sample)
  expect(redacted).not.toMatch(/123456789:|xoxb-|AKIA|AIza|gho_|topsecretpass|supersecretvalue|BEGIN RSA/)
  expect(redacted).toContain('https://[redacted]@github.com/org/repo')

  const longWithSecret = `${'a'.repeat(190)}Bearer secret_token_that_crosses_200_chars_boundary`
  const msg = watchdogMessage([{ type: 'text', text: longWithSecret }])
  expect(msg.text.length).toBeLessThanOrEqual(200)
  expect(msg.text).not.toContain('secret_token')
})

it('hides stale observed/nudged active badge once ticket leaves working stage while preserving history', async () => {
  vi.useFakeTimers()
  const vm = vmWorker('observe', {
    modelCall: async () => JSON.stringify(nudge),
    options: { progressSteps: 1, judgeCooldownMs: 0 },
  })
  try {
    vm.steps(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(vm.view()?.active?.action).toBe('observed')
    // Worker finishes and reports ready -> ticket leaves working stage.
    vm.ticket.assignments[0]!.report = { state: 'ready', summary: 'Done', at: new Date().toISOString() }
    expect(vm.view()?.active).toBeUndefined()
    expect(vm.view()?.events).toHaveLength(1)
  } finally { vm.executor.dispose() }
})

it('skips intermediate boxIdle on Minimal ACP VM when a watchdog nudge is queued, and skips nudge if Turn 1 already handed off', async () => {
  const env = { id: 'mini', dsh: { port: 3102, tokenFile: '/tmp/t' }, transport: { kind: 'truebot' } }
  const ticket = { id: 't-mini', title: 'Mini', origin: { triggerId: 'o' }, mandate: { scope: '', actor: { source: 'local' } }, channels: [],
    createdAt: '2026-11-23T00:00:00Z', updatedAt: '2026-11-23T00:00:00Z', execution: { environment: 'mini', directory: '/w' },
    inputs: [], undelivered: [], assignments: [{ id: 'a1', startedAt: '2026-11-23T00:00:00Z', state: 'running' }] } as unknown as Ticket
  const idle = vi.fn()
  const workers = new DaemonWorkers({
    stateDir: '/tmp/nonexistent-daemon-workers-test',
    environments: () => [env as never],
    ticket: () => ticket,
    idle,
    log: () => {},
    lifetime: new AbortController().signal,
  } as never)
  const turn1 = Promise.withResolvers<{ stopReason: string }>()
  const turn2 = Promise.withResolvers<{ stopReason: string }>()
  const rpc = vi.fn()
    .mockImplementationOnce(() => turn1.promise)
    .mockImplementationOnce(() => turn2.promise)
  const fakeLink = { env, stream: {}, loaded: new Set(['acp-1']), turns: new Map(), queues: new Map(),
    cancelGeneration: new Map(), staleJobs: new Set(), jobs: new JobTracker() }
  ;(workers as any).session = vi.fn(async () => ({ link: fakeLink, acp: 'acp-1', fresh: false }))
  ;(workers as any).rpc = rpc

  // Scenario A: Turn 1 running, watchdog nudge queued behind it, Turn 1 finishes without handing off -> no intermediate idle!
  await workers.prompt(env as never, 'worker-t-mini', 'req-1', 'initial work', 'queue')
  await workers.prompt(env as never, 'worker-t-mini', 'req-nudge-1', '[Watchdog 纠偏] 回到范围', 'queue')
  turn1.resolve({ stopReason: 'end_turn' })
  await new Promise(resolve => setImmediate(resolve))
  expect(idle).not.toHaveBeenCalled()
  expect(rpc).toHaveBeenCalledTimes(2)
  turn2.resolve({ stopReason: 'end_turn' })
  await new Promise(resolve => setImmediate(resolve))
  expect(idle).toHaveBeenCalledTimes(1)

  // Scenario B: Turn 3 running, watchdog nudge queued behind it, Turn 3 hands off (ready) -> Turn 3 reports idle, Turn 4 skipped!
  const turn3 = Promise.withResolvers<{ stopReason: string }>()
  rpc.mockImplementationOnce(() => turn3.promise)
  await workers.prompt(env as never, 'worker-t-mini', 'req-3', 'more work', 'queue')
  await workers.prompt(env as never, 'worker-t-mini', 'req-nudge-2', '[Watchdog 纠偏] 别偏离', 'queue')
  ticket.assignments[0]!.report = { state: 'ready', summary: 'Finished', at: new Date().toISOString() }
  turn3.resolve({ stopReason: 'end_turn' })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  expect(idle).toHaveBeenCalledTimes(2)
  expect(rpc).toHaveBeenCalledTimes(3)
})

it('detects DSH bash/pwsh non-zero exit code markers (isError=false) as tool failures and ignores description drift in repeat_loop', () => {
  const { watchdog, requests } = probe()
  for (let i = 1; i <= 4; i++) {
    watchdog.update('ticket', 'assignment', 'tool/call', {
      callId: `c${i}`, name: 'bash',
      arguments: JSON.stringify({ description: `Run drill call ${i} of 4`, command: 'ls /no-such-path' }),
    })
    watchdog.update('ticket', 'assignment', 'tool/result', {
      callId: `c${i}`, isError: false,
      text: "[stderr]\nls: cannot access '/no-such-path': No such file or directory\n[exit code: 2]",
    })
  }
  expect(requests).toMatchObject([{ signal: 'tool_error_streak', evidence: { tool: 'bash', repeatCount: 4 } }])

  // 5th call with a different description still matches the same command signature for repeat_loop.
  watchdog.update('ticket', 'assignment', 'tool/call', {
    callId: 'c5', name: 'bash',
    arguments: JSON.stringify({ description: 'One more try with new phrasing', command: 'ls /no-such-path' }),
  })
  watchdog.update('ticket', 'assignment', 'tool/result', {
    callId: 'c5', isError: false,
    text: "[stderr]\nls: cannot access '/no-such-path': No such file or directory\n[exit code: 2]",
  })
  expect(requests.map(r => r.signal)).toEqual(['tool_error_streak', 'repeat_loop'])
})

it('does not treat a failing verification bash command ([exit code: 1], isError=false) as successful verification', () => {
  const { watchdog, requests } = probe()
  for (let i = 1; i <= 4; i++) {
    watchdog.update('ticket', 'assignment', 'tool/call', { callId: `e${i}`, name: 'edit', arguments: { path: 'a.ts', i } })
    watchdog.update('ticket', 'assignment', 'tool/result', { callId: `e${i}`, isError: false, text: 'ok' })
  }
  // Failing test must NOT clear the edit loop streak!
  watchdog.update('ticket', 'assignment', 'tool/call', { callId: 't1', name: 'bash', arguments: { command: 'pnpm test' } })
  watchdog.update('ticket', 'assignment', 'tool/result', { callId: 't1', isError: false, text: 'FAIL\n[exit code: 1]' })
  watchdog.update('ticket', 'assignment', 'tool/call', { callId: 'e5', name: 'edit', arguments: { path: 'a.ts', i: 5 } })
  watchdog.update('ticket', 'assignment', 'tool/result', { callId: 'e5', isError: false, text: 'ok' })
  expect(requests).toMatchObject([{ signal: 'repeat_loop', evidence: { repeatCount: 5 } }])
})

it('re-evaluates a repeated mechanical signal semantically within cooldown instead of V1 hard-killing while judge budget remains', async () => {
  vi.useFakeTimers()
  const modelCall = vi.fn()
    .mockResolvedValueOnce(JSON.stringify({ verdict: 'on_track', reason: '仍在允许的重试次数内。' }))
    .mockResolvedValueOnce(JSON.stringify({ verdict: 'nudge', reason: '已超出重试上限。', guidance: '跳过目录检查并继续。' }))
  const vm = vmWorker('auto', {
    modelCall,
    options: { progressSteps: Infinity, maxJudges: 4, judgeCooldownMs: 300_000, stallMs: Infinity },
  })
  try {
    // 1st repeat_loop -> semantic on_track
    for (let i = 0; i < 6; i++) {
      vm.executor.watchdogEvent('ticket', 'tool/call', { callId: `a${i}`, name: 'bash', arguments: { command: i % 2 ? 'sleep 2' : 'ls /missing' } })
      vm.executor.watchdogEvent('ticket', 'tool/result', { callId: `a${i}`, isError: false, text: i % 2 ? '' : 'err\n[exit code: 2]' })
    }
    await vi.advanceTimersByTimeAsync(0)
    expect(modelCall).toHaveBeenCalledTimes(1)
    expect(vm.view()?.events.at(-1)).toMatchObject({ action: 'on_track', evidence: { semantic: true } })
    // 22s later (still inside 5m cooldown), 2nd repeat_loop -> MUST call semantic judge #2 (nudge), NOT blind V1 kill!
    await vi.advanceTimersByTimeAsync(22_000)
    for (let i = 0; i < 6; i++) {
      vm.executor.watchdogEvent('ticket', 'tool/call', { callId: `b${i}`, name: 'bash', arguments: { command: i % 2 ? 'sleep 2' : 'ls /missing' } })
      vm.executor.watchdogEvent('ticket', 'tool/result', { callId: `b${i}`, isError: false, text: i % 2 ? '' : 'err\n[exit code: 2]' })
    }
    await vi.advanceTimersByTimeAsync(0)
    expect(modelCall).toHaveBeenCalledTimes(2)
    expect(vm.boxes.cancel).not.toHaveBeenCalled()
    expect(vm.boxes.prompt).toHaveBeenCalledWith(expect.anything(), 'worker-ticket', expect.any(String), '[Watchdog 纠偏] 跳过目录检查并继续。', 'queue')
    expect(vm.view()?.events.at(-1)).toMatchObject({ action: 'nudged', evidence: { semantic: true, verdict: 'nudge' } })
  } finally { vm.executor.dispose() }
})

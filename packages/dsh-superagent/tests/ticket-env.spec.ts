/**
 * A ticket's variables in its worker's shell, and its repository and identity (11-17, the mini-test ticket that committed as
 * the hub's GitHub account into a local repository): src/vm-env.ts, src/app/execution-environment.ts, the minimal VM's profile.
 */
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { EXECUTOR_VARIABLES, ticketEnvironment } from '../src/app/execution-environment.ts'
import { minimalProfileScript, restartMinimalDsh } from '../src/app/vm-host.ts'
import { SettingsSchema } from '../src/policy.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { githubKind } from '../src/sources/github.ts'
import { localKind } from '../src/sources/local.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { EVENT_NOTIFICATION, TICKET_VARIABLE_KEYS, apply, readTicketEnv, registerTicketShellEnv, reportEvents, ticketEnvFile } from '../src/vm-env.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'ticket-env-')); dirs.push(dir); return dir }

const vm = (id: string, repo: string, github?: string) => ({ id, root: '/home/ubuntu/workspace', transport: { kind: 'truebot', url: 'http://127.0.0.1:3200', tokenFile: '/t', box: id },
  repo: { path: `/repos/${repo}.git`, branch: 'main' }, prepare: '', match: { sources: [], tag: id }, dsh: { port: 3101, tokenFile: '/d' }, maxWorkers: 2,
  ...github ? { github: { repository: github } } : {} })
function variablesOf(environment?: string) {
  const settings = SettingsSchema.parse({ sources: { github: { enabled: true, config: { repositories: [{ repository: 'acme/watched' }], cli: '/bin/true' } }, local: { enabled: true, config: {} } },
    executor: { environments: [vm('mini-test', 'mini-test'), vm('vm-gh', 'widgets', 'acme/widgets')] } })
  const sources = new SourceRegistry(() => settings)
  sources.register(githubKind); sources.register(feishuKind); sources.register(localKind(() => undefined))
  const deployment = { repository: 'acme/watched', repositories: ['acme/watched'], github: { login: 'owner-account', noreply: '1+owner-account@users.noreply.github.com', cli: '/bin/true' } }
  const ticket = { id: 't1', execution: { name: 'readme-t1', directory: '/home/ubuntu/workspace/readme-t1', ...environment ? { environment } : {} } }
  return Object.fromEntries(ticketEnvironment({ deployment: deployment as never, sources, settings, ticket: ticket as never }).map(variable => [variable.key, variable.value]))
}

it('gives a ticket in a VM bound to no GitHub repository its own repository and no GitHub account or repository of the hub', () => {
  expect(variablesOf('mini-test')).toMatchObject({ DSH_SUPERAGENT_REPOSITORY: 'mini-test', DSH_SUPERAGENT_GITHUB_REPOSITORY: '', DSH_SUPERAGENT_GITHUB_ACCOUNT: '',
    DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL: '', DSH_SUPERAGENT_NAME: 'readme-t1', DSH_SUPERAGENT_DIR: '/home/ubuntu/workspace/readme-t1' })
})
it('keeps the account for a VM bound to GitHub, with that VM\'s repository; and a ticket of this host as before', () => {
  expect(variablesOf('vm-gh')).toMatchObject({ DSH_SUPERAGENT_REPOSITORY: 'acme/widgets', DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets', DSH_SUPERAGENT_GITHUB_ACCOUNT: 'owner-account' })
  expect(variablesOf()).toMatchObject({ DSH_SUPERAGENT_REPOSITORY: 'acme/watched', DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/watched', DSH_SUPERAGENT_GITHUB_ACCOUNT: 'owner-account' })
})
it('declares in the shell every variable a ticket may carry, and no other', () => {
  const declared = [...EXECUTOR_VARIABLES, ...githubKind.environment!.variables, ...feishuKind.environment!.variables, ...localKind(() => undefined).environment!.variables].map(spec => spec.key)
  expect([...TICKET_VARIABLE_KEYS].sort()).toEqual([...new Set(declared)].sort())
  expect(Object.keys(variablesOf('mini-test')).every(key => (TICKET_VARIABLE_KEYS as readonly string[]).includes(key))).toBe(true)
})

it('reads the variables the hub wrote beside a ticket directory: declared strings only, never through a link', () => {
  const root = temp(), dir = join(root, 'readme-t1')
  expect(ticketEnvFile(dir)).toBe(join(root, '.superagent', 'env', 'readme-t1.json'))
  mkdirSync(join(root, '.superagent', 'env'), { recursive: true })
  writeFileSync(ticketEnvFile(dir), JSON.stringify({ DSH_SUPERAGENT_REPOSITORY: 'mini-test', DSH_SUPERAGENT_GITHUB_ACCOUNT: '', PATH: '/evil', DSH_SUPERAGENT_TICKET: 7 }))
  expect(readTicketEnv(dir)).toEqual({ DSH_SUPERAGENT_REPOSITORY: 'mini-test', DSH_SUPERAGENT_GITHUB_ACCOUNT: '' })
  expect(readTicketEnv(undefined)).toEqual({})
  const other = join(root, 'other')
  symlinkSync(ticketEnvFile(dir), ticketEnvFile(other))
  expect(readTicketEnv(other)).toEqual({})
})
it('is the plugin dsh-superagent/vm-env: each shell call of a Session gets its ticket directory\'s variables through DSH\'s shellEnv', () => {
  const root = temp(), dir = join(root, 'readme-t1')
  mkdirSync(join(root, '.superagent', 'env'), { recursive: true })
  writeFileSync(ticketEnvFile(dir), JSON.stringify({ DSH_SUPERAGENT_REPOSITORY: 'mini-test' }))
  let contributor: any
  apply({ shellEnv: { register: (c: any) => { contributor = c; return () => {} } }, on: () => () => {} })
  expect(contributor.name).toBe('dsh-superagent-ticket')
  expect(Object.keys(contributor.variables).sort()).toEqual([...TICKET_VARIABLE_KEYS].sort())
  expect(contributor.resolve({ agent: { id: 'acp-1', session: { header: { cwd: dir } } } })).toEqual({ DSH_SUPERAGENT_REPOSITORY: 'mini-test' })
  expect(contributor.resolve({})).toEqual({})
  // A resolver that throws or returns undeclared keys never fails the call.
  registerTicketShellEnv({ register: (c: any) => { contributor = c; return () => {} } }, () => { throw new Error('x') })
  expect(contributor.resolve({})).toEqual({})
})

it('wires a minimal VM\'s acp profile to the plugin once (a link to the release and a cordis.patch.yml entry), keeping its comment', () => {
  const root = temp(), profile = join(root, '.dsh/profiles/acp'), bundle = join(root, '.superagent/bundle')
  mkdirSync(profile, { recursive: true }); mkdirSync(bundle, { recursive: true })
  writeFileSync(join(profile, 'cordis.patch.yml'), `# Written by the VMs page.\n${JSON.stringify([{ id: 'acp', config: {} }], null, 2)}\n`)
  const script = minimalProfileScript().replaceAll('/home/ubuntu', root).replace('/usr/bin/node', process.execPath)
  execFileSync('sh', ['-c', script]); execFileSync('sh', ['-c', script])
  expect(readlinkSync(join(profile, 'node_modules/dsh-superagent'))).toBe(bundle)
  expect(lstatSync(join(profile, 'node_modules/dsh-superagent')).isSymbolicLink()).toBe(true)
  const text = readFileSync(join(profile, 'cordis.patch.yml'), 'utf8')
  expect(text.split('\n')[0]).toBe('# Written by the VMs page.')
  expect(JSON.parse(text.split('\n').slice(1).join('\n'))).toEqual([
    { id: 'acp', config: {} },
    { insert: [
      { id: 'dsh-superagent-vm-env', name: 'dsh-superagent/vm-env' },
      { id: 'dsh-superagent-web-search', name: 'dsh-superagent/web-search' },
    ] },
    { id: 'web-search-deepseek', disabled: true }, { id: 'web-deepseek-api', disabled: true },
    { id: 'web', config: { searchProvider: 'model-route', fetchProvider: 'http' } },
  ])
  // It ends the dsh process the daemon runs, by its exact command.
  const daemon = readFileSync(join(import.meta.dirname, '../daemon/daemon.mjs'), 'utf8')
  expect(daemon).toContain("'/usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js'")
  expect(restartMinimalDsh()).toContain('"/usr/bin/node /usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js --profile acp "')
})

it('sends each step event a Session commits on the ACP stream as _dsh_superagent/event, in order, and nothing else (11-18)', () => {
  let listener: any
  const lines: string[] = []
  reportEvents((name, l) => { expect(name).toBe('session/event'); listener = l }, line => lines.push(line))
  const usage = { inputTokens: 1441, outputTokens: 574, totalTokens: 15711, cacheReadTokens: 13696 }
  listener({ id: 's1' }, { type: 'step/start', data: { turn: 1, step: 1 } })
  listener({ id: 's1' }, { type: 'assistant/message', data: { turn: 1, step: 1, usage, message: { id: 'm1', content: [{ type: 'reasoning', text: 'r' }, { type: 'text', text: 't' },
    { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"ls"}' }, { type: 'image', data: 'x' }] } } })
  listener({ id: 's1' }, { type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' } })
  listener({ id: 's1' }, { type: 'tool/result', data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }], isError: false } } })
  listener({ id: 's1' }, { type: 'user/message', data: { content: [] } })
  listener({}, { type: 'step/end', data: {} })
  listener({ header: { id: 's2' } }, { type: 'step/end', data: { turn: 1, step: 1 } })
  expect(lines.every(line => line.endsWith('\n') && !line.slice(0, -1).includes('\n'))).toBe(true)
  expect(lines.map(line => JSON.parse(line))).toEqual([
    { jsonrpc: '2.0', method: EVENT_NOTIFICATION, params: { sessionId: 's1', type: 'step/start', data: {} } },
    { jsonrpc: '2.0', method: EVENT_NOTIFICATION, params: { sessionId: 's1', type: 'assistant/message', data: { usage, content: [{ type: 'reasoning', text: 'r' }, { type: 'text', text: 't' },
      { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"ls"}' }] } } },
    { jsonrpc: '2.0', method: EVENT_NOTIFICATION, params: { sessionId: 's1', type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' } } },
    { jsonrpc: '2.0', method: EVENT_NOTIFICATION, params: { sessionId: 's1', type: 'tool/result', data: { callId: 'c1', text: 'a\nb', isError: false } } },
    { jsonrpc: '2.0', method: EVENT_NOTIFICATION, params: { sessionId: 's2', type: 'step/end', data: {} } },
  ])
  expect(EVENT_NOTIFICATION.startsWith('_')).toBe(true)
  // The plugin registers it with its context, beside the shell variables.
  const names: string[] = []
  apply({ shellEnv: { register: () => () => {} }, on: (name: string) => { names.push(name); return () => {} } } as never)
  expect(names).toEqual(['session/event'])
})

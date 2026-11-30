import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Config, executable, GithubAccountsSchema, machineOf, readRepoPolicies, repoPolicyFor, repositoriesBoundToTemplate, resolveDeployment, resolveFeishuBot, type Machine, type Probe } from '../src/deployment.ts'
import { DEFAULT_GITHUB_TOKEN_REF, isValidGithubToken } from '../src/infra/credentials.ts'
import { writeEnvironment } from '../src/infra/environment.ts'
import { gitEnv } from './fixtures/git.ts'

const exec = promisify(execFile)
let dir: string
let path: string
const program = (file: string, body = ''): string => { writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); return file }
/** Fake gh CLI signed in as `login` with configurable push access to acme/widgets (including its former name acme/gadgets). */
const gh = (file: string, login: string, push = true): string => program(file, `case "$*" in\n  "api user") echo '{"login":"${login}","id":7}' ;;\n  "api repos/acme/"*" --jq {name: .full_name, push: .permissions.push}") echo '{"name":"acme/widgets","push":${push}}' ;;\n  *) exit 1 ;;\nesac`)
/** Fake lark-cli script body returning canned auth, strict-mode, and bot info responses. */
const lark = (status: object, mode = 'bot', bot: object = { bot: { open_id: 'ou_bot', app_name: 'Widgets Bot' }, code: 0 }): string =>
  `case "$*" in\n  "auth status") echo '${JSON.stringify(status)}' ;;\n  "config strict-mode") echo 'strict-mode: ${mode} (source: profile)' ;;\n  "api GET /open-apis/bot/v3/info --as bot --format ndjson") echo '${JSON.stringify(bot)}' ;;\nesac`
const minimal = (overrides: Record<string, unknown> = {}) => ({ stateDir: join(dir, 'state'), ...overrides })
const machine = (overrides: Partial<Machine> = {}): Machine => ({ ...machineOf(Config(minimal())), ...overrides })
/** Runs commands like worker shells do, but locally: the stand-ins first on PATH, then the system's git. */
const probe: Probe = async argv => (await exec(argv[0]!, argv.slice(1), { env: { PATH: path, HOME: dir } })).stdout
const setupError = (place: string, code: string, values: Record<string, unknown> = {}) => expect.objectContaining({ place, code, values: expect.objectContaining(values) })

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'deployment-'))
  mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'state', 'worker-bin'), { recursive: true }); mkdirSync(join(dir, 'widgets', 'src'), { recursive: true })
  path = [join(dir, 'state-link', 'worker-bin'), `${join(dir, 'state', 'worker-bin')}/`, join(dir, 'bin'), '/usr/bin', '/bin'].join(':')
  gh(join(dir, 'bin', 'gh'), 'Agent-Bot')
  program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', brand: 'lark', identities: { bot: { status: 'ready' } } }))
  // Stale worker shims with the same binary name must be skipped regardless of PATH normalization or symlinks.
  program(join(dir, 'state', 'worker-bin', 'gh'))
  symlinkSync(join(dir, 'state'), join(dir, 'state-link'))
  await exec('git', ['init', '-q', join(dir, 'widgets')], { env: gitEnv() })
  await exec('git', ['-C', join(dir, 'widgets'), 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git'], { env: gitEnv() })
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

// Setup spawns CLI subprocesses that can take several seconds when tests run in parallel.
vi.setConfig({ testTimeout: 30_000 })

describe('configuration schema', () => {
  it('validates per-ticket VM policies and rejects retired fields', () => {
    const repositories = [
      { repository: 'acme/legacy' },
      { repository: 'Acme/Widgets', vmMode: 'per-ticket', template: 'sa-tpl-build:v1', ephemeralMax: 8 },
      { repository: 'acme/shared', vmMode: 'shared', template: 'sa-tpl-build:v1' },
    ]
    expect(GithubAccountsSchema.safeParse({ repositories: [{ ...repositories[0], ephemeralRuntime: 'full' }] }).success).toBe(false)
    expect(GithubAccountsSchema.safeParse({ repository: 'acme/widgets' }).success).toBe(false)
    const settings = { sources: { github: { config: { repositories } } } }
    expect(readRepoPolicies(settings)).toEqual(repositories)
    expect(repoPolicyFor(settings, 'acme/widgets')).toEqual(repositories[1])
    expect(repositoriesBoundToTemplate(settings, 'sa-tpl-build:v1')).toEqual(['Acme/Widgets', 'acme/shared'])
    for (const invalid of [{ ephemeralMax: 0 }, { ephemeralMax: 9 }, { ephemeralMax: 1.1 }, { template: '-invalid' }, { vmMode: 'host' }, { unknown: true }]) {
      expect(GithubAccountsSchema.safeParse({ repositories: [{ ...repositories[1], ...invalid }] }).success).toBe(false)
    }
    expect(GithubAccountsSchema.safeParse({ repositories: [{ repository: 'acme/widgets', template: `sa-tpl-build:${'a'.repeat(41)}` }] }).success).toBe(false)
  })
 
  it('requires only the state directory and reads the editable fields through references', () => {
    expect(() => Config({})).toThrow('stateDir')
    const read = machineOf(Config({ stateDir: join(dir, 'state') }))
    // Limits are volatile references that the loader updates in place and callers read when used.
    expect({ ...read, promptMaxChars: read.promptMaxChars.get(), admissionContextMaxPages: read.admissionContextMaxPages.get(),
      admissionContextTimeoutMs: read.admissionContextTimeoutMs.get() })
      .toEqual({ stateDir: join(dir, 'state'), promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15000, vmHost: '' })
    expect(() => Config(minimal({ stateDir: 'relative/dir' }))).toThrow()
    expect(() => Config(minimal({ stateDir: '~/dir' }))).toThrow()
  })
  it('names unknown machine configuration keys', () => {
    const raw = minimal({ repository: 'acme/widgets', repositoryPath: '/srv/widgets', blockedCommands: [], author: { name: 'Alice' }, extra: 1 })
    expect(() => machineOf(Config(raw))).toThrow('keys it does not use: repository, repositoryPath, blockedCommands, author, extra;')
  })
})

describe('setup', () => {
  it('reads the repository from the GitHub Source and the accounts from their CLIs, skipping the worker shims', async () => {
    const deployment = await resolveDeployment(machine(), { repositories: [{ repository: 'acme/widgets' }], cli: 'gh' }, probe, path)
    expect(deployment).toMatchObject({ repository: 'acme/widgets', github: { cli: join(dir, 'bin', 'gh'), login: 'Agent-Bot', noreply: '7+Agent-Bot@users.noreply.github.com' } })
    expect(deployment.github).toEqual({ cli: join(dir, 'bin', 'gh'), login: 'Agent-Bot', noreply: '7+Agent-Bot@users.noreply.github.com' })
    expect(deployment).not.toHaveProperty('feishu')
    // A renamed repository is still resolved by its old name; notifications carry GitHub's current full_name.
    expect((await resolveDeployment(machine(), { repositories: [{ repository: 'acme/gadgets' }], cli: 'gh' }, probe, path)).repository).toBe('acme/widgets')
  })
  it('resolves only explicitly configured GitHub repositories under one account, staying unconfigured when both repo and cli/token are unset', async () => {
    const unconfigured = await resolveDeployment(machine(), { cli: '' }, probe, path)
    expect(unconfigured).toMatchObject({ repository: '', repositories: [], github: { cli: '', login: '', noreply: '' } })

    // Explicit additional repositories without cli or token surface agentCliUnset.
    await expect(resolveDeployment(machine(), { cli: '', repositories: [{ repository: 'acme/widgets' }] }, probe, path))
      .rejects.toEqual(setupError('github', 'agentCliUnset', {}))

    // With cli set and no explicit repo, surfaces repositoryUnset.
    await expect(resolveDeployment(machine(), { cli: 'gh' }, probe, path))
      .rejects.toEqual(setupError('github', 'repositoryUnset', {}))

    // Multi-repo resolution deduplicates canonical full_names.
    const multiGh = program(join(dir, 'bin', 'gh-multi'), [
      'case "$*" in',
      '  "api user") echo \'{"login":"Agent-Bot","id":7}\' ;;',
      '  "api repos/acme/widgets --jq {name: .full_name, push: .permissions.push}") echo \'{"name":"acme/widgets","push":true}\' ;;',
      '  "api repos/acme/gadgets --jq {name: .full_name, push: .permissions.push}") echo \'{"name":"acme/widgets","push":true}\' ;;',
      '  "api repos/acme/console --jq {name: .full_name, push: .permissions.push}") echo \'{"name":"acme/console","push":true}\' ;;',
      '  *) exit 1 ;;',
      'esac',
    ].join('\n'))
    const resolved = await resolveDeployment(
      machine(),
      { cli: multiGh, repositories: [{ repository: 'acme/gadgets' }, { repository: 'acme/widgets' }, { repository: 'acme/console' }] },
      probe,
      path,
    )
    expect(resolved.repositories).toEqual(['acme/widgets', 'acme/console'])
    expect(resolved.repository).toBe('acme/widgets')
  })
  it('names what setup needs and where it is set', async () => {
    const needs = (place: string, code: string, values: Record<string, unknown>, github: unknown) =>
      expect(resolveDeployment(machine(), github, probe, path)).rejects.toEqual(setupError(place, code, values))
    const repositories = [{ repository: 'acme/widgets' }]
    await needs('github', 'repositoryUnset', {}, { cli: 'gh' })
    await needs('github', 'agentCliUnset', {}, { repositories })
    await needs('github', 'agentCliMissing', { output: `${join(dir, 'missing')} is not an executable file` }, { repositories, cli: join(dir, 'missing') })
    await needs('github', 'agentCliMissing', { output: 'bin/gh must be a command name or an absolute path' }, { repositories, cli: 'bin/gh' })
    await needs('github', 'agentCliSignedOut', {}, { repositories, cli: program(join(dir, 'bin', 'gh-broken'), 'exit 1') })
    await needs('github', 'repositoryReadOnly', { account: 'Agent-Bot', repository: 'acme/widgets' }, { repositories, cli: gh(join(dir, 'bin', 'gh-reader'), 'Agent-Bot', false) })
    // Signed in, but the account cannot read the repository, or the CLI names no account.
    const unreadable = program(join(dir, 'bin', 'gh-outsider'),
      `case "$*" in\n  "api user") echo '{"login":"Agent-Bot","id":7}' ;;\n  *) echo 'HTTP 404' >&2; exit 1 ;;\nesac`)
    const output = expect.stringContaining('HTTP 404') as unknown
    await needs('github', 'repositoryUnreadable', { account: 'Agent-Bot', repository: 'acme/widgets', output }, { repositories, cli: unreadable })
    await needs('github', 'agentCliNoAccount', {}, { repositories, cli: program(join(dir, 'bin', 'gh-anonymous'), `echo '{}'`) })
    expect(() => executable('nothing-here', join(dir, 'bin'))).toThrow('nothing-here is not an executable file on PATH')
  })
  it('reads the Feishu bot from a bot-only lark-cli, or finds none when the Feishu Source names no CLI', async () => {
    expect(await resolveFeishuBot(machine(), {}, probe, path)).toBeUndefined()
    expect(await resolveFeishuBot(machine(), { cli: 'lark-cli' }, probe, path)).toEqual({ cli: join(dir, 'bin', 'lark-cli'), appId: 'cli_bot', brand: 'lark', botId: 'ou_bot', name: 'Widgets Bot' })
    const refuses = async (code: string, values: Record<string, unknown> = {}) => expect(resolveFeishuBot(machine(), { cli: 'lark-cli' }, probe, path)).rejects.toEqual(setupError('feishu', code, values))
    program(join(dir, 'bin', 'lark-cli'), lark({ identities: { bot: { status: 'ready' } } }))
    await refuses('feishuNoApp')
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'missing' } } }))
    await refuses('feishuBotNotReady', { app: 'cli_bot', status: 'missing' })
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'ready' } } }, 'off'))
    await refuses('feishuUserIdentity', { mode: 'off' })
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'ready' } } }, 'bot', { code: 0, data: {} }))
    await refuses('feishuNoBot')
    program(join(dir, 'bin', 'lark-cli'), 'echo "not configured" >&2; exit 1')
    await refuses('feishuCliFailed', { output: expect.stringContaining('not configured') })
  })
  it('materializes a mode-0600/0700 managed gh wrapper in secrets/ when authenticated via GITHUB_TOKEN, and cleans it up when unset or overridden by cli', async () => {
    expect(DEFAULT_GITHUB_TOKEN_REF).toBe('GITHUB_TOKEN')
    expect(isValidGithubToken(`${'ghp'}_0123456789abcdefghij`)).toBe(true)
    expect(isValidGithubToken(`  ${'github_pat'}_0123456789abcdefghij_XYZ  `)).toBe(true)
    expect(isValidGithubToken('short-token')).toBe(false)
    expect(isValidGithubToken(`${'ghp'}_0123456789 abcdefghij`)).toBe(false)
    expect(isValidGithubToken(`${'ghp'}_${'a'.repeat(400)}`)).toBe(false)

    const tokenValue = `${'ghp'}_TestManagedTokenValue_1234567890`
    const tokenCheckedGh = program(join(dir, 'bin', 'gh'), [
      '[ "$GH_TOKEN" = "' + tokenValue + '" ] || { echo "missing GH_TOKEN" >&2; exit 1; }',
      '[ -n "$GH_CONFIG_DIR" ] || { echo "missing GH_CONFIG_DIR" >&2; exit 1; }',
      'case "$*" in',
      '  "api user") echo \'{"login":"Token-Bot","id":42}\' ;;',
      '  "api repos/acme/widgets --jq {name: .full_name, push: .permissions.push}") echo \'{"name":"acme/widgets","push":true}\' ;;',
      '  *) exit 1 ;;',
      'esac',
    ].join('\n'))
    expect(tokenCheckedGh).toContain('/bin/gh')

    // Simulate DSH subprocess stripping all *TOKEN* variables from the parent environment.
    const strippedProbe: Probe = async argv => (await exec(argv[0]!, argv.slice(1), {
      env: { PATH: path, HOME: dir },
    })).stdout

    const secretsDir = join(dir, 'state', 'secrets')
    const tokenFile = join(secretsDir, 'github-token')
    const wrapperCli = join(secretsDir, 'gh-token-cli')

    // Managed token without watched repositories resolves cleanly with empty repository list and verified agent account
    const tokenOnly = await resolveDeployment(machine(), { cli: '' }, strippedProbe, path, `  ${tokenValue}\n`)
    expect(tokenOnly).toMatchObject({
      repository: '',
      repositories: [],
      github: {
        cli: wrapperCli,
        login: 'Token-Bot',
        noreply: '42+Token-Bot@users.noreply.github.com',
      },
    })

    // Resolves explicitly configured repositories via GITHUB_TOKEN!
    const resolved = await resolveDeployment(machine(), { cli: '', repositories: [{ repository: 'acme/widgets' }] }, strippedProbe, path, `  ${tokenValue}\n`)
    expect(resolved).toMatchObject({
      repository: 'acme/widgets',
      repositories: ['acme/widgets'],
      github: {
        cli: wrapperCli,
        login: 'Token-Bot',
        noreply: '42+Token-Bot@users.noreply.github.com',
      },
    })
    expect(statSync(secretsDir).mode & 0o777).toBe(0o700)
    expect(statSync(join(secretsDir, 'gh-empty-config')).mode & 0o777).toBe(0o700)
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
    expect(statSync(wrapperCli).mode & 0o777).toBe(0o700)
    expect(readFileSync(tokenFile, 'utf8')).toBe(`${tokenValue}\n`)

    // Managed wrapper lives outside worker-bin so writeEnvironment succeeds without foreignFile errors.
    rmSync(join(dir, 'state', 'worker-bin', 'gh'), { force: true })
    await expect(writeEnvironment(resolved, [])).resolves.toBeUndefined()

    // Explicit custom cli removes stale managed token files from disk.
    const customCli = gh(join(dir, 'bin', 'gh-custom'), 'Custom-Bot')
    const viaCustom = await resolveDeployment(machine(), { cli: customCli, repositories: [{ repository: 'acme/widgets' }] }, strippedProbe, path, tokenValue)
    expect(viaCustom.github.login).toBe('Custom-Bot')
    expect(existsSync(tokenFile)).toBe(false)
    expect(existsSync(wrapperCli)).toBe(false)

    // Re-materialize, then clear token -> removes managed token files and returns empty deployment when no explicit repo is set.
    await resolveDeployment(machine(), { cli: '', repositories: [{ repository: 'acme/widgets' }] }, strippedProbe, path, tokenValue)
    expect(existsSync(tokenFile)).toBe(true)
    const cleared = await resolveDeployment(machine(), { cli: '' }, strippedProbe, path, undefined)
    expect(cleared.github.cli).toBe('')
    expect(existsSync(tokenFile)).toBe(false)
    expect(existsSync(wrapperCli)).toBe(false)

    // Retries transient TLS/TCP EOF during gh api repository probe and succeeds cleanly
    let repoAttempts = 0
    const flakyProbe: Probe = async argv => {
      if (argv.some(a => a.startsWith('repos/'))) {
        repoAttempts += 1
        if (repoAttempts === 1) throw new Error('Get "https://api.github.com/repos/acme/widgets": EOF')
      }
      return strippedProbe(argv)
    }
    const recovered = await resolveDeployment(machine(), { cli: '', repositories: [{ repository: 'acme/widgets' }] }, flakyProbe, path, tokenValue)
    expect(repoAttempts).toBe(2)
    expect(recovered.repositories).toEqual(['acme/widgets'])
  })
})

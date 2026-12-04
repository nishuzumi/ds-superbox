/** Plugin configuration and startup verification for repository access and agent CLI identities. */
import { LIMITS } from './limits.ts'
import { accessSync, chmodSync, constants, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { CREDENTIAL_REF_PATTERN, DEFAULT_GITHUB_TOKEN_REF } from './infra/credentials.ts'
import { runAsWorker, sameDirectory, withoutDirectory, workerBin } from './infra/environment.ts'
import { SetupError } from './setup.ts'

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const absolute = (description: string) => s.string().pattern(/^\//).description(`${description} Absolute path.`)
/** Plugin configuration of the dsh-superagent entry. Volatile fields apply without a restart because dsh-superagent reads them on each use; changing `stateDir` remounts the plugin. */
export const Config = s.object({
  stateDir: absolute('Directory for the database, locks, worker shims, the agent\'s git configuration and, by default, the ticket directories.').required(),
  promptMaxChars: s.number().min(LIMITS.promptMaxChars.min).max(LIMITS.promptMaxChars.max).step(1).default(100000)
    .description('Largest saved prompt configuration, in characters.').volatile(),
  admissionContextMaxPages: s.number().min(LIMITS.admissionContextMaxPages.min).max(LIMITS.admissionContextMaxPages.max).step(1).default(10)
    .description('Pages of thread context one assessment may read.').volatile(),
  admissionContextTimeoutMs: s.number().min(LIMITS.admissionContextTimeoutMs.min).max(LIMITS.admissionContextTimeoutMs.max).step(1)
    .default(15000).description('Time limit of one context read during an assessment, in milliseconds.').volatile(),
  vmHost: s.string().default('')
    .description('JSON file describing where this hub provisions ACP VMs. Empty disables provisioning.'),
})
export type DeploymentConfig = ReturnType<typeof Config>
export interface Machine {
  stateDir: string
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
  /** The VMs page's host settings file (vm-host.ts), or ''. */
  vmHost: string
}
/** Read machine settings and reject unknown configuration keys. */
export function machineOf(config: DeploymentConfig): Machine {
  const unknown = Object.keys(config).filter(key => !(key in (Config.dict ?? {})))
  if (unknown.length) throw new Error(`dsh-superagent configuration has keys it does not use: ${unknown.join(', ')}; docs/006-deployment.md lists the keys`)
  const { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs } = config
  return { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs, vmHost: String(config.vmHost ?? '') }
}

export const GITHUB_REPO_SLUG = /^(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/
export const IMAGE_REF = /^[a-z0-9][a-z0-9._/-]{0,80}:[A-Za-z0-9._-]{1,40}$/
export const BASE_VM_TEMPLATE_IMAGE = 'sa-repo:0'
export const EPHEMERAL_MAX_DEFAULT = 2

/** Removes credentials from GitHub provisioning messages and template output. */
export const redactSecrets = (text: string): string => text
  .replace(/\b(gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|Bearer\s+\S+)\b/gi, '[redacted]')
  .replace(/https:\/\/[^@\s/]+@github\.com/gi, 'https://github.com')

export type RepoVmMode = 'shared' | 'per-ticket'
export const AutoPreviewModeSchema = z.enum(['off', 'private', 'all'])
export type AutoPreviewMode = z.infer<typeof AutoPreviewModeSchema>

export interface RepoVmPolicy {
  repository: string
  vmMode?: RepoVmMode
  template?: string
  ephemeralMax?: number
  autoPreview?: AutoPreviewMode
}

export const RepoVmPolicySchema = z.strictObject({
  repository: z.string().trim().regex(GITHUB_REPO_SLUG, 'owner/name'),
  vmMode: z.enum(['shared', 'per-ticket']).optional(),
  template: z.string().regex(IMAGE_REF, 'Invalid template image reference').optional(),
  ephemeralMax: z.number().int().min(1).max(8).optional(),
  autoPreview: AutoPreviewModeSchema.optional(),
})

/** Keep repository policies in the same compact form as the GitHub settings panel. */
export function compactRepoPolicy(row: RepoVmPolicy): RepoVmPolicy {
  const preview = row.autoPreview ? { autoPreview: row.autoPreview } : {}
  if (row.vmMode !== 'per-ticket') {
    return { repository: row.repository, ...(row.template && row.template !== BASE_VM_TEMPLATE_IMAGE ? { template: row.template } : {}), ...preview }
  }
  return {
    repository: row.repository,
    vmMode: 'per-ticket',
    template: row.template || BASE_VM_TEMPLATE_IMAGE,
    ...(row.ephemeralMax !== undefined && row.ephemeralMax !== EPHEMERAL_MAX_DEFAULT ? { ephemeralMax: row.ephemeralMax } : {}),
    ...preview,
  }
}

export const GithubAccountsSchema = z.strictObject({
  repositories: z.array(RepoVmPolicySchema).default([]),
  cli: z.string().trim().default(''),
  tokenRef: z.string().trim().regex(CREDENTIAL_REF_PATTERN).default(DEFAULT_GITHUB_TOKEN_REF),
})

export const GithubWebhookModeSchema = z.enum(['off', 'manual', 'cloudflare'])
export type GithubWebhookMode = z.infer<typeof GithubWebhookModeSchema>

export const GithubConfigSchema = GithubAccountsSchema.extend({
  pollSeconds: z.number().int().min(60).max(3600).default(60),
  webhookMode: GithubWebhookModeSchema.default('off'),
  webhookUrl: z.string().trim().max(500).refine(value => value === '' || /^https?:\/\//i.test(value), 'Must be an http(s) URL').default(''),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  observeIssues: z.boolean().default(false),
  observePulls: z.boolean().default(false),
  observeComments: z.boolean().default(false),
  observeCi: z.boolean().default(false),
  notifyReleases: z.boolean().default(true),
})

type RepoPolicySettings = { sources: Record<string, { config: Record<string, unknown> }> }

export function readRepoPolicies(settings: RepoPolicySettings): RepoVmPolicy[] {
  const parsed = GithubAccountsSchema.shape.repositories.safeParse(settings.sources.github?.config.repositories)
  return parsed.success ? parsed.data : []
}

export function repoPolicyFor(settings: RepoPolicySettings, repo: string): RepoVmPolicy | undefined {
  return readRepoPolicies(settings).find(policy => policy.repository.toLowerCase() === repo.toLowerCase())
}

export function repositoriesBoundToTemplate(settings: RepoPolicySettings, image: string): string[] {
  return readRepoPolicies(settings).filter(policy => policy.template === image).map(policy => policy.repository)
}

/** Read the GitHub credential reference independently of repository and CLI validation. */
export function githubTokenRefOf(settings: { sources: Record<string, { config: Record<string, unknown> }> }): string {
  const raw = settings.sources.github?.config.tokenRef
  const ref = typeof raw === 'string' ? raw.trim() : ''
  return CREDENTIAL_REF_PATTERN.test(ref) ? ref : DEFAULT_GITHUB_TOKEN_REF
}
export const FeishuBotSchema = z.object({ cli: z.string().trim().default('') })
/** Source configuration keys that affect deployment setup and trigger a restart when changed. */
export const SETUP_FIELDS: Readonly<Record<string, readonly string[]>> = {
  github: ['cli'],
  feishu: Object.keys(FeishuBotSchema.shape),
}

export interface Deployment extends Machine {
  /** Primary GitHub repository (`repositories[0] ?? ''`), empty while no GitHub account is configured (see `githubConfigured`). */
  repository: string
  /** Canonical deduplicated `owner/name` list resolved via GitHub API; empty while no GitHub account is configured. */
  repositories: string[]
  /** All fields are empty strings while no GitHub account is configured. */
  github: { cli: string; login: string; noreply: string }
  feishu?: FeishuBot
}
/** True when the deployment has a verified GitHub account; without one only Sources that need none (such as `local`) run. */
export const githubConfigured = (deployment: Pick<Deployment, 'github'>): boolean => deployment.github.cli !== ''
export interface FeishuBot { cli: string; appId: string; brand: 'feishu' | 'lark'; botId: string; name: string }

/** Resolve a command name or absolute path to an executable file, ignoring the worker shim directory. */
export function executable(name: string, path: string, exclude?: string): string {
  if (name.includes('/') && !isAbsolute(name)) throw new Error(`${name} must be a command name or an absolute path`)
  const candidates = isAbsolute(name) ? [name] : path.split(delimiter).filter(dir => isAbsolute(dir) && !(exclude && sameDirectory(dir, exclude))).map(dir => join(dir, name))
  for (const candidate of candidates) {
    try { if (statSync(candidate).isFile()) { accessSync(candidate, constants.X_OK); return candidate } }
    catch { /* Not an executable file here; try the next PATH directory. */ }
  }
  throw new Error(`${name} is not an executable file${isAbsolute(name) ? '' : ' on PATH'}`)
}

export type Probe = (argv: string[]) => Promise<string>
/** Run startup checks through DSH's worker subprocess service with worker shims removed from PATH so a `gh` wrapper script reaches the real binary. */
export function workerProbe(subprocess: SubprocessRuntime, stateDir: string, cwd: string, signal: AbortSignal): Probe {
  const path = withoutDirectory(process.env.PATH ?? '', workerBin(stateDir))
  return argv => runAsWorker(subprocess, ['env', `PATH=${path}`, ...argv], cwd, AbortSignal.any([signal, AbortSignal.timeout(60_000)]))
}

const GithubUser = z.object({ login: z.string().regex(/^[A-Za-z0-9-]+$/), id: z.number().int().positive() })
const RepositoryAccess = z.object({ name: z.string().regex(GITHUB_REPO_SLUG), push: z.boolean().nullable() })
function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined /* Non-JSON output; the caller surfaces the setup failure. */ }
  const result = schema.safeParse(value)
  return result.success ? result.data : undefined
}
const dedupeRepos = (items: readonly string[]): string[] => {
  const seen = new Set<string>(), out: string[] = []
  for (const raw of items) {
    const repo = raw.trim()
    if (!repo) continue
    const lower = repo.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower); out.push(repo)
  }
  return out
}
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
const githubSecretsDir = (stateDir: string): string => join(stateDir, 'secrets')
const githubTokenFile = (stateDir: string): string => join(githubSecretsDir(stateDir), 'github-token')
const githubTokenCliFile = (stateDir: string): string => join(githubSecretsDir(stateDir), 'gh-token-cli')

/** Remove managed GitHub token files from `<stateDir>/secrets/` when unset or when an explicit custom CLI overrides them. */
export function removeGithubTokenCli(stateDir: string): void {
  rmSync(githubTokenFile(stateDir), { force: true })
  rmSync(githubTokenCliFile(stateDir), { force: true })
}

function materializeGithubTokenCli(stateDir: string, token: string, path: string): string {
  let realGh: string
  try { realGh = executable('gh', path, workerBin(stateDir)) } catch (error) { throw new SetupError('agentCliMissing', { output: reason(error) }) }
  const secretsDir = githubSecretsDir(stateDir)
  const emptyConfigDir = join(secretsDir, 'gh-empty-config')
  mkdirSync(secretsDir, { recursive: true, mode: 0o700 })
  chmodSync(secretsDir, 0o700)
  mkdirSync(emptyConfigDir, { recursive: true, mode: 0o700 })
  chmodSync(emptyConfigDir, 0o700)
  const tokenPath = githubTokenFile(stateDir)
  const tokenTmp = `${tokenPath}.tmp.${process.pid}`
  writeFileSync(tokenTmp, `${token.trim()}\n`, { encoding: 'utf8', mode: 0o600 })
  chmodSync(tokenTmp, 0o600)
  renameSync(tokenTmp, tokenPath)
  const cliPath = githubTokenCliFile(stateDir)
  const cliTmp = `${cliPath}.tmp.${process.pid}`
  const script = [
    '#!/bin/sh',
    '# Managed by dsh-superagent',
    `GH_CONFIG_DIR=${shellQuote(emptyConfigDir)}`,
    'export GH_CONFIG_DIR',
    `GH_TOKEN=$(tr -d '\\r\\n' < ${shellQuote(tokenPath)})`,
    'export GH_TOKEN',
    `exec ${shellQuote(realGh)} "$@"`,
    '',
  ].join('\n')
  writeFileSync(cliTmp, script, { encoding: 'utf8', mode: 0o700 })
  chmodSync(cliTmp, 0o700)
  renameSync(cliTmp, cliPath)
  return cliPath
}

const TRANSIENT_PROBE_ERROR = /\bEOF\b|connection reset|TLS handshake timeout|i\/o timeout|unexpected EOF|ETIMEDOUT|ECONNRESET/i
async function probeWithRetry(probe: Probe, argv: string[], maxAttempts = 3): Promise<string> {
  let lastError: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await probe(argv)
    } catch (error) {
      lastError = error
      if (attempt >= maxAttempts || !TRANSIENT_PROBE_ERROR.test(reason(error))) throw error
      await new Promise(resolve => setTimeout(resolve, 250 * attempt))
    }
  }
  throw lastError
}

/**
 * Verify the agent's GitHub identity and push access to all repositories explicitly configured on the GitHub Source.
 * With neither an explicit repository nor a CLI/token set, GitHub is left out and the deployment resolves without a GitHub account.
 */
export async function resolveDeployment(
  machine: Machine,
  github: unknown,
  probe: Probe,
  path = process.env.PATH ?? '',
  githubToken?: string,
): Promise<Deployment> {
  const { stateDir } = machine
  const accounts = GithubConfigSchema.parse(github ?? {})
  const candidateRepos = dedupeRepos(accounts.repositories.map(item => item.repository))
  const trimmedToken = accounts.cli === '' ? (githubToken?.trim() ?? '') : ''
  if (!accounts.cli && !trimmedToken) {
    removeGithubTokenCli(stateDir)
    if (candidateRepos.length === 0) return { ...machine, repository: '', repositories: [], github: { cli: '', login: '', noreply: '' } }
    throw new SetupError('agentCliUnset')
  }
  let cli: string
  if (accounts.cli) {
    removeGithubTokenCli(stateDir)
    if (candidateRepos.length === 0) throw new SetupError('repositoryUnset')
    try { cli = executable(accounts.cli, path, workerBin(stateDir)) } catch (error) { throw new SetupError('agentCliMissing', { output: reason(error) }) }
  } else {
    cli = materializeGithubTokenCli(stateDir, trimmedToken, path)
  }
  const text = await probeWithRetry(probe, [cli, 'api', 'user']).catch((error: unknown) => { throw new SetupError('agentCliSignedOut', { output: reason(error) }) })
  const agent = parsed(GithubUser, text)
  if (!agent) throw new SetupError('agentCliNoAccount')
  if (candidateRepos.length === 0) {
    return {
      ...machine,
      repository: '',
      repositories: [],
      github: { cli, login: agent.login, noreply: `${agent.id}+${agent.login}@users.noreply.github.com` },
    }
  }
  // Use canonical repository names returned by GitHub so renamed repositories match incoming notifications and duplicates collapse.
  const resolved: string[] = []
  for (const remote of candidateRepos) {
    const access = parsed(RepositoryAccess, await probeWithRetry(probe, [cli, 'api', `repos/${remote}`, '--jq', '{name: .full_name, push: .permissions.push}']).catch((error: unknown) => {
      throw new SetupError('repositoryUnreadable', { account: agent.login, repository: remote, output: reason(error) })
    }))
    if (!access) throw new SetupError('repositoryUnreported', { repository: remote })
    if (access.push !== true) throw new SetupError('repositoryReadOnly', { account: agent.login, repository: access.name })
    resolved.push(access.name)
  }
  const repositories = dedupeRepos(resolved)
  return {
    ...machine,
    repository: repositories[0] ?? '',
    repositories,
    github: { cli, login: agent.login, noreply: `${agent.id}+${agent.login}@users.noreply.github.com` },
  }
}

const AuthStatus = z.object({ appId: z.string().regex(/^cli_[A-Za-z0-9]+$/), brand: z.enum(['feishu', 'lark']).default('feishu'), identities: z.object({ bot: z.object({ status: z.string() }) }) })
const BotInfo = z.object({ bot: z.object({ open_id: z.string().regex(/^ou_[A-Za-z0-9]+$/), app_name: z.string().default('') }) })
/**
 * Verify that the configured Feishu CLI is authenticated as a bot and restricted to strict mode `bot`.
 * Workers invoke this CLI as `lark-cli`, so a CLI that also permits a user identity would let workers act as that user.
 */
export async function resolveFeishuBot(machine: Machine, feishu: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<FeishuBot | undefined> {
  const { cli: name } = FeishuBotSchema.parse(feishu ?? {})
  if (!name) return undefined
  const fail = (error: unknown): never => { throw error instanceof SetupError ? error : new SetupError('feishuCliFailed', { output: reason(error) }) }
  let cli = ''
  try { cli = executable(name, path, workerBin(machine.stateDir)) } catch (error) { fail(error) }
  const run = (...args: string[]): Promise<string> => probe(['env', 'LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1', 'LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1', cli, ...args]).catch(fail)
  const text = await run('auth', 'status')
  const status = parsed(AuthStatus, text.slice(text.indexOf('{')))
  if (!status) return fail(new SetupError('feishuNoApp'))
  if (status.identities.bot.status !== 'ready') fail(new SetupError('feishuBotNotReady', { app: status.appId, status: status.identities.bot.status }))
  const mode = /strict-mode:\s*(\w+)/.exec(await run('config', 'strict-mode'))?.[1]
  if (mode !== 'bot') fail(new SetupError('feishuUserIdentity', { mode: mode ?? 'unknown' }))
  // `--format json` unwraps only `data`, whereas this endpoint returns the payload under `bot`.
  const info = parsed(BotInfo, (await run('api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson')).split('\n')[0] ?? '')
  if (!info) return fail(new SetupError('feishuNoBot'))
  return { cli, appId: status.appId, brand: status.brand, botId: info.bot.open_id, name: info.bot.app_name }
}

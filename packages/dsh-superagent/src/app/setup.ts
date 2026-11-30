/** Probes repository and account CLIs, configures the worker execution environment and command shims, and tracks setup readiness. */
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { UserError } from '../core/index.ts'
import { FeishuBotSchema, GithubConfigSchema, githubTokenRefOf, resolveDeployment, resolveFeishuBot, workerProbe, type Deployment, type Machine } from '../deployment.ts'
import { createCredentialStore, type CredentialStore } from '../infra/credentials.ts'
import { agentVariables, applyEnvironment, verifyEnvironment, withoutDirectory, workerBin, writeEnvironment } from '../infra/environment.ts'
import type { Settings, SettingsBlock } from '../policy.ts'
import { SetupError, type SetupProblem } from '../setup.ts'

export interface SetupHost {
  readonly context: Context
  readonly machine: Machine
  readonly lifetime: AbortSignal
  readonly credentials?: CredentialStore
  restart(): void
}

const setupFields = (settings: Settings) => {
  const rawGh = (settings.sources.github?.config ?? {}) as Record<string, unknown>
  const ghParsed = GithubConfigSchema.safeParse(rawGh)
  const gh = ghParsed.success
    ? {
        repositories: ghParsed.data.repositories,
        cli: ghParsed.data.cli,
        tokenRef: ghParsed.data.tokenRef,
      }
    : {
        repositories: Array.isArray(rawGh.repositories) ? rawGh.repositories : [],
        cli: typeof rawGh.cli === 'string' ? rawGh.cli.trim() : '',
        tokenRef: githubTokenRefOf(settings),
      }
  const feishuParsed = FeishuBotSchema.safeParse(settings.sources.feishu?.config ?? {})
  const feishu = feishuParsed.success ? feishuParsed.data : { cli: '' }
  return JSON.stringify({
    github: gh,
    feishu,
  })
}
export const setupChanged = (before: Settings, after: Settings): boolean => setupFields(before) !== setupFields(after)

const setupRestartFields = (settings: Settings) => {
  const rawGh = (settings.sources.github?.config ?? {}) as Record<string, unknown>
  const ghCli = typeof rawGh.cli === 'string' ? rawGh.cli.trim() : ''
  const rawFeishu = (settings.sources.feishu?.config ?? {}) as Record<string, unknown>
  const feishuCli = typeof rawFeishu.cli === 'string' ? rawFeishu.cli.trim() : ''
  return JSON.stringify({ githubCli: ghCli, feishuCli })
}
/** True only when custom CLI binary configuration changes and requires a full plugin restart. */
export const setupRestartNeeded = (before: Settings, after: Settings): boolean =>
  setupRestartFields(before) !== setupRestartFields(after)

/**
 * Resolves the target repository, GitHub account, and optional Feishu bot by probing CLIs, then writes and applies the isolated git and shim environment used by worker processes.
 * `Runtime` runs it at startup to gate orchestration readiness, while `Settings` uses it to validate account changes, update blocked command shims, and schedule restarts.
 */
export class Setup {
  private resolved?: Deployment
  problem?: SetupProblem
  feishuProblem?: SetupProblem
  /** PATH with the worker shim directory removed so the host's own CLI calls invoke the real binaries. */
  private readonly path: string
  /** Environment variables pointing agent subprocesses at the isolated git config and command shims. */
  private readonly variables: Record<string, string | undefined>
  private readonly credentials: CredentialStore
  private readonly ownedCredentials?: CredentialStore
  private restoreEnvironment?: () => void
  constructor(private readonly host: SetupHost) {
    this.path = withoutDirectory(process.env.PATH ?? '', workerBin(host.machine.stateDir))
    this.variables = agentVariables(host.machine.stateDir)
    if (host.credentials) {
      this.credentials = host.credentials
    } else {
      this.ownedCredentials = this.credentials = createCredentialStore(host.context, host.machine.stateDir)
    }
  }
  /** Host command environment with agent git variables applied and the worker shim directory excluded from PATH. */
  get commandEnvironment(): Record<string, string | undefined> { return { ...this.variables, PATH: this.path } }
  get deployment(): Deployment {
    if (!this.resolved) throw new Error(`dsh-superagent is waiting for setup: ${this.problem?.detail ?? 'setup has not run'}`)
    return this.resolved
  }
  configured(): boolean { return this.resolved !== undefined }
  /** Resolve deployment accounts and apply the worker environment, recording `SetupError` failures in `problem`/`feishuProblem` and rethrowing unexpected errors. */
  async run(settings: Settings): Promise<boolean> {
    try {
      this.resolved = await this.resolve(settings)
      this.problem = undefined
      return true
    } catch (error) {
      if (!(error instanceof SetupError)) throw error
      this.problem = error.problem
      return false
    }
  }
  /**
   * Hot-reload deployment accounts, managed token shims, and worker git environment in place without restarting `dsh-superagent`.
   * Falls back to scheduling a full restart (`false`) only when startup had not yet completed initial setup (`!this.configured()`).
   */
  async reload(settings: Settings): Promise<boolean> {
    if (!this.configured()) {
      this.restart()
      return false
    }
    try {
      this.resolved = await this.resolve(settings)
      this.problem = undefined
      return true
    } catch (error) {
      if (!(error instanceof SetupError)) throw error
      const degraded: Deployment = {
        ...this.host.machine,
        repository: '',
        repositories: [],
        github: { cli: '', login: '', noreply: '' },
        ...(this.resolved?.feishu ? { feishu: this.resolved.feishu } : {}),
      }
      this.resolved = degraded
      this.problem = error.problem
      await writeEnvironment(degraded, settings.executor.blockedCommands).catch(() => {})
      return true
    }
  }
  /** Trigger a restart to re-run setup, refusing if setup and Feishu are already healthy so running assignments are not interrupted. */
  check(): void {
    if (this.configured() && !this.problem && !this.feishuProblem) throw new UserError('setupComplete')
    this.restart()
  }
  /** Defer the restart to the next macrotask so the current HTTP or tool caller receives its response first. */
  restart(): void { setTimeout(this.host.restart, 0) }
  /** Verify account CLIs for a modified source block before saving, ignoring setup errors belonging to other blocks. */
  async checkAccounts(block: SettingsBlock, settings: Settings): Promise<void> {
    const { machine } = this.host
    const path = withoutDirectory(process.env.PATH ?? '', workerBin(machine.stateDir))
    const check = block === 'source:feishu'
      ? resolveFeishuBot(machine, settings.sources.feishu?.config, this.probe(), path)
      : this.checkGithubAccounts(settings, path)
    await check.catch((error: unknown) => { if (!(error instanceof SetupError) || error.place === block.slice(7)) throw error })
  }
  /** Run GitHub account validation against an isolated temp directory so rejected saves never touch live `<stateDir>/secrets/`. */
  private async checkGithubAccounts(settings: Settings, path: string): Promise<void> {
    const { machine } = this.host
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const checkDir = mkdtempSync(join(machine.stateDir, '.setup-check-'))
    chmodSync(checkDir, 0o700)
    try {
      const token = await this.githubTokenOf(settings)
      await resolveDeployment({ ...machine, stateDir: checkDir }, settings.sources.github?.config, this.probe(), path, token)
    } finally {
      rmSync(checkDir, { recursive: true, force: true })
    }
  }
  async blockCommands(blocked: readonly string[]): Promise<void> {
    if (this.resolved) await writeEnvironment(this.resolved, blocked)
  }
  restore(): void {
    this.restoreEnvironment?.()
    this.restoreEnvironment = undefined
    this.ownedCredentials?.dispose()
  }
  private async githubTokenOf(settings: Settings): Promise<string | undefined> {
    const parsed = GithubConfigSchema.safeParse(settings.sources.github?.config ?? {})
    if (parsed.success && parsed.data.cli) return undefined
    return this.credentials.resolve(githubTokenRefOf(settings))
  }
  /** Probes CLIs the way worker shells run them, using `stateDir` as `cwd` since it exists even before the repository clone is valid. */
  private probe() {
    const { context, machine, lifetime } = this.host
    return workerProbe(context.subprocess, machine.stateDir, machine.stateDir, lifetime)
  }
  private async resolve(settings: Settings): Promise<Deployment> {
    const { context, machine, lifetime } = this.host
    const probe = this.probe()
    const githubToken = await this.githubTokenOf(settings)
    const deployment = await resolveDeployment(machine, settings.sources.github?.config, probe, undefined, githubToken)
    this.feishuProblem = undefined
    const feishu = await resolveFeishuBot(machine, settings.sources.feishu?.config, probe).catch((error: unknown) => {
      if (!(error instanceof SetupError)) throw error
      this.feishuProblem = error.problem
      context.logger.warn('dsh-superagent leaves Feishu out: %s', error.message)
      return undefined
    })
    const resolved = { ...deployment, ...(feishu ? { feishu } : {}) }
    const machineProblem = (error: unknown): never => {
      if (error instanceof SetupError) throw error
      throw new SetupError('environmentFailed', { output: error instanceof Error ? error.message : String(error) })
    }
    await writeEnvironment(resolved, settings.executor.blockedCommands).catch(machineProblem)
    this.restoreEnvironment?.()
    this.restoreEnvironment = applyEnvironment(this.variables, machine.stateDir, this.path)
    await verifyEnvironment(resolved, context.subprocess, lifetime).catch((error: unknown) => {
      this.restore()
      machineProblem(error)
    })
    return resolved
  }
}

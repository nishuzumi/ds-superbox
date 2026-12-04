/**
 * Runtime adapter for DSH's native `credentials` service (`@deepseek-ai/dsh-credentials-local`),
 * with a mode-0600 local/in-memory fallback for standalone unit tests where DSH's host service is not mounted.
 * Never logs or echoes secret values.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const DEFAULT_TELEGRAM_TOKEN_REF = 'TELEGRAM_BOT_TOKEN'
export const DEFAULT_GITHUB_TOKEN_REF = 'GITHUB_TOKEN'
export const DEFAULT_X_AUTH_TOKEN_REF = 'X_AUTH_TOKEN'
export const DEFAULT_X_CT0_REF = 'X_CT0'
export const DEFAULT_X_NEWSLIQUID_TOKEN_REF = 'OPENNEWS_TOKEN'
export const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
export const GITHUB_TOKEN_PATTERN = /^(?:gh[pousr]_[A-Za-z0-9_]{16,380}|github_pat_[A-Za-z0-9_]{20,380}|[A-Za-z0-9_.-]{20,400})$/

export function isValidGithubToken(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed.length < 20 || trimmed.length > 400) return false
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) return false
  return GITHUB_TOKEN_PATTERN.test(trimmed)
}

export type CredentialSource = 'file' | 'env' | 'project-env' | 'user-env'

export interface CredentialStatus {
  configured: boolean
  source?: CredentialSource
  writable: boolean
}

export interface CredentialStore {
  readonly native?: boolean
  resolve(ref: string): Promise<string | undefined>
  describe(ref: string): Promise<CredentialStatus>
  set(ref: string, value: string): Promise<void>
  unset(ref: string): Promise<void>
  subscribe(listener: (ref?: string) => void): () => void
  wake(ref?: string): void
  dispose(): void
}

interface HostCredentialsService {
  resolve(ref: string): Promise<{ value: string; source?: CredentialSource } | string | undefined>
  describe(ref: string): Promise<{ configured: boolean; source?: CredentialSource; writable: boolean }>
  set(ref: string, value: string): Promise<void>
  unset(ref: string): Promise<void>
}

interface HostContextLike {
  get?(name: string): unknown
  on?(event: string, listener: (ref: string) => void): () => void
}

function assertValidRef(ref: string): string {
  const trimmed = ref.trim()
  if (!CREDENTIAL_REF_PATTERN.test(trimmed)) {
    throw new Error(`Invalid credential reference name: ${trimmed || '<empty>'}`)
  }
  return trimmed
}

function readFallbackMap(filePath: string | undefined, memory: Map<string, string>): Record<string, string> {
  if (!filePath) return Object.fromEntries(memory)
  if (!existsSync(filePath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function writeFallbackMap(filePath: string | undefined, memory: Map<string, string>, next: Record<string, string>): void {
  if (!filePath) {
    memory.clear()
    for (const [k, v] of Object.entries(next)) memory.set(k, v)
    return
  }
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const keys = Object.keys(next)
  if (keys.length === 0) {
    rmSync(filePath, { force: true })
    return
  }
  const tmp = `${filePath}.tmp.${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, filePath)
}

export function createCredentialStore(ctx?: unknown, stateDir?: string): CredentialStore {
  const host = (ctx && typeof ctx === 'object' ? ctx : undefined) as HostContextLike | undefined
  const fallbackFile = stateDir ? join(stateDir, 'secrets', 'credentials.json') : undefined
  const memory = new Map<string, string>()
  const listeners = new Set<(ref?: string) => void>()

  const service = (): HostCredentialsService | undefined => {
    const candidate = typeof host?.get === 'function' ? host.get('credentials') : undefined
    if (
      candidate
      && typeof candidate === 'object'
      && typeof (candidate as HostCredentialsService).resolve === 'function'
      && typeof (candidate as HostCredentialsService).describe === 'function'
      && typeof (candidate as HostCredentialsService).set === 'function'
      && typeof (candidate as HostCredentialsService).unset === 'function'
    ) {
      return candidate as HostCredentialsService
    }
    return undefined
  }

  const wake = (ref?: string) => {
    for (const listener of listeners) {
      try { listener(ref) } catch { /* Listener errors must never break credential updates. */ }
    }
  }

  const offEvent = typeof host?.on === 'function'
    ? host.on('credentials/reference-updated', (ref: string) => { wake(ref) })
    : undefined

  return {
    get native() { return service() !== undefined },
    async resolve(rawRef: string): Promise<string | undefined> {
      const ref = assertValidRef(rawRef)
      const svc = service()
      if (svc) {
        const resolved = await svc.resolve(ref)
        const value = typeof resolved === 'string'
          ? resolved
          : resolved && typeof resolved === 'object' && typeof resolved.value === 'string'
            ? resolved.value
            : undefined
        const trimmed = value?.trim()
        return trimmed ? trimmed : undefined
      }
      const stored = readFallbackMap(fallbackFile, memory)[ref]?.trim()
      if (stored) return stored
      const fromEnv = process.env[ref]?.trim()
      return fromEnv ? fromEnv : undefined
    },

    async describe(rawRef: string): Promise<CredentialStatus> {
      const ref = assertValidRef(rawRef)
      const svc = service()
      if (svc) {
        const info = await svc.describe(ref)
        return {
          configured: Boolean(info.configured),
          ...(info.configured && info.source ? { source: info.source } : {}),
          writable: Boolean(info.writable),
        }
      }
      const stored = readFallbackMap(fallbackFile, memory)[ref]?.trim()
      if (stored) return { configured: true, source: 'file', writable: true }
      const fromEnv = process.env[ref]?.trim()
      if (fromEnv) return { configured: true, source: 'env', writable: true }
      return { configured: false, writable: true }
    },

    async set(rawRef: string, value: string): Promise<void> {
      const ref = assertValidRef(rawRef)
      const trimmed = value.trim()
      if (!trimmed) throw new Error('Credential value must not be empty')
      const svc = service()
      if (svc) {
        await svc.set(ref, trimmed)
        wake(ref)
        return
      }
      const current = readFallbackMap(fallbackFile, memory)
      writeFallbackMap(fallbackFile, memory, { ...current, [ref]: trimmed })
      wake(ref)
    },

    async unset(rawRef: string): Promise<void> {
      const ref = assertValidRef(rawRef)
      const svc = service()
      if (svc) {
        await svc.unset(ref)
        wake(ref)
        return
      }
      const current = readFallbackMap(fallbackFile, memory)
      if (ref in current) {
        const next = { ...current }
        delete next[ref]
        writeFallbackMap(fallbackFile, memory, next)
      }
      wake(ref)
    },

    subscribe(listener: (ref?: string) => void): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },

    wake,

    dispose(): void {
      offEvent?.()
      listeners.clear()
    },
  }
}

import { appendFileSync, readFileSync } from 'node:fs'
import type { Environment } from '../policy.ts'

interface ExecOptions {
  cwd?: string
  env?: Record<string, string>
  stdin?: string
  timeoutMs?: number
  signal?: AbortSignal
}
interface ExecResult { stdout: string; stderr: string; exitCode: number; timedOut: boolean }

/** A failed call to the truebot box API. */
export class TransportError extends Error {
  constructor(message: string, readonly code: 'NOT_FOUND' | 'UNAVAILABLE' | 'TOO_LARGE' | 'FAILED', readonly status?: number) {
    super(message)
  }
}

/** Records the duration and outcome of a transport call when a timing log is configured. */
function timed<T>(log: string | undefined, op: string, fn: () => Promise<T>): Promise<T> {
  if (!log) return fn()
  const started = performance.now()
  const done = (ok: boolean) => {
    try { appendFileSync(log, JSON.stringify({ at: Date.now(), op, ms: Math.round((performance.now() - started) * 10) / 10, ok }) + '\n') } catch {}
  }
  return fn().then(value => { done(true); return value }, error => { done(false); throw error })
}

async function jsonResult<T>(response: Response, operation: string): Promise<T> {
  const text = await response.text()
  let value: unknown
  try { value = text ? JSON.parse(text) : {} } catch { value = { error: text } }
  if (!response.ok) {
    const error = (value as { error?: string } | null)?.error ?? ''
    const code = response.status === 404 ? 'NOT_FOUND' : response.status === 409 ? 'UNAVAILABLE' : 'FAILED'
    throw new TransportError(`truebot ${operation}: ${response.status} ${error}`.trim(), code, response.status)
  }
  return value as T
}

/** The bearer token is read from its file for each request. */
export function createTransport({ url, tokenFile, box }: Environment['transport'], timingLog?: string) {
  if (typeof box !== 'string' || !/^[a-z0-9][a-z0-9-]{1,30}$/.test(box)) throw new Error('truebot transport needs a box name')
  if (typeof url !== 'string' || typeof tokenFile !== 'string') throw new Error('truebot transport needs a URL and a token file')
  const base = new URL(`/v1/boxes/${box}/`, url)
  const maxWriteBytes = 10 * 1024 * 1024
  const fileUrl = (path: string) => {
    const target = new URL('files', base)
    target.searchParams.set('path', path)
    return target
  }
  const authorization = () => `Bearer ${readFileSync(tokenFile, 'utf8').trim()}`

  return {
    kind: 'truebot',
    maxWriteBytes,
    exec: (argv: string[], { cwd, env, stdin, timeoutMs = 60000, signal }: ExecOptions = {}) => timed(timingLog, 'exec', async () => {
      const response = await fetch(new URL('exec', base), {
        method: 'POST', signal,
        headers: { authorization: authorization(), 'content-type': 'application/json' },
        body: JSON.stringify({ cmd: argv, cwd: cwd || undefined, env: env && Object.keys(env).length ? env : undefined, stdin, timeoutMs }),
      })
      const result = await jsonResult<ExecResult>(response, 'POST exec')
      return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', exitCode: result.exitCode, timedOut: Boolean(result.timedOut) }
    }),
    readFile: (path: string, { from, length, signal }: { from?: number; length?: number; signal?: AbortSignal } = {}) => timed(timingLog, 'readFile', async () => {
      const target = fileUrl(path)
      if (from !== undefined) {
        target.searchParams.set('from', String(from))
        if (length !== undefined) target.searchParams.set('length', String(length))
      }
      const response = await fetch(target, { signal, headers: { authorization: authorization() } })
      if (response.status === 404) { await response.arrayBuffer(); return null }
      if (!response.ok) throw new TransportError(`truebot GET files: ${response.status} ${await response.text()}`, response.status === 409 ? 'UNAVAILABLE' : 'FAILED', response.status)
      return Buffer.from(await response.arrayBuffer())
    }),
    writeFile: (path: string, bytes: Buffer, { signal }: { signal?: AbortSignal } = {}) => timed(timingLog, 'writeFile', async () => {
      if (bytes.length > maxWriteBytes) throw new TransportError(`a write of ${bytes.length} bytes exceeds this transport's ${maxWriteBytes}-byte limit`, 'TOO_LARGE')
      const response = await fetch(fileUrl(path), {
        method: 'PUT', signal, body: bytes as Uint8Array<ArrayBuffer>,
        headers: { authorization: authorization(), 'content-type': 'application/octet-stream' },
      })
      const { version } = await jsonResult<{ version: string }>(response, 'PUT files')
      return { version }
    }),
  }
}

/**
 * Roles a worker may hand parts of a ticket to (role dispatch, see dispatch.ts). A role is one file, `<id>.md`: a header with
 * its name, what it is responsible for (`duty`) and whether it may change files (`write`), then its persona, the text its agent
 * is told. The packaged files under `roles/` are the default roster (front-end, back-end, audit); a later step reads a
 * workspace's own files through the same parser. A role that may not change files is an audit role: its agent gets no write
 * tools, starts no subagent, and gives its verdict with `audit_verdict`.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { packagePath } from '../infra/paths.ts'

export interface Role {
  /** The file's name without `.md`: what the worker names the role by. */
  id: string
  name: string
  duty: string
  /** Whether its agent may change files; one that may not audits. */
  write: boolean
  persona: string
}
export const ROLE_ID = /^[a-z][a-z0-9-]{0,31}$/
export const ROLE_LIMIT = { name: 40, duty: 200, persona: 8000 } as const
const LIMIT = ROLE_LIMIT

/**
 * Reads one role file.
 * @throws Naming what is wrong: the id, a missing header line, or a text over its limit.
 */
export function parseRole(id: string, text: string): Role {
  if (!ROLE_ID.test(id)) throw new Error(`Invalid role id "${id}": lowercase letters, digits and hyphens, starting with a letter`)
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text.replaceAll('\r\n', '\n'))
  if (!match) throw new Error(`Role ${id}: the file starts with a header between two --- lines`)
  const header = new Map(match[1]!.split('\n').filter(line => line.trim()).map(line => {
    const at = line.indexOf(':')
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()] as const
  }))
  const name = header.get('name') ?? '', duty = header.get('duty') ?? '', write = header.get('write'), persona = match[2]!.trim()
  if (!name || name.length > LIMIT.name) throw new Error(`Role ${id}: name is required, at most ${LIMIT.name} characters`)
  if (!duty || duty.length > LIMIT.duty) throw new Error(`Role ${id}: duty is required, at most ${LIMIT.duty} characters`)
  if (write !== 'true' && write !== 'false') throw new Error(`Role ${id}: write is true or false`)
  if (!persona || persona.length > LIMIT.persona) throw new Error(`Role ${id}: the persona after the header is required, at most ${LIMIT.persona} characters`)
  return { id, name, duty, write: write === 'true', persona }
}

/** The roles of a directory of `<id>.md` files, by id; a file that does not parse throws. */
export function readRoles(directory: string): Role[] {
  return readdirSync(directory).filter(file => file.endsWith('.md')).sort()
    .map(file => parseRole(file.slice(0, -3), readFileSync(join(directory, file), 'utf8')))
}
/** The packaged default roster. */
export const defaultRoles = (): Role[] => readRoles(packagePath('roles'))

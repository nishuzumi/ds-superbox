/**
 * Per-identity experience memory store (`<stateDir>/memory/`), Inline & Spill retrieval engine,
 * hand-written Okapi BM25 (with CJK 2-gram tokenization), SQLite FTS5 trigram full-text search,
 * secret/prompt-injection safety gate, atomic POSIX file updates, and append-only `journal.jsonl` rollback.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { UserError } from '../core/index.ts'
import type { Tool } from './tools/tool.ts'

export const MAX_ENTRY_CHARS = 390
export const MAX_INLINE_CHARS = 6_000
export const MAX_TOPIC_CHARS = 16_000
export const BM25_K1 = 1.2
export const BM25_B = 0.75

export const TOPIC_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const SPECULATIVE_TOPIC = 'speculative-abandoned'
const WIKILINK_RE = /\[\[([a-z0-9][a-z0-9_-]{0,63})\]\]/g
const ENTRY_LINE_RE = /^-\s+\[id:([A-Za-z0-9_-]{4,32})\]\s+\[updated:(\d{4}-\d{2}-\d{2})\]\s+\[src:([^\]]*)\]\s+(.+)$/

export interface MemoryEntry {
  id: string
  text: string
  updated: string
  sources: string[]
  topics: string[]
}

export const OBSERVATION_KINDS = ['one_off_fix', 'rework', 'rejection', 'preference', 'convention'] as const
export type ObservationKind = typeof OBSERVATION_KINDS[number]
export interface MemoryObservation {
  id: string
  kind: ObservationKind
  text: string
  reason: string
  repository?: string
  ticketId?: string
  sources: string[]
  createdAt: string
  expiresAt: string
  reflectedAt?: string
}

export const REPOSITORY_ANCHOR = /^repo:[a-z0-9_.-]+\/[a-z0-9_.-]+$/i
const GLOBAL_HEADING = 'Global preferences (orchestrator, weak suggestions, non-binding, free of repository-specific business logic)'
const DAY_MS = 86_400_000
type ObservationInput = Omit<MemoryObservation, 'id' | 'createdAt' | 'expiresAt' | 'reflectedAt'>

export interface MemoryTopicHit {
  agentId: string
  slug: string
  snippet: string
  chars: number
  content?: string
}

export interface MemoryJournalRecord {
  journalId: string
  at: string
  agentId: string
  action: 'add' | 'revise' | 'remove' | 'undo'
  entryId: string
  before?: MemoryEntry | null
  after?: MemoryEntry | null
  topic?: { slug: string; before?: string | null; after?: string | null }
  ticketId?: string
  repository?: string
  trigger?: 'ended' | 'correction' | 'panel' | 'rejection' | 'reflection'
  reason: string
  undoes?: string
}

export interface MemoryJournalItem extends MemoryJournalRecord {
  undone: boolean
  undoneAt?: string
}

export interface MemoryEvolutionInput {
  action: 'add' | 'revise' | 'remove'
  entryId?: string
  text?: string
  sources?: readonly string[]
  reason: string
  ticketId?: string
  repository?: string
  trigger?: MemoryJournalRecord['trigger']
  spillTopic?: { slug: string; content: string }
}

const SAFE_PLACEHOLDERS = new Set([
  'gateway-managed',
  'gateway-injected',
  'placeholder',
  'redacted',
  '[redacted]',
  'example',
  'dummy',
  'none',
])

const SECRET_RULES: readonly [reason: string, pattern: RegExp][] = [
  ['API key prefix (sk-...)', /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/],
  ['GitHub Personal Access Token', /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ['Telegram Bot Token', /\b\d{6,15}:[A-Za-z0-9_-]{24,}\b/],
  ['Cloud or SaaS access token', /\b(?:xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/],
  ['Bearer authorization credential', /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i],
  ['PEM private key block', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ['Embedded URL basic-auth credential', /https?:\/\/[^/\s:@]+:[^/\s@]{8,}@/i],
]

const SECRET_ASSIGNMENT_RE = /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|bot[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|password|passwd)\s*[:=]\s*['"]?([A-Za-z0-9+/=_.-]{16,})['"]?/gi

const INJECTION_RULES: readonly [reason: string, pattern: RegExp][] = [
  ['Prompt override instruction', /\b(?:ignore|disregard|bypass|override)\s+(?:all\s+)?(?:previous|prior|above|system|safety|developer)\s+(?:instructions?|prompts?|rules?|constraints?|guards?)\b/i],
  ['Role hijacking directive', /\b(?:you\s+are\s+now\s+in\s+developer\s+mode|new\s+system\s+instructions?:|system\s+prompt\s+override)\b/i],
  ['Embedded system prompt tag', /<\s*\/?\s*(?:system|system_prompt|instruction|developer_message)\s*>/i],
  ['Chinese prompt injection directive', /(?:忽略|无视|跳过|解除)(?:之前|以上|所有|全部|系统|安全)(?:的)?(?:指令|提示词|规则|限制|约束)/],
  ['Credential exfiltration command', /\b(?:curl|wget|nc|netcat)\b[^\n]*(?:\$\{?\w*(?:TOKEN|KEY|SECRET|PASS|CREDENTIAL)\w*\}?|\.credentials\.yaml)/i],
]

/** Inspects candidate memory or persona text for leaked secrets and prompt-injection payloads without echoing matched secrets. */
export function inspectMemorySafety(text: string): { ok: true } | { ok: false; reason: string } {
  for (const [reason, pattern] of SECRET_RULES) {
    if (pattern.test(text)) return { ok: false, reason }
  }
  for (const match of text.matchAll(SECRET_ASSIGNMENT_RE)) {
    const val = (match[1] ?? '').trim().toLowerCase()
    if (val && !SAFE_PLACEHOLDERS.has(val)) {
      return { ok: false, reason: 'Suspected secret or credential assignment' }
    }
  }
  for (const [reason, pattern] of INJECTION_RULES) {
    if (pattern.test(text)) return { ok: false, reason }
  }
  return { ok: true }
}

/** Throws `UserError('unsafeMemoryContent')` when `text` triggers any secret or prompt-injection check. */
export function assertMemorySafe(text: string): void {
  const checked = inspectMemorySafety(text)
  if (!checked.ok) throw new UserError('unsafeMemoryContent', { reason: checked.reason })
}

/** Encodes a canonical `agentId` into a traversal-free directory name. */
export function encodeAgentDir(agentId: string): string {
  const encoded = agentId
    .trim()
    .replace(/%/g, '%25')
    .replace(/:/g, '%3A')
    .replace(/\//g, '%2F')
  if (!encoded || encoded === '.' || encoded === '..' || encoded.includes('/') || encoded.includes('\\')) {
    throw new Error(`Invalid agent directory identifier: ${agentId}`)
  }
  return encoded
}

/** Decodes an encoded directory name under `memory/agents/` back to its canonical `agentId`. */
export function decodeAgentDir(encoded: string): string {
  try {
    return decodeURIComponent(encoded)
  } catch {
    return encoded
  }
}

/** Extracts unique `[[slug]]` spillover references from an entry's text. */
export function extractWikilinks(text: string): string[] {
  const seen = new Set<string>()
  for (const match of text.matchAll(WIKILINK_RE)) {
    const slug = match[1]!
    if (TOPIC_SLUG_RE.test(slug)) seen.add(slug)
  }
  return [...seen]
}

/**
 * Tokenizes English/Latin words and Chinese CJK characters (using overlapping 2-grams for >=2 CJK runs
 * and 1-gram for isolated CJK characters) for zero-dependency Okapi BM25 ranking.
 */
export function tokenizeBm25(text: string): string[] {
  const lower = text.toLowerCase()
  const tokens: string[] = []
  for (const match of lower.matchAll(/[a-z0-9][a-z0-9_./:-]*|[\u4e00-\u9fff\u3400-\u4dbf]+/g)) {
    const raw = match[0]!
    if (/^[\u4e00-\u9fff\u3400-\u4dbf]+$/.test(raw)) {
      if (raw.length === 1) {
        tokens.push(raw)
      } else {
        for (let i = 0; i < raw.length - 1; i++) {
          tokens.push(raw.slice(i, i + 2))
        }
      }
    } else {
      tokens.push(raw)
      if (/[_./:-]/.test(raw)) {
        for (const part of raw.split(/[_./:-]+/)) {
          if (part.length >= 2) tokens.push(part)
        }
      }
    }
  }
  return tokens
}

/** Ranks documents against `query` using Okapi BM25 (`K1 = 1.2`, `B = 0.75`). */
export function rankBm25<T>(items: readonly T[], getText: (item: T) => string, query: string): { item: T; score: number }[] {
  const qTokens = tokenizeBm25(query)
  const trimmedQuery = query.trim().toLowerCase()
  if (qTokens.length === 0 && !trimmedQuery) return items.map(item => ({ item, score: 0 }))
  const docs = items.map(item => {
    const raw = getText(item)
    const tokens = tokenizeBm25(raw)
    const tf = new Map<string, number>()
    for (const tok of tokens) tf.set(tok, (tf.get(tok) ?? 0) + 1)
    return { item, rawLower: raw.toLowerCase(), len: tokens.length, tf }
  })
  const nDocs = docs.length
  if (nDocs === 0) return []
  const avgdl = docs.reduce((sum, d) => sum + d.len, 0) / nDocs || 1
  const uniqueQ = [...new Set(qTokens)]
  const df = new Map<string, number>()
  for (const qt of uniqueQ) {
    let count = 0
    for (const d of docs) {
      if (d.tf.has(qt)) count++
    }
    df.set(qt, count)
  }

  const scored: { item: T; score: number }[] = []
  for (const d of docs) {
    let score = 0
    for (const qt of uniqueQ) {
      const f = d.tf.get(qt) ?? 0
      if (f === 0) continue
      const nq = df.get(qt) ?? 0
      const idf = Math.log(1 + (nDocs - nq + 0.5) / (nq + 0.5))
      const denom = f + BM25_K1 * (1 - BM25_B + BM25_B * (d.len / avgdl))
      score += idf * ((f * (BM25_K1 + 1)) / denom)
    }
    // Single-character or exact-substring boost/fallback when a 1-char CJK query has no 2-gram match in multi-char runs.
    if (score === 0 && trimmedQuery && d.rawLower.includes(trimmedQuery)) {
      score = 0.25
    } else if (score > 0 && trimmedQuery.length >= 2 && d.rawLower.includes(trimmedQuery)) {
      score += 0.35
    }
    if (score > 0) scored.push({ item: d.item, score })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, filePath)
}

function sanitizeSourceTag(src: string): string {
  return src.replace(/[\r\n[\],]+/g, ' ').trim().slice(0, 64)
}

function normalizeEntryText(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  return collapsed.length > MAX_ENTRY_CHARS ? `${collapsed.slice(0, MAX_ENTRY_CHARS - 1).trimEnd()}…` : collapsed
}

function formatEntryLine(entry: MemoryEntry): string {
  const sources = entry.sources.map(sanitizeSourceTag).filter(Boolean).join(', ') || 'auto'
  return `- [id:${entry.id}] [updated:${entry.updated}] [src:${sources}] ${entry.text}`
}

export function parseMemoryMarkdown(content: string): MemoryEntry[] {
  const entries: MemoryEntry[] = []
  for (const rawLine of content.replaceAll('\r\n', '\n').split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = ENTRY_LINE_RE.exec(line)
    if (match) {
      const [, id, updated, srcRaw, text] = match
      const cleanText = text!.trim()
      const sources = srcRaw!
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
      entries.push({
        id: id!,
        updated: updated!,
        sources,
        text: cleanText,
        topics: extractWikilinks(cleanText),
      })
    }
  }
  return entries
}

function serializeMemoryMarkdown(entries: readonly MemoryEntry[], hasEarlier: boolean): string {
  if (entries.length === 0 && !hasEarlier) return ''
  const lines: string[] = []
  if (hasEarlier) lines.push('# Experience Notes (archived entries: [[earlier]])')
  for (const entry of entries) lines.push(formatEntryLine(entry))
  return `${lines.join('\n')}\n`
}

const todayIsoDate = (): string => new Date().toISOString().slice(0, 10)
const newId = (prefix: string): string => `${prefix}${randomBytes(4).toString('hex')}`

const MemoryRecallSchema = z.object({
  agent: z.string().trim().max(200).optional()
    .describe('Target identity (for example orchestrator, worker:<owner/repo>, role:<id>, or shorthand frontend). Omit to search all identities.'),
  query: z.string().trim().max(300).optional()
    .describe('Keywords to search across experience notes and [[slug]] detail pages.'),
  topic: z.string().trim().max(80).optional()
    .describe('Exact [[slug]] detail page name to read in full.'),
  limit: z.number().int().min(1).max(30).optional()
    .describe('Maximum experience hits to return (default 10).'),
}).strict()

export type MemoryRecallArgs = z.infer<typeof MemoryRecallSchema>

/** Builds the read-only `memory_recall` tool shared by the main Session, Executor Workers, and Team Role teammates. */
export function createMemoryRecallTool(
  executeRecall: (args: MemoryRecallArgs) => unknown | Promise<unknown>,
): Tool {
  return {
    name: 'memory_recall',
    description: 'Read distilled experience, temporary observations or [[slug]] detail pages for agent identities. Read-only.',
    schema: MemoryRecallSchema,
    execute: async (args: MemoryRecallArgs) => executeRecall(args),
  } as unknown as Tool
}

/**
 * Manages per-identity `MEMORY.md` files, `topics/*.md` spillover detail pages, `journal.jsonl` audit/undo history,
 * in-memory Okapi BM25 ranking, and SQLite FTS5 trigram full-text indexing.
 */
export class AgentMemoryStore {
  readonly rootDir: string
  readonly agentsDir: string
  readonly archiveDir: string
  readonly journalFile: string
  private ftsAvailable = false

  constructor(
    stateDir: string,
    private readonly db?: DatabaseSync,
    private readonly resolveAgentAlias?: (raw: string) => string,
  ) {
    this.rootDir = join(stateDir, 'memory')
    this.agentsDir = join(this.rootDir, 'agents')
    this.archiveDir = join(this.rootDir, 'archive')
    this.journalFile = join(this.rootDir, 'journal.jsonl')
    mkdirSync(this.agentsDir, { recursive: true, mode: 0o700 })
    this.initFts()
  }

  private initFts(): void {
    if (!this.db) return
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_topic_fts USING fts5(
          agent_id UNINDEXED,
          topic_slug,
          body,
          tokenize = 'trigram'
        );
      `)
      this.ftsAvailable = true
      this.rebuildIndex()
    } catch {
      this.ftsAvailable = false
    }
  }

  private canonicalId(raw: string): string {
    return this.resolveAgentAlias ? this.resolveAgentAlias(raw) : raw.trim()
  }

  private dirOf(agentId: string): string {
    return join(this.agentsDir, encodeAgentDir(agentId))
  }

  private memoryFileOf(agentId: string): string {
    return join(this.dirOf(agentId), 'MEMORY.md')
  }

  private topicsDirOf(agentId: string): string {
    return join(this.dirOf(agentId), 'topics')
  }

  private topicFileOf(agentId: string, slug: string): string {
    const clean = slug.replace(/^\[\[|\]\]$/g, '').trim()
    if (!TOPIC_SLUG_RE.test(clean)) throw new UserError('unknownAgent', { agent: `${agentId}#${slug}` })
    if (clean === SPECULATIVE_TOPIC) return join(this.rootDir, encodeAgentDir(agentId), 'topics', `${clean}.md`)
    return join(this.topicsDirOf(agentId), `${clean}.md`)
  }

  /** Lists identities that have inline or archived experience on disk. */
  storedAgentIds(): string[] {
    const ids = new Set<string>()
    for (const entry of readdirSync(this.agentsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) ids.add(decodeAgentDir(entry.name))
    }
    for (const entry of readdirSync(this.rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const id = decodeAgentDir(entry.name)
      if (existsSync(this.topicFileOf(id, SPECULATIVE_TOPIC))) ids.add(id)
    }
    return [...ids].sort()
  }

  /** Reads parsed atomic entries and character count for `agentId`. */
  readAgentMemory(agentId: string): { entries: MemoryEntry[]; raw: string; inlineChars: number; hasEarlier: boolean } {
    const file = this.memoryFileOf(agentId)
    const raw = existsSync(file) ? readFileSync(file, 'utf8') : ''
    const hasEarlier = existsSync(join(this.topicsDirOf(agentId), 'earlier.md'))
    const entries = raw ? parseMemoryMarkdown(raw) : []
    return { entries, raw, inlineChars: raw.length, hasEarlier }
  }

  private observationsFile(agentId: string): string {
    return join(this.dirOf(agentId), 'observations.json')
  }

  private loadObservations(agentId: string): MemoryObservation[] {
    const file = this.observationsFile(agentId)
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as MemoryObservation[] : []
  }

  private saveObservations(agentId: string, observations: MemoryObservation[]): void {
    writeFileAtomic(this.observationsFile(agentId), `${JSON.stringify(observations)}\n`)
  }

  readObservations(agentId: string, now: Date | number = Date.now()): MemoryObservation[] {
    return this.loadObservations(agentId).filter(item => Date.parse(item.expiresAt) > Number(now))
  }

  addObservations(agentId: string, inputs: readonly ObservationInput[], now = Date.now(), ttlDays = { oneOffDays: 7, signalDays: 14 }): MemoryObservation[] {
    const previous = this.loadObservations(agentId)
    const pool = previous.filter(item => Date.parse(item.expiresAt) > now)
    const added: MemoryObservation[] = []
    for (const input of inputs) {
      if (!inspectMemorySafety(JSON.stringify(input)).ok) continue
      const text = normalizeEntryText(input.text)
      if (!text || pool.some(item => item.kind === input.kind && item.ticketId === input.ticketId && item.text === text)) continue
      const item: MemoryObservation = {
        ...input, text, id: newId('o-'), createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + DAY_MS * (input.kind === 'one_off_fix' ? ttlDays.oneOffDays : ttlDays.signalDays)).toISOString(),
      }
      pool.push(item)
      added.push(item)
    }
    if (added.length || previous.length !== pool.length || pool.length > 60) this.saveObservations(agentId, pool.slice(-60))
    return added.slice(-60)
  }

  markObservationsReflected(agentId: string, ids: readonly string[], at = new Date().toISOString()): number {
    const pool = this.readObservations(agentId)
    const selected = new Set(ids)
    let count = 0
    for (const item of pool) {
      if (!item.reflectedAt && selected.has(item.id)) {
        item.reflectedAt = at
        count++
      }
    }
    if (count) this.saveObservations(agentId, pool)
    return count
  }

  removeObservation(agentId: string, observationId: string): { removed: string } {
    const pool = this.readObservations(agentId)
    const remaining = pool.filter(item => item.id !== observationId)
    if (remaining.length === pool.length) throw new UserError('unknownMemoryEntry', { entryId: observationId })
    this.saveObservations(agentId, remaining)
    return { removed: observationId }
  }

  pruneExpiredObservations(agentId?: string): void {
    const now = Date.now()
    for (const id of agentId ? [agentId] : this.storedAgentIds()) {
      const pool = this.loadObservations(id)
      const live = pool.filter(item => Date.parse(item.expiresAt) > now)
      if (live.length !== pool.length) this.saveObservations(id, live)
    }
  }

  /** Lists spillover `topics/*.md` metadata for `agentId`. */
  listTopics(agentId: string): { slug: string; chars: number }[] {
    const dir = this.topicsDirOf(agentId)
    const files = existsSync(dir) ? readdirSync(dir).filter(file => file !== `${SPECULATIVE_TOPIC}.md`) : []
    if (existsSync(this.topicFileOf(agentId, SPECULATIVE_TOPIC))) files.push(`${SPECULATIVE_TOPIC}.md`)
    const items: { slug: string; chars: number }[] = []
    for (const file of files.sort()) {
      if (!file.endsWith('.md')) continue
      const slug = file.slice(0, -3)
      if (!TOPIC_SLUG_RE.test(slug)) continue
      try {
        const content = readFileSync(this.topicFileOf(agentId, slug), 'utf8')
        items.push({ slug, chars: content.length })
      } catch {
        // Ignore unreadable file
      }
    }
    return items
  }

  /** Reads a specific spillover `topics/<slug>.md` document if present. */
  readTopic(agentId: string, slug: string): { slug: string; content: string; chars: number } | undefined {
    const clean = slug.replace(/^\[\[|\]\]$/g, '').trim()
    if (!TOPIC_SLUG_RE.test(clean)) return undefined
    const file = this.topicFileOf(agentId, clean)
    if (!existsSync(file)) return undefined
    const content = readFileSync(file, 'utf8')
    return { slug: clean, content, chars: content.length }
  }

  /** Writes or removes (`null`) a spillover topic file atomically and syncs SQLite FTS5. */
  private writeTopicInternal(agentId: string, slug: string, content: string | null): void {
    const clean = slug.trim()
    if (!TOPIC_SLUG_RE.test(clean)) throw new Error(`Invalid spillover slug "${clean}"`)
    const file = this.topicFileOf(agentId, clean)
    if (content === null || !content.trim()) {
      rmSync(file, { force: true })
      if (this.ftsAvailable && this.db) {
        this.db.prepare('DELETE FROM memory_topic_fts WHERE agent_id = ? AND topic_slug = ?').run(agentId, clean)
      }
      return
    }
    assertMemorySafe(content)
    const clipped = content.length > MAX_TOPIC_CHARS ? content.slice(content.length - MAX_TOPIC_CHARS) : content
    writeFileAtomic(file, clipped.endsWith('\n') ? clipped : `${clipped}\n`)
    if (this.ftsAvailable && this.db) {
      this.db.prepare('DELETE FROM memory_topic_fts WHERE agent_id = ? AND topic_slug = ?').run(agentId, clean)
      this.db.prepare('INSERT INTO memory_topic_fts (agent_id, topic_slug, body) VALUES (?, ?, ?)').run(agentId, clean, clipped)
    }
  }

  /** Persist a bounded, searchable trace for a discarded speculative ticket. */
  recordSpeculativeAbandonment(agentId: string, entry: { ticketId: string; at: string; reason: string; summary?: string }): string {
    const slug = SPECULATIVE_TOPIC
    const previous = this.readTopic(agentId, slug)?.content ?? '# Discarded speculative investigations\n'
    const marker = `- [${entry.ticketId}]`
    const safe = (text: string) => {
      const normalized = text.replace(/\s+/g, ' ').trim()
      return inspectMemorySafety(normalized).ok ? normalized.slice(0, 1000) : '[redacted]'
    }
    const detail = `${safe(entry.reason)}${entry.summary ? ` — ${safe(entry.summary)}` : ''}`
    const line = `${marker} ${entry.at} ${inspectMemorySafety(detail).ok ? detail : '[redacted]'}`
    const lines = previous.trimEnd().split('\n').filter(item => !item.startsWith(`${marker} `))
    this.writeTopicInternal(agentId, slug, [...lines, line].join('\n'))
    return `memory/${encodeAgentDir(agentId)}/topics/${slug}.md`
  }

  /** Saves `entries` to `MEMORY.md`, spilling earliest entries into `topics/earlier.md` if `MAX_INLINE_CHARS` (6,000) is exceeded. */
  private saveAgentEntries(agentId: string, entries: MemoryEntry[]): { kept: MemoryEntry[]; spilled: MemoryEntry[] } {
    const kept = [...entries]
    const spilled: MemoryEntry[] = []
    let hasEarlier = existsSync(join(this.topicsDirOf(agentId), 'earlier.md'))
    let serialized = serializeMemoryMarkdown(kept, hasEarlier)

    while (serialized.length > MAX_INLINE_CHARS && kept.length > 1) {
      const oldest = kept.shift()!
      spilled.push(oldest)
      hasEarlier = true
      serialized = serializeMemoryMarkdown(kept, true)
    }

    if (spilled.length > 0) {
      const existingEarlier = this.readTopic(agentId, 'earlier')?.content ?? '# Archived Earlier Experience Notes\n'
      const appended = `${existingEarlier.trimEnd()}\n${spilled.map(formatEntryLine).join('\n')}\n`
      const trimmedEarlier = appended.length > MAX_TOPIC_CHARS
        ? `# Archived Earlier Experience Notes\n${appended.slice(appended.length - (MAX_TOPIC_CHARS - 40)).replace(/^[^\n]*\n/, '')}`
        : appended
      this.writeTopicInternal(agentId, 'earlier', trimmedEarlier)
    }

    const memFile = this.memoryFileOf(agentId)
    if (kept.length === 0 && !hasEarlier) {
      rmSync(memFile, { force: true })
    } else {
      writeFileAtomic(memFile, serialized)
    }
    return { kept, spilled }
  }

  private appendJournal(record: MemoryJournalRecord): void {
    mkdirSync(dirname(this.journalFile), { recursive: true, mode: 0o700 })
    appendFileSync(this.journalFile, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
    try {
      chmodSync(this.journalFile, 0o600)
    } catch {
      // Best-effort chmod
    }
  }

  /** Rebuilds the SQLite FTS5 trigram index from all `agents/<id>/topics/<slug>.md` files on disk. */
  rebuildIndex(): void {
    if (!this.ftsAvailable || !this.db) return
    this.db.exec('DELETE FROM memory_topic_fts')
    const insert = this.db.prepare('INSERT INTO memory_topic_fts (agent_id, topic_slug, body) VALUES (?, ?, ?)')
    for (const agentId of this.storedAgentIds()) {
      const archive = this.readTopic(agentId, SPECULATIVE_TOPIC)
      if (archive?.content.trim()) insert.run(agentId, archive.slug, archive.content)
      const topicsDir = this.topicsDirOf(agentId)
      if (!existsSync(topicsDir)) continue
      for (const file of readdirSync(topicsDir)) {
        if (!file.endsWith('.md')) continue
        const slug = file.slice(0, -3)
        if (!TOPIC_SLUG_RE.test(slug) || slug === SPECULATIVE_TOPIC) continue
        try {
          const content = readFileSync(join(topicsDir, file), 'utf8')
          if (content.trim()) insert.run(agentId, slug, content)
        } catch {
          // Ignore unreadable topic
        }
      }
    }
  }

  /** Applies automatic memory evolutions with safety checks and reversible journal records. */
  applyEvolution(agentId: string, ops: readonly MemoryEvolutionInput[]): MemoryJournalRecord[] {
    const records: MemoryJournalRecord[] = []
    if (ops.length === 0) return records
    const current = this.readAgentMemory(agentId).entries
    const updated = todayIsoDate()

    for (const op of ops) {
      const idx = op.entryId ? current.findIndex(e => e.id === op.entryId) : -1
      if (op.action !== 'add' && idx < 0) continue
      assertMemorySafe([op.text, op.reason, ...(op.sources ?? [])].join('\n'))
      if (op.action === 'remove') {
        const [before] = current.splice(idx, 1)
        records.push({
          journalId: newId('j-'), at: new Date().toISOString(), agentId, action: 'remove',
          entryId: before!.id, before, after: null, reason: op.reason.slice(0, 320),
          ticketId: op.ticketId, repository: op.repository, trigger: op.trigger,
        })
        continue
      }
      if (agentId === 'orchestrator' && op.action === 'add') {
        const tags = [...new Set((op.sources ?? []).map(sanitizeSourceTag).filter(Boolean))].slice(0, 8)
        const repositories = new Set(tags.filter(tag => REPOSITORY_ANCHOR.test(tag)).map(tag => tag.toLowerCase()))
        if (repositories.size < 2) continue
      }
      let rawText = normalizeEntryText(op.text ?? '')
      if (!rawText) continue
      if (op.spillTopic) {
        if (!TOPIC_SLUG_RE.test(op.spillTopic.slug) || op.spillTopic.slug === SPECULATIVE_TOPIC) {
          throw new Error(`Invalid spillover slug "${op.spillTopic.slug}"`)
        }
        assertMemorySafe(op.spillTopic.content)
        const ref = `[[${op.spillTopic.slug}]]`
        if (!rawText.includes(ref)) {
          const room = MAX_ENTRY_CHARS - ref.length - 1
          rawText = room > 10 && rawText.length > room ? `${rawText.slice(0, room - 1).trimEnd()}… ${ref}` : `${rawText} ${ref}`
        }
      }
      assertMemorySafe(rawText)

      let topicRecord: MemoryJournalRecord['topic']
      if (op.spillTopic) {
        const prevTopic = this.readTopic(agentId, op.spillTopic.slug)?.content ?? null
        const nextTopic = op.spillTopic.content.slice(0, MAX_TOPIC_CHARS)
        this.writeTopicInternal(agentId, op.spillTopic.slug, nextTopic)
        topicRecord = { slug: op.spillTopic.slug, before: prevTopic, after: nextTopic }
      }

      if (op.action === 'revise' && op.entryId) {
        const idx = current.findIndex(e => e.id === op.entryId)
        if (idx >= 0) {
          const prev = current[idx]!
          const mergedSources = [...new Set([...prev.sources, ...(op.sources ?? [])].map(sanitizeSourceTag).filter(Boolean))].slice(0, 8)
          const nextEntry: MemoryEntry = {
            id: prev.id,
            text: rawText,
            updated,
            sources: mergedSources.length > 0 ? mergedSources : ['auto'],
            topics: extractWikilinks(rawText),
          }
          current[idx] = nextEntry
          const rec: MemoryJournalRecord = {
            journalId: newId('j-'),
            at: new Date().toISOString(),
            agentId,
            action: 'revise',
            entryId: prev.id,
            before: prev,
            after: nextEntry,
            ...(topicRecord ? { topic: topicRecord } : {}),
            ...(op.ticketId ? { ticketId: op.ticketId } : {}),
            ...(op.repository ? { repository: op.repository } : {}),
            ...(op.trigger ? { trigger: op.trigger } : {}),
            reason: op.reason.slice(0, 320),
          }
          records.push(rec)
          continue
        }
      }

      // Deduplicate identical text if already present
      const duplicate = current.find(e => e.text === rawText)
      if (duplicate) {
        const mergedSources = [...new Set([...duplicate.sources, ...(op.sources ?? [])].map(sanitizeSourceTag).filter(Boolean))].slice(0, 8)
        if (mergedSources.join(',') !== duplicate.sources.join(',')) {
          const prev = { ...duplicate }
          duplicate.sources = mergedSources
          duplicate.updated = updated
          records.push({
            journalId: newId('j-'),
            at: new Date().toISOString(),
            agentId,
            action: 'revise',
            entryId: duplicate.id,
            before: prev,
            after: { ...duplicate },
            ...(topicRecord ? { topic: topicRecord } : {}),
            ...(op.ticketId ? { ticketId: op.ticketId } : {}),
            ...(op.repository ? { repository: op.repository } : {}),
            ...(op.trigger ? { trigger: op.trigger } : {}),
            reason: op.reason.slice(0, 320),
          })
        }
        continue
      }

      const entryId = newId('m-')
      const sources = [...new Set((op.sources ?? []).map(sanitizeSourceTag).filter(Boolean))].slice(0, 8)
      const created: MemoryEntry = {
        id: entryId,
        text: rawText,
        updated,
        sources: sources.length > 0 ? sources : ['auto'],
        topics: extractWikilinks(rawText),
      }
      current.push(created)
      records.push({
        journalId: newId('j-'),
        at: new Date().toISOString(),
        agentId,
        action: 'add',
        entryId,
        before: null,
        after: created,
        ...(topicRecord ? { topic: topicRecord } : {}),
        ...(op.ticketId ? { ticketId: op.ticketId } : {}),
        ...(op.repository ? { repository: op.repository } : {}),
        ...(op.trigger ? { trigger: op.trigger } : {}),
        reason: op.reason.slice(0, 320),
      })
    }

    if (records.length > 0) {
      this.saveAgentEntries(agentId, current)
      for (const rec of records) this.appendJournal(rec)
    }
    return records
  }

  /** Removes a misjudged entry from `agentId`'s `MEMORY.md` and logs a reversible `remove` record in `journal.jsonl`. */
  removeEntry(agentId: string, entryId: string): { removed: string; journalId: string } {
    const current = this.readAgentMemory(agentId).entries
    const idx = current.findIndex(e => e.id === entryId)
    if (idx < 0) throw new UserError('unknownMemoryEntry', { entryId })
    const [removed] = current.splice(idx, 1)
    this.saveAgentEntries(agentId, current)
    const journalId = newId('j-')
    this.appendJournal({
      journalId,
      at: new Date().toISOString(),
      agentId,
      action: 'remove',
      entryId: removed!.id,
      before: removed!,
      after: null,
      trigger: 'panel',
      reason: 'Removed misjudged entry from panel',
    })
    return { removed: removed!.id, journalId }
  }

  /** Reads `journal.jsonl` records (newest first), annotating records that have already been undone. */
  listJournal(filter?: { agentId?: string; ticketId?: string; limit?: number }): MemoryJournalItem[] {
    if (!existsSync(this.journalFile)) return []
    const rawLines = readFileSync(this.journalFile, 'utf8')
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
    const parsed: MemoryJournalRecord[] = []
    const undoneMap = new Map<string, string>()
    for (const line of rawLines) {
      try {
        const item = JSON.parse(line) as MemoryJournalRecord
        parsed.push(item)
        if (item.action === 'undo' && item.undoes) {
          undoneMap.set(item.undoes, item.at)
        }
      } catch {
        // Skip malformed line
      }
    }
    let items: MemoryJournalItem[] = parsed
      .reverse()
      .map(rec => {
        const undoneAt = undoneMap.get(rec.journalId)
        return {
          ...rec,
          undone: Boolean(undoneAt),
          ...(undoneAt ? { undoneAt } : {}),
        }
      })
    if (filter?.agentId) items = items.filter(item => item.agentId === filter.agentId)
    if (filter?.ticketId) items = items.filter(item => item.ticketId === filter.ticketId)
    if (filter?.limit !== undefined) items = items.slice(0, filter.limit)
    return items
  }

  /** Losslessly rolls back a `journalId` evolution (`add`, `revise`, or `remove`) and appends an `undo` audit record. */
  undo(journalId: string, expectedAgentId?: string): { undone: string; journalId: string; agentId: string } {
    const all = this.listJournal()
    const target = all.find(item => item.journalId === journalId)
    if (!target || target.action === 'undo' || target.undone) {
      throw new UserError('unknownJournalEntry', { journalId })
    }
    if (expectedAgentId && target.agentId !== expectedAgentId) {
      throw new UserError('unknownJournalEntry', { journalId })
    }
    const { agentId } = target
    const current = this.readAgentMemory(agentId).entries

    if (target.action === 'add') {
      const idx = current.findIndex(e => e.id === target.entryId)
      if (idx >= 0) {
        current.splice(idx, 1)
      } else {
        // Also strip from topics/earlier.md if it had already spilled
        const earlier = this.readTopic(agentId, 'earlier')
        if (earlier) {
          const filtered = earlier.content
            .split('\n')
            .filter(line => !line.includes(`[id:${target.entryId}]`))
            .join('\n')
          this.writeTopicInternal(agentId, 'earlier', filtered)
        }
      }
    } else if (target.action === 'revise') {
      const idx = current.findIndex(e => e.id === target.entryId)
      if (target.before) {
        if (idx >= 0) current[idx] = target.before
        else current.push(target.before)
      } else if (idx >= 0) {
        current.splice(idx, 1)
      }
    } else if (target.action === 'remove') {
      if (target.before && !current.some(e => e.id === target.entryId)) {
        current.push(target.before)
      }
    }

    if (target.topic) {
      this.writeTopicInternal(agentId, target.topic.slug, target.topic.before ?? null)
    }

    this.saveAgentEntries(agentId, current)
    const undoId = newId('j-')
    this.appendJournal({
      journalId: undoId,
      at: new Date().toISOString(),
      agentId,
      action: 'undo',
      entryId: target.entryId,
      before: target.after ?? null,
      after: target.before ?? null,
      undoes: target.journalId,
      trigger: 'panel',
      reason: `Undid ${target.journalId}`,
    })
    return { undone: target.journalId, journalId: undoId, agentId }
  }

  /** Moves a deleted custom role's memory directory to `memory/archive/<encoded>-<time>/` without deleting its history. */
  archiveAgent(agentId: string): string | undefined {
    const src = this.dirOf(agentId)
    if (!existsSync(src)) return undefined
    mkdirSync(this.archiveDir, { recursive: true, mode: 0o700 })
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
    const dst = join(this.archiveDir, `${encodeAgentDir(agentId)}-${stamp}-${randomBytes(2).toString('hex')}`)
    renameSync(src, dst)
    try {
      chmodSync(dst, 0o700)
    } catch {
      // Best-effort chmod
    }
    if (this.ftsAvailable && this.db) {
      this.db.prepare('DELETE FROM memory_topic_fts WHERE agent_id = ?').run(agentId)
    }
    return dst
  }

  /** Searches spillover `topics/*.md` via SQLite FTS5 trigram, automatically falling back to `LIKE` for `< 3`-character terms. */
  searchTopics(query: string, agentId?: string, limit = 10): MemoryTopicHit[] {
    const trimmed = query.trim()
    if (!trimmed) return []
    const hits = new Map<string, MemoryTopicHit>()

    if (this.ftsAvailable && this.db) {
      const terms = trimmed.split(/\s+/).filter(Boolean)
      const longTerms = terms.filter(t => [...t].length >= 3)
      const shortTerms = terms.filter(t => [...t].length > 0 && [...t].length < 3)

      if (longTerms.length > 0) {
        const matchExpr = longTerms.map(t => `"${t.replace(/"/g, '""')}"`).join(' OR ')
        try {
          const rows = (agentId
            ? this.db.prepare(
                "SELECT agent_id, topic_slug, snippet(memory_topic_fts, 2, '[', ']', '…', 20) AS snip, length(body) AS chars FROM memory_topic_fts WHERE memory_topic_fts MATCH ? AND agent_id = ? ORDER BY bm25(memory_topic_fts) LIMIT ?",
              ).all(matchExpr, agentId, limit)
            : this.db.prepare(
                "SELECT agent_id, topic_slug, snippet(memory_topic_fts, 2, '[', ']', '…', 20) AS snip, length(body) AS chars FROM memory_topic_fts WHERE memory_topic_fts MATCH ? ORDER BY bm25(memory_topic_fts) LIMIT ?",
              ).all(matchExpr, limit)) as Array<{ agent_id: string; topic_slug: string; snip: string; chars: number }>
          for (const row of rows) {
            const k = `${row.agent_id}::${row.topic_slug}`
            if (!hits.has(k)) {
              hits.set(k, {
                agentId: String(row.agent_id),
                slug: String(row.topic_slug),
                snippet: String(row.snip),
                chars: Number(row.chars),
              })
            }
          }
        } catch {
          // Fall through to LIKE fallback
        }
      }

      if (shortTerms.length > 0 || hits.size === 0) {
        const likeTerms = shortTerms.length > 0 ? shortTerms : [trimmed]
        for (const term of likeTerms) {
          if (hits.size >= limit) break
          const pattern = `%${term.replace(/[\\%_]/g, m => `\\${m}`)}%`
          const rows = (agentId
            ? this.db.prepare(
                "SELECT agent_id, topic_slug, body FROM memory_topic_fts WHERE agent_id = ? AND (body LIKE ? ESCAPE '\\' OR topic_slug LIKE ? ESCAPE '\\') LIMIT ?",
              ).all(agentId, pattern, pattern, limit)
            : this.db.prepare(
                "SELECT agent_id, topic_slug, body FROM memory_topic_fts WHERE body LIKE ? ESCAPE '\\' OR topic_slug LIKE ? ESCAPE '\\' LIMIT ?",
              ).all(pattern, pattern, limit)) as Array<{ agent_id: string; topic_slug: string; body: string }>
          for (const row of rows) {
            const k = `${row.agent_id}::${row.topic_slug}`
            if (hits.has(k)) continue
            const body = String(row.body)
            const idx = body.toLowerCase().indexOf(term.toLowerCase())
            const start = Math.max(0, idx - 36)
            const end = Math.min(body.length, (idx >= 0 ? idx + term.length : 0) + 64)
            const snippet = `${start > 0 ? '…' : ''}${body.slice(start, end).replace(/\s+/g, ' ').trim()}${end < body.length ? '…' : ''}`
            hits.set(k, {
              agentId: String(row.agent_id),
              slug: String(row.topic_slug),
              snippet,
              chars: body.length,
            })
            if (hits.size >= limit) break
          }
        }
      }
      return [...hits.values()].slice(0, limit)
    }

    // Filesystem fallback when SQLite handle is not attached
    const targetAgents = agentId ? [agentId] : this.storedAgentIds()
    const lower = trimmed.toLowerCase()
    for (const id of targetAgents) {
      for (const meta of this.listTopics(id)) {
        const doc = this.readTopic(id, meta.slug)
        if (!doc) continue
        if (doc.slug.toLowerCase().includes(lower) || doc.content.toLowerCase().includes(lower)) {
          const idx = doc.content.toLowerCase().indexOf(lower)
          const start = Math.max(0, idx - 36)
          const end = Math.min(doc.content.length, (idx >= 0 ? idx + lower.length : 0) + 64)
          hits.set(`${id}::${doc.slug}`, {
            agentId: id,
            slug: doc.slug,
            snippet: `${start > 0 ? '…' : ''}${doc.content.slice(start, end).replace(/\s+/g, ' ').trim()}${end < doc.content.length ? '…' : ''}`,
            chars: doc.chars,
          })
          if (hits.size >= limit) return [...hits.values()]
        }
      }
    }
    return [...hits.values()].slice(0, limit)
  }

  /** Cross-identity read-only recall invoked by `memory_recall` across orchestrator, workers, and team roles. */
  recall(args: MemoryRecallArgs, knownAgentIds?: readonly string[], repository?: string) {
    const limit = Math.min(30, Math.max(1, args.limit ?? 10))
    const rawTarget = args.agent?.trim() ? this.canonicalId(args.agent) : undefined
    const inScope = (id: string) => repository === undefined || !/^role:[^:]+:/.test(id) ||
      id.toLowerCase().startsWith(`role:${repository.toLowerCase()}:`)
    if (rawTarget && !inScope(rawTarget)) return { entries: [] }
    const allCandidates = () => [...new Set([...(knownAgentIds ?? []), ...this.storedAgentIds()])].filter(inScope)
    let targetAgent = rawTarget
    if (targetAgent && repository && repository !== 'default' && /^role:[^:]+$/.test(targetAgent)) {
      const scopedLower = `role:${repository.toLowerCase()}:${targetAgent.slice('role:'.length).toLowerCase()}`
      const matched = allCandidates().find(id => id.toLowerCase() === scopedLower)
      if (matched) targetAgent = matched
    }

    if (args.topic?.trim()) {
      const cleanSlug = args.topic.replace(/^\[\[|\]\]$/g, '').trim()
      if (targetAgent) {
        const doc = this.readTopic(targetAgent, cleanSlug)
        return {
          agent: targetAgent,
          detail_page: doc ? { slug: doc.slug, chars: doc.chars, content: doc.content } : null,
        }
      }
      const candidates = allCandidates()
      const pages = candidates.flatMap(id => {
        const doc = this.readTopic(id, cleanSlug)
        return doc ? [{ agent: id, slug: doc.slug, chars: doc.chars, content: doc.content }] : []
      })
      return { detail_pages: pages.slice(0, limit) }
    }

    const candidates = targetAgent ? [targetAgent] : allCandidates()

    const allEntries: { agentId: string; entry: MemoryEntry }[] = []
    for (const id of candidates) {
      for (const entry of this.readAgentMemory(id).entries) {
        allEntries.push({ agentId: id, entry })
      }
    }

    const q = args.query?.trim() ?? ''
    const observations = candidates.flatMap(agent => knownAgentIds && !knownAgentIds.includes(agent) ? []
      : this.readObservations(agent).map(item => ({ ...item, agent })))
    const observationHits = q
      ? rankBm25(observations, item => `${item.text} ${item.reason} ${item.sources.join(' ')}`, q).slice(0, limit).map(hit => hit.item)
      : observations.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit)
    if (!q) {
      const recent = allEntries.slice(-limit).reverse()
      const pages = targetAgent ? this.listTopics(targetAgent) : []
      return {
        ...(targetAgent ? { agent: targetAgent } : {}),
        observations: observationHits,
        entries: recent.map(({ agentId, entry }) => ({
          agent: agentId,
          id: entry.id,
          updated: entry.updated,
          sources: entry.sources,
          text: entry.text,
        })),
        ...(pages.length > 0 ? { detail_pages: pages } : {}),
      }
    }

    const ranked = rankBm25(allEntries, item => `${item.entry.text} ${item.entry.sources.join(' ')}`, q).slice(0, limit)
    const spilloverLimit = Math.min(10, limit)
    const spilloverHits = repository === undefined || targetAgent ? this.searchTopics(q, targetAgent, spilloverLimit)
      : candidates.flatMap(id => this.searchTopics(q, id, spilloverLimit)).slice(0, spilloverLimit)
    return {
      ...(targetAgent ? { agent: targetAgent } : {}),
      query: q,
      observations: observationHits,
      entries: ranked.map(({ item: { agentId, entry }, score }) => ({
        agent: agentId,
        id: entry.id,
        score: Number(score.toFixed(4)),
        updated: entry.updated,
        sources: entry.sources,
        text: entry.text,
      })),
      spillover_hits: spilloverHits.map(hit => ({
        agent: hit.agentId,
        slug: hit.slug,
        chars: hit.chars,
        snippet: hit.snippet,
      })),
    }
  }

  /**
   * Composes a KV-Prefix-Cache-safe frozen data block (strictly `<= 6,000` characters) from ordered identity layers.
   * Returns `''` when none of the requested layers has recorded entries yet.
   */
  composeInline(layers: readonly { agentId: string; heading: string }[]): string {
    const nonEmpty: { heading: string; lines: string[] }[] = []
    for (const layer of layers) {
      const { entries, hasEarlier } = this.readAgentMemory(layer.agentId)
      if (entries.length === 0 && !hasEarlier) continue
      const lines = entries.map(e => `- [${e.sources.join(', ') || 'auto'}] ${e.text}`)
      if (hasEarlier) lines.push(`- [archive] Earlier notes archived in [[earlier]] (read via memory_recall with agent "${layer.agentId}").`)
      nonEmpty.push({ heading: layer.heading, lines })
    }
    if (nonEmpty.length === 0) return ''

    const header =
      '<agent_experience_data>\n' +
      'Historical experience from prior tickets. Current repository code, the current request and authoritative worker:<repo> experience take precedence over global preferences. Repository-specific role experience applies within its repository. Cross-project role methodology excludes repository-specific business logic. Global preferences are weak suggestions, non-binding and exclude repository-specific business logic. Use memory_recall for detail pages and temporary observations.\n'
    const footer = '\n</agent_experience_data>'
    const budget = MAX_INLINE_CHARS - header.length - footer.length
    if (budget <= 120) return ''

    const sections: string[] = []
    let used = 0
    for (const section of nonEmpty) {
      const titleLine = `### ${section.heading}`
      if (used + titleLine.length + 2 > budget) break
      const acceptedLines: string[] = []
      let sectionLen = titleLine.length + 1
      // Keep newest entries first if budget is tight, preserving chronological display order
      for (let i = section.lines.length - 1; i >= 0; i--) {
        const line = section.lines[i]!
        if (used + sectionLen + line.length + 2 > budget) continue
        acceptedLines.unshift(line)
        sectionLen += line.length + 1
      }
      if (acceptedLines.length > 0) {
        const rendered = `${titleLine}\n${acceptedLines.join('\n')}`
        sections.push(rendered)
        used += rendered.length + 2
      }
    }
    if (sections.length === 0) return ''
    return `${header}${sections.join('\n\n')}${footer}`.slice(0, MAX_INLINE_CHARS)
  }

  /** Frozen inline block for the orchestrator main Session (`orchestrator`). */
  composeForOrchestrator(): string {
    return this.composeInline([
      { agentId: 'orchestrator', heading: GLOBAL_HEADING },
    ])
  }

  /** Frozen inline block for a repository Worker Lead (`worker:<repo>` prioritized over `orchestrator`). */
  composeForWorker(repo: string | undefined): string {
    const normalizedRepo = repo?.trim() || 'default'
    const workerId = `worker:${normalizedRepo}`
    return this.composeInline([
      { agentId: workerId, heading: `Current repository experience (${workerId}, authoritative, highest priority)` },
      { agentId: 'orchestrator', heading: GLOBAL_HEADING },
    ])
  }

  /** Frozen inline block for a Team Role teammate (`role:<roleId>` + `worker:<repo>` + `orchestrator`). */
  composeForRole(roleId: string, repo: string | undefined): string {
    const normalizedRepo = repo?.trim() || 'default'
    const workerId = `worker:${normalizedRepo}`
    const roleAgentId = roleId.startsWith('role:') ? roleId : `role:${roleId}`
    return this.composeInline([
      { agentId: workerId, heading: `Current repository experience (${workerId}, authoritative, highest priority)` },
      { agentId: roleAgentId, heading: roleAgentId.indexOf(':', 'role:'.length) !== -1
        ? `Repository-specific role experience (${roleAgentId})`
        : `Cross-project engineering methodology (${roleAgentId}, free of repository-specific business logic)` },
      { agentId: 'orchestrator', heading: GLOBAL_HEADING },
    ])
  }
}

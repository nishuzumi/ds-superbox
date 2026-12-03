/**
 * Typed key-value store keys and key families grouped by the single component that owns and writes each family.
 * Readers and writers refer to a record by its entry here so each key is spelled once with its value type.
 */
import type { StoredCustomRole, StoredRoleOverride } from './app/agents.ts'
import type { PromptVersion } from './app/prompts.ts'
import type { SettingsVersion } from './app/store.ts'
import type { Environment, SettingsSave } from './policy.ts'
import type { Retry } from './sources/github.ts'
import type { LocalEntry, LocalThread } from './sources/local-store.ts'
import type { TemplateBuildSession } from './app/template-sessions.ts'
import type { WatchdogEvent } from './app/watchdog.ts'

/** Key of a KV record whose value has type `V`; a plain string represents an untyped key. */
export type Key<V> = string & { readonly __value?: V }
/** Family of KV records sharing a prefix: callable to build a key from its name parts, and exposing `prefix` for listing. */
export type Family<V, A extends unknown[]> = ((...name: A) => Key<V>) & { readonly prefix: string }
/** Define a single typed KV key; external Source plugins use `record` and `family` to type their own keys. */
export const record = <V>(key: string) => key as Key<V>
/** Define a KV key family whose keys join `prefix` and name parts with `:` (or a custom `format`). */
export function family<V, A extends unknown[] = [string]>(prefix: string, format = (...name: A) => name.join(':')): Family<V, A> {
  return Object.assign((...name: A) => `${prefix}${format(...name)}` as Key<V>, { prefix })
}

import type { ReflectCheckpoint } from './app/memory-distill.ts'

export const KV = {
  /** Store: current database schema version. */
  store: { schema: record<number>('schema') },
  /** Settings: current revision, per-block revision, and saved settings snapshots (including the current one). */
  settings: { revision: record<number>('settings-revision'),
    block: family<number, [block: SettingsSave]>('settings-block-revision:'),
    ephemeralEnvironments: record<Environment[]>('executor-ephemeral-environments'),
    version: family<SettingsVersion, [revision: number]>('settings-version:') },
  /** Prompts: current revision and saved prompt versions. */
  prompts: { revision: record<number>('prompt-revision'), version: family<PromptVersion, [revision: number]>('prompt-version:'),
    /** The built-in text of a prompt part an override was edited from, by its `base`, which shows what an upgrade changed. */
    builtIn: family<string, [base: string]>('prompt-built-in:') },
  /** Runtime: the main Session's ID. */
  runtime: { masterId: record<string>('master-id') },
  /** Sessions: prompt revisions each Session has worked under, ordered oldest first; the last entry (`.at(-1)`) is its active revision. */
  sessions: { prompts: family<number[], [session: string]>('session-prompts:') },
  /** Role dispatch: what a ticket's worker planned and handed to roles, and its audits (dispatch.ts). */
  dispatch: { ticket: family<import('./app/dispatch.ts').DispatchState, [ticket: string]>('dispatch:') },
  /** Truebot preview IDs associated with each ticket. */
  previews: { ticket: family<string[], [ticketId: string]>('preview-ids:') },
  watchdog: { ticket: family<WatchdogEvent[], [ticketId: string]>('watchdog:'),
    resolved: family<string, [ticketId: string]>('watchdog-resolved:') },
  /** Per-Source resolved display names mapping a named ID (such as a Feishu chat ID) to its display name. */
  sources: { labels: family<Record<string, string>, [source: string]>('source-labels:') },
  /**
   * GitHub Source: notification cursor and pending retries; per-Issue/PR read cursor shared by notification and polled reads;
   * per-stream cursor, start times by kind, and ETag; default-branch CI state; and per-PR CI fingerprint and revision (`revision`
   * counts reported CI changes so each produces a distinct Trigger ID).
   */
  github: { since: record<string>('github-since'), retries: record<Record<string, Retry>>('github-retry'),
    webhookSecret: record<string>('github-webhook-secret'),
    webhookHooks: record<Record<string, { hookId: number; url: string; syncedAt: string }>>('github-webhook-hooks'),
    cursor: family<string, [item: number | string]>('github-cursor:'),
    releaseCursor: family<{ at: string; tags: string[] }, [repository: string]>('github-release-cursor:'),
    releaseNotice: family<boolean, [identity: string]>('github-release-notice:'),
    stream: family<{ since: string; started: Record<string, string>; etag?: string }, [stream: string]>('github-stream:'),
    branchCi: record<{ branch?: string; failures?: string[]; revision: number }>('github-branch-ci'),
    branchCiRepo: family<{ branch?: string; failures?: string[]; revision: number }, [repository: string]>('github-branch-ci:'),
    ci: family<{ fingerprint: string; revision: number }, [item: number | string]>('github-ci:') },
  /**
   * Feishu Source: known chats (`true` for direct messages); per-chat history cursor and active topics mapped from topic ID
   * to last-seen timestamp; and per-polled-thread seen message IDs and initialization flag.
   */
  feishu: { chats: record<Record<string, boolean>>('feishu-chats'), history: family<string, [chat: string]>('feishu-history:'),
    topics: family<Record<string, string>, [chat: string]>('feishu-history-threads:'),
    seen: family<string[], [thread: string]>('thread-seen:'), initialized: family<boolean, [thread: string]>('thread-initialized:') },
  /** Telegram Source: getUpdates offset cursor, bounded recent messages per thread for context reads, and bounded sent outbound IDs for idempotency. */
  telegram: { offset: record<number>('telegram-offset'),
    messages: family<{ id: string; from: string; at: string; text: string; bot?: true; reply_to?: string }[], [thread: string]>('telegram-messages:'),
    sent: record<string[]>('telegram-sent') },
  /** Local Source: task conversations by ID, and each conversation's messages (the operator's and the agent's) in order. */
  local: { thread: family<LocalThread, [id: string]>('local-thread:'), entries: family<LocalEntry[], [id: string]>('local-entries:') },
  /** Environment template builder sessions orchestrated from the management panel (template-sessions.ts). */
  templateSessions: { session: family<TemplateBuildSession, [id: string]>('template-session:') },
  /** Static Agent identity registry: user-created custom roles and optional overrides on built-in roles (agents.ts). */
  agents: {
    custom: family<StoredCustomRole, [roleId: string]>('agent-role:'),
    repoCustom: family<StoredCustomRole, [repo: string, roleId: string]>('agent-repo-role:', (repo, roleId) => `${repo.toLowerCase()}:${roleId}`),
    repoDisabled: family<string[], [repo: string]>('agent-repo-disabled:', repo => repo.toLowerCase()),
    override: family<StoredRoleOverride, [roleId: string]>('agent-role-override:'),
  },
  /** Experience distillation checkpoints per ticket (memory-distill.ts). */
  distill: {
    ticket: family<import('./app/memory-distill.ts').DistillCheckpoint, [ticketId: string]>('distill-ticket:'),
    reflect: family<ReflectCheckpoint, [agentId: string]>('distill-reflect:'),
  },
}

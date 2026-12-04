/** Localization, reason formatting, message marker cleanup, and relative timestamp helpers. */
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { DshSuperagentKey } from './locales.ts'
import type { Localized } from '../sources/kind.ts'
import type { SetupProblem } from '../setup.ts'
import type { Health } from '../sources/host.ts'
import { reasonText, type Reason } from '../core/reasons.ts'

export type T = Translate<DshSuperagentKey>
export const errorText = (failure: unknown): string => failure instanceof Error ? failure.message : String(failure)
export const localized = (t: T, text: Localized | string | undefined): string =>
  typeof text === 'string' ? text : text ? text[t('lang') === 'en' ? 'en' : 'zh'] : ''
export const actorName = (t: T, actor: { name?: Localized } | undefined): string => actor?.name ? localized(t, actor.name)
  : t('automatedNotice')
export function valueLabel(t: T, group: string, key: string | undefined): string {
  if (!key) return ''
  const name = `${group}.${key}` as DshSuperagentKey
  const text = t(name)
  return text === name ? key : text
}
export function channelLabel(t: T, source: string | undefined): string {
  if (!source) return ''
  return source === 'local' ? t('channel.local') : valueLabel(t, 'source', source)
}
/** Format one or more structured or raw reasons in the active UI language, truncating multi-line host errors to their first line. */
export function reasonLabel(t: T, reason: string | Reason | readonly Reason[] | undefined): string {
  if (typeof reason === 'string') return reason ? label(t, { code: reason }) : ''
  return [reason ?? []].flat().map(item => label(t, item)).filter(Boolean).join('；')
}
function label(t: T, reason: Reason): string {
  const key = `reason.${reason.code}` as DshSuperagentKey
  const text = reason.code === 'said' ? reason.values?.text ?? '' : t(key, reason.values)
  if (reason.code !== 'said' && text !== key) return text
  const written = reason.code === 'said' ? text : reasonText({ ...reason, triggerId: undefined })
  if (/^\w*Error\b/.test(written)) { const first = written.split('\n')[0]!; return first.length > 140 ? `${first.slice(0, 140)}…` : first }
  return written
}
export const setupText = (t: T, problem: Pick<SetupProblem, 'code' | 'values'>): string => t(`setup.${problem.code}`, problem.values)
// Poll errors keyed by the server's exact message; the legacy mentions-target message stays for health recorded before the multi-handle change.
const POLL_ERROR_KEYS: Record<string, DshSuperagentKey> = {
  'NewsLiquid is temporarily unavailable (upstream query failed)': 'xError.newsliquidTransient',
  'NewsLiquid rate limit reached': 'xError.newsliquidRateLimited',
  'NewsLiquid rejected the API token': 'xError.newsliquidRejected',
  'NewsLiquid request timed out': 'xError.newsliquidTimeout',
  'Configure X cookies or add at least one X handle to monitor mentions': 'xError.mentionTargetMissing',
  'Configure X cookies or set an X handle to monitor mentions with NewsLiquid': 'xError.mentionTargetMissing',
  'Set the NewsLiquid API token before enabling NewsLiquid reading': 'xError.newsliquidMissingToken',
  'X rate limit reached': 'xError.rateLimited',
}
export function isLocalizedPollError(message: string): boolean {
  return message in POLL_ERROR_KEYS
}
export function pollErrorText(t: T, message: string): string {
  const key = POLL_ERROR_KEYS[message]
  return key ? t(key) : message
}
export const healthText = (t: T, health: Pick<Health, 'detail' | 'code' | 'values'>): string => {
  if (!health.code) return pollErrorText(t, health.detail)
  const values = health.code === 'pollFailures' && health.values?.error
    ? { ...health.values, error: pollErrorText(t, health.values.error) } : health.values
  return t(`healthCode.${health.code}` as const, values)
}
/** Strip leading machine routing prefixes (`[env:xxx]`, `[repo:xxx]`) for UI presentation, falling back to the raw string if empty. */
export function cleanTitle(text: string): string {
  const stripped = text.replace(/^(?:\[(?:env|repo):[^\]]+\]\s*)+/i, '').trim()
  return stripped || text
}
/** Replaces Feishu and GitHub content placeholders (images, cards, media, forwards, unresolved mentions) with localized labels. */
export function readableMarkers(t: T, text: string): string {
  return text.replace(/!\[[^\]]*\]\([^)]*\)|\[Image: [^\]]*\]|\[image\]/g, t('imageMarker'))
    .replace(/\[Chat card: [^\]]*\]/g, t('cardMarker'))
    .replace(/\[Media: [^\]]*\]/g, t('mediaMarker')).replace(/\[Merged forward\]/g, t('forwardMarker'))
    .replace(/@_user_\d+/g, t('unknownMention'))
}
const timeLocale = (lang: string) => lang === 'en' ? 'en' : 'zh-CN'
export function when(value: string | undefined, lang: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const seconds = Math.round((date.getTime() - Date.now()) / 1000)
  if (Math.abs(seconds) < 86_400) {
    const relative = new Intl.RelativeTimeFormat(timeLocale(lang), { numeric: 'auto' })
    if (Math.abs(seconds) < 60) return relative.format(0, 'second')
    if (Math.abs(seconds) < 3600) return relative.format(Math.round(seconds / 60), 'minute')
    return relative.format(Math.round(seconds / 3600), 'hour')
  }
  const sameYear = date.getFullYear() === new Date().getFullYear()
  const year = sameYear ? {} : { year: 'numeric' } as const
  return date.toLocaleString(timeLocale(lang), { ...year, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
export function fullTime(value: string | undefined, lang: string): string {
  const date = new Date(value ?? '')
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(timeLocale(lang))
}

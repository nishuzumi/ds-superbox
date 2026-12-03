/** X reply draft review: second-layer blocks on Ticket views and the X Source detail page. */
import { useRef, useState } from 'react'
import type { XDraft } from '../app/api.ts'
import { ApiError, usePoll } from './api.ts'
import { Button, Tag, TextArea, type TagTone } from './controls.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { usePanel, usePanelData } from './provider.tsx'
import { errorText, type T } from './text.ts'
import { ExternalLink, Hint, When } from './widgets.tsx'

/** Reply limit for X accounts not yet checked; a checked X Premium account raises it via `state.xMaxReplyLength`. */
export const X_REPLY_LIMIT = 280
const X_STATUS_URL = /^https:\/\/(?:x|twitter)\.com\/(?:i|[A-Za-z0-9_]{1,15})\/status\/\d+$/
/** Weighted length as X counts it, mirroring the server's truncation rule (`src/sources/x.ts`): CJK and other wide characters count 2. */
export const xTextLength = (value: string): number => Array.from(value)
  .reduce((sum, char) => sum + (/[\u0000-\u10ff\u2000-\u200d\u2010-\u201f\u2032-\u2037]/u.test(char) ? 1 : 2), 0)
export const xStatusUrl = (handle: string, id: string): string | undefined => {
  const clean = handle.replace(/^@/, '')
  return /^[A-Za-z0-9_]{1,15}$/.test(clean) && /^\d+$/.test(id) ? `https://x.com/${clean}/status/${id}` : undefined
}

const STATUS_TONES: Readonly<Record<XDraft['status'], TagTone>> = { pending: 'warning', sent: 'success', discarded: 'quiet' }
type Filter = { ticketId?: string; threadKey?: string; status?: XDraft['status'] }

function draftError(t: T, failure: unknown): string {
  if (failure instanceof ApiError && failure.status === 429) return t('xDrafts.rateLimited')
  if (failure instanceof ApiError && failure.status === 409) return t('xDrafts.conflict', { detail: failure.message })
  return errorText(failure)
}

function XDraftItem({ draft, onChanged }: { draft: XDraft; onChanged: () => Promise<void> }) {
  const { t, call, notify } = usePanel()
  const limit = usePanelData().state?.xMaxReplyLength ?? X_REPLY_LIMIT
  const [text, setText] = useState(draft.text)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [error, setError] = useState<string>()
  const length = xTextLength(text)
  const over = length > limit
  const act = async (action: 'send' | 'discard') => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError(undefined)
    try {
      if (action === 'send') {
        const body = text.trim() !== draft.text ? { text: text.trim() } : {}
        await call('POST x/drafts/:id/send', { id: draft.id, body })
      } else await call('POST x/drafts/:id/discard', { id: draft.id })
      notify(t(action === 'send' ? 'xDrafts.sentToast' : 'xDrafts.discardedToast'))
      await onChanged()
    } catch (failure) {
      setError(draftError(t, failure))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }
  const pending = draft.status === 'pending'
  const originalUrl = xStatusUrl(draft.authorHandle, draft.replyToTweetId)
  const sentUrl = draft.status === 'sent' && draft.sentUrl && X_STATUS_URL.test(draft.sentUrl) ? draft.sentUrl : undefined
  return <li className="dt-x-draft" data-x-draft={draft.id} data-status={draft.status}>
    <div className="dt-x-draft-head">
      <span className="dt-x-draft-target">{t('xDrafts.replyTo', { handle: draft.authorHandle })}</span>
      {originalUrl && <ExternalLink href={originalUrl}>{t('xDrafts.original')}</ExternalLink>}
      <Tag tone={STATUS_TONES[draft.status]}>{t(`xDrafts.${draft.status}` as DshSuperagentKey)}</Tag>
      <span className="dt-x-draft-time"><When at={draft.sentAt ?? draft.createdAt} /></span>
    </div>
    {pending ? <>
      <TextArea rows={4} value={text} disabled={busy} aria-label={t('xDrafts.textLabel', { handle: draft.authorHandle })}
        onChange={event => { setText(event.target.value); if (error) setError(undefined) }} />
      <div className="dt-x-draft-foot">
        <span className="dt-x-draft-count" data-over={over ? '' : undefined} aria-live="polite">{`${length} / ${limit}`}</span>
        {over && <span className="dt-x-draft-over">{t('xDrafts.tooLong', { limit })}</span>}
        <span className="dt-x-draft-actions">
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => { void act('discard') }}>{t('xDrafts.discard')}</Button>
          <Button variant="primary" size="sm" disabled={busy || over || !text.trim()} onClick={() => { void act('send') }}>
            {t('xDrafts.send')}</Button>
        </span>
      </div>
    </> : <p className="dt-x-draft-text">{draft.text}</p>}
    {sentUrl && <ExternalLink href={sentUrl}>{t('xDrafts.viewSent')}</ExternalLink>}
    {(error ?? draft.error) && <p className="dt-error" role="alert">{error ?? draft.error}</p>}
  </li>
}

/** Polled draft list for one filter; changes also refresh the panel state so `pendingXDraftCount` badges follow. */
export function XDraftList({ filter, fallback, empty }: { filter: Filter; fallback?: Filter | undefined; empty?: string }) {
  const { call } = usePanel()
  const { reload: reloadPanel } = usePanelData()
  const { data, error, reload } = usePoll(async () => {
    const found = await call('GET x/drafts', { query: filter })
    return found.length || !fallback ? found : call('GET x/drafts', { query: fallback })
  }, [call, JSON.stringify(filter), JSON.stringify(fallback)], 10000)
  const changed = async () => { await Promise.all([reload(), reloadPanel().catch(() => {})]) }
  if (error && !data) return <p className="dt-error">{errorText(error)}</p>
  if (!data) return null
  if (!data.length) return empty ? <Hint>{empty}</Hint> : null
  return <ul className="dt-x-drafts">{data.map(draft => <XDraftItem key={`${draft.id}:${draft.status}`} draft={draft} onChanged={changed} />)}</ul>
}

/** Ticket-level block: drafts recorded for this Ticket. Stays hidden while loading or when there are none. */
export function TicketXDrafts({ ticketId }: { ticketId: string }) {
  const { t, call } = usePanel()
  const { reload: reloadPanel } = usePanelData()
  const { data, error, reload } = usePoll(() => call('GET x/drafts', { query: { ticketId } }), [call, ticketId], 10000)
  const changed = async () => { await Promise.all([reload(), reloadPanel().catch(() => {})]) }
  if (error && !data) return <p className="dt-error">{errorText(error)}</p>
  if (!data?.length) return null
  return <div className="dt-x-drafts-block" data-ticket-x-drafts={ticketId}>
    <span className="dt-local-summary-label">{t('xDrafts.title')}</span>
    <ul className="dt-x-drafts">{data.map(draft => <XDraftItem key={`${draft.id}:${draft.status}`} draft={draft} onChanged={changed} />)}</ul>
  </div>
}

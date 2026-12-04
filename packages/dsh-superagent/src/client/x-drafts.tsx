/** X reply draft review: second-layer blocks on Ticket views and the X Source detail page. */
import { useRef, useState, type ReactNode } from 'react'
import type { XDraft } from '../app/api.ts'
import { ApiError, usePoll } from './api.ts'
import { Button, Modal, Tag, TextArea, type TagTone } from './controls.tsx'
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

type Row = { draft: XDraft; text: string; editing: boolean; busy: boolean; error: string | undefined; showPending: boolean }
type RowHandlers = { onText: (text: string) => void; onEdit: (open: boolean) => void; onAct: (action: 'send' | 'discard') => void }

const sendBody = (draft: XDraft, text: string) => text.trim() !== draft.text ? { text: text.trim() } : {}

function XDraftItem({ draft, text, editing, busy, error, showPending, onText, onEdit, onAct }: Row & RowHandlers) {
  const { t } = usePanel()
  const limit = usePanelData().state?.xMaxReplyLength ?? X_REPLY_LIMIT
  const length = xTextLength(text)
  const over = length > limit
  const pending = draft.status === 'pending'
  const open = pending && editing
  const originalUrl = xStatusUrl(draft.authorHandle, draft.replyToTweetId)
  const sentUrl = draft.status === 'sent' && draft.sentUrl && X_STATUS_URL.test(draft.sentUrl) ? draft.sentUrl : undefined
  const count = <span className="dt-x-draft-count" data-over={over ? '' : undefined} aria-live="polite">{`${length} / ${limit}`}</span>
  const sendDisabled = busy || over || !text.trim()
  return <li className="dt-x-draft" data-x-draft={draft.id} data-status={draft.status} data-editing={open ? '' : undefined}>
    <div className="dt-x-draft-main">
      <div className="dt-x-draft-head">
        <span className="dt-x-draft-target" data-x-draft-target="">{open ? t('xDrafts.replyTo', { handle: draft.authorHandle }) : `@${draft.authorHandle}`}</span>
        {originalUrl && <ExternalLink href={originalUrl}>{t('xDrafts.original')}</ExternalLink>}
        <span className="dt-x-draft-time"><When at={draft.sentAt ?? draft.createdAt} /></span>
        {pending && !open && count}
        {(!pending || showPending) && <Tag tone={STATUS_TONES[draft.status]}>{t(`xDrafts.${draft.status}` as DshSuperagentKey)}</Tag>}
      </div>
      {open ? <div className="dt-x-draft-editor">
        <TextArea rows={3} value={text} disabled={busy} autoFocus aria-label={t('xDrafts.textLabel', { handle: draft.authorHandle })}
          onChange={event => onText(event.target.value)} />
        <div className="dt-x-draft-foot">
          {count}
          {over && <span className="dt-x-draft-over">{t('xDrafts.tooLong', { limit })}</span>}
          <span className="dt-x-draft-actions">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => onEdit(false)}>{t('xDrafts.collapse')}</Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => onAct('discard')}>{t('xDrafts.discard')}</Button>
            <Button variant="primary" size="sm" disabled={sendDisabled} onClick={() => onAct('send')}>{t('xDrafts.send')}</Button>
          </span>
        </div>
      </div> : pending
        ? <p className="dt-x-draft-text" data-editable="" role="button" tabIndex={busy ? -1 : 0} title={t('xDrafts.clickToEdit')}
          onClick={() => { if (!busy) onEdit(true) }}
          onKeyDown={event => { if (!busy && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); onEdit(true) } }}>{text}</p>
        : <p className="dt-x-draft-text">{draft.text}</p>}
      {sentUrl && <ExternalLink href={sentUrl}>{t('xDrafts.viewSent')}</ExternalLink>}
      {(error ?? draft.error) && <p className="dt-error" role="alert">{error ?? draft.error}</p>}
    </div>
    {pending && !open && <div className="dt-x-draft-side">
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => onEdit(true)}>{t('xDrafts.edit')}</Button>
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => onAct('discard')}>{t('xDrafts.discardShort')}</Button>
      <Button variant="primary" size="sm" disabled={sendDisabled} onClick={() => onAct('send')}>{t('xDrafts.sendShort')}</Button>
    </div>}
  </li>
}

/**
 * Compact draft rows sharing one controlled edit state: one row expands in place at a time, edited text survives collapsing
 * and feeds both single and bulk sends. With `batch`, the header offers bulk reject/approve behind a confirmation dialog;
 * bulk actions run serially and stop at the first failure so rate limits never cascade.
 */
function DraftRows({ drafts, onChanged, title, batch }: { drafts: readonly XDraft[]; onChanged: () => Promise<void>
  title?: ReactNode; batch?: boolean }) {
  const { t, call, notify } = usePanel()
  const limit = usePanelData().state?.xMaxReplyLength ?? X_REPLY_LIMIT
  const [edits, setEdits] = useState<Readonly<Record<string, string>>>({})
  const [editing, setEditing] = useState<string>()
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({})
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [confirm, setConfirm] = useState<'send' | 'discard'>()
  const textOf = (draft: XDraft) => edits[draft.id] ?? draft.text
  const pending = drafts.filter(draft => draft.status === 'pending')
  const valid = pending.filter(draft => { const text = textOf(draft); return !!text.trim() && xTextLength(text) <= limit })
  const setError = (id: string, error: string | undefined) => setErrors(current => {
    const { [id]: _drop, ...rest } = current
    return error === undefined ? rest : { ...rest, [id]: error }
  })
  const forget = (ids: readonly string[]) => setEdits(current => Object.fromEntries(Object.entries(current).filter(([id]) => !ids.includes(id))))
  const run = async (action: 'send' | 'discard', targets: readonly XDraft[]): Promise<{ done: string[]; failure?: unknown }> => {
    const done: string[] = []
    for (const draft of targets) {
      setError(draft.id, undefined)
      try {
        if (action === 'send') await call('POST x/drafts/:id/send', { id: draft.id, body: sendBody(draft, textOf(draft)) })
        else await call('POST x/drafts/:id/discard', { id: draft.id })
        done.push(draft.id)
      } catch (failure) {
        setError(draft.id, draftError(t, failure))
        return { done, failure }
      }
    }
    return { done }
  }
  const guarded = async (work: () => Promise<void>) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try { await work() } finally { busyRef.current = false; setBusy(false) }
  }
  const actOne = (draft: XDraft, action: 'send' | 'discard') => guarded(async () => {
    const { done } = await run(action, [draft])
    if (!done.length) return
    forget(done)
    if (editing === draft.id) setEditing(undefined)
    notify(t(action === 'send' ? 'xDrafts.sentToast' : 'xDrafts.discardedToast'))
    await onChanged()
  })
  const actAll = (action: 'send' | 'discard') => guarded(async () => {
    setConfirm(undefined)
    const { done, failure } = await run(action, action === 'send' ? valid : pending)
    forget(done)
    if (editing && done.includes(editing)) setEditing(undefined)
    if (failure !== undefined) notify(t('xDrafts.batchStopped', { count: done.length, reason: draftError(t, failure) }))
    else notify(t(action === 'send' ? 'xDrafts.batchSent' : 'xDrafts.batchDiscarded', { count: done.length }))
    if (done.length) await onChanged()
  })
  const skipped = pending.length - valid.length
  return <>
    {title !== undefined && <div className="dt-x-drafts-head">
      {title}
      {pending.length > 0 && <span className="dt-x-pending-badge" data-x-pending-count="">{pending.length}</span>}
      {pending.length > 0 && <span className="dt-x-drafts-hint">{t('xDrafts.clickToEdit')}</span>}
      {batch && pending.length > 0 && <div className="dt-btn-group dt-x-batch" role="group" aria-label={t('xDrafts.batchLabel')}>
        <button type="button" data-x-batch="discard" disabled={busy} onClick={() => setConfirm('discard')}>{t('xDrafts.rejectAll')}</button>
        <button type="button" data-x-batch="send" disabled={busy || !valid.length} onClick={() => setConfirm('send')}>
          {t('xDrafts.approveAll', { count: valid.length })}</button>
      </div>}
    </div>}
    {drafts.length > 0 && <ul className="dt-x-drafts">{drafts.map(draft => <XDraftItem key={`${draft.id}:${draft.status}`} draft={draft}
      text={textOf(draft)} editing={editing === draft.id} busy={busy} error={errors[draft.id]} showPending={!batch}
      onText={text => { setEdits(current => ({ ...current, [draft.id]: text })); setError(draft.id, undefined) }}
      onEdit={open => setEditing(open ? draft.id : undefined)}
      onAct={action => { void actOne(draft, action) }} />)}</ul>}
    {batch && <Modal open={confirm !== undefined} onClose={() => setConfirm(undefined)} closeLabel={t('close')} className="dt-x-batch-modal"
      title={t(confirm === 'send' ? 'xDrafts.approveTitle' : 'xDrafts.rejectTitle')}
      description={confirm === 'send' ? t('xDrafts.approveText', { count: valid.length }) : t('xDrafts.rejectText', { count: pending.length })}
      footer={<>
        <Button variant="ghost" size="sm" onClick={() => setConfirm(undefined)}>{t('cancel')}</Button>
        <Button variant="primary" size="sm" data-x-batch-confirm="" disabled={busy}
          onClick={() => { if (confirm) void actAll(confirm) }}>
          {confirm === 'send' ? t('xDrafts.approveOk', { count: valid.length }) : t('xDrafts.rejectOk', { count: pending.length })}</Button>
      </>}>
      {confirm === 'send' && skipped > 0 && <p className="dt-hint" data-x-batch-skipped="">{t('xDrafts.approveSkipped', { count: skipped })}</p>}
    </Modal>}
  </>
}

/** Polled draft list for one filter; changes also refresh the panel state so `pendingXDraftCount` badges follow. */
export function XDraftList({ filter, fallback, empty, title, batch }: { filter: Filter; fallback?: Filter | undefined; empty?: string
  title?: ReactNode; batch?: boolean }) {
  const { call } = usePanel()
  const { reload: reloadPanel } = usePanelData()
  const { data, error, reload } = usePoll(async () => {
    const found = await call('GET x/drafts', { query: filter })
    return found.length || !fallback ? found : call('GET x/drafts', { query: fallback })
  }, [call, JSON.stringify(filter), JSON.stringify(fallback)], 10000)
  const changed = async () => { await Promise.all([reload(), reloadPanel().catch(() => {})]) }
  return <>
    {(data?.length || title === undefined) ? null : title}
    {error && !data ? <p className="dt-error">{errorText(error)}</p>
      : !data ? null
      : !data.length ? empty ? <Hint>{empty}</Hint> : null
      : <DraftRows drafts={data} onChanged={changed} title={title} batch={batch} />}
  </>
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
    <DraftRows drafts={data} onChanged={changed} title={<span className="dt-local-summary-label">{t('xDrafts.title')}</span>} />
  </div>
}

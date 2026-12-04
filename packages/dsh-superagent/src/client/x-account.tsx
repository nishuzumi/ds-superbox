/** X Source credentials: a first-layer two-row status bar (Cookie account for replies, NewsLiquid for search & read) and their second-layer dialogs. */
import { useEffect, useRef, useState } from 'react'
import type { XCredentialView } from '../app/api.ts'
import { parseXCookies } from '../sources/x-cookies.ts'
import { usePoll } from './api.ts'
import { Button, Input, Modal, SegmentedControl, Tag, TextArea } from './controls.tsx'
import { usePanel, usePanelData } from './provider.tsx'
import { errorText } from './text.ts'
import { ConfirmButton, Hint, KeyValues } from './widgets.tsx'

type Mode = 'paste' | 'manual'
const X_READ_CAPS = ['mentions', 'search', 'thread'] as const
/** Mirrors the server's `NEWSLIQUID_TOKEN_VALUE` (`src/sources/x-newsliquid.ts`, not importable here: it pulls in Node modules). */
const NEWSLIQUID_TOKEN = /^[\x21-\x7e]{8,512}$/
const NEWSLIQUID_TOKEN_URL = 'https://app.newsliquid.com/mcp'
const hostOf = (url: string): string => { try { return new URL(url).host } catch { return url } }
/** Live detection mirroring the server's cookie parser (`src/sources/x-cookies.ts`). Never echoes values. */
export const xCookiePresence = (raw: string): { authToken: boolean; ct0: boolean } => {
  const parsed = parseXCookies(raw)
  return { authToken: Boolean(parsed.authToken && !parsed.invalid), ct0: Boolean(parsed.ct0 && !parsed.invalid) }
}

function DetectTag({ found, name }: { found: boolean; name: string }) {
  const { t } = usePanel()
  return <span data-x-detect={name} data-found={found ? '' : undefined}>
    <Tag tone={found ? 'success' : 'quiet'}>{t(found ? 'xLogin.detected' : 'xLogin.missing', { name })}</Tag>
  </span>
}

function XLoginDialog({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => Promise<void> }) {
  const { t, call, notify } = usePanel()
  const [mode, setMode] = useState<Mode>('paste')
  const [raw, setRaw] = useState('')
  const [authToken, setAuthToken] = useState('')
  const [ct0, setCt0] = useState('')
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [error, setError] = useState<string>()
  const found = xCookiePresence(raw)
  const ready = mode === 'paste' ? found.authToken && found.ct0 : Boolean(authToken.trim() && ct0.trim())
  const reset = () => { setMode('paste'); setRaw(''); setAuthToken(''); setCt0(''); setShow(false); setError(undefined) }
  const close = () => { if (busyRef.current) return; reset(); onClose() }
  const submit = async () => {
    if (!ready || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError(undefined)
    try {
      await call('PUT credentials/x', { body: mode === 'paste' ? { rawCookie: raw } : { authToken: authToken.trim(), ct0: ct0.trim() } })
      reset()
      onClose()
      notify(t('xLogin.savedToast'))
      await onDone()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }
  const edit = (set: (value: string) => void) => (value: string) => { set(value); if (error) setError(undefined) }
  const toggle = <button type="button" className="dt-input-btn" disabled={busy} onClick={() => setShow(!show)}>
    {t(show ? 'telegramTokenHide' : 'telegramTokenShow')}</button>
  return <Modal open={open} onClose={close} title={t('xLogin.title')} closeLabel={t('close')} className="dt-x-login-modal"
    footer={<>
      <Button variant="ghost" disabled={busy} onClick={close}>{t('cancel')}</Button>
      <Button variant="primary" disabled={!ready || busy} onClick={() => { void submit() }}>{t('xLogin.submit')}</Button>
    </>}>
    <div className="dt-x-login">
      <ol className="dt-x-login-steps" data-x-login-steps="">
        <li>{t('xLogin.step1')}</li>
        <li>{t('xLogin.step2')}<ul><li>{t('xLogin.step2Curl')}</li><li>{t('xLogin.step2Manual')}</li></ul></li>
        <li>{t('xLogin.step3')}</li>
      </ol>
      <SegmentedControl className="dt-x-login-mode" label={t('xLogin.modeLabel')} value={mode} disabled={busy}
        onChange={next => { setMode(next); setError(undefined) }}
        options={[{ value: 'paste', label: t('xLogin.modePaste') }, { value: 'manual', label: t('xLogin.modeManual') }]} />
      {mode === 'paste' ? <div className="dt-x-login-pane">
        <TextArea rows={5} value={raw} disabled={busy} aria-label={t('xLogin.pasteLabel')} placeholder={t('xLogin.pastePlaceholder')}
          spellCheck={false} autoComplete="off" onChange={event => edit(setRaw)(event.target.value)} />
        <div className="dt-x-login-detect"><DetectTag found={found.authToken} name="auth_token" /><DetectTag found={found.ct0} name="ct0" /></div>
      </div> : <div className="dt-x-login-pane">
        <label className="dt-field"><span className="dt-field-head">auth_token</span>
          <Input type={show ? 'text' : 'password'} value={authToken} disabled={busy} autoComplete="off" aria-label="auth_token"
            onChange={event => edit(setAuthToken)(event.target.value)} suffix={toggle} /></label>
        <label className="dt-field"><span className="dt-field-head">ct0</span>
          <Input type={show ? 'text' : 'password'} value={ct0} disabled={busy} autoComplete="off" aria-label="ct0"
            onChange={event => edit(setCt0)(event.target.value)} suffix={toggle} /></label>
      </div>}
      <Hint>{t('xLogin.storeHint')}</Hint>
      {error && <p className="dt-error" role="alert">{error}</p>}
    </div>
  </Modal>
}

function XNewsLiquidDialog({ open, target, onClose, onDone }: {
  open: boolean; target: { baseUrl: string; ref: string }; onClose: () => void; onDone: () => Promise<void>
}) {
  const { t, call, notify } = usePanel()
  const [token, setToken] = useState('')
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [error, setError] = useState<string>()
  const value = token.trim()
  const ready = NEWSLIQUID_TOKEN.test(value)
  const reset = () => { setToken(''); setShow(false); setError(undefined) }
  const close = () => { if (busyRef.current) return; reset(); onClose() }
  const submit = async () => {
    if (!ready || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError(undefined)
    try {
      await call('PUT credentials/x/newsliquid', { body: { token: value } })
      reset()
      onClose()
      notify(t('xNewsLiquid.savedToast'))
      await onDone()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }
  return <Modal open={open} onClose={close} title={t('xNewsLiquid.title')} closeLabel={t('close')} className="dt-x-login-modal"
    footer={<>
      <Button variant="ghost" disabled={busy} onClick={close}>{t('cancel')}</Button>
      <Button variant="primary" disabled={!ready || busy} onClick={() => { void submit() }}>{t('xNewsLiquid.submit')}</Button>
    </>}>
    <div className="dt-x-login" data-x-newsliquid-dialog="">
      <ol className="dt-x-login-steps" data-x-newsliquid-steps="">
        <li>{t('xNewsLiquid.step1')} <a className="dt-inline-link" href={NEWSLIQUID_TOKEN_URL} target="_blank"
          rel="noopener noreferrer">{NEWSLIQUID_TOKEN_URL}</a></li>
        <li>{t('xNewsLiquid.step2')}</li>
      </ol>
      <KeyValues rows={[[t('xNewsLiquid.endpoint'), <code className="dt-code">{target.baseUrl}</code>],
        [t('xNewsLiquid.ref'), <code className="dt-code">{target.ref}</code>]]} />
      <label className="dt-field"><span className="dt-field-head">{t('xNewsLiquid.tokenLabel')}</span>
        <Input type={show ? 'text' : 'password'} value={token} disabled={busy} autoComplete="off" spellCheck={false}
          aria-label={t('xNewsLiquid.tokenLabel')} onChange={event => { setToken(event.target.value); if (error) setError(undefined) }}
          suffix={<button type="button" className="dt-input-btn" disabled={busy} onClick={() => setShow(!show)}>
            {t(show ? 'telegramTokenHide' : 'telegramTokenShow')}</button>} /></label>
      {value && !ready ? <p className="dt-error" data-x-newsliquid-invalid="">{t('xNewsLiquid.invalid')}</p>
        : <Hint>{t('xLogin.storeHint')}</Hint>}
      {error && <p className="dt-error" role="alert">{error}</p>}
    </div>
  </Modal>
}

/** First-layer bar on the X Source page: the Cookie account (replies; also reads unless NewsLiquid does) and the NewsLiquid reader. Inputs live in dialogs.
 * `onView` shares each loaded credential view so siblings reuse this poll instead of starting their own. */
export function XAccountBar({ revision, onView }: { revision?: number; onView?: (view: XCredentialView) => void } = {}) {
  const { t, call, notify } = usePanel()
  const { reload: reloadPanel } = usePanelData()
  const { data, error, reload } = usePoll(() => call('GET credentials/x'), [call, revision], 15000, 'credentials:x')
  useEffect(() => { if (data) onView?.(data) }, [data]) // eslint-disable-line react-hooks/exhaustive-deps
  const [open, setOpen] = useState<'cookie' | 'newsliquid'>()
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const refresh = async () => { await Promise.all([reload(), reloadPanel().catch(() => {})]) }
  const verify = async (route: 'POST credentials/x/verify' | 'POST credentials/x/newsliquid/verify', done: string) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      await call(route)
      notify(done)
    } catch (failure) {
      notify(errorText(failure))
    } finally {
      await refresh()
      busyRef.current = false
      setBusy(false)
    }
  }
  if (!data) return error ? <p className="dt-error">{errorText(error)}</p> : <div className="dt-x-creds" aria-busy="true" />
  const view: XCredentialView = data
  const { account } = view
  const state = account ? 'account' : view.configured ? 'configured' : 'none'
  const canWrite = view.authToken.writable && view.ct0.writable
  const canClear = [view.authToken, view.ct0].some(slot => slot.configured && slot.source === 'file' && slot.writable)
  const change = <Button variant={state === 'none' ? 'primary' : 'ghost'} size="sm" disabled={busy || !canWrite} onClick={() => setOpen('cookie')}>
    {t(state === 'none' ? 'xLogin.login' : 'xLogin.change')}</Button>
  const nl = view.newsliquid
  const nlState = !nl.configured ? 'none' : nl.verifiedAt ? 'verified' : 'configured'
  const providers = view.providers ?? { mentions: view.readProvider, search: view.readProvider, thread: view.readProvider, reply: 'cookie' }
  const cookieReads = X_READ_CAPS.filter(cap => providers[cap] === 'cookie')
  const nlReads = X_READ_CAPS.filter(cap => providers[cap] === 'newsliquid')
  const capText = (caps: readonly string[]) => caps.map(cap => t(`xCap.${cap}` as 'xCap.reply')).join(' · ')
  const nlActive = nlReads.length > 0
  const nlCanClear = nl.configured && nl.source === 'file' && nl.writable
  const missing = (caps: readonly string[], who: string) => <span data-x-role-warn={who}>
    <Tag tone="warning" title={t('xRole.missingTitle')}>{t('xRole.missing', { caps: capText(caps) })}</Tag></span>
  return <div className="dt-x-creds">
    <section className="dt-x-account" data-x-account={state}>
      <div className="dt-x-account-main">
        {account ? <>
          <span className="dt-x-account-handle">@{account.handle}</span>
          <span className="dt-x-account-id">{t('xLogin.userId', { id: account.userId })}</span>
          <span data-x-limit={account.maxReplyLength}><Tag tone={account.isBlueVerified ? 'info' : 'neutral'}>
            {t(account.isBlueVerified ? 'xLogin.premium' : 'xLogin.standard', { limit: account.maxReplyLength.toLocaleString('en-US') })}</Tag></span>
        </> : <span className="dt-x-account-status">{t(state === 'configured' ? 'xLogin.configured' : 'xLogin.none')}</span>}
        <span data-x-role="cookie"><Tag tone={cookieReads.length ? 'neutral' : 'quiet'}>{t('xRole.takes', { caps: capText([...cookieReads, 'reply']) })}</Tag></span>
        {!view.configured && cookieReads.length > 0 && missing(cookieReads, 'cookie')}
      </div>
      <div className="dt-x-account-actions">
        {state !== 'none' && <Button variant={account ? 'ghost' : 'primary'} size="sm" disabled={busy}
          onClick={() => { void verify('POST credentials/x/verify', t('xLogin.verifiedToast')) }}>
          {t(account ? 'xLogin.recheck' : 'xLogin.verify')}</Button>}
        {change}
        {state !== 'none' && canClear && <ConfirmButton label={t('xLogin.logout')} title={t('xLogin.logoutTitle')}
          message={t('xLogin.logoutMessage')} onConfirm={async () => { await call('DELETE credentials/x'); notify(t('xLogin.loggedOutToast')); await refresh() }} />}
      </div>
      {state !== 'none' && !canClear && <Hint>{t('xLogin.envReadonly', { refs: `${view.authToken.ref} / ${view.ct0.ref}` })}</Hint>}
    </section>
    <section className="dt-x-account" data-x-newsliquid={nlState}>
      <div className="dt-x-account-main">
        <span className={nlState === 'verified' ? 'dt-x-account-handle' : 'dt-x-account-status'}>{t(`xNewsLiquid.${nlState}`)}</span>
        <span className="dt-x-account-id" title={nl.baseUrl}>{hostOf(nl.baseUrl)}</span>
        <span data-x-role="newsliquid">{nlActive ? <Tag tone="info">{t('xRole.takes', { caps: capText(nlReads) })}</Tag>
          : <Tag tone="quiet">{t('xRole.idle')}</Tag>}</span>
        {!nl.configured && nlActive && missing(nlReads, 'newsliquid')}
      </div>
      <div className="dt-x-account-actions">
        {nlState === 'none' ? <Button variant={nlActive ? 'primary' : 'ghost'} size="sm" disabled={busy || !nl.writable}
          onClick={() => setOpen('newsliquid')}>{t('xNewsLiquid.configure')}</Button> : <>
          <Button variant={nlState === 'configured' && nlActive ? 'primary' : 'ghost'} size="sm" disabled={busy}
            onClick={() => { void verify('POST credentials/x/newsliquid/verify', t('xNewsLiquid.verifiedToast')) }}>
            {t(nlState === 'verified' ? 'xNewsLiquid.recheck' : 'xNewsLiquid.verify')}</Button>
          {nl.writable && <Button variant="ghost" size="sm" disabled={busy} onClick={() => setOpen('newsliquid')}>{t('xNewsLiquid.change')}</Button>}
          {nlCanClear && <ConfirmButton label={t('xNewsLiquid.clear')} title={t('xNewsLiquid.clearTitle')}
            message={t('xNewsLiquid.clearMessage', { ref: nl.ref })}
            onConfirm={async () => { await call('DELETE credentials/x/newsliquid'); notify(t('xNewsLiquid.clearedToast')); await refresh() }} />}
        </>}
      </div>
      {nl.configured && !nlCanClear && <Hint>{t('xNewsLiquid.envReadonly', { ref: nl.ref })}</Hint>}
    </section>
    <XLoginDialog open={open === 'cookie'} onClose={() => setOpen(undefined)} onDone={refresh} />
    <XNewsLiquidDialog open={open === 'newsliquid'} target={nl} onClose={() => setOpen(undefined)} onDone={refresh} />
  </div>
}

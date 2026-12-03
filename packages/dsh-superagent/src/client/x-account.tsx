/** X Source account: a first-layer login status bar and the second-layer login dialog (3-step guide, cURL/Cookie paste or two write-only fields). */
import { useRef, useState } from 'react'
import type { XCredentialView } from '../app/api.ts'
import { parseXCookies } from '../sources/x-cookies.ts'
import { usePoll } from './api.ts'
import { Button, Input, Modal, SegmentedControl, Tag, TextArea } from './controls.tsx'
import { usePanel, usePanelData } from './provider.tsx'
import { errorText } from './text.ts'
import { ConfirmButton, Hint } from './widgets.tsx'

type Mode = 'paste' | 'manual'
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

/** First-layer bar on the X Source page: who is logged in and the detected reply limit; inputs live in the dialog. */
export function XAccountBar() {
  const { t, call, notify } = usePanel()
  const { reload: reloadPanel } = usePanelData()
  const { data, error, reload } = usePoll(() => call('GET credentials/x'), [call], 15000, 'credentials:x')
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const refresh = async () => { await Promise.all([reload(), reloadPanel().catch(() => {})]) }
  const verify = async () => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      await call('POST credentials/x/verify')
      notify(t('xLogin.verifiedToast'))
    } catch (failure) {
      notify(errorText(failure))
    } finally {
      await refresh()
      busyRef.current = false
      setBusy(false)
    }
  }
  if (!data) return error ? <p className="dt-error">{errorText(error)}</p> : <div className="dt-x-account" aria-busy="true" />
  const view: XCredentialView = data
  const { account } = view
  const state = account ? 'account' : view.configured ? 'configured' : 'none'
  const canWrite = view.authToken.writable && view.ct0.writable
  const canClear = [view.authToken, view.ct0].some(slot => slot.configured && slot.source === 'file' && slot.writable)
  const change = <Button variant={state === 'none' ? 'primary' : 'ghost'} size="sm" disabled={busy || !canWrite} onClick={() => setOpen(true)}>
    {t(state === 'none' ? 'xLogin.login' : 'xLogin.change')}</Button>
  return <section className="dt-x-account" data-x-account={state}>
    <div className="dt-x-account-main">
      {account ? <>
        <span className="dt-x-account-handle">@{account.handle}</span>
        <span className="dt-x-account-id">{t('xLogin.userId', { id: account.userId })}</span>
        <span data-x-limit={account.maxReplyLength}><Tag tone={account.isBlueVerified ? 'info' : 'neutral'}>
          {t(account.isBlueVerified ? 'xLogin.premium' : 'xLogin.standard', { limit: account.maxReplyLength.toLocaleString('en-US') })}</Tag></span>
      </> : <span className="dt-x-account-status">{t(state === 'configured' ? 'xLogin.configured' : 'xLogin.none')}</span>}
    </div>
    <div className="dt-x-account-actions">
      {state !== 'none' && <Button variant={account ? 'ghost' : 'primary'} size="sm" disabled={busy} onClick={() => { void verify() }}>
        {t(account ? 'xLogin.recheck' : 'xLogin.verify')}</Button>}
      {change}
      {state !== 'none' && canClear && <ConfirmButton label={t('xLogin.logout')} title={t('xLogin.logoutTitle')}
        message={t('xLogin.logoutMessage')} onConfirm={async () => { await call('DELETE credentials/x'); notify(t('xLogin.loggedOutToast')); await refresh() }} />}
    </div>
    {state !== 'none' && !canClear && <Hint>{t('xLogin.envReadonly', { refs: `${view.authToken.ref} / ${view.ct0.ref}` })}</Hint>}
    <XLoginDialog open={open} onClose={() => setOpen(false)} onDone={refresh} />
  </section>
}

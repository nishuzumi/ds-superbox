/** Settings › Deployment: owner notifications (Bark / Webhook) sent only when a person must step in. Credentials are write-only. */
import { useEffect, useState, type ReactNode } from 'react'
import type { OwnerNotifyResult, OwnerNotifyTest, OwnerNotifyUpdate, OwnerNotifyView } from '../app/api.ts'
import { Button, Input, Switch, Tag } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { errorText } from './text.ts'
import { Hint, LoadState, Section } from './widgets.tsx'

type Config = Pick<OwnerNotifyView, 'enabled' | 'panelUrl' | 'quietHours'> & {
  bark: { enabled: boolean; serverUrl: string }; webhook: { enabled: boolean; url: string }
}
/** A write-only credential draft: `value` replaces the stored one, `clear` removes it; neither is ever filled from the server. */
type Secret = { editing: boolean; value: string; clear: boolean }
const NO_SECRET: Secret = { editing: false, value: '', clear: false }
const configOf = (view: OwnerNotifyView): Config => ({ enabled: view.enabled, panelUrl: view.panelUrl, quietHours: { ...view.quietHours },
  bark: { enabled: view.bark.enabled, serverUrl: view.bark.serverUrl }, webhook: { enabled: view.webhook.enabled, url: view.webhook.url } })
const secretChanged = (secret: Secret) => secret.clear || !!secret.value.trim()

function SecretField({ label, configured, writable, masked, secret, onChange, placeholder }: {
  label: string; configured: boolean; writable: boolean; masked?: string; secret: Secret; onChange: (next: Secret) => void; placeholder: string
}) {
  const { t } = usePanel()
  const showInput = writable && (!configured || secret.editing)
  return <label className="dt-field" data-on-secret={!writable ? 'readonly' : secret.clear ? 'clear' : showInput ? 'input' : 'configured'}>
    <span className="dt-field-head">{label}</span>
    {!writable ? <span className="dt-on-secret-row">
      <Tag tone={configured ? 'success' : 'quiet'}>{configured ? t('ownerNotifyConfigured', { masked: masked ?? '••••' }) : t('ownerNotifyReadOnly')}</Tag>
      {configured && <Tag tone="quiet">{t('ownerNotifyReadOnly')}</Tag>}
    </span>
      : secret.clear ? <span className="dt-on-secret-row"><Tag tone="warning">{t('ownerNotifyWillClear')}</Tag>
        <Button variant="ghost" size="sm" onClick={() => onChange(NO_SECRET)}>{t('ownerNotifyUndo')}</Button></span>
      : showInput ? <span className="dt-on-secret-row">
        <Input type="password" autoComplete="new-password" value={secret.value} placeholder={placeholder}
          onChange={event => onChange({ ...secret, value: event.target.value })} />
        {configured && <Button variant="ghost" size="sm" onClick={() => onChange(NO_SECRET)}>{t('cancel')}</Button>}
      </span>
      : <span className="dt-on-secret-row"><Tag tone="success">{t('ownerNotifyConfigured', { masked: masked ?? '••••' })}</Tag>
        <Button variant="ghost" size="sm" onClick={() => onChange({ ...NO_SECRET, editing: true })}>{t('ownerNotifyReplace')}</Button>
        <Button variant="ghost" size="sm" onClick={() => onChange({ ...NO_SECRET, clear: true })}>{t('ownerNotifyClear')}</Button>
      </span>}
  </label>
}

function SwitchRow({ label, checked, onChange, children }: { label: string; checked: boolean; onChange: (next: boolean) => void; children?: ReactNode }) {
  return <div className="dt-switch-row"><span>{label}</span><span className="dt-on-switch-side">{children}<Switch label={label} checked={checked}
    onChange={onChange} /></span></div>
}

function TestButton({ target, body }: { target: OwnerNotifyTest['target']; body: () => OwnerNotifyTest }) {
  const { t, call } = usePanel()
  const [state, setState] = useState<{ busy: boolean; result?: OwnerNotifyResult }>({ busy: false })
  const run = async () => {
    setState({ busy: true })
    try { setState({ busy: false, result: await call('POST notifications/test', { body: body() }) }) }
    catch (error) { setState({ busy: false, result: { ok: false, durationMs: 0, error: errorText(error) } }) }
  }
  const result = state.result
  return <div className="dt-on-test">
    <Button variant="outline" size="sm" disabled={state.busy} onClick={() => { void run() }}>{t('ownerNotifyTest')}</Button>
    <span className="dt-on-result" role="status" data-on-test={target} data-ok={result ? String(result.ok) : undefined}>
      {state.busy ? t('ownerNotifyTesting') : result ? [result.status !== undefined ? `HTTP ${result.status}` : undefined,
        `${result.durationMs}ms`, result.ok ? undefined : result.error].filter(Boolean).join(' · ') : ''}
    </span>
  </div>
}

/** Owner notification card; saves through `PUT notifications` on its own so it never joins another settings draft. */
export function OwnerNotifyCard() {
  const { t, call, notify } = usePanel()
  const [view, setView] = useState<OwnerNotifyView>()
  const [error, setError] = useState<Error>()
  const [draft, setDraft] = useState<Config>()
  const [barkKey, setBarkKey] = useState<Secret>(NO_SECRET)
  const [webhookToken, setWebhookToken] = useState<Secret>(NO_SECRET)
  const [busy, setBusy] = useState(false)
  const [saveError, setSaveError] = useState<string>()
  const adopt = (next: OwnerNotifyView) => {
    setView(next); setDraft(configOf(next)); setBarkKey(NO_SECRET); setWebhookToken(NO_SECRET)
  }
  useEffect(() => {
    let live = true
    call('GET notifications').then(next => { if (live) adopt(next) }, (cause: unknown) => {
      if (live) setError(cause instanceof Error ? cause : new Error(String(cause)))
    })
    return () => { live = false }
  }, [call])
  if (!view || !draft) return <Section title={t('ownerNotifyTitle')} icon="alert"><LoadState error={error} loading /></Section>

  const dirty = JSON.stringify(draft) !== JSON.stringify(configOf(view)) || secretChanged(barkKey) || secretChanged(webhookToken)
  const set = (patch: Partial<Config>) => { setDraft({ ...draft, ...patch }); setSaveError(undefined) }
  const save = async () => {
    setBusy(true); setSaveError(undefined)
    const body: OwnerNotifyUpdate = { enabled: draft.enabled, panelUrl: draft.panelUrl.trim(), quietHours: draft.quietHours,
      bark: { ...view.bark, ...draft.bark, serverUrl: draft.bark.serverUrl.trim() },
      webhook: { ...view.webhook, ...draft.webhook, url: draft.webhook.url.trim() },
      ...barkKey.clear ? { clearBarkKey: true } : barkKey.value.trim() ? { barkDeviceKey: barkKey.value.trim() } : {},
      ...webhookToken.clear ? { clearWebhookToken: true } : webhookToken.value.trim() ? { webhookToken: webhookToken.value.trim() } : {} }
    try { adopt(await call('PUT notifications', { body })); notify(t('saved')) }
    catch (cause) { setSaveError(errorText(cause)) }
    finally { setBusy(false) }
  }
  const panelUrl = draft.panelUrl.trim() || undefined
  const origin = typeof window === 'undefined' ? '' : window.location.origin
  return <Section title={t('ownerNotifyTitle')} icon="alert">
    <div className="dt-on-card" data-owner-notify>
      <div className="dt-on-head">
        <Hint>{t('ownerNotifyIntro')}</Hint>
        <Switch label={t('ownerNotifyEnabled')} checked={draft.enabled} onChange={enabled => set({ enabled })} />
      </div>
      <div className="dt-on-body" data-disabled={!draft.enabled || undefined}>
        <div className="dt-on-group" data-on-target="bark">
          <SwitchRow label={t('ownerNotifyBark')} checked={draft.bark.enabled} onChange={enabled => set({ bark: { ...draft.bark, enabled } })} />
          {draft.bark.enabled && <>
            <label className="dt-field"><span className="dt-field-head">{t('ownerNotifyBarkServer')}</span>
              <Input value={draft.bark.serverUrl} placeholder="https://api.day.app"
                onChange={event => set({ bark: { ...draft.bark, serverUrl: event.target.value } })} /></label>
            <SecretField label={t('ownerNotifyBarkKey')} configured={view.bark.keyConfigured} writable={view.bark.keyWritable} masked={view.bark.keyMasked} secret={barkKey}
              onChange={setBarkKey} placeholder={t('ownerNotifyBarkKeyPlaceholder')} />
            <TestButton target="bark" body={() => ({ target: 'bark', serverUrl: draft.bark.serverUrl.trim() || undefined, panelUrl,
              ...barkKey.clear ? { clearBarkKey: true } : barkKey.value.trim() ? { barkDeviceKey: barkKey.value.trim() } : {} })} />
          </>}
        </div>
        <div className="dt-on-group" data-on-target="webhook">
          <SwitchRow label={t('ownerNotifyWebhook')} checked={draft.webhook.enabled}
            onChange={enabled => set({ webhook: { ...draft.webhook, enabled } })} />
          {draft.webhook.enabled && <>
            <label className="dt-field"><span className="dt-field-head">{t('ownerNotifyWebhookUrl')}</span>
              <Input value={draft.webhook.url} placeholder="https://example.com/hook"
                onChange={event => set({ webhook: { ...draft.webhook, url: event.target.value } })} /></label>
            <SecretField label={t('ownerNotifyWebhookToken')} configured={view.webhook.tokenConfigured} writable={view.webhook.tokenWritable} masked={view.webhook.tokenMasked}
              secret={webhookToken} onChange={setWebhookToken} placeholder={t('ownerNotifyOptional')} />
            <TestButton target="webhook" body={() => ({ target: 'webhook', url: draft.webhook.url.trim() || undefined, panelUrl,
              ...webhookToken.clear ? { clearWebhookToken: true } : webhookToken.value.trim() ? { webhookToken: webhookToken.value.trim() } : {} })} />
          </>}
        </div>
        <label className="dt-field"><span className="dt-field-head">{t('ownerNotifyPanelUrl')}</span>
          <Input value={draft.panelUrl} placeholder={origin} onChange={event => set({ panelUrl: event.target.value })} />
          <small>{t('ownerNotifyPanelUrlHint')}</small></label>
        <div className="dt-on-group" data-on-target="quiet">
          <SwitchRow label={t('ownerNotifyQuiet')} checked={draft.quietHours.enabled}
            onChange={enabled => set({ quietHours: { ...draft.quietHours, enabled } })}>
            {draft.quietHours.enabled && <span className="dt-on-clock">
              <Input type="time" aria-label={t('ownerNotifyQuietStart')} value={draft.quietHours.start}
                onChange={event => set({ quietHours: { ...draft.quietHours, start: event.target.value } })} />
              <span>–</span>
              <Input type="time" aria-label={t('ownerNotifyQuietEnd')} value={draft.quietHours.end}
                onChange={event => set({ quietHours: { ...draft.quietHours, end: event.target.value } })} />
            </span>}
          </SwitchRow>
          <small className="dt-hint">{t('ownerNotifyRate')}</small>
        </div>
      </div>
      <div className="dt-on-foot">
        <span className="dt-on-status" role="status">{saveError ? <span className="dt-error">{saveError}</span>
          : busy ? t('ownerNotifySaving') : dirty ? t('unsaved') : ''}</span>
        <Button variant="primary" size="sm" disabled={!dirty || busy} onClick={() => { void save() }}>{t('save')}</Button>
      </div>
    </div>
  </Section>
}

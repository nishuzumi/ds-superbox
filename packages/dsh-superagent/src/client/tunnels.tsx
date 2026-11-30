/** Settings › Public tunnels: one overview of the Hub's GitHub webhook tunnel and the VM preview tunnels, with stop actions. */
import { useEffect, useState, type ReactNode } from 'react'
import type { GithubWebhookStatusView, VmPreviewTunnelView } from '../app/api.ts'
import { usePoll } from './api.ts'
import { Button, Modal, Pill, StateDot, Tag, type DotState, type TagTone } from './controls.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { sourceRoute } from './route.ts'
import { copyText } from './source.tsx'
import { errorText, type T } from './text.ts'
import { Hint } from './widgets.tsx'

const FILTERS = ['all', 'webhook', 'preview'] as const
type Filter = typeof FILTERS[number]

function webhookMark(t: T, webhook: GithubWebhookStatusView): { dot: DotState; tone: TagTone; label: string } {
  if (webhook.status === 'starting') return { dot: 'ongoing', tone: 'info', label: t('tunnelStarting') }
  if (webhook.status === 'error') return { dot: 'error', tone: 'danger', label: t('tunnelError') }
  if (webhook.status !== 'ready') return { dot: 'idle', tone: 'quiet', label: t('tunnelOff') }
  const hooks = webhook.repoHooks
  if (!hooks.length) return { dot: 'done', tone: 'info', label: t('tunnelOnline') }
  return hooks.every(hook => hook.status === 'synced' || hook.status === 'verified')
    ? { dot: 'done', tone: 'success', label: t('tunnelWebhookConnected') }
    : { dot: 'done', tone: 'warning', label: t('tunnelWebhookNeedsSetup') }
}

function previewMeta(t: T, item: VmPreviewTunnelView): string {
  if (!item.tunnelHost) return t('tunnelStarting')
  const url = `https://${item.tunnelHost}`
  const idle = item.idleTimeoutMs
  return idle && Number.isFinite(idle) && idle > 0
    ? `${url} · ${t('tunnelIdleClose', { minutes: Math.max(1, Math.round(idle / 60_000)) })}`
    : url
}

function Row({ kind, dot, title, tags, meta, error, children }: {
  kind: Exclude<Filter, 'all'>; dot: DotState; title: string; tags: ReactNode; meta: string; error?: boolean; children: ReactNode
}) {
  const { t } = usePanel()
  return <li className="dt-tunnels-row" data-tunnel-row={kind}>
    <StateDot state={dot} />
    <div className="dt-tunnels-main">
      <div className="dt-tunnels-title">
        <Tag tone="neutral">{t(`tunnelKind_${kind}`)}</Tag>
        <span className="dt-row-name">{title}</span>
        {tags}
      </div>
      <span className="dt-tunnels-meta dt-mono" data-problem={error || undefined} title={meta}>{meta}</span>
    </div>
    <div className="dt-tunnels-actions">{children}</div>
  </li>
}

export function TunnelsSettings() {
  const { t, call, notify, navigate, openVm } = usePanel()
  const { restarts } = usePanelData()
  const { data, error, reload } = usePoll(() => call('GET tunnels'), [call, restarts], 5_000, 'tunnels')
  const [filter, setFilter] = useState<Filter>('all')
  const [confirming, setConfirming] = useState(false)
  const act = useAction(async (work: () => Promise<string>) => { notify(await work()) },
    { reload: () => reload().catch(() => {}) })
  const stoppable = data ? data.previews.items.filter(item => !item.protected) : []
  const webhookCount = data?.webhook.mode === 'cloudflare' ? 1 : 0
  const stopTotal = webhookCount + stoppable.length
  useEffect(() => { if (!stopTotal) setConfirming(false) }, [stopTotal])
  if (!data) {
    if (!error) return <Hint>{t('loading')}</Hint>
    return <div className="dt-tunnels-bar" role="alert">
      <span className="dt-error">{errorText(error)}</span>
      <Button variant="outline" size="sm" onClick={() => { void reload() }}>{t('retry')}</Button>
    </div>
  }
  const { webhook, previews } = data
  const webhookLive = webhook.mode === 'cloudflare'
  const protectedCount = previews.items.length - stoppable.length
  const total = webhookCount + previews.items.length
  const cloudflared = webhook.cloudflaredAvailable && (!previews.configured || Boolean(previews.error) || previews.cloudflaredAvailable)
  const counts: Record<Filter, number> = { all: total, webhook: webhookCount, preview: previews.items.length }
  const copy = async (text: string) => {
    try { await copyText(text); return t('githubWebhookCopied') } catch { return t('tunnelCopyFailed', { url: text }) }
  }
  const stopAll = () => act.run(async () => {
    const result = await call('POST tunnels/stop-all')
    setConfirming(false)
    const parts = [t('tunnelStopAllDone', { previews: result.previewsStopped.length, webhook: result.webhookStopped ? 1 : 0 })]
    if (result.skippedProtected.length) parts.push(t('tunnelSkippedProtected', { count: result.skippedProtected.length }))
    if (result.errors.length) parts.push(t('tunnelStopErrors', { errors: result.errors.join(t('listSeparator')) }))
    return parts.join(' · ')
  })
  const mark = webhookMark(t, webhook)
  const showWebhook = webhookLive && filter !== 'preview'
  const shownPreviews = filter === 'webhook' ? [] : previews.items
  return <div className="dt-tunnels">
    <div className="dt-tunnels-bar">
      <Tag tone={cloudflared ? 'success' : 'warning'}>{t(cloudflared ? 'tunnelCloudflaredReady' : 'tunnelCloudflaredMissing')}</Tag>
      <span className="dt-count">{t('tunnelCounts', { total, webhook: webhookCount, previews: previews.items.length,
        max: previews.maxPreviews })}</span>
      <Button variant="outline" size="sm" className="dt-tunnels-stop-all" disabled={!stopTotal || act.busy}
        onClick={() => setConfirming(true)}>{t('tunnelStopAll')}</Button>
    </div>
    <div className="dt-tunnels-filters" role="group" aria-label={t('tunnelFilterLabel')}>
      {FILTERS.map(value => <Pill key={value} active={filter === value} onClick={() => setFilter(value)}>
        {t(`tunnelFilter_${value}`, { count: counts[value] })}</Pill>)}
    </div>
    {error && <div className="dt-tunnels-bar" role="alert">
      <span className="dt-error">{errorText(error)}</span>
      <Button variant="outline" size="sm" onClick={() => { void reload() }}>{t('retry')}</Button>
    </div>}
    {previews.error && <p className="dt-banner" role="status">{t('tunnelPreviewsError', { error: previews.error })}</p>}
    {showWebhook || shownPreviews.length ? <ul className="dt-tunnels-list">
      {showWebhook && <Row kind="webhook" dot={mark.dot} title="GitHub Webhook" tags={<Tag tone={mark.tone}>{mark.label}</Tag>}
        meta={webhook.error ?? webhook.callbackUrl ?? t('tunnelStarting')} error={Boolean(webhook.error)}>
        {webhook.callbackUrl && <Button variant="outline" size="sm" onClick={() => { void copy(webhook.callbackUrl!).then(notify) }}>
          {t('tunnelCopy')}</Button>}
        <Button variant="ghost" size="sm" onClick={() => navigate(sourceRoute('github', 'config'))}>{t('tunnelGoConfig')}</Button>
        <Button variant="outline" size="sm" disabled={act.busy} onClick={() => {
          void act.run(async () => { await call('POST tunnels/webhook/stop'); return t('tunnelWebhookStopped') })
        }}>{t('close')}</Button>
      </Row>}
      {shownPreviews.map(item => <Row key={item.id} kind="preview" dot={item.status === 'ready' ? 'done' : 'ongoing'}
        title={`${item.box} :${item.port}`} meta={previewMeta(t, item)}
        tags={<><Tag tone={item.status === 'ready' ? 'success' : 'info'}>{t(item.status === 'ready' ? 'tunnelPreviewOnline' : 'tunnelStarting')}</Tag>
          {item.protected && <Tag tone="outline">{t('tunnelProtected')}</Tag>}</>}>
        {!item.protected && <Button variant="outline" size="sm" disabled={!item.tunnelHost || act.busy} onClick={() => {
          void act.run(async () => {
            const { url } = await call('POST tunnels/previews/:id/links', { id: item.id,
              body: { ttlSeconds: null, confirm: true, reusable: true } })
            return copy(url)
          })
        }}>{t('tunnelCopyGuest')}</Button>}
        {openVm && <Button variant="ghost" size="sm" onClick={() => openVm(item.box, 'network')}>{t('tunnelGoVm')}</Button>}
        {!item.protected && <Button variant="outline" size="sm" disabled={act.busy} onClick={() => {
          void act.run(async () => {
            await call('DELETE tunnels/previews/:id', { id: item.id })
            return t('tunnelPreviewStopped', { name: `${item.box} :${item.port}` })
          })
        }}>{t('tunnelStop')}</Button>}
      </Row>)}
    </ul> : <div className="dt-tunnels-empty">
      <span>{t(filter === 'all' ? 'tunnelEmpty' : `tunnelEmpty_${filter}`)}</span>
      {filter !== 'preview' && <Button variant="ghost" size="sm" onClick={() => navigate(sourceRoute('github', 'config'))}>{t('tunnelGoGithub')}</Button>}
      {filter !== 'webhook' && <Button variant="ghost" size="sm" onClick={() => navigate({ page: 'vms' })}>{t('tunnelGoVms')}</Button>}
    </div>}
    {webhook.mode === 'manual' && filter !== 'preview' && <Hint>{t('tunnelWebhookManual')}</Hint>}
    <Hint>{t('tunnelQuickNote')}</Hint>
    <Modal open={confirming && stopTotal > 0} onClose={() => { if (!act.busy) setConfirming(false) }} title={t('tunnelStopAllTitle')} closeLabel={t('close')}
      footer={<>
        <Button variant="ghost" disabled={act.busy} onClick={() => setConfirming(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={act.busy} onClick={() => { void stopAll() }}>{t('tunnelStopAllConfirm')}</Button>
      </>}>
      <p className="dt-hint" data-stop-summary>{t('tunnelStopAllSummary', { webhook: webhookCount, previews: stoppable.length })}</p>
      {protectedCount > 0 && <p className="dt-hint" data-stop-protected>{t('tunnelStopAllProtected', { count: protectedCount })}</p>}
    </Modal>
  </div>
}

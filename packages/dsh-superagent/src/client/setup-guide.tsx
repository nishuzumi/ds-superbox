/** First-run Setup Guide: compact Overview banner (layer 1) and a three-step dialog (layer 2) for model, sources, and VM readiness. */
import { useCallback, useState, useSyncExternalStore, type ReactNode } from 'react'
import { usePoll } from './api.ts'
import { Button, Icon, Modal, Tag } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { settingsRoute, sourceRoute } from './route.ts'

/** Readiness summary that `GET overview` returns as `guide`. */
export interface GuideSummary {
  model: { ready: boolean; providerCount: number; defaultModel?: string; gatewaySynced: boolean }
  source: { ready: boolean; enabledCount: number; repoCount: number }
  vm: { ready: boolean; configured: boolean; runningCount: number; totalCount: number; perTicketEnabled: boolean }
  completedCount: number
  totalSteps: 3
}
type Step = 'model' | 'source' | 'vm'
const STEPS: readonly Step[] = ['model', 'source', 'vm']

/** Reads `guide` defensively: older servers omit it. */
export function readGuide(data: object | undefined): GuideSummary | undefined {
  if (!data || !('guide' in data) || !data.guide || typeof data.guide !== 'object') return undefined
  return data.guide as GuideSummary
}

const LOCAL_ONLY = 'dsh-superagent:guide-local-only'
const DISMISSED = 'dsh-superagent:guide-dismissed'
const FLAG_EVENT = 'dsh-superagent:guide-flag'
const readFlag = (key: string): boolean => { try { return localStorage.getItem(key) === '1' } catch { return false } }
const subscribeFlags = (onChange: () => void) => {
  window.addEventListener('storage', onChange); window.addEventListener(FLAG_EVENT, onChange)
  return () => { window.removeEventListener('storage', onChange); window.removeEventListener(FLAG_EVENT, onChange) }
}
/** A `localStorage` boolean shared live by every guide view in the page. */
function useFlag(key: string): [boolean, (next: boolean) => void] {
  const value = useSyncExternalStore(subscribeFlags, () => readFlag(key), () => false)
  const set = useCallback((next: boolean) => {
    try { if (next) localStorage.setItem(key, '1'); else localStorage.removeItem(key) } catch { /* storage unavailable: keep in-memory default */ }
    window.dispatchEvent(new Event(FLAG_EVENT))
  }, [key])
  return [value, set]
}

/** Per-step readiness after local preferences: "local workbench only" satisfies sources; without Truebot, the VM step needs nothing. */
function readiness(guide: GuideSummary, localOnly: boolean): Record<Step, boolean> {
  return { model: guide.model.ready, source: guide.source.ready || localOnly, vm: guide.vm.ready || !guide.vm.configured }
}
const effectiveCompletedCount = (ready: Record<Step, boolean>) => STEPS.filter(step => ready[step]).length

function Progress({ done, label }: { done: number; label: string }) {
  return <div className="dt-guide-progress" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={STEPS.length}
    aria-valuenow={done}><span style={{ width: `${(done / STEPS.length) * 100}%` }} /></div>
}

/** Overview banner: title, progress, three status tags, and two buttons; hidden once complete or dismissed. */
export function SetupGuideBanner({ guide }: { guide: GuideSummary | undefined }) {
  const { t } = usePanel()
  const [localOnly] = useFlag(LOCAL_ONLY)
  const [dismissed, setDismissed] = useFlag(DISMISSED)
  const [open, setOpen] = useState(false)
  if (!guide) return null
  const ready = readiness(guide, localOnly)
  const done = effectiveCompletedCount(ready)
  if (done === STEPS.length && !open) return null
  if (dismissed && !open) return null
  return <>
    {done < STEPS.length && !dismissed && <section className="dt-guide-banner" aria-label={t('guide.title')}>
      <div className="dt-guide-banner-head">
        <span className="dt-guide-banner-title">{t('guide.bannerTitle')}</span>
        <span className="dt-guide-count">{t('guide.progress', { done, total: STEPS.length })}</span>
      </div>
      <Progress done={done} label={t('guide.progressLabel')} />
      <div className="dt-guide-banner-foot">
        <span className="dt-guide-tags">{STEPS.map(step => <Tag key={step} tone={ready[step] ? 'success' : 'outline'}>
          {t(`guide.tag.${step}`)}</Tag>)}</span>
        <span className="dt-guide-actions">
          <Button variant="ghost" size="sm" onClick={() => setDismissed(true)}>{t('guide.dismiss')}</Button>
          <Button variant="primary" size="sm" aria-haspopup="dialog" onClick={() => setOpen(true)}>{t('guide.start')}</Button>
        </span>
      </div>
    </section>}
    <SetupGuideDialog open={open} onClose={() => setOpen(false)} />
  </>
}

/** Header button that reopens the guide at any time. */
export function SetupGuideButton() {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  return <>
    <Button variant="ghost" size="sm" icon={<Icon name="review" size={14} />} aria-haspopup="dialog"
      onClick={() => setOpen(true)}>{t('guide.open')}</Button>
    <SetupGuideDialog open={open} onClose={() => setOpen(false)} />
  </>
}

export function SetupGuideDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = usePanel()
  return <Modal className="dt-guide-modal" open={open} onClose={onClose} title={t('guide.title')} closeLabel={t('close')}
    description={t('guide.intro')}>
    {open && <GuideSteps onClose={onClose} />}
  </Modal>
}

function GuideSteps({ onClose }: { onClose: () => void }) {
  const { t, call, navigate, openVm, openModelSettings } = usePanel()
  const { data, error, reload } = usePoll(force => call('GET overview', force ? { query: { refresh: '1' } } : undefined), [], 5000, 'overview')
  const guide = readGuide(data)
  const [localOnly, setLocalOnly] = useFlag(LOCAL_ONLY)
  const [expanded, setExpanded] = useState<Step | null>()
  const [modelHint, setModelHint] = useState(false)
  const sync = useAction(async () => {
    if (guide?.vm.configured) await call('POST vms/sync-config')
    await reload(true)
  })
  const recheck = useAction(() => reload(true))
  if (!guide) return <p className={error ? 'dt-error' : 'dt-hint'} role="status">{error ? error.message : data ? t('guide.unavailable')
    : t('loading')}</p>
  const ready = readiness(guide, localOnly)
  const done = effectiveCompletedCount(ready)
  // Until the user toggles a step, open the first unfinished one.
  const current = expanded === undefined ? STEPS.find(step => !ready[step]) ?? null : expanded
  const go = (route: Parameters<typeof navigate>[0]) => { onClose(); navigate(route) }
  const toModels = async () => {
    const opened = await openModelSettings()
    if (opened) onClose(); else setModelHint(true)
  }
  const step = (id: Step, index: number, status: string, body: ReactNode) => {
    const isOpen = current === id
    return <li className="dt-guide-step" data-ready={ready[id] || undefined}>
      <button type="button" className="dt-guide-step-head" aria-expanded={isOpen} aria-controls={`dt-guide-${id}`}
        onClick={() => setExpanded(isOpen ? null : id)}>
        <span className="dt-guide-step-index" aria-hidden="true">{ready[id] ? <Icon name="decision" size={16} /> : index + 1}</span>
        <span className="dt-guide-step-title">{t(`guide.${id}.title`)}</span>
        <Tag tone={ready[id] ? 'success' : 'outline'}>{status}</Tag>
        <Icon name={isOpen ? 'chevron-up' : 'chevron-down'} size={14} />
      </button>
      {isOpen && <div id={`dt-guide-${id}`} className="dt-guide-step-body">{body}</div>}
    </li>
  }
  const { model, source, vm } = guide
  return <div className="dt-guide">
    <Progress done={done} label={t('guide.progressLabel')} />
    <ol className="dt-guide-steps">
      {step('model', 0, model.ready ? t('guide.ready') : t('guide.todo'), <>
        <p className="dt-hint">{t('guide.model.desc')}</p>
        <p className="dt-guide-facts">{t('guide.model.facts', { count: model.providerCount, model: model.defaultModel ?? t('empty') })}
          {' · '}{t(model.gatewaySynced ? 'guide.model.synced' : 'guide.model.unsynced')}</p>
        {modelHint && <p className="dt-banner" role="status">{t('guide.model.manual')}</p>}
        <div className="dt-guide-step-actions">
          <Button variant="primary" size="sm" icon={<Icon name="external" size={14} />} onClick={() => { void toModels() }}>
            {t('guide.model.open')}</Button>
          <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} disabled={sync.busy}
            className={sync.busy ? 'dt-btn-busy' : undefined} onClick={() => { void sync.run() }}>{t('guide.model.sync')}</Button>
        </div>
      </>)}
      {step('source', 1, source.ready ? t('guide.ready') : localOnly ? t('guide.source.local') : t('guide.todo'), <>
        <p className="dt-hint">{t('guide.source.desc')}</p>
        <p className="dt-guide-facts">{t('guide.source.facts', { sources: source.enabledCount, repos: source.repoCount })}</p>
        <div className="dt-guide-step-actions">
          <Button variant={source.ready || localOnly ? 'outline' : 'primary'} size="sm" icon={<Icon name="settings" size={14} />}
            onClick={() => go(sourceRoute())}>{t('guide.source.open')}</Button>
          {!source.ready && (localOnly
            ? <Button variant="ghost" size="sm" onClick={() => setLocalOnly(false)}>{t('guide.source.undoLocal')}</Button>
            : <Button variant="outline" size="sm" onClick={() => { setLocalOnly(true); go({ page: 'local' }) }}>
              {t('guide.source.localOnly')}</Button>)}
        </div>
      </>)}
      {step('vm', 2, !vm.configured ? t('guide.vm.hostMode') : vm.ready ? t('guide.ready') : t('guide.todo'), vm.configured ? <>
        <p className="dt-hint">{t('guide.vm.desc')}</p>
        <p className="dt-guide-facts">{t('guide.vm.facts', { running: vm.runningCount, total: vm.totalCount })}
          {' · '}{t(vm.perTicketEnabled ? 'guide.vm.perTicketOn' : 'guide.vm.perTicketOff')}</p>
        <div className="dt-guide-step-actions">
          <Button variant={vm.ready ? 'outline' : 'primary'} size="sm" icon={<Icon name="session" size={14} />}
            onClick={() => { if (openVm) { onClose(); openVm() } else go({ page: 'vms' }) }}>{t('guide.vm.open')}</Button>
          <Button variant="outline" size="sm" icon={<Icon name="settings" size={14} />}
            onClick={() => go(settingsRoute('execution'))}>{t('guide.vm.perTicket')}</Button>
        </div>
      </> : <p className="dt-hint">{t('guide.vm.hostDesc')}</p>)}
    </ol>
    <div className="dt-guide-footer">
      <Button variant="ghost" size="sm" icon={<Icon name="refresh" size={14} />} disabled={recheck.busy}
        onClick={() => { void recheck.run() }}>{t('guide.recheck')}</Button>
      <Button variant="primary" size="sm" onClick={onClose}>{t('close')}</Button>
    </div>
  </div>
}

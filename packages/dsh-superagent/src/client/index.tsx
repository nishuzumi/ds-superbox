/** Browser plugin entry point registering the sidebar icon, main management panel, and Plugin Manager config view. */
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarPanelIconOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { openKnownSession, SessionNavigationError } from '../navigation.ts'
import { App } from './app.tsx'
import type { VmOpenIntent, VmSubTab } from './provider.tsx'
import { PluginConfig, usePageForm } from './deployment.tsx'
import { startMirrorReadonly } from './mirror-readonly.ts'
import { en, zh } from './locales.ts'
import type { T } from './text.ts'

type ClientContext = Context & { sessions: ISessions }
const NS = 'dshSuperagent'
const PANEL_ID = 'dsh-superagent' as MainPanelId
const TRUEBOT_PANEL = 'dsh-truebot' as MainPanelId
const ENTRY = 'dsh-superagent'
const hasTruebotPanel = (ctx: ClientContext): boolean =>
  ctx.slots.entries('main').some(entry => entry.options.key === TRUEBOT_PANEL)

// DSH's settings shell (ui-settings-general) exposes no open-at-section API; drive its sidebar launcher/trigger and nav instead.
const SETTINGS_TRIGGER = /^(设置|Settings)\b/i
const MORE_TRIGGER = /^(更多|More|账户|Account)\b/i
const MODELS_NAV = /^(模型|Models?)$/i
const settingsDialog = () => document.querySelector<HTMLElement>('[role="dialog"][data-shortcut-modal="settings"]')
const waitFor = async <T,>(probe: () => T | null | undefined, timeoutMs = 1500): Promise<T | null> => {
  let found = probe()
  for (let waited = 0; !found && waited < timeoutMs; waited += 50) {
    const tick = Promise.withResolvers<void>()
    setTimeout(tick.resolve, 50)
    await tick.promise
    found = probe()
  }
  return found ?? null
}
/** Opens DSH Settings → Models; resolves `false` when the trigger, dialog, or Models row cannot be found. */
async function openModelSettings(): Promise<boolean> {
  try {
    let dialog = settingsDialog()
    if (!dialog) {
      const direct = [...document.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="dialog"]')]
        .find(button => SETTINGS_TRIGGER.test(button.getAttribute('aria-label')?.trim() ?? ''))
      if (direct) {
        direct.click()
      } else {
        const launcher = document.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"][data-signed-out]')
          ?? [...document.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]')]
            .find(button => MORE_TRIGGER.test((button.getAttribute('aria-label') || button.textContent || '').trim()))
        if (!launcher) return false
        launcher.click()
        const item = await waitFor(() => [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')]
          .find(el => SETTINGS_TRIGGER.test(el.textContent?.trim() ?? '')), 1000)
        if (!item) return false
        item.click()
      }
      dialog = await waitFor(settingsDialog, 1500)
      if (!dialog) return false
    }
    const row = [...dialog.querySelectorAll<HTMLButtonElement>('nav button')].find(button => MODELS_NAV.test(button.textContent?.trim() ?? ''))
    row?.click()
    return !!row
  } catch {
    return false
  }
}
function HammerIcon({ size }: SidebarPanelIconOwnerProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M6 3.5h9l3.5 1.75v2.5L15 9.5H6a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1z" /><path d="M10 9.5v10.25a1.75 1.75 0 0 0 3.5 0V9.5" /><path d="M10 15.5h3.5" />
  </svg>
}

/** Mounted panel wrapper; cancels any pending Session navigation when a new one starts or the panel unmounts. */
function Mounted({ ctx, t, pollCache }: { ctx: ClientContext; t: T; pollCache: Map<string, unknown> }) {
  const pending = useRef<AbortController>(undefined)
  useEffect(() => () => { pending.current?.abort() }, [])
  const openSession = useCallback(async (id: string) => {
    pending.current?.abort()
    const request = new AbortController(); pending.current = request
    try {
      await openKnownSession(ctx.sessions, id as SessionId, target => { ctx.uiWorkspace.openSession(target) }, request.signal)
    } catch (error) {
      if (error instanceof SessionNavigationError) throw new Error(t(error.code === 'not-ready' ? 'sessionListNotReady' : 'sessionNotListed'))
      throw error
    }
  }, [ctx, t])
  const subscribeMain = useCallback((onChange: () => void) => ctx.slots.subscribe('main', onChange), [ctx])
  const hasTruebot = useSyncExternalStore(subscribeMain, () => hasTruebotPanel(ctx))
  const openVm = useCallback((vmId?: string, subtab?: VmSubTab, intent?: VmOpenIntent) => {
    if (!hasTruebotPanel(ctx)) return
    const payload = { name: vmId ?? '', ...(subtab ? { subtab } : {}), ...(intent ?? {}) }
    ;(window as unknown as { __dshTruebotPendingVm?: typeof payload }).__dshTruebotPendingVm = payload
    window.dispatchEvent(new CustomEvent('dsh-truebot:open-vm', { detail: { name: vmId, subtab, ...(intent ?? {}) } }))
    const layout = ctx.get('layout') as { selectPanel?: (id: MainPanelId) => void } | undefined
    layout?.selectPanel?.(TRUEBOT_PANEL)
  }, [ctx])
  const form = usePageForm(ctx.get('configForms')?.get<Record<string, unknown>>(ENTRY))
  return <App t={t} openSession={openSession} openVm={hasTruebot ? openVm : undefined} openModelSettings={openModelSettings} deploymentForm={form}
    pollCache={pollCache} />
}
export const inject = ['slots', 'locale', 'sessions', 'uiWorkspace']
/** Registers the panel, sidebar icon, and Plugin Manager config view; `configForms` is optional (without it, machine settings are read-only). */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => startMirrorReadonly(document), 'dsh-superagent: VM Session mirrors are read only')
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-superagent: dictionaries')
  const pollCache = new Map<string, unknown>()
  const t = ctx.locale.bind(NS)
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => ({}) },
    (props: { t: T }) => <Mounted ctx={ctx} t={props.t} pollCache={pollCache} />))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 10, label: () => t('panel'), locale: NS }, HammerIcon))
  ctx.slots.inject('plugins.row.config', () => ctx.slots.register({ name: 'plugins.row.config', key: `ds-superbox#${ENTRY}`, locale: NS },
    (props: PluginConfigViewProps & { t: T }) => <PluginConfig t={props.t} view={props.view} form={props.form} />))
}

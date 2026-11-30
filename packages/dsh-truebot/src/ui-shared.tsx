import { useState, type KeyboardEvent, type ReactNode, type SelectHTMLAttributes } from 'react'
import { Button, Icon, Modal } from '../../dsh-superagent/src/client/controls.tsx'

export function Select({ style, className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className="tb-select-wrap" style={style}>
      <select className={className ? `dt-select ${className}` : 'dt-select'} {...rest}>
        {children}
      </select>
      <span className="tb-select-chevron" aria-hidden="true">
        <Icon name="chevron-down" size={14} />
      </span>
    </span>
  )
}

/** ISO timestamp → `YYYY-MM-DD HH:MM:SS`; missing → `—`. */
export function fmtTime(iso?: string | null): string {
  return iso ? iso.replace('T', ' ').slice(0, 19) : '—'
}

/** Clipboard write with `execCommand('copy')` fallback for plain-HTTP LAN origins where `navigator.clipboard` is unavailable. */
export async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* fallback below */
  }
  try {
    if (typeof document === 'undefined') return false
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    ta.style.pointerEvents = 'none'
    ta.style.left = '-9999px'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}
export const request = (prefix: string, marker: string) => async (method: string, path: string, body?: unknown): Promise<any> => {
  const res = await fetch(`${prefix}${path}`, {
    method,
    signal: AbortSignal.timeout(90_000),
    headers: { [marker]: '1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const value = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(String(value?.error ?? res.status))
  return value
}

export const api = request('/truebot/api/', 'x-truebot-request')

export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

export function EmptyState({ title, description, action }: { title: string; description?: string; action?: ReactNode }) {
  return (
    <div className="tb-empty">
      <p className="tb-empty-title">{title}</p>
      {description && <p className="tb-empty-desc">{description}</p>}
      {action && <div style={{ marginTop: 4 }}>{action}</div>}
    </div>
  )
}

export function FixedTabs<V extends string>({
  items,
  value,
  onChange,
  label,
  colWidth = 124,
  tabGroup,
}: {
  items: readonly { value: V; label: string; id: string; panelId: string }[]
  value: V
  onChange: (next: V) => void
  label: string
  colWidth?: number
  tabGroup: string
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const values = items.map(i => i.value)
    const index = values.indexOf(value)
    const steps: Record<string, number> = {
      ArrowRight: index + 1,
      ArrowLeft: index - 1,
      Home: 0,
      End: values.length - 1,
    }
    const next = steps[event.key]
    if (next === undefined) return
    event.preventDefault()
    const target = values[(next + values.length) % values.length]!
    onChange(target)
    const list = event.currentTarget
    requestAnimationFrame(() => list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus())
  }

  return (
    <div
      role="tablist"
      aria-label={label}
      className="tb-tabs"
      data-tb-tabs={tabGroup}
      style={{ gridTemplateColumns: `repeat(${items.length}, ${colWidth}px)` }}
      onKeyDown={onKeyDown}
    >
      {items.map(item => (
        <button
          key={item.value}
          type="button"
          role="tab"
          id={item.id}
          aria-controls={item.panelId}
          aria-selected={item.value === value}
          tabIndex={item.value === value ? 0 : -1}
          className="tb-tab"
          onClick={() => onChange(item.value)}
        >
          {item.label}
        </button>
      ))}
    </div>
  )
}

export function ConfirmModal({ title, text, onClose, onConfirm }: { title: string; text: string; onClose: () => void; onConfirm: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  return (
    <Modal
      open
      onClose={busy ? () => {} : onClose}
      title={title}
      closeLabel="关闭"
      description={text}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => {
              setBusy(true)
              setErr('')
              onConfirm()
                .then(onClose)
                .catch(e => { setErr(e instanceof Error ? e.message : String(e)); setBusy(false) })
            }}
          >
            {busy ? '处理中…' : '确定'}
          </Button>
        </>
      }
    >
      {err ? <p className="tb-err" role="alert">{err}</p> : undefined}
    </Modal>
  )
}


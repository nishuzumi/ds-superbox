/** Web preview (Quick Tunnel) and built-in desktop (noVNC) helpers: pure, DOM-free, shared by the console and its tests. */

export interface BoxPort { port: number; bind: string; loopbackOnly: boolean; kind: 'vnc' | 'http' }
export interface BoxPortsData { box: string; ports: BoxPort[]; vncAvailable: boolean }

export interface PreviewRecord {
  id: string
  box: string
  port: number
  status: 'starting' | 'ready'
  tunnelHost: string | null
  createdAt: number
  lastActivityAt: number
  /** `null` = never closes on idle (long-lived until stopped or the ticket is accepted). */
  idleTimeoutMs: number | null
}
export interface PreviewsData { previews: PreviewRecord[]; maxPreviews: number; cloudflaredAvailable: boolean }

export const VNC_DEFAULT_PORT = 5900

/** `/truebot/ws` path for the box's desktop; anything but an explicit control session is view-only. */
export function vncWsPath(box: string, port: number, viewOnly: boolean): string {
  const query = new URLSearchParams({ kind: 'vnc', box, port: String(port), viewOnly: viewOnly ? '1' : '0' })
  return `/truebot/ws?${query.toString()}`
}

export function vncWsUrl(location: { protocol: string; host: string }, box: string, port: number, viewOnly: boolean): string {
  return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${vncWsPath(box, port, viewOnly)}`
}

/** The desktop port to connect to: the first detected VNC listener, else the conventional :5900. */
export function vncPortOf(ports: BoxPortsData | undefined): number {
  return ports?.ports.find(p => p.kind === 'vnc')?.port ?? VNC_DEFAULT_PORT
}

/** 「桌面」 shows once a VNC server is detected, or after the person asked for it (「打开桌面」 / a jump to the tab). */
export function desktopTabVisible(box: { protected?: boolean; state: string }, ports: BoxPortsData | undefined, requested: boolean): boolean {
  if (box.protected || box.state !== 'running') return false
  return requested || Boolean(ports?.vncAvailable) || Boolean(ports?.ports.some(p => p.kind === 'vnc'))
}

/** Previews currently holding one of the global Quick Tunnel slots. */
export function activePreviews(data: PreviewsData | undefined): PreviewRecord[] {
  return data?.previews ?? []
}

export function previewCapReached(data: PreviewsData | undefined): boolean {
  return data ? activePreviews(data).length >= data.maxPreviews : false
}

export function capReachedText(max: number): string {
  return `已达上限（${max} 条），请先停止一个已有预览`
}

export interface PreviewRow {
  port: number
  kind: 'vnc' | 'http'
  /** Undefined when the port is known only from a preview (its server stopped listening). */
  bind?: { loopbackOnly: boolean; text: string }
  preview?: PreviewRecord
}

/** One row per port: detected listeners merged with this box's previews, ascending by port. */
export function previewRows(ports: BoxPortsData | undefined, data: PreviewsData | undefined, box: string): PreviewRow[] {
  const rows = new Map<number, PreviewRow>()
  for (const p of ports?.ports ?? []) {
    rows.set(p.port, { port: p.port, kind: p.kind, bind: { loopbackOnly: p.loopbackOnly, text: p.loopbackOnly ? '仅本机' : '全网卡' } })
  }
  for (const preview of data?.previews ?? []) {
    if (preview.box !== box) continue
    const row = rows.get(preview.port)
    if (row) row.preview = preview
    else rows.set(preview.port, { port: preview.port, kind: 'http', preview })
  }
  return [...rows.values()].sort((a, b) => a.port - b.port)
}

/** `idleTimeoutMs` → 「30 分钟无访问自动关闭」; none/non-positive → 「长期在线」. */
export function idleHint(idleTimeoutMs?: number | null): string {
  if (idleTimeoutMs == null || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return '长期在线'
  return `${Math.max(1, Math.round(idleTimeoutMs / 60_000))} 分钟无访问自动关闭`
}

const TUNNEL_TIMEOUT = /did not become healthy|timed? ?out|timeout|abort|超时/i
const TUNNEL_START = /did not report a tunnel url|could not start|exited during preview startup|cloudflared|trycloudflare|tunnel|dns|unavailable|隧道/i

/** A failed start, localized cleanly with the in-desktop fallback when the public tunnel itself is the problem. */
export function previewErrorText(message: string, port: number, cloudflaredAvailable = true, maxPreviews = 10): string {
  const base = message.trim() || '预览启动失败'
  if (/preview limit reached/i.test(base)) {
    const fromText = Number(/(\d+)/.exec(base)?.[1])
    return capReachedText(Number.isInteger(fromText) && fromText > 0 ? fromText : maxPreviews)
  }
  const fallback = `如已开启虚拟桌面，可在「桌面」内用盒内浏览器访问 http://localhost:${port}`
  if (!cloudflaredAvailable) return `公网隧道不可用；${fallback}`
  if (TUNNEL_TIMEOUT.test(base)) return `公网隧道建立超时（请稍后重试）；${fallback}`
  if (TUNNEL_START.test(base)) return `公网隧道启动失败（请稍后重试）；${fallback}`
  return base
}

/** A tab opened by `window.open('', '_blank')`; narrowed so tests can stand in for it. */
export interface PopupLike { opener: unknown; closed?: boolean; location: { href: string }; close(): void }

/**
 * Popup-blocker-safe open: `openWindow` runs synchronously (still inside the click's user activation), THEN the URL is awaited.
 * The blank tab is severed from this page (`opener = null`) and closed again if the URL cannot be had.
 * `blocked` means the browser refused the tab: show the URL as a link to click instead.
 */
export async function openWithPopup(
  openWindow: () => PopupLike | null,
  resolveUrl: () => Promise<string>,
): Promise<{ url: string; blocked: boolean }> {
  let popup: PopupLike | null = null
  try { popup = openWindow() } catch { popup = null }
  if (popup) popup.opener = null
  let url: string
  try {
    url = await resolveUrl()
  } catch (error) {
    try { popup?.close() } catch { /* already gone */ }
    throw error
  }
  if (!popup || popup.closed) return { url, blocked: true }
  popup.location.href = url
  return { url, blocked: false }
}

import { describe, expect, it, vi, type Mock } from 'vitest'
import {
  activePreviews, capReachedText, desktopTabVisible, idleHint, openWithPopup, previewCapReached, previewErrorText, previewRows, vncPortOf, vncWsPath, vncWsUrl,
  type BoxPortsData, type PopupLike, type PreviewRecord, type PreviewsData,
} from '../src/preview.ts'

const preview = (patch: Partial<PreviewRecord>): PreviewRecord => ({
  id: 'pv-1', box: 'vm2', port: 5173, tunnelHost: 'quiet-fox.trycloudflare.com', status: 'ready',
  createdAt: 1_764_288_000_000, lastActivityAt: 1_764_288_000_000, idleTimeoutMs: 1_800_000, ...patch,
})
const previewsOf = (list: PreviewRecord[], maxPreviews = 3): PreviewsData => ({ previews: list, maxPreviews, cloudflaredAvailable: true })
const ports: BoxPortsData = {
  box: 'vm2',
  vncAvailable: true,
  ports: [
    { port: 5900, bind: '127.0.0.1', loopbackOnly: true, kind: 'vnc' },
    { port: 5173, bind: '0.0.0.0', loopbackOnly: false, kind: 'http' },
  ],
}

function fakePopup(): PopupLike & { close: Mock<() => void> } {
  return { opener: { parent: true }, closed: false, location: { href: '' }, close: vi.fn() }
}

describe('previewRows', () => {
  it('merges listeners with this box\'s previews by port, ascending, keeping preview-only ports', () => {
    const rows = previewRows(ports, previewsOf([
      preview({ id: 'a', port: 5173 }),
      preview({ id: 'b', port: 8080, status: 'starting', tunnelHost: null }),
      preview({ id: 'c', box: 'other', port: 3000 }),
    ]), 'vm2')
    expect(rows.map(r => [r.port, r.kind, r.bind?.text ?? null, r.preview?.id ?? null])).toEqual([
      [5173, 'http', '全网卡', 'a'],
      [5900, 'vnc', '仅本机', null],
      [8080, 'http', null, 'b'],
    ])
  })

  it('is empty before anything has loaded', () => {
    expect(previewRows(undefined, undefined, 'vm2')).toEqual([])
  })
})

describe('preview cap', () => {
  it('counts starting and ready previews of every box against the global cap', () => {
    const data = previewsOf([preview({ id: 'a' }), preview({ id: 'b', box: 'x', status: 'starting' })])
    expect(activePreviews(data).map(p => p.id)).toEqual(['a', 'b'])
    expect(previewCapReached(data)).toBe(false)
    expect(previewCapReached({ ...data, maxPreviews: 2 })).toBe(true)
    expect(previewCapReached(undefined)).toBe(false)
    expect(capReachedText(3)).toBe('已达上限（3 条），请先停止一个已有预览')
  })
})

describe('preview copy', () => {
  it('rounds the idle timeout to whole minutes, or reports long-lived', () => {
    expect(idleHint(1_800_000)).toBe('30 分钟无访问自动关闭')
    expect(idleHint(10_000)).toBe('1 分钟无访问自动关闭')
    expect(idleHint(null)).toBe('长期在线')
    expect(idleHint(0)).toBe('长期在线')
  })

  it('localizes tunnel failures cleanly with the in-desktop fallback', () => {
    expect(previewErrorText('cloudflared tunnel did not become healthy', 5173)).toBe('公网隧道建立超时（请稍后重试）；如已开启虚拟桌面，可在「桌面」内用盒内浏览器访问 http://localhost:5173')
    expect(previewErrorText('cloudflared could not start', 5173)).toBe('公网隧道启动失败（请稍后重试）；如已开启虚拟桌面，可在「桌面」内用盒内浏览器访问 http://localhost:5173')
    expect(previewErrorText('preview limit reached (max 3)', 5173)).toBe('已达上限（3 条），请先停止一个已有预览')
    expect(previewErrorText('preview limit reached', 5173, true, 7)).toBe('已达上限（7 条），请先停止一个已有预览')
    expect(previewErrorText('preview limit reached', 5173)).toBe('已达上限（10 条），请先停止一个已有预览')
    expect(previewErrorText('nothing listens on 8080', 8080, false)).toBe('公网隧道不可用；如已开启虚拟桌面，可在「桌面」内用盒内浏览器访问 http://localhost:8080')
    expect(previewErrorText('nothing listens on 8080', 8080)).toBe('nothing listens on 8080')
    expect(previewErrorText('  ', 3000)).toBe('预览启动失败')
  })
})

describe('openWithPopup', () => {
  it('opens and severs the tab before awaiting the link, then points it there', async () => {
    const popup = fakePopup()
    const link = Promise.withResolvers<string>()
    const pending = openWithPopup(() => popup, () => link.promise)
    // Still inside the click: the tab exists and has no way back to this page, but has nowhere to go yet.
    expect(popup.opener).toBeNull()
    expect(popup.location.href).toBe('')
    link.resolve('https://quiet-fox.trycloudflare.com/?__sa_preview=one-time')
    await expect(pending).resolves.toEqual({ url: 'https://quiet-fox.trycloudflare.com/?__sa_preview=one-time', blocked: false })
    expect(popup.location.href).toBe('https://quiet-fox.trycloudflare.com/?__sa_preview=one-time')
    expect(popup.close).not.toHaveBeenCalled()
  })

  it('closes the blank tab again when the link cannot be had', async () => {
    const popup = fakePopup()
    await expect(openWithPopup(() => popup, async () => { throw new Error('tunnel unavailable') })).rejects.toThrow('tunnel unavailable')
    expect(popup.close).toHaveBeenCalledOnce()
    expect(popup.location.href).toBe('')
  })

  it('reports a blocked or already closed tab so the page can offer the link instead', async () => {
    await expect(openWithPopup(() => null, async () => 'https://a/')).resolves.toEqual({ url: 'https://a/', blocked: true })
    await expect(openWithPopup(() => { throw new Error('blocked') }, async () => 'https://b/')).resolves.toEqual({ url: 'https://b/', blocked: true })
    const closed = { ...fakePopup(), closed: true }
    await expect(openWithPopup(() => closed, async () => 'https://c/')).resolves.toEqual({ url: 'https://c/', blocked: true })
    expect(closed.location.href).toBe('')
  })
})

describe('desktop (noVNC)', () => {
  it('builds the bridge URL: view-only unless control is asked for, ws/wss by page protocol', () => {
    expect(vncWsPath('vm2', 5900, true)).toBe('/truebot/ws?kind=vnc&box=vm2&port=5900&viewOnly=1')
    expect(vncWsPath('vm2', 5901, false)).toBe('/truebot/ws?kind=vnc&box=vm2&port=5901&viewOnly=0')
    expect(vncWsUrl({ protocol: 'https:', host: 'dsh.test' }, 'vm2', 5900, true)).toBe('wss://dsh.test/truebot/ws?kind=vnc&box=vm2&port=5900&viewOnly=1')
    expect(vncWsUrl({ protocol: 'http:', host: '192.0.2.10:3095' }, 'vm2', 5900, false)).toBe('ws://192.0.2.10:3095/truebot/ws?kind=vnc&box=vm2&port=5900&viewOnly=0')
  })

  it('connects to the detected VNC port, else :5900', () => {
    expect(vncPortOf({ ...ports, ports: [{ port: 5901, bind: '0.0.0.0', loopbackOnly: false, kind: 'vnc' }] })).toBe(5901)
    expect(vncPortOf({ box: 'vm2', ports: [], vncAvailable: false })).toBe(5900)
    expect(vncPortOf(undefined)).toBe(5900)
  })

  it('shows「桌面」for a running, editable box once VNC is detected or the person asked for it', () => {
    const running = { state: 'running' }
    const none: BoxPortsData = { box: 'vm2', ports: [], vncAvailable: false }
    expect(desktopTabVisible(running, ports, false)).toBe(true)
    expect(desktopTabVisible(running, { ...none, ports: [{ port: 5901, bind: '0.0.0.0', loopbackOnly: false, kind: 'vnc' }] }, false)).toBe(true)
    expect(desktopTabVisible(running, none, false)).toBe(false)
    expect(desktopTabVisible(running, undefined, true)).toBe(true)
    expect(desktopTabVisible({ state: 'exited' }, ports, true)).toBe(false)
    expect(desktopTabVisible({ state: 'running', protected: true }, ports, true)).toBe(false)
  })
})

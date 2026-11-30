import { useEffect, useRef, useState } from 'react'
import type RFB from '@novnc/novnc/lib/rfb.js'
import { Button, Modal, SegmentedControl, StateDot, TextArea, type DotState } from '../../dsh-superagent/src/client/controls.tsx'
import { vncWsUrl } from './preview.ts'
import { copyTextSafe } from './ui-shared.tsx'

type VncState = 'connecting' | 'connected' | 'disconnected' | 'error'
type ScaleMode = 'fit' | 'actual'

const SCALE_OPTIONS = [{ value: 'fit', label: '自适应' }, { value: 'actual', label: '1:1' }] as const
const DOT: Record<VncState, DotState> = { connecting: 'ongoing', connected: 'done', disconnected: 'idle', error: 'error' }
const OVERLAY_TITLE: Record<Exclude<VncState, 'connected'>, string> = { connecting: '正在连接桌面…', disconnected: '桌面已断开', error: '无法连接桌面' }

/**
 * noVNC's RFB, loaded on first use: its module probes the DOM as it initialises, and most visits never open a desktop.
 * The bundle inlines it (`codeSplitting: false`); Node's ESM interop wraps a CommonJS module once more, hence the unwrap.
 */
async function loadRfb(): Promise<typeof RFB> {
  const [mod, logMod] = await Promise.all([
    import('@novnc/novnc/lib/rfb.js') as Promise<{ default: typeof RFB | { default: typeof RFB } }>,
    import('@novnc/novnc/lib/util/logging.js') as Promise<{ initLogging?: (level?: 'none') => void; default?: { initLogging?: (level?: 'none') => void } }>,
  ])
  // On plain-HTTP LAN deployments, noVNC logs a spurious console.error on every connect; UI error states are handled via RFB events.
  if (typeof window !== 'undefined' && !window.isSecureContext) {
    ;(logMod.initLogging ?? logMod.default?.initLogging)?.('none')
  }
  return 'default' in mod.default ? mod.default.default : mod.default
}

/** Built-in desktop: view-only by default; 「接管控制」 reconnects with input allowed (the gateway drops input frames otherwise). */
export function VncDesktopView({ box, port }: { box: string; port: number }) {
  const stageRef = useRef<HTMLDivElement>(null)
  const screenRef = useRef<HTMLDivElement>(null)
  const rfbRef = useRef<RFB | null>(null)
  const [viewOnly, setViewOnly] = useState(true)
  const [scale, setScale] = useState<ScaleMode>('fit')
  const scaleRef = useRef(scale)
  scaleRef.current = scale
  const [state, setState] = useState<VncState>('connecting')
  const [detail, setDetail] = useState('')
  const [seq, setSeq] = useState(0)
  const [fullscreen, setFullscreen] = useState(false)
  const [clipOpen, setClipOpen] = useState(false)
  const [remoteClip, setRemoteClip] = useState('')
  const [outgoing, setOutgoing] = useState('')
  const [clipMsg, setClipMsg] = useState('')

  useEffect(() => {
    const screen = screenRef.current
    if (!screen) return
    let disposed = false
    let failed = false
    let rfb: RFB | null = null
    const fail = (text: string) => { failed = true; setState('error'); setDetail(text) }
    setState('connecting')
    setDetail(viewOnly ? '观战模式（只读）' : '接管控制模式')
    loadRfb().then(RfbClient => {
      if (disposed) return
      rfb = new RfbClient(screen, vncWsUrl(window.location, box, port, viewOnly), { shared: true, wsProtocols: ['binary'] })
      rfb.viewOnly = viewOnly
      rfb.scaleViewport = scaleRef.current === 'fit'
      rfb.resizeSession = false
      rfb.background = '#0f1115'
      rfb.addEventListener('connect', () => { if (!disposed) { setState('connected'); setDetail('') } })
      rfb.addEventListener('disconnect', event => {
        if (disposed || failed) return
        const clean = Boolean((event as CustomEvent<{ clean?: boolean }>).detail?.clean)
        setState(clean ? 'disconnected' : 'error')
        setDetail(clean ? '连接已关闭，可点「重连」' : '连接中断或被拒绝：请确认盒内 VNC 服务已启动')
      })
      rfb.addEventListener('credentialsrequired', () => {
        if (disposed) return
        fail('该桌面要求 VNC 密码，内置桌面暂不支持密码登录')
        rfb?.disconnect()
      })
      rfb.addEventListener('securityfailure', event => {
        if (!disposed) fail(`安全协商失败：${(event as CustomEvent<{ reason?: string }>).detail?.reason || '服务器拒绝'}`)
      })
      rfb.addEventListener('clipboard', event => {
        if (!disposed) setRemoteClip(String((event as CustomEvent<{ text?: string }>).detail?.text ?? ''))
      })
      rfbRef.current = rfb
    }).catch(error => {
      if (!disposed) fail(`桌面客户端加载失败：${error instanceof Error ? error.message : String(error)}`)
    })
    return () => {
      disposed = true
      rfbRef.current = null
      try { rfb?.disconnect() } catch { /* already closed */ }
    }
  }, [box, port, viewOnly, seq])

  useEffect(() => {
    if (rfbRef.current) rfbRef.current.scaleViewport = scale === 'fit'
  }, [scale])

  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === stageRef.current)
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
    else void stageRef.current?.requestFullscreen?.().catch(() => {})
  }

  const sendClipboard = () => {
    const rfb = rfbRef.current
    if (!rfb || viewOnly || state !== 'connected' || !outgoing) return
    rfb.clipboardPasteFrom(outgoing)
    setClipMsg('已发送到桌面剪贴板')
  }

  return (
    <div className="tb-card tb-vnc" data-truebot-desktop={box}>
      <div className="tb-vnc-bar">
        <div className="tb-vnc-title">
          <span className="tb-vnc-dot"><StateDot state={DOT[state]} /></span>
          <span>桌面</span>
          <span className="tb-mono tb-muted">:{port}</span>
          <span className="tb-vnc-mode" data-mode={viewOnly ? 'view' : 'control'} data-truebot-vnc-mode={viewOnly ? 'view' : 'control'}>
            {viewOnly ? '观战中' : '你正在操作'}
          </span>
          <span className="tb-vnc-status dt-hint">{state === 'connected' ? (viewOnly ? '只读观看，不会向桌面发送任何输入' : '键鼠输入会发送到盒内桌面') : detail}</span>
        </div>
        <div className="tb-head-actions">
          <Button
            variant={viewOnly ? 'outline' : 'primary'}
            size="sm"
            className="tb-vnc-mode-btn"
            data-truebot-vnc-toggle=""
            onClick={() => setViewOnly(v => !v)}
          >
            {viewOnly ? '接管控制' : '切回观战'}
          </Button>
          <SegmentedControl label="桌面缩放" className="tb-vnc-scale" options={SCALE_OPTIONS} value={scale} onChange={setScale} />
          <Button variant="ghost" size="sm" onClick={() => { setClipMsg(''); setClipOpen(true) }}>剪贴板</Button>
          <Button variant="ghost" size="sm" className="tb-vnc-fs-btn" onClick={toggleFullscreen}>{fullscreen ? '退出全屏' : '全屏'}</Button>
          <Button variant="outline" size="sm" onClick={() => setSeq(n => n + 1)}>重连</Button>
        </div>
      </div>

      <div ref={stageRef} className="tb-vnc-stage" data-state={state}>
        <div ref={screenRef} className="tb-vnc-screen" />
        {state !== 'connected' && (
          <div className="tb-vnc-overlay" role={state === 'error' ? 'alert' : 'status'}>
            <StateDot state={DOT[state]} />
            <p className="tb-vnc-overlay-title">{OVERLAY_TITLE[state]}</p>
            <p className="tb-vnc-overlay-desc">{detail}</p>
            {state !== 'connecting' && <Button variant="outline" size="sm" onClick={() => setSeq(n => n + 1)}>重连</Button>}
          </div>
        )}
      </div>

      <Modal
        open={clipOpen}
        onClose={() => setClipOpen(false)}
        title="桌面剪贴板"
        closeLabel="关闭"
        className="tb-modal"
        footer={
          <>
            <Button variant="ghost" onClick={() => setClipOpen(false)}>关闭</Button>
            <Button variant="primary" disabled={viewOnly || state !== 'connected' || !outgoing} onClick={sendClipboard}>发送到桌面</Button>
          </>
        }
      >
        <div className="tb-form">
          <label className="tb-field">
            <span>桌面内最近复制的文字</span>
            <TextArea readOnly rows={4} value={remoteClip} placeholder="在桌面内复制文字后会出现在这里" />
          </label>
          <div className="tb-inline">
            <Button
              variant="outline"
              size="sm"
              disabled={!remoteClip}
              onClick={() => { void copyTextSafe(remoteClip).then(ok => setClipMsg(ok ? '已复制到本机剪贴板' : '复制失败，请手动选中上方文字复制')) }}
            >
              复制到本机
            </Button>
            {clipMsg && <span className="tb-ok" role="status">{clipMsg}</span>}
          </div>
          <label className="tb-field">
            <span>发送到桌面剪贴板</span>
            <TextArea rows={4} value={outgoing} disabled={viewOnly} onChange={e => setOutgoing(e.target.value)} placeholder="粘贴要发送到盒内桌面的文字" />
          </label>
          {viewOnly && <p className="dt-hint">观战模式不会向桌面发送任何内容；请先「接管控制」。</p>}
        </div>
      </Modal>
    </div>
  )
}

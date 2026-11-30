// The subset of @novnc/novnc 1.5.0's (untyped, CommonJS) RFB client this console uses; see its docs/API.md.
declare module '@novnc/novnc/lib/rfb.js' {
  export interface RfbOptions { shared?: boolean; credentials?: { username?: string; password?: string; target?: string }; wsProtocols?: string[] }
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, urlOrChannel: string | WebSocket, options?: RfbOptions)
    viewOnly: boolean
    scaleViewport: boolean
    clipViewport: boolean
    resizeSession: boolean
    focusOnClick: boolean
    background: string
    qualityLevel: number
    compressionLevel: number
    disconnect(): void
    focus(): void
    clipboardPasteFrom(text: string): void
    sendCtrlAltDel(): void
  }
}

declare module '@novnc/novnc/lib/util/logging.js' {
  export function initLogging(level?: 'debug' | 'info' | 'warn' | 'error' | 'none'): void
}

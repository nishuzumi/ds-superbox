/**
 * DSH 0.2.1-rc.5's composer as it is in a Session: the composer bar's slot holds one root with the
 * input card (text box, add, access mode, model, send) and the dock (DSH's ActivityPill, UsagePill and ContextMeter).
 */
export const COMPOSER_HTML = `<div data-slot="conversation.composer"><div data-slot="conversation.input.dock"></div>
<div data-slot="conversation.composer.bar"><div class="uV2eYG_root">
  <div class="uV2eYG_card" data-composer-card="true">
    <div contenteditable="true" role="textbox" data-composer-input="true" aria-label="发消息或创建任务"></div>
    <button type="button" aria-label="添加文件或调用指令"></button><input type="file" hidden>
    <button type="button" aria-label="访问模式，当前：工作区内修改"></button><button type="button" aria-label="选择模型"></button>
    <button type="button" aria-label="发送消息"></button>
  </div>
  <div class="uV2eYG_dock" data-composer-dock="true"><div data-slot="conversation.composer.dock">
    <span data-composer-stat="activity"><button type="button" aria-haspopup="dialog" aria-label="1 轮 10 步">1 轮 10 步</button></span>
    <span data-composer-stat="usage"><button type="button" aria-haspopup="dialog" aria-label="175K tok · 缓存命中 98%">175K tok</button></span></div>
    <span class="JObwrW_root"><button type="button" aria-haspopup="dialog" aria-label="上下文已用 2%">2%</button></span>
  </div>
</div></div></div>`
/** Whether `element` is laid out: neither it nor any ancestor has display none (as jsdom computes it from the page's styles). */
export const shown = (element: Element | null): boolean => {
  for (let e = element; e; e = e.parentElement) if (getComputedStyle(e).display === 'none') return false
  return element !== null
}

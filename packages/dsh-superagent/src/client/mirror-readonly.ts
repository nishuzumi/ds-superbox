/**
 * A VM's Session mirror (vm-mirror.ts) is read only in this DSH's own Session view: while the open Session's header names
 * the mirror preset, the composer's input card is hidden (the text box, add, access mode, model and send are all in it).
 * DSH's status dock under it stays (11-18): its turns and steps, token usage and context occupancy, each opening a read-only
 * dialog, as in any Session. A message for the worker goes from the ticket's page and steers its running turn.
 */
const ATTR = 'data-dsh-superagent-mirror'
const CSS = `html[${ATTR}] [data-composer-card] { display: none !important; }`
const MIRROR = /dsh-superagent VM 会话镜像/

export function startMirrorReadonly(doc: Document): () => void {
  const style = doc.createElement('style')
  style.setAttribute('data-dsh-superagent-mirror-style', '')
  style.textContent = CSS
  doc.head.append(style)
  const update = () => {
    const header = doc.querySelector('[data-slot="conversation.session.header"]')
    const mirror = !!header && MIRROR.test(header.textContent ?? '')
    if (mirror !== doc.documentElement.hasAttribute(ATTR)) doc.documentElement.toggleAttribute(ATTR, mirror)
  }
  const watch = new MutationObserver(update)
  watch.observe(doc.body, { childList: true, subtree: true, characterData: true })
  update()
  return () => { watch.disconnect(); style.remove(); doc.documentElement.removeAttribute(ATTR) }
}

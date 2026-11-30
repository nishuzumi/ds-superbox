// @vitest-environment jsdom
/** A VM Session's mirror is read only (src/client/mirror-readonly.ts): its input is hidden, DSH's status dock stays (11-18). */
import { afterEach, expect, it } from 'vitest'
import { startMirrorReadonly } from '../src/client/mirror-readonly.ts'
import { COMPOSER_HTML, shown } from './fixtures/composer-dom.ts'

afterEach(() => { document.head.innerHTML = ''; document.body.innerHTML = ''; document.documentElement.removeAttribute('data-dsh-superagent-mirror') })
const header = (preset: string) => `<div data-slot="conversation.session.header">mini-test · ${preset}</div>`

it('in a mirror hides everything that types or sends, and keeps DSH\'s status dock with its three dialogs (11-18)', () => {
  document.body.innerHTML = header('dsh-superagent VM 会话镜像') + COMPOSER_HTML
  const stop = startMirrorReadonly(document)
  expect(document.documentElement.hasAttribute('data-dsh-superagent-mirror')).toBe(true)
  for (const label of ['发消息或创建任务', '添加文件或调用指令', '访问模式，当前：工作区内修改', '选择模型', '发送消息'])
    expect(shown(document.querySelector(`[aria-label="${label}"]`)), label).toBe(false)
  expect(shown(document.querySelector('[data-composer-dock]'))).toBe(true)
  expect([...document.querySelectorAll('[data-composer-dock] button[aria-haspopup=dialog]')].filter(shown).map(b => b.getAttribute('aria-label')))
    .toEqual(['1 轮 10 步', '175K tok · 缓存命中 98%', '上下文已用 2%'])
  stop()
  expect(shown(document.querySelector('[aria-label="发送消息"]'))).toBe(true)
})
it('changes nothing in a Session that is not a mirror', () => {
  document.body.innerHTML = header('superagent-worker') + COMPOSER_HTML
  const stop = startMirrorReadonly(document)
  expect(shown(document.querySelector('[aria-label="发送消息"]'))).toBe(true)
  expect(shown(document.querySelector('[data-composer-dock]'))).toBe(true)
  stop()
})

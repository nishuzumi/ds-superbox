// @vitest-environment jsdom
// Settings › Public tunnels.
import { expect, it, onTestFinished, vi } from 'vitest'
import type { GithubWebhookStatusView, VmPreviewTunnelView } from '../src/app/api.ts'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, remount, all, find, click, at } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
const webhook: GithubWebhookStatusView = { mode: 'cloudflare', status: 'ready', callbackUrl: 'https://hook.trycloudflare.com/github',
  cloudflaredAvailable: true, secretConfigured: true, lastDeliveryAt: null, lastEvent: null, events: [], deliveryCount: 0,
  repoHooks: [{ repository: 'acme/app', status: 'synced' }] }
const preview = (id: string, extra: Partial<VmPreviewTunnelView> = {}): VmPreviewTunnelView => ({ id, box: 'vm1', port: 5173,
  status: 'ready', tunnelHost: `${id}.trycloudflare.com`, createdAt: 0, lastActivityAt: 0, idleTimeoutMs: null, protected: false, ...extra })
function previews(items: VmPreviewTunnelView[], error?: string) {
  server.tunnelPreviews = { configured: true, cloudflaredAvailable: true, maxPreviews: 10, items, ...error ? { error } : {} }
}
function clipboard() {
  const writeText = vi.fn(async (_text: string) => {})
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  onTestFinished(() => { Reflect.deleteProperty(navigator, 'clipboard') })
  return writeText
}
const open = async () => { at({ page: 'settings', query: { group: 'tunnels' } }); await mount() }
const rows = (kind: string) => all(`[data-tunnel-row="${kind}"]`)
const inRow = (row: HTMLElement, label: string) => [...row.querySelectorAll('button')].find(button => button.textContent === label)
const toast = () => document.querySelector('.dt-toast')?.textContent

it('shows the counts and filters the list by kind', async () => {
  server.githubWebhook = webhook
  previews([preview('p1', { idleTimeoutMs: 600_000 }), preview('p2', { status: 'starting', tunnelHost: null })])
  await open()
  expect(document.querySelector('.dt-settings-title')?.textContent).toBe(zh['settingsGroup.tunnels'])
  expect(document.querySelector('.dt-tunnels-bar .dt-count')?.textContent).toBe('活跃隧道 3 条 · Webhook 1/1 · VM 预览 2/10')
  expect(rows('webhook')[0]!.textContent).toContain(zh.tunnelWebhookConnected)
  expect(rows('preview').map(row => row.querySelector('.dt-tunnels-meta')?.textContent))
    .toEqual(['https://p1.trycloudflare.com · 10 分钟无访问自动关闭', zh.tunnelStarting])
  expect(rows('preview')[0]!.textContent).toContain(zh.tunnelPreviewOnline)
  await click('Webhook (1)')
  expect([rows('webhook').length, rows('preview').length]).toEqual([1, 0])
  await click('VM 预览 (2)')
  expect([rows('webhook').length, rows('preview').length]).toEqual([0, 2])
  await click('全部 (3)')
  expect(rows('preview')).toHaveLength(2)
})

it('copies, configures and closes the webhook tunnel', async () => {
  const writeText = clipboard()
  server.githubWebhook = webhook
  await open()
  await click(inRow(rows('webhook')[0]!, zh.tunnelCopy)!)
  expect(writeText).toHaveBeenCalledWith(webhook.callbackUrl)
  expect(toast()).toBe(zh.githubWebhookCopied)
  await click(inRow(rows('webhook')[0]!, zh.close)!)
  expect(server.requests.some(request => request.method === 'POST' && request.path === 'tunnels/webhook/stop')).toBe(true)
  expect(rows('webhook')).toHaveLength(0)
  server.githubWebhook = webhook
  at({ page: 'settings', query: { group: 'tunnels' } }); await remount()
  await click(inRow(rows('webhook')[0]!, zh.tunnelGoConfig)!)
  expect(document.querySelector('[data-source-detail="github"]')).not.toBeNull()
})

it('copies a reusable guest link, opens the VM and stops one preview', async () => {
  const writeText = clipboard()
  server.openVmEnabled = true
  previews([preview('p1'), preview('p2')])
  await open()
  await click(inRow(rows('preview')[0]!, zh.tunnelCopyGuest)!)
  expect(server.requests.find(request => request.path === 'tunnels/previews/p1/links')?.body)
    .toEqual({ ttlSeconds: null, confirm: true, reusable: true })
  expect(writeText).toHaveBeenCalledWith('https://p1.trycloudflare.com/guest')
  await click(inRow(rows('preview')[0]!, zh.tunnelGoVm)!)
  expect(server.openedVms.at(-1)).toEqual({ vmId: 'vm1', subtab: 'network' })
  await click(inRow(rows('preview')[1]!, zh.tunnelStop)!)
  expect(server.requests.some(request => request.method === 'DELETE' && request.path === 'tunnels/previews/p2')).toBe(true)
  expect(rows('preview')).toHaveLength(1)
})

it('tells the address to copy by hand when the clipboard refuses', async () => {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new Error('denied') } }, configurable: true })
  onTestFinished(() => { Reflect.deleteProperty(navigator, 'clipboard') })
  server.githubWebhook = webhook
  await open()
  await click(inRow(rows('webhook')[0]!, zh.tunnelCopy)!)
  expect(toast()).toBe(`无法写入剪贴板，请手动复制：${webhook.callbackUrl}`)
})

it('keeps protected previews read-only and skips them when stopping all', async () => {
  server.githubWebhook = webhook
  server.openVmEnabled = true
  previews([preview('p1'), preview('p2', { protected: true })])
  await open()
  const guarded = rows('preview')[1]!
  expect(guarded.textContent).toContain(zh.tunnelProtected)
  expect([...guarded.querySelectorAll('button')].map(button => button.textContent)).toEqual([zh.tunnelGoVm])
  await click(zh.tunnelStopAll)
  expect(document.querySelector('[data-stop-summary]')?.textContent).toBe('将关闭 1 条 Webhook 隧道和 1 条 VM 预览。')
  expect(document.querySelector('[data-stop-protected]')?.textContent).toBe('1 条受保护 VM 预览会被跳过，保持不变。')
  await click(find(zh.tunnelStopAllConfirm, '.dt-modal button'))
  expect(server.requests.some(request => request.method === 'POST' && request.path === 'tunnels/stop-all')).toBe(true)
  expect(toast()).toBe('已停止 Webhook 1 条、VM 预览 1 条 · 跳过受保护预览 1 条')
  expect(rows('webhook')).toHaveLength(0)
  expect(rows('preview')).toHaveLength(1)
  expect(find(zh.tunnelStopAll).hasAttribute('disabled')).toBe(true)
})

it('shows a failing preview read beside the webhook row, and an empty state when nothing runs', async () => {
  server.githubWebhook = webhook
  server.tunnelPreviews = { configured: true, cloudflaredAvailable: false, maxPreviews: 0, items: [], error: 'VM control unreachable' }
  await open()
  expect(document.querySelector('.dt-tunnels-bar')?.textContent).toContain(zh.tunnelCloudflaredReady)
  expect(document.querySelector('.dt-banner')?.textContent).toBe('VM 预览状态读取失败：VM control unreachable')
  expect(rows('webhook')).toHaveLength(1)
  await click('VM 预览 (0)')
  expect(document.querySelector('.dt-tunnels-empty')?.textContent).toContain(zh.tunnelEmpty_preview)
  expect(document.querySelector('.dt-tunnels-empty')?.textContent).not.toContain(zh.tunnelGoGithub)
  server.githubWebhook = { ...webhook, mode: 'manual', callbackUrl: 'https://hub.example.com/github' }
  previews([])
  at({ page: 'settings', query: { group: 'tunnels' } }); await remount()
  expect(document.querySelector('.dt-tunnels-empty')?.textContent).toContain(zh.tunnelEmpty)
  expect(find(zh.tunnelStopAll).hasAttribute('disabled')).toBe(true)
  expect(document.body.textContent).toContain(zh.tunnelWebhookManual)
  await click(find(zh.tunnelGoVms, '.dt-tunnels-empty button'))
  expect(document.querySelector('.dt-settings')).toBeNull()
})

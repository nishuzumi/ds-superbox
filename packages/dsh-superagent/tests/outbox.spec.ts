/** Outbox delivery when processing is paused or a Source kind registers late. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { OutboundMessage } from '../src/core/index.ts'
import { Outbox, type OutboxHost } from '../src/app/outbox.ts'
import { Commands } from '../src/infra/commands.ts'
import type { SourceKind } from '../src/sources/kind.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
async function at(ms: number) {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms })
  try { await h.runtime.pump(); await h.runtime.sendReplies() } finally { vi.useRealTimers() }
}

it('holds every message while processing is paused, and sends it once processing resumes', async () => {
  const lark = vi.mocked(Commands.prototype.lark)
  await h.runtime.settings.pause(true, 'panel')
  lark.mockClear()
  h.runtime.outbox.send({ id: 'held', channel: feishu('1', 'x').channel!, text: '已合并。', kind: 'notice' })
  await h.runtime.sendReplies()
  expect([h.runtime.outbox.status('held'), lark.mock.calls.length]).toEqual(['pending', 0])
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.sendReplies()
  expect(h.runtime.outbox.status('held')).toBe('sent')
  expect(JSON.stringify(lark.mock.calls)).toContain('已合并。')
})

it('keeps a message for a Source that is not installed waiting, and sends it once the Source\'s kind registers', async () => {
  const sent: OutboundMessage[] = []
  const probe: SourceKind<Record<string, never>> = { kind: 'probe', title: { zh: '探针', en: 'Probe' }, description: { zh: '', en: '' }, health: [],
    schema: z.object({}).strict(), fields: [],
    channel: { send: async (_host, message) => { sent.push(message); return 'sent' }, link: () => ({ url: '', label: { zh: '探针', en: 'Probe' } }) } }
  h.runtime.outbox.send({ id: 'waiting', channel: { source: 'probe', thread: 'probe:1', address: {} }, text: 'Done', kind: 'reply' })
  await h.runtime.sendReplies()
  expect([h.runtime.outbox.status('waiting'), h.runtime.health.reply?.state]).toEqual(['pending', 'ready'])
  h.runtime.sources.register(probe)
  // A message whose Source was not installed is tried again after 5 seconds.
  await at(5000)
  expect([h.runtime.outbox.status('waiting'), sent.map(message => message.id)]).toEqual(['sent', ['waiting']])
})

it('delivers only redacted text to an external source', async () => {
  const channel = feishu('1', 'x').channel!
  const text = 'value=synthetic-sensitive-value'
  const receipt = { id: 'redacted', channel, kind: 'reply', status: 'pending', text } as const
  const redactOutbound = vi.fn(async () => 'value=[redacted]')
  const send = vi.fn(async () => 'sent' as const)
  const effects = { handle: vi.fn() } as unknown as OutboxHost['effects']
  new Outbox({
    store: { atomic: h.runtime.store.atomic.bind(h.runtime.store), receipts: {
      ...h.runtime.store.receipts, get: vi.fn().mockReturnValue(receipt), behind: vi.fn().mockReturnValue(false), settle: vi.fn(),
    } },
    effects, sources: { instance: h.runtime.sources.instance.bind(h.runtime.sources), channelAllowed: () => true, validateOutbound: () => {}, send }, commands: h.runtime.commands,
    paused: () => false, repository: () => 'acme/widgets', redactOutbound,
  })
  await vi.mocked(effects.handle).mock.calls[0]![1]({}, receipt.id)
  expect(redactOutbound).toHaveBeenCalledWith(text, 'acme/widgets')
  expect(send).toHaveBeenCalledExactlyOnceWith({ ...receipt, text: 'value=[redacted]' }, h.runtime.commands)
})

it('rejects outbound messages that fail source pre-enqueue validation without saving a receipt', () => {
  let limit = 10
  const probe: SourceKind<Record<string, never>> = {
    kind: 'limited',
    title: { zh: '限长', en: 'Limited' },
    description: { zh: '', en: '' },
    health: [],
    schema: z.object({}).strict(),
    fields: [],
    channel: {
      validate: message => {
        if ((message.kind === 'reply' || message.kind === 'acknowledgement') && message.text.length > limit) {
          throw new Error(`Reply exceeds ${limit} characters`)
        }
      },
      replyHint: () => `Limited channel: at most ${limit} characters.`,
      send: async () => 'sent',
      link: () => ({ url: '', label: { zh: '限长', en: 'Limited' } }),
    },
  }
  h.runtime.sources.register(probe)
  expect(h.runtime.sources.channelHints()).toEqual(['Limited channel: at most 10 characters.'])
  const channel = { source: 'limited', thread: 'limited:1', address: {} }
  expect(() => h.runtime.outbox.send({ id: 'too-long-reply', channel, text: '12345678901', kind: 'reply' })).toThrow('Reply exceeds 10 characters')
  expect(h.runtime.outbox.status('too-long-reply')).toBeUndefined()
  expect(() => h.runtime.outbox.send({ id: 'too-long-ack', channel, text: '12345678901', kind: 'acknowledgement' })).toThrow('Reply exceeds 10 characters')
  expect(h.runtime.outbox.status('too-long-ack')).toBeUndefined()
  h.runtime.outbox.send({ id: 'ok-notice', channel, text: '12345678901', kind: 'notice' })
  expect(h.runtime.outbox.status('ok-notice')).toBe('pending')
  h.runtime.outbox.send({ id: 'ok-reply', channel, text: '1234567890', kind: 'reply' })
  expect(h.runtime.outbox.status('ok-reply')).toBe('pending')
  // Duplicate retries of an already-recorded message stay idempotent even if the live limit drops later.
  limit = 5
  expect(() => h.runtime.outbox.send({ id: 'ok-reply', channel, text: '1234567890', kind: 'reply' })).not.toThrow()
  expect(h.runtime.outbox.status('ok-reply')).toBe('pending')
  limit = 10

  const trigger = feishu('2', 'check limits')
  h.runtime.engine.receive(trigger)
  const ticket = h.runtime.engine.decide(trigger.id, { kind: 'accept', title: 'Check limits', name: 'check-limits', scope: 'check limits', reason: 'explicit' }).ticketId!
  expect(h.runtime.sessions.workerSystem(h.runtime.store.tickets.get(ticket)!)).toContain(
    '## Channel reply limits\n- Limited channel: at most 10 characters.',
  )
})

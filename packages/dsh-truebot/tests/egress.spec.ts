import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  EGRESS_NO_FILTER, NetworkTrafficPanel, egressBuckets, egressPath, egressView, egressWindow, groupTargetsByDomain, rootDomainOf,
  type EgressData, type EgressEvent, type EgressTargetSummary,
} from '../src/client.tsx'

const event = (patch: Partial<EgressEvent>): EgressEvent => ({
  at: '2026-11-27T01:00:00Z', box: 'vm1', ip: '172.31.0.11', kind: 'domain', action: 'allow', method: 'GET',
  target: 'https://api.github.com/repos', host: 'api.github.com', rule: 'github', status: 200, ms: 42, reason: null, ...patch,
})
const target = (patch: Partial<EgressTargetSummary>): EgressTargetSummary => ({
  target: 't', host: 'h', kind: 'domain', count: 1, allowed: 1, denied: 0, boxes: ['vm1'], lastStatus: 200, lastAt: '2026-11-27T01:00:00Z', ...patch,
})

describe('egressPath', () => {
  it('sends only the filters that narrow the log', () => {
    expect(egressPath(EGRESS_NO_FILTER, 200)).toBe('egress?limit=200')
    expect(egressPath({ ...EGRESS_NO_FILTER, box: 'vm1', action: 'deny', kind: 'inject', q: '  api.openai.com/v1?x=1&y ' }, 150))
      .toBe('egress?box=vm1&action=deny&kind=inject&q=api.openai.com%2Fv1%3Fx%3D1%26y&limit=150')
  })

  it('adds target, the [from, to) slice and the bucket window', () => {
    const from = '2026-11-27T00:00:00.000Z', to = '2026-11-27T04:00:00.000Z'
    const path = egressPath({ ...EGRESS_NO_FILTER, from, to }, 200, { target: 'api.github.com/repos', window: { from: '2026-11-26T04:00:00.000Z', to, slices: 6 } })
    const params = new URLSearchParams(path.slice('egress?'.length))
    expect(Object.fromEntries(params)).toEqual({
      target: 'api.github.com/repos', from, to, windowFrom: '2026-11-26T04:00:00.000Z', windowTo: to, slices: '6', limit: '200',
    })
    expect(egressPath(EGRESS_NO_FILTER, 10, { window: egressWindow('all', Date.parse(to)) })).toBe('egress?slices=6&limit=10')
  })
})

describe('rootDomainOf / groupTargetsByDomain', () => {
  it('reduces hosts to their registrable domain, keeping routes and IPs whole', () => {
    expect(rootDomainOf('api.github.com:443', 'domain')).toBe('github.com')
    expect(rootDomainOf('objects.githubusercontent.com', 'inject')).toBe('githubusercontent.com')
    expect(rootDomainOf('www.bbc.co.uk', 'domain')).toBe('bbc.co.uk')
    expect(rootDomainOf('a.b.ne.jp', 'domain')).toBe('b.ne.jp')
    expect(rootDomainOf('10.0.0.5:8080', 'domain')).toBe('10.0.0.5')
    expect(rootDomainOf('2001:db8::1', 'domain')).toBe('2001:db8::1')
    expect(rootDomainOf('[2001:DB8::1]:443', 'domain')).toBe('2001:db8::1')
    expect(rootDomainOf('models.gw.local', 'route')).toBe('models.gw.local')
  })

  it('groups targets under their root domain, busiest first, mixing kinds and boxes', () => {
    const groups = groupTargetsByDomain([
      target({ target: 'api.github.com/repos', host: 'api.github.com', kind: 'inject', count: 3, allowed: 3, boxes: ['vm1'], lastAt: '2026-11-27T01:00:00Z' }),
      target({ target: 'evil.example:443', host: 'evil.example', count: 4, allowed: 0, denied: 4 }),
      target({ target: 'github.com:443', host: 'github.com', count: 5, allowed: 4, denied: 1, boxes: ['vm2'], lastAt: '2026-11-27T02:00:00Z' }),
      target({ target: 'x', host: 'ignored.example', rootDomain: 'server.example', count: 1 }),
    ])
    expect(groups.map(g => g.rootDomain)).toEqual(['github.com', 'evil.example', 'server.example'])
    expect(groups[0]).toMatchObject({ kind: 'mixed', count: 8, allowed: 7, denied: 1, boxes: ['vm1', 'vm2'], lastAt: '2026-11-27T02:00:00Z' })
    expect(groups[0]!.paths.map(p => p.target)).toEqual(['github.com:443', 'api.github.com/repos'])
    expect(groups[1]).toMatchObject({ kind: 'domain', denied: 4 })
  })
})

describe('egressBuckets', () => {
  it('splits the window into equal half-open slices', () => {
    const window = egressWindow('1h', Date.parse('2026-11-27T02:00:00Z'))
    const buckets = egressBuckets([
      event({ at: '2026-11-27T01:00:00Z' }),
      event({ at: '2026-11-27T01:09:59Z', action: 'deny' }),
      event({ at: '2026-11-27T01:10:00Z' }),
      event({ at: '2026-11-27T02:00:00Z' }),
      event({ at: '2026-11-27T00:59:59Z' }),
    ], window)
    expect(buckets).toHaveLength(6)
    expect(buckets[0]).toEqual({ from: '2026-11-27T01:00:00.000Z', to: '2026-11-27T01:10:00.000Z', count: 2, allowed: 1, denied: 1 })
    expect(buckets[1]!.count).toBe(1)
    expect(buckets.at(-1)!.to).toBe('2026-11-27T02:00:00.000Z')
    expect(buckets.reduce((n, b) => n + b.count, 0)).toBe(3)
  })

  it('starts「全部」at the oldest event, keeps burst keys unique, and yields nothing without events', () => {
    const window = egressWindow('all', Date.parse('2026-11-27T06:00:00Z'))
    expect(egressBuckets([event({ at: '2026-11-27T00:00:00Z' })], window)[0]).toMatchObject({ from: '2026-11-27T00:00:00.000Z', to: '2026-11-27T01:00:00.000Z', count: 1 })
    expect(egressBuckets([], window)).toEqual([])
    const burst = egressBuckets(
      [event({ at: '2026-11-27T00:00:00.000Z' }), event({ at: '2026-11-27T00:00:00.001Z' })],
      { from: '2026-11-27T00:00:00.000Z', to: '2026-11-27T00:00:00.002Z', slices: 6 },
    )
    expect(burst).toHaveLength(2)
    expect(new Set(burst.map(b => b.from)).size).toBe(2)
  })
})

describe('egressView', () => {
  const events = [
    event({ at: '2026-11-27T01:00:01Z', target: 'https://api.github.com/repos' }),
    event({ at: '2026-11-27T01:00:03Z', box: 'vm2', action: 'deny', target: 'https://evil.example/x', host: 'evil.example', rule: null, reason: 'not allowlisted', status: 403 }),
    event({ at: '2026-11-27T01:00:02Z', kind: 'route', target: 'http://gw/models/v1/chat', host: 'gw', rule: 'model-magpie' }),
  ]

  it('prefers the server summary and sorts targets by request count', () => {
    const data: EgressData = {
      events,
      summary: {
        total: 90, allowed: 80, denied: 10, uniqueTargets: 2,
        byTarget: [target({ target: 'b', count: 5 }), target({ target: 'a', kind: 'route', count: 85 })],
      },
    }
    const view = egressView(data, EGRESS_NO_FILTER, null)
    expect(view.summary.total).toBe(90)
    expect(view.targets.map(t => t.target)).toEqual(['a', 'b'])
    expect(view.events.map(e => e.at)).toEqual(['2026-11-27T01:00:03Z', '2026-11-27T01:00:02Z', '2026-11-27T01:00:01Z'])
    expect(view.legacy).toBe(false)
  })

  it('filters events client-side (incl. the [from, to) slice) and counts a summary when the server sent none', () => {
    const view = egressView({ events }, { ...EGRESS_NO_FILTER, action: 'allow', q: 'GITHUB' }, null)
    expect(view.events.map(e => e.target)).toEqual(['https://api.github.com/repos'])
    expect(view.summary).toMatchObject({ total: 1, allowed: 1, denied: 0, uniqueTargets: 1 })
    expect(egressView({ events }, { ...EGRESS_NO_FILTER, box: 'vm2' }, null).summary).toMatchObject({ total: 1, denied: 1 })
    const sliced = egressView({ events }, { ...EGRESS_NO_FILTER, from: '2026-11-27T01:00:02Z', to: '2026-11-27T01:00:03Z' }, null)
    expect(sliced.events.map(e => e.at)).toEqual(['2026-11-27T01:00:02Z'])
  })

  it('narrows events to one target, matching route/inject query strings', () => {
    const withQuery = [
      event({ kind: 'inject', at: '2026-11-27T01:00:00.123Z', target: 'api.github.com/repos/o/r?ref=main' }),
      event({ kind: 'inject', at: '2026-11-27T01:00:00Z', target: 'api.github.com/repos/o/r?ref=dev' }),
    ]
    const drilled = egressView({ events: withQuery }, EGRESS_NO_FILTER, 'api.github.com/repos/o/r')
    expect(drilled.targets).toHaveLength(1)
    expect(drilled.targets[0]!.lastAt).toBe('2026-11-27T01:00:00.123Z')
    expect(drilled.events.map(e => e.at)).toEqual(['2026-11-27T01:00:00.123Z', '2026-11-27T01:00:00Z'])
  })

  it('recomputes summary client-side when server summary belongs to an older query', () => {
    const data: EgressData = { events, summary: { total: 90, allowed: 80, denied: 10, uniqueTargets: 2, byTarget: [] } }
    expect(egressView(data, { ...EGRESS_NO_FILTER, box: 'vm2' }, null, false).summary).toMatchObject({ total: 1, allowed: 0, denied: 1, uniqueTargets: 1 })
  })

  it('reads legacy denies as deny events when the gateway reports no events', () => {
    const data: EgressData = {
      denies: [
        { at: '2026-11-27T01:00:00Z', source: '172.31.0.11', box: 'vm1', method: 'CONNECT', target: 'evil.example:443', status: 403, reason: 'blocked' },
        { at: '2026-11-27T01:00:05Z', source: '172.31.0.12', box: 'vm2', path: 'evil.example:443', reason: 'blocked' },
      ],
    }
    const view = egressView(data, EGRESS_NO_FILTER, null)
    expect(view.legacy).toBe(true)
    expect(view.targets[0]).toMatchObject({ target: 'evil.example:443', count: 2, boxes: ['vm1', 'vm2'], lastAt: '2026-11-27T01:00:05Z' })
    expect(egressView(data, { ...EGRESS_NO_FILTER, action: 'allow' }, null).events).toEqual([])
  })
})

describe('NetworkTrafficPanel', () => {
  const now = new Date().toISOString()
  const longUrl = `https://api.github.com/repos/org/repo/contents/${'deep/'.repeat(40)}file.ts`
  const initial: EgressData = {
    events: [
      event({ at: now, target: longUrl }),
      event({ at: now, target: 'https://raw.githubusercontent.com/x', host: 'raw.githubusercontent.com' }),
    ],
  }
  const tables = (html: string) => html.match(/<table /g)?.length ?? 0

  it('global view: VM picker, source-VM column, KPIs and exactly one tree table of collapsed domains', () => {
    const html = renderToStaticMarkup(createElement(NetworkTrafficPanel, { boxes: ['vm1', 'vm2'], initial }))
    expect(html).toContain('全部 VM')
    expect(html).toContain('<option value="vm2">vm2</option>')
    expect(html).toContain('来源 VM')
    expect(html).not.toContain('data-truebot-time-slices')
    expect(html).not.toContain('全时段')
    expect(html).toContain('2 域 · 2 路径')
    expect(html).toContain('公网访问')
    expect(tables(html)).toBe(1)
    expect(html).toContain('data-truebot-traffic-targets=""')
    expect(html).not.toContain('data-truebot-traffic-log=""')
    expect(html).toContain('aria-expanded="false" data-truebot-domain="github.com"')
    expect(html).toContain('data-truebot-domain="githubusercontent.com"')
    expect(html).not.toContain('tb-tree-child')
    expect(html).not.toContain('data-truebot-traffic-drawer')
  })

  it('VM-scoped view hides the VM picker/column and shows the neutral zero deny tone', () => {
    const html = renderToStaticMarkup(createElement(NetworkTrafficPanel, { box: 'vm1', initial }))
    expect(html).not.toContain('全部 VM')
    expect(html).not.toContain('来源 VM')
    expect(html).toContain('data-tone="deny" data-zero="true"')
    expect(html).toContain('tb-table tb-table-fixed')
  })

  it('shows the unfiltered empty copy when there is no traffic', () => {
    const html = renderToStaticMarkup(createElement(NetworkTrafficPanel, { box: 'vm1', initial: { events: [] } }))
    expect(html).toContain('暂无网络请求记录')
    expect(tables(html)).toBe(0)
  })
})

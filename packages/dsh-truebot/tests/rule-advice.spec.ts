import { describe, expect, it } from 'vitest'
import { parseCreateRuleDraft, reconcileRecommendedRules, type RulePolicy } from '../src/templates.js'

const policy: RulePolicy = {
  groups: { 'pkg-npm': { rules: ['npm'], description: 'npm registry' } },
  domains: {
    npm: { hosts: ['registry.npmjs.org'] },
    'public-web': { hosts: ['*'], ports: [443, 80] },
    'cdn-play': { hosts: ['*.playwright.dev'] },
    'gh-raw': { hosts: ['github.com'], ports: [443] },
    pinned: { hosts: ['api.example.com'], ports: [8443] },
  },
}

describe('reconcileRecommendedRules', () => {
  it('reuses existing names and covering rules, skips group duplicates & GitHub-shadowing hosts, creates the rest unchecked', () => {
    const items = reconcileRecommendedRules(
      policy,
      ['pkg-npm', 'unknown'],
      [
        { name: 'npm-dup', hosts: ['registry.npmjs.org'], ports: [80] },
        { name: 'pw', hosts: ['cdn.playwright.dev'], ports: [80] },
        { name: 'pinned', hosts: ['api.example.com'], ports: [443] },
        { name: 'gh', hosts: ['github.com'] },
        { name: 'any', hosts: ['foo.org'], ports: [80] },
      ],
      true,
    )
    expect(items.map(i => [i.kind, i.name, i.defaultChecked])).toEqual([
      ['reuse', 'pkg-npm', true],
      ['reuse', 'cdn-play', true],
      ['create', 'pinned-2', false],
      ['create', 'any', false],
    ])
  })

  it('reuses an uninjected GitHub rule when the session is not GitHub-bound', () => {
    const items = reconcileRecommendedRules(policy, [], [{ name: 'gh', hosts: ['GitHub.com'] }], false)
    expect(items[0]).toMatchObject({ kind: 'reuse', existingName: 'gh-raw', coveredNote: '已由 gh-raw 覆盖 · 直接复用' })
  })
})

describe('parseCreateRuleDraft', () => {
  const opts = { taken: new Set(['cdn-play']), isGithubBound: true }
  it('parses hosts including multi-label wildcards and codeload.github.com, defaults ports to 443', () => {
    expect(parseCreateRuleDraft({ name: 'pw', hostsText: '*.playwright.dev, codeload.github.com', portsText: '' }, opts)).toEqual({
      name: 'pw',
      hosts: ['*.playwright.dev', 'codeload.github.com'],
      ports: [443],
    })
  })
  it.each([
    ['cdn-play', 'a.com', '443'],
    ['web-docs', 'a.com', '443'],
    ['ok', '*', '443'],
    ['ok', '*.com', '443'],
    ['ok', 'foo.a', '443'],
    ['ok', 'foo.1a', '443'],
    ['ok', '10.0.0.1', '443'],
    ['ok', 'localhost', '443'],
    ['ok', 'api.github.com', '443'],
    ['ok', '*.github.com', '443'],
    ['ok', 'a.com', '70000'],
    ['ok', 'a.com', '1,2,3,4,5,6,7,8,9'],
    ['ok', '', '443'],
  ])('rejects %s / %s / %s', (name, hostsText, portsText) => {
    expect(parseCreateRuleDraft({ name, hostsText, portsText }, opts)).toHaveProperty('error')
  })
})

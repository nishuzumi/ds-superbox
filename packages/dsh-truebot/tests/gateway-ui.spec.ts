import { describe, expect, it } from 'vitest'
import { filterEnvEntries, isRepoSlug, repoEnvKeyError, repoOptions, syncText, type RepoEnvPublicEntry } from '../src/repo-envs.tsx'
import { exampleModel, modelPreview, parseList, splitAllowed } from '../src/llm-gateway.tsx'

const entry = (key: string, sensitive: boolean, note?: string): RepoEnvPublicEntry =>
  ({ key, sensitive, note, hasValue: true, preview: sensitive ? '••••••' : 'v', valueLength: 8, redactable: sensitive, updatedAt: '' })

describe('repo env panel helpers', () => {
  it('rejects keys the proxy would reject, including reserved names', () => {
    expect(repoEnvKeyError('DATABASE_URL')).toBe('')
    expect(repoEnvKeyError('lower')).not.toBe('')
    expect(repoEnvKeyError('1ABC')).not.toBe('')
    expect(repoEnvKeyError('LLM_KEY')).toContain('保留')
    expect(repoEnvKeyError('GITHUB_TOKEN')).toContain('保留')
  })

  it('accepts only owner/repo slugs and merges repo sources without duplicates', () => {
    expect(isRepoSlug('acme/app')).toBe(true)
    expect(isRepoSlug('acme/..')).toBe(false)
    expect(isRepoSlug('acme')).toBe(false)
    expect(repoOptions(['b/x', 'a/y'], [null, 'a/y', 'bad'], [undefined])).toEqual(['a/y', 'b/x'])
  })

  it('filters by security level and searches key or note', () => {
    const list = [entry('API_URL', false, 'staging'), entry('DEMO_KEY', true)]
    expect(filterEnvEntries(list, 'sensitive', '').map(e => e.key)).toEqual(['DEMO_KEY'])
    expect(filterEnvEntries(list, 'all', 'STAG').map(e => e.key)).toEqual(['API_URL'])
  })

  it('reports failed box syncs as an error notice', () => {
    expect(syncText({ syncedBoxes: ['vm1', 'vm2'], failedBoxes: [] }, '已保存')).toEqual({ kind: 'ok', text: '已保存并同步至 2 台运行中 VM' })
    expect(syncText({ syncedBoxes: [], failedBoxes: ['vm3'] }, '已保存').kind).toBe('err')
  })
})

describe('llm gateway panel helpers', () => {
  it('parses model lists without blanks or duplicates', () => {
    expect(parseList('gpt-5, deepseek/*\n gpt-5 ,')).toEqual(['gpt-5', 'deepseek/*'])
  })

  it('previews a few models and counts the rest', () => {
    expect(modelPreview(['a', 'b', 'c', 'd', 'e'], 3)).toEqual({ shown: ['a', 'b', 'c'], rest: 2 })
    expect(modelPreview(['a'])).toEqual({ shown: ['a'], rest: 0 })
  })

  it('picks the snippet model: first allowed, then upstream default, then first model, then fallback', () => {
    const up = { models: ['m1', 'm2'], defaultModel: 'm2' }
    expect(exampleModel(['picked'], up)).toBe('picked')
    expect(exampleModel([], up)).toBe('m2')
    expect(exampleModel([], { models: ['m1'], defaultModel: null })).toBe('m1')
    expect(exampleModel([], undefined)).toBe('gpt-5-mini')
  })

  it('splits a saved whitelist into checkable upstream models and manual extras', () => {
    expect(splitAllowed(['m1', 'custom', 'm3'], ['m1', 'm2', 'm3'])).toEqual({ checked: ['m1', 'm3'], extra: ['custom'] })
    expect(splitAllowed(['x'], [])).toEqual({ checked: [], extra: ['x'] })
  })
})

import { describe, expect, it, vi } from 'vitest'
import { boundRepoBadge, finishTemplateCommit, primaryCommitAction } from '../src/templates.js'

describe('primaryCommitAction', () => {
  it('binds per-ticket repositories as their ephemeral template, shared ones via a new VM, and only commits otherwise', () => {
    expect(primaryCommitAction({ repository: 'org/a', vmMode: 'per-ticket', template: 'sa-repo:0' })).toBe('bind-per-ticket')
    expect(primaryCommitAction({ repository: 'org/a', vmMode: 'shared' })).toBe('bind-shared-vm')
    expect(primaryCommitAction({ repository: 'org/a' })).toBe('bind-shared-vm')
    expect(primaryCommitAction(undefined)).toBe('commit-only')
  })
})

describe('boundRepoBadge', () => {
  it('names the binding mode when every repository shares it and lists each repository with its mode', () => {
    expect(boundRepoBadge([
      { repository: 'org/a', vmMode: 'per-ticket', template: 'sa-tpl-x:v1' },
      { repository: 'org/b', vmMode: 'per-ticket', template: 'sa-tpl-x:v1' },
    ])).toEqual({ label: '临时 VM · 2 仓', title: 'org/a · 临时 VM\norg/b · 临时 VM' })
    expect(boundRepoBadge([{ repository: 'org/c', template: 'sa-tpl-x:v1' }]))
      .toEqual({ label: '默认模版 · 1 仓', title: 'org/c · 长驻默认' })
    expect(boundRepoBadge([
      { repository: 'org/a', vmMode: 'per-ticket', template: 'sa-tpl-x:v1' },
      { repository: 'org/c', vmMode: 'shared', template: 'sa-tpl-x:v1' },
    ])).toEqual({ label: '绑定 2 仓', title: 'org/a · 临时 VM\norg/c · 长驻默认' })
  })
})

describe('finishTemplateCommit', () => {
  it('binds per-ticket repositories via PUT repos/policy preserving optional fields without opening NewVmModal', async () => {
    const superagentCall = vi.fn(async () => ({ policy: {}, revision: 2 }))
    const reload = vi.fn(async () => {})
    const onCreateVmWithTemplate = vi.fn()
    const notice = await finishTemplateCommit({
      committedImage: 'sa-tpl-magpie:v1',
      action: 'bind-per-ticket',
      repoPolicy: { repository: 'org/magpie', vmMode: 'per-ticket', ephemeralMax: 4, autoPreview: 'private' },
      superagentCall,
      reload,
      onCreateVmWithTemplate,
    })
    expect(superagentCall).toHaveBeenCalledWith('PUT', 'repos/policy', {
      repository: 'org/magpie',
      vmMode: 'per-ticket',
      ephemeralMax: 4,
      autoPreview: 'private',
      template: 'sa-tpl-magpie:v1',
    })
    expect(reload).toHaveBeenCalledTimes(1)
    expect(onCreateVmWithTemplate).not.toHaveBeenCalled()
    expect(notice).toEqual({ tone: 'success', text: '已固化 sa-tpl-magpie:v1 并绑定为 org/magpie 的每工单临时 VM 模版' })
  })

  it('binds shared repositories and opens NewVmModal with the committed image', async () => {
    const superagentCall = vi.fn(async () => ({ policy: {}, revision: 3 }))
    const reload = vi.fn(async () => {})
    const onCreateVmWithTemplate = vi.fn()
    const notice = await finishTemplateCommit({
      committedImage: 'sa-tpl-shared:v1',
      action: 'bind-shared-vm',
      repoPolicy: { repository: 'org/shared' },
      superagentCall,
      reload,
      onCreateVmWithTemplate,
    })
    expect(superagentCall).toHaveBeenCalledWith('PUT', 'repos/policy', {
      repository: 'org/shared',
      template: 'sa-tpl-shared:v1',
    })
    expect(onCreateVmWithTemplate).toHaveBeenCalledWith('sa-tpl-shared:v1', 'org/shared')
    expect(notice).toBeNull()
  })

  it('skips PUT repos/policy on commit-only', async () => {
    const superagentCall = vi.fn()
    const reload = vi.fn(async () => {})
    const onCreateVmWithTemplate = vi.fn()
    const notice = await finishTemplateCommit({
      committedImage: 'sa-tpl-only:v1',
      action: 'commit-only',
      repoPolicy: undefined,
      superagentCall,
      reload,
      onCreateVmWithTemplate,
    })
    expect(superagentCall).not.toHaveBeenCalled()
    expect(reload).toHaveBeenCalledTimes(1)
    expect(onCreateVmWithTemplate).not.toHaveBeenCalled()
    expect(notice).toBeNull()
  })

  it('catches PUT repos/policy errors without throwing back into CommitTemplateModal', async () => {
    const superagentCall = vi.fn(async () => { throw new Error('409 conflict') })
    const reload = vi.fn(async () => {})
    const onCreateVmWithTemplate = vi.fn()
    const notice = await finishTemplateCommit({
      committedImage: 'sa-tpl-err:v1',
      action: 'bind-per-ticket',
      repoPolicy: { repository: 'org/err', vmMode: 'per-ticket' },
      superagentCall,
      reload,
      onCreateVmWithTemplate,
    })
    expect(reload).toHaveBeenCalledTimes(1)
    expect(onCreateVmWithTemplate).not.toHaveBeenCalled()
    expect(notice).toEqual({
      tone: 'error',
      text: '模版 sa-tpl-err:v1 已保存，但自动绑定仓库 org/err 失败：409 conflict。可前往 Superagent › 来源 › GitHub 手动绑定。',
    })
  })
})

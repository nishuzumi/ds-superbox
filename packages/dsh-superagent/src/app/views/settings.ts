/** Settings view combining versioned configuration blocks, per-source forms and policy metadata, and execution environment details. */
import { GITHUB_REPO_SLUG, readRepoPolicies, SETUP_FIELDS } from '../../deployment.ts'
import { KV } from '../../kv.ts'
import { policyVersion } from '../../policy.ts'
import type { Environment } from '../../policy.ts'
import type { SourceRegistry } from '../../sources/registry.ts'
import { declaredVariables, executionRoot } from '../execution-environment.ts'
import type { Store } from '../store.ts'
import { problemOf, sourceHealth, type HealthMap, type SetupState } from './sources.ts'

function policyOf(sources: SourceRegistry, id: string, health: HealthMap) {
  const policy = sources.kind(id)?.policy
  if (!policy) return {}
  const part = sources.policyPart(id)!
  const config = sources.instance(id)?.config ?? {}
  const sync = policy.sync && { label: policy.sync.label, ready: policy.sync.ready(part), health: health[`sync:${id}`] }
  return { policy: { fields: policy.fields, explicit: policy.explicit, ...policy.rows ? { rows: policy.rows(config) } : {}, ...sync
    ? { sync } : {} } }
}

function vmCountsOf(environments: readonly Environment[], ephemeral = false): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const env of environments) {
    if (Boolean(env.ephemeral) !== ephemeral) continue
    const repo = (env.ephemeral?.repository ?? env.github?.repository)?.trim() ?? ''
    if (!repo || !GITHUB_REPO_SLUG.test(repo)) continue
    const lower = repo.toLowerCase()
    counts[lower] = (counts[lower] ?? 0) + 1
  }
  return counts
}

/**
 * Builds the settings view by block (`{ value, revision }`), per-Source configuration and restart-sensitive fields,
 * and execution environment details (`stateDir` provides the default ticket working directory root).
 */
export function settingsView(store: Store, sources: SourceRegistry, health: HealthMap, setup: SetupState, stateDir: string) {
  const settings = store.settings()
  const environments = settings.executor.environments ?? []
  const vmRoots = [...new Set(environments.map(env => env.root))]
  const vmMode = environments.length > 0 || readRepoPolicies(settings).some(policy => policy.vmMode === 'per-ticket')
  const vmCounts = vmCountsOf(environments)
  const ephemeralCounts = vmCountsOf(environments, true)
  const block = <V>(name: 'policy' | 'eval' | 'executor', value: V) => ({ value, revision: store.blockRevision(name) })
  return {
    policyVersion: policyVersion(settings),
    blocks: { policy: block('policy', settings.policy), eval: block('eval', settings.eval), executor: block('executor',
      settings.executor) },
    sources: sources.instances(settings).map(instance => {
      const kind = sources.kind(instance.kind)
      const problem = problemOf(instance.id, setup)
      const { id, title } = sourceHealth(sources, instance, health)
      return { id, kind: instance.kind, title, description: kind?.description ?? { zh: '', en: '' }, installed: instance.installed,
        value: { enabled: instance.enabled, config: instance.config }, revision: store.blockRevision(`source:${instance.id}`),
        restarts: SETUP_FIELDS[instance.id] ?? [], fields: kind?.fields ?? [], facts: kind?.facts?.(setup.deployment) ?? {},
        labels: store.get(KV.sources.labels(instance.id)) ?? {}, ...problem ? { problem } : {}, ...policyOf(sources, instance.id, health),
        ...(instance.id === 'github' ? { vmCounts, ephemeralCounts } : {}),
        ...(instance.id === 'github' && setup.deployment?.repositories?.length ? { resolvedRepositories: setup.deployment.repositories } : {}) }
    }),
    environment: {
      mode: vmMode ? ('vm' as const) : ('local' as const),
      root: vmMode ? (vmRoots[0] ?? '/home/ubuntu/workspace') : executionRoot(settings, stateDir),
      ...(vmRoots.length > 0 ? { vmRoots } : {}),
      variables: declaredVariables(sources, settings),
    },
  }
}
export type SettingsView = ReturnType<typeof settingsView>

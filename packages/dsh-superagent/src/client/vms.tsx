/**
 * Read-only VM status summary tab in Superagent: lists each bound VM's online state, repository,
 * running DSH/superagent version, memory, and active workers. Clicking any VM row opens its overview,
 * and the right-hand joined action group jumps directly to Overview / Terminal / Network / Logs in 「VM 管理」.
 */
import type { ApiResponse } from '../app/api.ts'
import { usePoll } from './api.ts'
import { Button, StateDot, Tag } from './controls.tsx'
import { usePanel, type VmSubTab } from './provider.tsx'
import { Hint, LoadState, PageHead, Section, StatusHead } from './widgets.tsx'

type Page = ApiResponse<'GET vms'>
type Vm = Page['vms'][number]

const mib = (bytes: number) => `${Math.round(bytes / 1048576)} MiB`

function VmSummaryRow({ vm, onOpen }: { vm: Vm; onOpen?: (id: string, subtab?: VmSubTab) => void }) {
  const { t } = usePanel()
  return (
    <tr
      className="dt-vm-row"
      data-vm={vm.id}
      onClick={() => onOpen?.(vm.id, 'overview')}
    >
      <td>
        <div className="dt-vm-id">
          <StateDot state={vm.reachable ? 'done' : 'warning'} />
          <strong className="dt-mono">{vm.id}</strong>
          <Tag tone={vm.reachable ? 'success' : 'warning'} title={vm.downSince ? t('vmDownSince', { at: vm.downSince }) : undefined}>
            {t(vm.reachable ? 'vmReachable' : 'vmUnreachable')}
          </Tag>
          <Tag tone="quiet">{t('vmBoxState', { state: vm.state })}</Tag>
          {vm.protected && <Tag tone="outline">{t('vmReadonly')}</Tag>}
        </div>
      </td>
      <td>{vm.github ? `${vm.repository} · GitHub ${vm.github}` : vm.repository}</td>
      <td>
        <span data-vm-version>
          {vm.runs?.dsh ? `DSH ${vm.runs.dsh}` : vm.version ? `DSH ${vm.version} · ${t('vmRunningUnknown')}` : '—'}
          {vm.runs?.superagent && ` · superagent ${vm.runs.superagent}`}
          {vm.restartNeeded && (
            <> <Tag tone="warning" title={t('vmRestartNeededHint', { dsh: vm.disk?.dsh ?? '—', superagent: vm.disk?.superagent ?? '—' })}>{t('vmRestartNeeded')}</Tag></>
          )}
        </span>
      </td>
      <td className="dt-num">{vm.memory ? `${mib(vm.memory.usedBytes)} / ${mib(vm.memory.totalBytes)}` : '—'}</td>
      <td className="dt-num">{`${vm.running} / ${vm.maxWorkers}`}</td>
      <td className="dt-actions-cell" onClick={e => e.stopPropagation()}>
        <span className="dt-btn-group">
          <button type="button" data-vm-jump="overview" onClick={() => onOpen?.(vm.id, 'overview')}>{t('vmJumpOverview')}</button>
          {!vm.protected && (
            <button type="button" data-vm-jump="terminal" onClick={() => onOpen?.(vm.id, 'terminal')}>{t('vmJumpTerminal')}</button>
          )}
          <button type="button" data-vm-jump="network" onClick={() => onOpen?.(vm.id, 'network')}>{t('vmJumpNetwork')}</button>
          <button type="button" data-vm-jump="logs" onClick={() => onOpen?.(vm.id, 'logs')}>{t('vmJumpLogs')}</button>
        </span>
      </td>
    </tr>
  )
}

export function VmsPage() {
  const { t, call, openVm } = usePanel()
  const { data, error } = usePoll(() => call('GET vms', {}), [], 10_000, 'vms')
  if (!data) return <><PageHead title={t('tab.vms')} /><LoadState error={error} loading /></>
  const poolMap = new Map<string, { key: string; total: number; online: number; running: number; maxWorkers: number }>()
  for (const vm of data.vms) {
    const key = vm.github ?? vm.repository
    const existing = poolMap.get(key)
    if (existing) {
      existing.total++
      if (vm.reachable) existing.online++
      existing.running += vm.running
      existing.maxWorkers += vm.maxWorkers
    } else {
      poolMap.set(key, { key, total: 1, online: vm.reachable ? 1 : 0, running: vm.running, maxWorkers: vm.maxWorkers })
    }
  }
  const pools = [...poolMap.values()]
  return (
    <>
      <div className="dt-vm-head">
        <StatusHead hint={t('vmsIntro')} />
        {openVm && <Button variant="outline" size="sm" onClick={() => openVm()}>{t('vmOpenConsole')}</Button>}
      </div>
      {error && <LoadState error={error} loading={false} />}
      {!data.configured && <Hint>{t('vmsNotConfigured')}</Hint>}
      {data.vms.length ? (
        <Section title={t('tab.vms')} icon="settings">
          <div className="dt-vm-pools" aria-label={t('vmPoolsTitle')}>
            {pools.map(pool => (
              <div key={pool.key} className="dt-vm-pool-pill" data-repo-pool={pool.key}>
                <StateDot state={pool.online > 0 ? 'done' : 'warning'} />
                <span className="dt-vm-pool-name dt-mono">{pool.key}</span>
                <span className="dt-vm-pool-stat">{t('vmPoolMeta', { online: pool.online, total: pool.total, running: pool.running, max: pool.maxWorkers })}</span>
              </div>
            ))}
          </div>
          <div className="dt-scroll-x">
            <table className="dt-vm-table">
              <thead>
                <tr>
                  <th>VM</th>
                  <th>{t('vmRepository')}</th>
                  <th>{t('vmVersion')}</th>
                  <th>{t('vmMemory')}</th>
                  <th>{t('vmWorkers')}</th>
                  <th className="dt-actions-cell">{t('vmActions')}</th>
                </tr>
              </thead>
              <tbody>
                {data.vms.map(vm => <VmSummaryRow key={vm.id} vm={vm} onOpen={openVm} />)}
              </tbody>
            </table>
          </div>
        </Section>
      ) : (
        <Hint>{t('vmsNone')}</Hint>
      )}
    </>
  )
}

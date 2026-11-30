/**
 * A VM worker's Session on its ticket's page: the VM runs a Minimal ACP daemon with no page of its own, so its Session is
 * mirrored in this DSH as `vm-<vm>-<session>` (vm-mirror.ts) and opens, read only, in this DSH's own Session view. A message
 * for the worker goes from the ticket's page and steers its running turn.
 */
import { usePanel } from './provider.tsx'
import { Hint, SessionButton } from './widgets.tsx'

export function VmMirrorLink({ vm, session }: { vm: string; session: string }) {
  const { t } = usePanel()
  return <div className="dt-vm-mirror" data-vm-mirror={`vm-${vm}-${session}`}>
    <SessionButton sessionId={`vm-${vm}-${session}`} label={t('vmMirrorOpen')} variant="outline" />
    <Hint>{t('vmMirrorHint', { vm })}</Hint>
  </div>
}

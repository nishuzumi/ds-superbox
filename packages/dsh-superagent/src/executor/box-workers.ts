import type { Context } from '@deepseek-ai/cordis'
import type { Ticket } from '../core/index.ts'
import type { Environment } from '../policy.ts'
import type { GateDecision } from '../app/dispatch.ts'
import type { Tool } from '../app/tools/tool.ts'
import { DaemonWorkers } from './daemon-workers.ts'
import type { Dispatch } from '../app/dispatch.ts'
import type { RemoteEnvironments } from './environments.ts'
import type { VmMirror } from './vm-mirror.ts'

export interface BoxWorkersHost {
  readonly context: Context
  readonly lifetime: AbortSignal
  environments(): readonly Environment[]
  ticket(id: string): Ticket | undefined
  /** The worker tools of a ticket, as a local worker Session gets them (executorTools). */
  tools(ticket: Ticket): Tool[]
  /** The system text of a ticket's worker (Sessions.workerSystem). */
  system(ticket: Ticket): string
  dispatch?: Dispatch
  treeOf?: RemoteEnvironments['treeOf']
  /** Frozen inline memory blocks per role for `ticket` (`role:<id>` + `worker:<repo>` + `orchestrator`). */
  roleMemories?(ticket: Ticket): Record<string, string>
  /** Original human request text + follow-ups for `audit` teammates inside the box. */
  requestText?(ticket: Ticket): string
  /** A box worker's turn ended (DshExecutor.boxIdle). */
  idle(ticketId: string, text: string, jobs: number, error?: string): void
  telemetry?(ticketId: string, type: unknown, data: unknown, jobs: number): void
  /** A box's DSH restarted: its workers' running turns stopped (DshExecutor.boxRestarted). */
  restarted(env: Environment, boot: string): void
  /** The daemon stopped answering. Its tickets stay on this environment. */
  unreachable?(env: Environment, since: string, error: string): void
  /** The box answers again after it was unreachable. */
  reachable?(env: Environment, down: string): void
  /** The VM's box is gone from truebot (deleted outside this hub): its registration is dropped (VmHost.gone). */
  gone?(env: Environment, reason: string): void
  log(entry: object): void
  /** Where minimal VMs' Session map and events are kept. */
  stateDir: string
  /** The mirrors of minimal VMs' Sessions in this DSH (vm-mirror.ts). */
  mirror?: Pick<VmMirror, 'started' | 'ended' | 'event'> & Partial<Pick<VmMirror, 'user' | 'childAgent' | 'teamTask'>>
  /** The workers' model, as a mirror names it. */
  model?(): { provider: string; model: string } | undefined
}
/** The verdict of a final review. */
export interface BoxVerdict { verdict: 'pass' | 'fix' | 'workflow'; reasons: string[]; evidence: string[] }

/** Worker operations for ACP VM environments, including the hub-side dispatch gate. */
export class BoxWorkers extends DaemonWorkers {
  constructor(private readonly boxHost: BoxWorkersHost) { super(boxHost) }

  async dispatchGate(ticket: Ticket, signal: AbortSignal): Promise<GateDecision> {
    const { dispatch, treeOf } = this.boxHost
    if (!dispatch || !treeOf) throw new Error('ACP team gate is unavailable')
    const tree = await treeOf(ticket, signal)
    if (tree.dirty) return { by: 'unreadable', refused: 'Commit all worktree changes before reporting ready.' }
    if (tree.branch !== ticket.execution?.name) return { by: 'unreadable', refused: `Commit the change on branch ${ticket.execution?.name}.` }
    if (!tree.size.files) return { by: 'unreadable', refused: 'There is no committed change against the base.' }
    return dispatch.gateWithTree(ticket, tree, signal)
  }
}

/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { z } from 'zod'
import { isActiveSpeculative, liveTicket, type EngineForExecutor, type Ticket } from '../../core/index.ts'
import { IM_WORDS } from '../../infra/text.ts'
import { claimPull, readPull } from '../../sources/github-pull.ts'
import type { SourceContext } from '../../sources/host.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'
import type { Context } from '@deepseek-ai/cordis'
import { reviewGate, type GateResult } from '../review-gate.ts'
import { teamWorker, type Dispatch, type GateDecision } from '../dispatch.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { RemoteEnvironments, RemoteResult } from '../../executor/environments.ts'
import type { AgentRegistry } from '../agents.ts'
import { createMemoryRecallTool, type AgentMemoryStore } from '../memory.ts'
import type { TicketPreviewArgs, TicketPreviewResult } from '../ticket-preview.ts'

export interface ExecutorToolsHost {
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic'> & Partial<Pick<Store, 'triggers'>>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  sendReplies(): Promise<void>
  /** The host context, for the size check at a `ready` report (size-gate.ts); without it the check is skipped. */
  readonly context?: Context
  /** Role dispatch (dispatch.ts): a team worker gets its plan tool, and its gate replaces the final review. */
  readonly dispatch?: Dispatch
  /** Execution environments (S2): a ticket there is reviewed on its machine and its committed branch fetched back at `ready`. */
  readonly remote?: RemoteEnvironments
  /** Runs the hub-side dispatch gate against the VM worker's worktree. */
  readonly boxDispatchGate?: (ticket: Ticket, signal: AbortSignal) => Promise<GateDecision | undefined>
  /** Static Agent identity registry for cross-identity `memory_recall` resolution. */
  readonly agents?: AgentRegistry
  /** Experience memory store for cross-identity `memory_recall`. */
  readonly memory?: AgentMemoryStore
  /** Reads the PRs of tickets in GitHub-bound VMs now (DshExecutor.checkPulls, stage 3). */
  readonly checkPulls?: (ticketId?: string) => Promise<void>
  readonly watchdogFenced?: (ticket: Ticket) => boolean
  readonly previewPort?: (ticket: Ticket, args: TicketPreviewArgs, signal: AbortSignal) => Promise<TicketPreviewResult>
}

export function executorTools(host: ExecutorToolsHost, ticket: Ticket, agent?: Agent): Tool[] {
  const ticketId = ticket.id
  const previewPort = host.previewPort
  return [
    ...agent && host.dispatch && teamWorker(agent) ? host.dispatch.workerTools(ticketId) : [],
    createMemoryRecallTool(args => {
      if (!host.memory) return { entries: [] }
      const knownIds = host.agents ? host.agents.listIdentities().map(item => item.id) : undefined
      const current = host.store.tickets.get(ticketId) ?? ticket
      return host.memory.recall(args, knownIds, host.agents?.ticketRepository(current) ?? 'default')
    }),
    readTool('Read one page of a resource of this ticket that the resource parameter lists. Follow next_offset, and next_resource where a page names one.',
      true, (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal)),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work, as the replies section says; it posts as a reply to that message.',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        const current = host.store.tickets.get(ticketId)
        if (current && isActiveSpeculative(current)) throw new Error('Speculative work is silent until promoted.')
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    ...previewPort ? [tool({
      name: 'orchestrator_preview_port',
      description: 'Share a long-lived, reusable preview link with crawler protection for an HTTP port already serving an app, dev server, interactive prototype or documentation in this ticket’s sandbox. The preview closes on acceptance, explicit ticket closure, sandbox shutdown, or manual closure under VM Management → Web Preview. Include the URL in the ticket reply when allowed. If refused, suggest opening the port in the panel. Speculative work cannot use this tool.',
      schema: z.object({
        port: z.number().int().min(1).max(65535),
        label: z.string().trim().min(1).max(80).optional(),
        ttl_minutes: z.number().int().min(1).max(10_080).optional().describe('Set only when link redemption must expire after a specific number of minutes. By default the link can be redeemed while the preview is open.'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (current && (isActiveSpeculative(current) || current.speculative?.state === 'discarded')) throw new Error('Speculative work is silent until promoted.')
        if (!current || !liveTicket(current)) throw new Error('Ticket ended; new work needs a new authorized ticket')
        if (host.watchdogFenced?.(current)) throw new Error('Watchdog stopped this worker. Wait for a human follow-up or retry.')
        return previewPort(current, { port: args.port, label: args.label, ttlMinutes: args.ttl_minutes }, signal)
      },
    })] : [],
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread that is not about this ticket, as the work section says; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('The thread key, which trigger/<id> of one of its messages shows as thread, such as feishu:<chat>:<root> or github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread, such as an Issue or another PR, for context only.',
      schema: z.object({
        thread: z.string().describe('Thread key, such as github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>, such as github:<number>')
        const followed = host.engine.followForContext(ticketId, { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a message that asks for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, and for a message that was never this ticket\'s to decide, such as a bot\'s, which is assessed without it.',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report progress, ready, blocked, failed or dropped, as the work and handoff sections say. answered only on a ticket a person had accepted, when their later message only asks something: the summary is the answer and the ticket stays accepted.',
      schema: z.object({
        state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped', 'answered']),
        summary: z.string().min(1),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('Only with state="progress" or state="blocked": ask one concrete question, omit to keep it, or pass null to clear it. Never set with state="ready" or state="answered" (note non-blocking review points in summary).'),
        question_for_trigger_id: z.string().optional().describe('Only with human_action: the human message that raised the question, so it is asked where that person wrote.'),
        pr_number: z.number().int().positive().nullish().describe(`The ticket's PR: its source PR, or one by ${host.github.deployment.github.login || 'the agent\'s GitHub account'} from a branch named after this ticket (DSH_SUPERAGENT_NAME).`),
        reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
        if (host.watchdogFenced?.(current)) throw new Error('Watchdog stopped this worker. Wait for a human follow-up or retry.')
        const speculative = isActiveSpeculative(current)
        if (speculative && (args.pr_number != null || args.human_action != null || args.reply_to_trigger_id)) {
          throw new Error('Speculative work cannot open or claim a PR, ask a person, or send a reply.')
        }
        // A ready report passes an independent final review first (review-gate.ts).
        let review: GateResult['review']
        let result: RemoteResult | undefined
        if (args.state === 'ready' && current.execution?.environment && host.remote) {
          const boxTeamGate = host.boxDispatchGate
            ? await host.boxDispatchGate(current, signal ?? AbortSignal.timeout(60_000))
            : undefined
          if (boxTeamGate) {
            if (boxTeamGate.refused) throw new Error(boxTeamGate.refused)
            if (boxTeamGate.by !== 'unreadable') {
              review = { verdict: 'pass', reasons: [], evidence: [], by: boxTeamGate.by === 'fast-pass' ? 'fast-pass' : 'audit' }
            }
          } else {
            // The remote reviewer inspects the ticket worktree before its committed branch returns to the hub.
            const gate = await host.remote.review(current, signal ?? AbortSignal.timeout(20 * 60_000))
            if (gate.refused) throw new Error(gate.refused)
            review = gate.review
          }
          result = await host.remote.fetchResult(current, signal).catch((error: unknown) => {
            throw new Error(`Not reported: the committed branch could not be brought back: ${error instanceof Error ? error.message : String(error)}`)
          })
        } else if (args.state === 'ready' && host.context && host.dispatch && agent !== undefined && teamWorker(agent)) {
          // A team worker's gate starts no reviewer: a planned ticket needs its audit's passed verdict (dispatch.ts).
          const gate = await host.dispatch.gate(current, signal ?? AbortSignal.timeout(60_000))
          if (gate.refused) throw new Error(gate.refused)
          if (gate.by !== 'unreadable') review = { verdict: 'pass', reasons: [], evidence: [], by: gate.by === 'fast-pass' ? 'fast-pass' : 'audit' }
        } else if (args.state === 'ready' && host.context) {
          const gate = await reviewGate(host.context, current, signal ?? AbortSignal.timeout(15 * 60_000))
          if (gate.refused) throw new Error(gate.refused)
          review = gate.review
        }
        // A ticket in a VM (stage 3): its PR is read through the VM (DshExecutor.checkPulls), not with this host's GitHub account.
        const inVm = !!current.execution?.environment && !!host.remote?.environment(current.execution.environment)?.dsh
        const originTrigger = host.store.triggers?.get(current.origin.triggerId)
        const targetRepo = current.execution?.environment
          ? host.remote?.environment(current.execution.environment)?.github?.repository
          : (current.execution?.repository?.includes('/') ? current.execution.repository : undefined)
            ?? (typeof originTrigger?.meta.repository === 'string' && originTrigger.meta.repository.includes('/') ? originTrigger.meta.repository : undefined)
        const pull = args.pr_number != null && !inVm ? await readPull(host.github, args.pr_number, signal, targetRepo) : undefined
        // Once, for this ticket, when its worker reports ready (stage 4): records its PR; later rounds follow it until it ends.
        if (!speculative && inVm && args.state === 'ready' && host.checkPulls) setTimeout(() => { void host.checkPulls!(ticketId) }, 2000)
        // Claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and a recorded report always reaches the main Session.
        return host.store.atomic(() => {
          const latest = host.store.tickets.get(ticketId)
          if (latest && host.watchdogFenced?.(latest)) throw new Error('Watchdog stopped this worker. Wait for a human follow-up or retry.')
          const refused = pull && claimPull(host.github, ticketId, pull)
          if (refused) throw new Error(refused)
          const report = { state: args.state, summary: args.summary, ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
            ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}) }
          const updated = host.engine.report(ticketId, report)
          const relay = speculative ? undefined : reportRelay(updated, report)
          if (relay) host.sessions.relay(relay.id, relay.text)
          const notification = relay ? 'orchestrator' : 'internal_only'
          return { reported: true, notification, ...(updated.attention ? { attention: updated.attention } : {}),
            ...(review ? { final_review: { by: review.by, verdict: review.verdict, evidence: review.evidence.slice(0, 5) } } : {}),
            ...(result ? { result: { ref: result.ref, commit: result.commit, files: result.files, lines: result.lines } } : {}) }
        })
      },
    }),
  ]
}

import type { Ticket } from '../core/index.ts'
import type { TaskNextStep } from '../task-next-step.ts'
import type { StateTransaction } from './ports.ts'

export const unfinishedWorkerTurn = 'Worker 本轮已结束，待提交最终结果'
export const missingWorkerReport = '执行结束但未提交结构化报告，请核对原生会话后重试。'

export function taskNextStep(ticket: Ticket, needsFinal: boolean): TaskNextStep | undefined {
  const report = ticket.assignments.at(-1)?.report
  if (ticket.ended || !report) return
  if (needsFinal) return { kind: 'continue' }
  if (!['waiting', 'blocked', 'failed'].includes(report.state)) return
  if (report.nextStep) return report.nextStep
  // These two messages were written by the service before the next step was recorded separately.
  if (report.state === 'waiting' && report.summary.startsWith(unfinishedWorkerTurn + '。\n\n')) return { kind: 'continue' }
  if (report.state === 'failed' && report.summary === missingWorkerReport) return { kind: 'retry' }
  const prompt = ticket.attention?.question.trim().replace(/\s+/g, ' ')
  if (prompt && prompt.length <= 120) return { kind: 'answer', prompt }
}

/** Recognize older progress-only turns after the job and its Worker have drained. */
export async function needsFinalWorkerReport(tx: StateTransaction, ticket: Ticket): Promise<boolean> {
  const assignment = ticket.assignments.at(-1)
  if (ticket.ended || ticket.undelivered.length || assignment?.state !== 'running'
    || assignment.report?.state !== 'progress' || !assignment.idleAt
    || assignment.idleAt < assignment.report.at || assignment.idleAt < (assignment.deliveredAt ?? '')) return false
  const lease = await tx.leases.current('worker-' + ticket.id)
  if (lease && lease.until > await tx.now()) return false
  return !await tx.jobs.get('domain.launch', assignment.id) && !await tx.jobs.get('domain.input', assignment.id)
}

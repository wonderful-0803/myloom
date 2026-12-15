import { z } from 'zod'
import type { Trigger } from '../core/index.ts'
import { defaultWorkFrequency, signalKinds, workFrequencies, type WorkFrequency, type WorkSignal, type WorkSignalReview } from '../work-frequency.ts'
import type { StateTransaction } from './ports.ts'

const changes = 'group.work-frequency'
const Frequency = z.enum(workFrequencies)
export const WorkSignalSchema = z.object({
  kind: z.enum(signalKinds),
  subject: z.string().trim().min(1).max(100).describe('Short stable name for this specific need, e.g. BERT 的公开延迟基准.'),
  evidence: z.array(z.object({ id: z.string().min(1).max(512), quote: z.string().trim().min(1).max(400) }).strict()).min(1).max(8),
}).strict()
export const WorkSignalReviewSchema = WorkSignalSchema.extend({ frequency: Frequency, reason: z.string().max(500) })

/** Use the policy at message time, including previously unseen events delivered late by Feishu. */
export async function frequencyAt(tx: StateTransaction, at: string, configured?: WorkFrequency): Promise<WorkFrequency> {
  const [last] = await tx.scan<{ frequency: WorkFrequency }>('audit', { relation: changes, recent: true,
    before: { at: new Date(at).toISOString(), id: 'z' }, limit: 1 })
  return last?.value.frequency ?? configured ?? defaultWorkFrequency
}
export async function recordFrequencyChange(tx: StateTransaction, from: WorkFrequency, to: WorkFrequency, at: string, revision: number) {
  if (from === to) return
  if (!await tx.get('audit', 'frequency/initial')) {
    await tx.put('audit', 'frequency/initial', { frequency: from }, 0, { relation: changes, at: new Date(0).toISOString() })
  }
  await tx.put('audit', 'frequency/' + String(revision).padStart(12, '0'), { frequency: to }, 0, { relation: changes, at })
}

/** Accept only verbatim evidence that was actually provided to this Router turn. */
export function reviewWorkSignal(signal: WorkSignal | undefined, frequency: WorkFrequency, reason: string,
  triggers: readonly Trigger[], sources: readonly Trigger[], primaryId: string): WorkSignalReview {
  if (!signal || !signal.evidence.some(item => item.id === primaryId)) throw new Error('Cite the current primary message in work_signal.evidence.')
  const visible = new Map([...sources.map(t => [t.id, t.text.slice(0, 1500)] as const), ...triggers.map(t => [t.id, t.text.slice(0, 6000)] as const)])
  for (const { id, quote } of signal.evidence) if (!visible.get(id)?.includes(quote)) throw new Error('Work signal quote must occur verbatim in the cited message.')
  return { ...signal, reason, frequency }
}

export const workSignalInstructions = [
  'For every accepted new unaddressed group-text candidate, provide work_signal. Classify evidence independently of workspace frequency. Choose the FIRST sufficient category:',
  'request: a task was assigned or someone asks for a work product or action, even informally (e.g. “帮我查一下 JEV，整理一份对比”). question-or-update: someone asks their peers a substantive question (e.g. “JEV 的原理是什么、与 BERT 有什么区别？”) or posts a dense factual update. A conversation question alone belongs here, even when its wording requests an answer; classify it as request only if someone asked for research or another action/result beyond the conversational answer.',
  'gap: current and related messages show a concrete missing input blocking work in progress. risk: concrete facts expose an overlooked risk or mismatch (e.g. end-to-end vs inference-only numbers); no one has yet identified a work item.',
  'For gap/risk accept only a useful, bounded result consistent with an enabled rule’s resources/actions or identify an unmatched signal. Distinguish the small deliverable you can prepare from an undecided business choice. A colleague’s deadline is not a request to schedule Loom.',
  'Apply direction to the proposed bounded deliverable. Only mark implementation_requested when someone wants work done. For an unsolicited result the enabled base rule can authorize its preparation. Respect every scope/explicit-only condition of custom delegations.',
  'Quote the new primary trigger and the earliest relevant source establishing the same need, using their exact IDs and text. The primary must contribute evidence of that need; a bare acknowledgement cannot revive an older message. Adjacent messages may be unrelated. Reuse the same subject and original evidence when a gap is repeated. Ignore small talk, unsupported guesses, solved issues and work someone is already undertaking. Write the reason in concise Chinese.',
  'Use later_replies ONLY to veto a stale task if the discussion has been resolved or someone has taken it on. They cannot supply a new work request or be cited to start one.',
].join(' ')

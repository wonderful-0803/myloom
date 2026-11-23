/** Offline replay adapter. Its only effects are scoped StateStore writes. */
import { assessContextOpportunity, contextOpportunityKey, contextOpportunityTaskId, OPPORTUNITY_HISTORY_LIMIT } from '../context-opportunity.ts'
import type { OpportunityMessage } from '../context-opportunity.ts'
import { key } from '../core/ids.ts'
import type { AcceptMode, Thread, Trigger } from '../core/model.ts'
import { delegationMatches, type Rule } from '../policy.ts'
import type { ProductAccess } from './access.ts'
import { hash } from './hash.ts'
import { StateConflict, type StateTransaction } from './ports.ts'

/** A fixture must explicitly authorize this inferred research purpose. */
export const replayResearchRule: Readonly<Rule> = Object.freeze({
  id: 'context-research', name: '讨论中的资料查阅', enabled: true,
  instruction: '在已授权的群讨论中发现尚未回答的研究问题时，可准备有公开来源引用的资料草稿。',
})

type Disposition = 'observed' | 'eligible' | 'handled'
interface ReplayDecision {
  action: 'ignored' | 'created' | 'reused' | 'handled' | 'duplicate'
  reason: string
  disposition?: Disposition
  opportunityId?: string
}
export interface ReplayOpportunity {
  id: string
  title: string
  disposition: Disposition
  createdAt: string
  updatedAt: string
  sourceMessageIds: string[]
  ruleId: string
  mode: AcceptMode
  settingsRevision: number
}
interface Window {
  authorityHash: string
  messages: OpportunityMessage[]
}
interface ReplayReceipt extends ReplayDecision {
  digest: string
  mode: AcceptMode
  settingsRevision: number
  policyVersion: string
  sourceMessageIds: string[]
  ruleId?: string
  would_accept?: true
}

/** Apply a synthetic unaddressed group message to the current policy and commit its decision in one transaction. */
export async function recordContextOpportunity(tx: StateTransaction, access: ProductAccess, trigger: Trigger,
  expectedInstruction = replayResearchRule.instruction): Promise<ReplayDecision> {
  const config = await access.configuration(tx)
  const { settings, policy, installation, group } = config
  const ref = trigger.threads[0]
  const chat = trigger.meta.chatId
  const source = config.registry.scope(trigger)
  if (!ref || trigger.source !== 'feishu' || trigger.actor.source !== 'feishu' || !trigger.human || trigger.addressed
    || trigger.meta.direct !== false || typeof chat !== 'string' || !source.listened || !source.observed)
    return { action: 'ignored', reason: 'outside_scope' }
  const timestamp = Date.parse(trigger.at)
  if (!Number.isFinite(timestamp)) throw new StateConflict('Invalid replay timestamp')
  if (timestamp < Date.parse(installation.since) || group && timestamp < Date.parse(group.since))
    return { action: 'ignored', reason: 'before_activation' }

  // Top-level messages can build shared context. Replies use their own topic.
  const scopeKey = key('replay-context', installation.id, installation.since, group?.since ?? '', chat,
    String(trigger.meta.rootId ?? trigger.meta.threadId ?? ''))
  const thread: Thread = { key: scopeKey, ref, createdAt: trigger.at, subscriptions: [], correlated: [], pending: [], meta: {} }
  const gate = policy.gate(trigger, thread, [])
  const receiptId = 'replay/message/' + key(installation.id, installation.since, chat, trigger.id)
  const digest = hash(trigger)
  const previous = await tx.get<ReplayReceipt>('audit', receiptId)
  if (previous) {
    if (previous.value.digest !== digest) throw new StateConflict('Context message ID reused with changed content')
    return { action: 'duplicate', reason: 'message_replay' }
  }
  const revision = config.row.revision
  const mode = settings.eval.mode
  async function save(result: ReplayDecision, sourceMessageIds: string[] = [trigger.id]) {
    await tx.put('audit', receiptId, { ...result, digest, mode, settingsRevision: revision, policyVersion: policy.version, sourceMessageIds,
      ...(result.opportunityId ? { ruleId: replayResearchRule.id } : {}), ...(result.disposition === 'observed' ? { would_accept: true as const } : {}) } satisfies ReplayReceipt,
      0, { relation: 'replay.decisions', at: trigger.at })
    return result
  }
  if (policy.paused) return save({ action: 'ignored', reason: 'paused' })
  if (!gate.admissible || gate.strength !== 'inferred') return save({ action: 'ignored', reason: gate.admissible ? 'not_inferred' : gate.reason })
  const rule = settings.policy.rules.find(rule => rule.id === replayResearchRule.id && rule.enabled && rule.instruction === expectedInstruction)
  if (!rule || (rule.delegation ? !delegationMatches(rule, [trigger]) : mode === 'off'))
    return save({ action: 'ignored', reason: 'no_matching_rule' })

  const windowId = 'replay/window/' + scopeKey
  const previousWindow = await tx.get<Window>('source-state', windowId)
  const authorityHash = hash({ source: settings.sources.feishu, policy: settings.policy.sources.feishu, rule })
  const history = previousWindow?.value.authorityHash === authorityHash ? previousWindow.value.messages : []
  const at = new Date(timestamp).toISOString()
  if (history.length && history.at(-1)!.at > at) return save({ action: 'ignored', reason: 'late_message' })
  const messages = [...history.slice(1 - OPPORTUNITY_HISTORY_LIMIT), { scopeKey, id: trigger.id, authorId: trigger.actor.id, at, text: trigger.text }]
  const assessment = assessContextOpportunity(messages)
  await tx.put('source-state', windowId, { authorityHash, messages } satisfies Window, previousWindow?.revision ?? 0)
  if (assessment.kind === 'ignore' || !assessment.question || !assessment.topicKey)
    return save({ action: 'ignored', reason: assessment.reason }, assessment.sourceMessageIds)

  const id = contextOpportunityTaskId(contextOpportunityKey(scopeKey, assessment))
  const recordId = 'replay/opportunity/' + id
  const prior = await tx.get<ReplayOpportunity>('source-state', recordId)
  if (prior?.value.disposition === 'handled' || (assessment.kind === 'handled' && !prior))
    return save({ action: 'ignored', reason: 'already_answered' }, assessment.sourceMessageIds)

  const disposition = assessment.kind === 'handled' ? 'handled' : policy.admitsInferred([rule.id], [trigger]) ? 'eligible' : 'observed'
  const value: ReplayOpportunity = {
    id, title: prior?.value.title ?? assessment.taskTitle!, createdAt: prior?.value.createdAt ?? at, updatedAt: at,
    disposition, sourceMessageIds: assessment.sourceMessageIds, settingsRevision: revision, mode, ruleId: rule.id,
  }
  await tx.put('source-state', recordId, value, prior?.revision ?? 0, { relation: 'replay.opportunities', at, active: disposition !== 'handled' })
  return save({ action: disposition === 'handled' ? 'handled' : prior ? 'reused' : 'created',
    disposition, reason: disposition === 'observed' ? 'would_accept' : assessment.reason, opportunityId: id }, assessment.sourceMessageIds)
}

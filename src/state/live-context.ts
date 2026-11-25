/** Scoped research opportunities on the real Feishu intake. The normal Router owns admission. */
import { assessContextOpportunity, contextOpportunityKey, OPPORTUNITY_HISTORY_LIMIT, type OpportunityMessage } from '../context-opportunity.ts'
import type { Candidate, Decision, Outcome, Trigger } from '../core/index.ts'
import { feishuTriggerId } from '../sources/feishu-trigger.ts'
import { groupMaster } from '../group-mode.ts'
import { KV } from '../kv.ts'
import type { ProductAccess } from './access.ts'
import { hash } from './hash.ts'
import type { StateTransaction } from './ports.ts'

const ruleId = 'office-research'
const windowMs = 20 * 60_000
interface Window { authority: string; messages: OpportunityMessage[] }
interface Opportunity { id: string; state: 'open' | 'answered' | 'accepted'; ticketId?: string }
interface Receipt {
  reason: string; disposition: 'context' | 'observed' | 'eligible' | 'handled'
  revision: number; since: string; sourceIds: string[]; opportunityId?: string
}
const receiptId = (id: string) => 'context/message/' + id
const opportunityId = (id: string) => 'context/opportunity/' + id

/** Records bounded group discussion and routes eligible research opportunities within the current workspace authorization. */
export class LiveContextResearch {
  constructor(private readonly access: ProductAccess, private readonly since: string) {}

  /** Invoked inside the transaction that stores the actual source message. A member can supply context only. */
  async record(tx: StateTransaction, trigger: Trigger) {
    if (!trigger.human || trigger.source !== 'feishu' || trigger.addressed || trigger.meta.direct !== false || trigger.meta.messageType
      || !trigger.text.trim() || Date.parse(trigger.at) < Date.parse(this.since)) return
    const config = await this.access.configuration(tx), { group, settings, registry } = config
    const sourceScope = registry.scope({ source: trigger.source, meta: trigger.meta })
    if (!group || group.spaceId !== trigger.meta.loomSpace || group.chatId !== trigger.meta.chatId || settings.paused || settings.eval.mode === 'off'
      || !sourceScope.listened || !sourceScope.observed || !settings.policy.rules.some(rule => rule.id === ruleId && rule.enabled && !rule.delegation)) return
    await this.access.source(tx, config.installation.operator, trigger)
    if (await tx.get('audit', receiptId(trigger.id))) return
    const topic = trigger.meta.rootId ?? trigger.meta.threadId ?? ''
    const scopeKey = hash([tx.scope, group.chatId, group.since, this.since, topic])
    const owner = groupMaster(group, trigger.actor.id)
    if (owner) {
      const ref = trigger.threads[0]
      if (!ref) return
      const gate = config.policy.gate(trigger, { key: scopeKey, ref, createdAt: trigger.at, subscriptions: [], correlated: [], pending: [], meta: {} }, [])
      if (!gate.admissible || gate.strength !== 'inferred') return
    }
    const key = 'context/window/' + scopeKey
    const row = await tx.get<Window>('source-state', key)
    const revision = config.row.value.revision
    const authority = hash([config.installation.id, revision, config.policy.version])
    const now = Date.parse(trigger.at)
    const messages = row?.value.authority === authority ? row.value.messages.filter(m => Date.parse(m.at) >= now - windowMs).slice(1 - OPPORTUNITY_HISTORY_LIMIT) : []
    if (messages.length && Date.parse(messages.at(-1)!.at) > now) return
    // The first reply may follow a top-level message collected before Feishu assigned its thread ID.
    if (!messages.length && typeof trigger.meta.rootId === 'string' && trigger.meta.rootId !== trigger.meta.messageId) {
      const rootId = feishuTriggerId(trigger.meta.rootId)
      const rootReceipt = (await tx.get<Receipt>('audit', receiptId(rootId)))?.value
      if (rootReceipt?.revision === revision && rootReceipt.since === this.since) {
        const root = (await tx.get<Trigger>('trigger', rootId))?.value
        if (root && root.meta.chatId === group.chatId && root.at <= trigger.at && Date.parse(root.at) >= now - windowMs) {
          await this.access.source(tx, config.installation.operator, root)
          messages.push({ scopeKey, id: root.id, authorId: String(root.meta.groupSignalSender ?? root.actor.id), at: root.at, text: root.text.slice(0, 3000) })
        }
      }
    }
    messages.push({ scopeKey, id: trigger.id, authorId: String(trigger.meta.groupSignalSender ?? trigger.actor.id), at: trigger.at, text: trigger.text.slice(0, 3000) })
    const assessment = assessContextOpportunity(messages)
    await tx.put('source-state', key, { authority, messages } satisfies Window, row?.revision ?? 0)
    const receipt: Receipt = { since: this.since, reason: assessment.reason, disposition: 'context', revision, sourceIds: [trigger.id] }
    if (assessment.question && assessment.topicKey && assessment.kind !== 'ignore') {
      // In a busy top-level chat only pass turns that actually name the subject. Replies share their bounded topic.
      const subject = assessment.topicKey.toLowerCase()
      const relevant = topic ? messages : messages.filter(m => m.id === trigger.id || m.text.toLowerCase().includes(subject))
      const id = contextOpportunityKey(scopeKey, assessment), record = await tx.get<Opportunity>('source-state', opportunityId(id))
      if (assessment.kind === 'handled' && record?.value.state === 'open') {
        await tx.put('source-state', opportunityId(id), { id, state: 'answered' } satisfies Opportunity, record.revision)
        Object.assign(receipt, { opportunityId: id, disposition: 'handled' })
      } else if (assessment.kind === 'candidate' && relevant.length >= 2 && owner) {
        if (!record) await tx.put('source-state', opportunityId(id), { id, state: 'open' } satisfies Opportunity, 0)
        receipt.opportunityId = id
        receipt.sourceIds = relevant.slice(-8).map(m => m.id)
        receipt.disposition = settings.eval.mode === 'auto' ? 'eligible' : 'observed'
      }
    }
    await tx.put('audit', receiptId(trigger.id), receipt, 0, { relation: 'context.decisions', at: trigger.at })
  }

  /** The primary is also the eventual delivery target. Only that person's question can initiate research. */
  async hint(tx: StateTransaction, candidate?: Candidate) {
    if (!candidate || candidate.strength !== 'inferred') return
    const primary = candidate.thread.evaluating?.primary ?? candidate.triggers.at(-1)?.id
    if (!primary) return
    const receipt = (await tx.get<Receipt>('audit', receiptId(primary)))?.value
    if (!receipt?.opportunityId || receipt.since !== this.since || !['eligible', 'observed'].includes(receipt.disposition)) return
    const config = await this.access.configuration(tx)
    if (config.row.value.revision !== receipt.revision) return
    return { id: receipt.opportunityId, sourceIds: receipt.sourceIds, disposition: receipt.disposition }
  }

  /** A prior evaluation or an intervening answer may win while a Router call is in flight. */
  async decide(tx: StateTransaction, candidate: Candidate | undefined, outcome: Outcome, decide: (outcome: Outcome) => Decision) {
    if (outcome.kind !== 'accept' || !outcome.rules?.includes(ruleId)) return decide(outcome)
    const hint = await this.hint(tx, candidate)
    if (!hint) {
      if (outcome.audit?.contextOpportunity) return decide({ kind: 'ignore', evalId: outcome.evalId, reason: '讨论机会授权已变更' })
      return decide(outcome)
    }
    const row = await tx.get<Opportunity>('source-state', opportunityId(hint.id))
    if (hint.disposition !== 'eligible' || row?.value.state !== 'open')
      return decide({ kind: 'ignore', evalId: outcome.evalId, reason: '讨论机会已处理或仅观察', audit: { contextOpportunity: hint.id } })
    const config = await this.access.configuration(tx)
    for (const id of hint.sourceIds) {
      const source = await tx.get<Trigger>('trigger', id)
      if (!source) throw new Error('Context opportunity source missing')
      await this.access.source(tx, config.installation.operator, source.value)
    }
    const decision = decide({ ...outcome, audit: { ...outcome.audit, contextOpportunity: hint.id, contextSourceIds: hint.sourceIds } })
    if (decision.kind === 'accept' && decision.ticketId) {
      await tx.put('source-state', opportunityId(hint.id), { id: hint.id, state: 'accepted', ticketId: decision.ticketId } satisfies Opportunity, row.revision)
      const reads = KV.group.reads(decision.ticketId), old = await tx.get<string[]>('kv', reads)
      await tx.put('kv', reads, [...new Set([...(old?.value ?? []), ...hint.sourceIds])], old?.revision ?? 0)
    }
    return decision
  }
}

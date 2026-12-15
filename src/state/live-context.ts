/** Scoped research opportunities on the real Feishu intake. The normal Router owns admission. */
import { assessContextOpportunity, contextOpportunityKey, OPPORTUNITY_HISTORY_LIMIT, type OpportunityMessage } from '../context-opportunity.ts'
import type { Candidate, Decision, Outcome, Ticket, Trigger } from '../core/index.ts'
import { feishuTriggerId } from '../sources/feishu-trigger.ts'
import { GROUP_BRIEF_RULE, groupMaster } from '../group-mode.ts'
import { KV } from '../kv.ts'
import type { ProductAccess } from './access.ts'
import { hash } from './hash.ts'
import type { StateTransaction } from './ports.ts'
import { frequencyAt, WorkSignalReviewSchema } from './work-frequency.ts'
import { includesFrequency } from '../work-frequency.ts'

const ruleId = 'office-research'
const windowMs = 20 * 60_000
interface Window { authority: string; messages: OpportunityMessage[] }
interface Opportunity { id: string; state: 'open' | 'answered' | 'accepted'; ticketId?: string }
interface Receipt {
  reason: string; disposition: 'context' | 'observed' | 'eligible' | 'handled'
  revision: number; since: string; sourceIds: string[]; opportunityId?: string
  windowKey?: string; nearby?: string[]
}
const receiptId = (id: string) => 'context/message/' + id
const opportunityId = (id: string) => 'context/opportunity/' + id

/** Records bounded group discussion and routes eligible research opportunities within the current workspace authorization. */
export class LiveContextResearch {
  constructor(private readonly access: ProductAccess, private readonly since: string, private readonly baselineResearch = true) {}

  /** Invoked inside the transaction that stores the actual source message. A member can supply context only. */
  async record(tx: StateTransaction, trigger: Trigger) {
    if (!trigger.human || trigger.source !== 'feishu' || trigger.addressed || trigger.meta.direct !== false || trigger.meta.messageType || trigger.meta.historyImport
      || !trigger.text.trim() || Date.parse(trigger.at) < Date.parse(this.since)) return
    const config = await this.access.configuration(tx), { group, settings, registry } = config
    const sourceScope = registry.scope({ source: trigger.source, meta: trigger.meta })
    if (!group || group.spaceId !== trigger.meta.loomSpace || group.chatId !== trigger.meta.chatId || settings.paused || settings.eval.mode === 'off'
      || !sourceScope.listened || !sourceScope.observed) return
    const level = await frequencyAt(tx, trigger.at, settings.eval.workFrequency)
    const advanced = includesFrequency(level, 'high')
    const research = (this.baselineResearch || advanced) && level !== 'low' && settings.policy.rules.some(rule => rule.id === ruleId && rule.enabled && !rule.delegation)
    if (!advanced && !research) return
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
    const revision = config.contextRevision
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
    if (advanced) {
      // Actual topic replies share a thread. At chat level adjacent turns are possible context, not evidence until quoted.
      receipt.windowKey = key
      receipt.nearby = messages.slice(0, -1).filter(m => topic || now - Date.parse(m.at) <= 3 * 60_000).slice(topic ? -8 : -4).map(m => m.id)
    }
    if (research && assessment.question && assessment.topicKey && assessment.kind !== 'ignore') {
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

  async nearby(tx: StateTransaction, primary: Trigger, revision: number) {
    const row = (await tx.get<Receipt>('audit', receiptId(primary.id)))?.value
    if (row?.since !== this.since || row.revision !== revision || !row.windowKey) return []
    const window = (await tx.get<Window>('source-state', row.windowKey))?.value
    const later = window?.messages.filter(m => m.at > primary.at &&
      (primary.meta.rootId || primary.meta.threadId || Date.parse(m.at) - Date.parse(primary.at) <= 3 * 60_000)) ?? []
    return [...(row.nearby ?? []), ...later.slice(-8).map(m => m.id)]
  }

  /** The primary is also the eventual delivery target. Only that person's question can initiate research. */
  async hint(tx: StateTransaction, candidate?: Candidate) {
    if (!candidate || candidate.strength !== 'inferred') return
    const primary = candidate.thread.evaluating?.primary ?? candidate.triggers.at(-1)?.id
    if (!primary) return
    const receipt = (await tx.get<Receipt>('audit', receiptId(primary)))?.value
    if (!receipt?.opportunityId || receipt.since !== this.since || !['eligible', 'observed'].includes(receipt.disposition)) return
    const config = await this.access.configuration(tx)
    if (config.contextRevision !== receipt.revision) return
    return { id: receipt.opportunityId, sourceIds: receipt.sourceIds, disposition: receipt.disposition }
  }

  /** A prior evaluation or an intervening answer may win while a Router call is in flight. */
  async decide(tx: StateTransaction, candidate: Candidate | undefined, outcome: Outcome, decide: (outcome: Outcome) => Decision) {
    if (outcome.kind !== 'accept') return decide(outcome)
    const hint = outcome.rules?.includes(ruleId) ? await this.hint(tx, candidate) : undefined
    if (!hint && outcome.audit?.contextOpportunity) return decide({ kind: 'ignore', evalId: outcome.evalId, reason: '讨论机会授权已变更' })
    const opportunity = hint && await tx.get<Opportunity>('source-state', opportunityId(hint.id))
    if (hint && (hint.disposition !== 'eligible' || opportunity?.value.state !== 'open')) {
      return decide({ kind: 'ignore', evalId: outcome.evalId, reason: '讨论机会已处理或仅观察', audit: { contextOpportunity: hint.id } })
    }
    const signal = WorkSignalReviewSchema.safeParse(outcome.audit?.workFrequency).data
    if (!signal && !hint) return decide(outcome)
    const config = await this.access.configuration(tx)
    const priorIds = Array.isArray(outcome.audit?.contextSourceIds) ? outcome.audit.contextSourceIds as string[] : []
    const ids = [...new Set([...priorIds, ...(hint?.sourceIds ?? []), ...(signal?.evidence.map(item => item.id) ?? [])])]
    const evidence = new Map<string, Trigger>()
    for (const id of ids) {
      const source = (await tx.get<Trigger>('trigger', id))?.value
      if (!source) throw new Error('Context opportunity source missing')
      await this.access.source(tx, config.installation.operator, source)
      evidence.set(id, source)
    }
    const claims: { key: string; revision: number; at: string }[] = []
    const primaryId = candidate?.thread.evaluating?.primary ?? candidate?.triggers.at(-1)?.id
    const primary = primaryId && evidence.get(primaryId)
    const delegated = outcome.rules?.some(id => config.settings.policy.rules.some(rule => rule.id === id && rule.delegation && rule.enabled))
    if (!delegated && signal && (signal.kind === 'gap' || signal.kind === 'risk')) {
      if (!primary) throw new Error('Current work signal evidence missing')
      const receipt = (await tx.get<Receipt>('audit', receiptId(primary.id)))?.value
      const window = receipt?.windowKey && (await tx.get<Window>('source-state', receipt.windowKey))?.value
      if (!window || receipt?.revision !== config.contextRevision || !window.messages.some(m => m.id === primary.id)) {
        return decide({ kind: 'ignore', evalId: outcome.evalId, reason: '讨论上下文已过期' })
      }
      // A newer reply may already have supplied the missing answer. Let its own turn assess the updated discussion.
      const later = window.messages.slice(window.messages.findIndex(m => m.id === primary.id) + 1)
      const reviewed = Array.isArray(outcome.audit?.reviewedLaterIds) ? outcome.audit.reviewedLaterIds : []
      if (later.some(m => !reviewed.includes(m.id) && (primary.meta.rootId || primary.meta.threadId ||
        Date.parse(m.at) - Date.parse(primary.at) <= 3 * 60_000 && /已补|已解决|查到了|找到了|我来|我在处理|不用再|取消/.test(m.text)))) {
        return decide({ kind: 'ignore', evalId: outcome.evalId, reason: '已有新发言，按更新后的讨论判断' })
      }
      const subject = signal.subject.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '')
      const anchor = signal.evidence.map(item => evidence.get(item.id)!).sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))[0]!
      const anchorQuote = signal.evidence.find(item => item.id === anchor.id)!.quote
      const rules = [...(outcome.rules ?? [])].sort()
      // A top-level message gets a Feishu topic ID only after the first reply. Its original evidence still identifies the need.
      for (const hashKey of [hash([receipt.windowKey, 'subject', subject]), hash([this.since, config.group?.since, 'anchor', anchor.id, anchorQuote, rules])]) {
        const key = 'work-signal/' + hashKey
        const existing = await tx.get<{ at: string; ticketId: string }>('source-state', key)
        if (existing) {
          const recent = Date.parse(primary.at) - Date.parse(existing.value.at) < windowMs
          const ticket = !recent && (await tx.get<Ticket>('ticket', existing.value.ticketId))?.value
          if (recent || (ticket && !ticket.ended)) return decide({ kind: 'ignore', evalId: outcome.evalId, reason: '该话题的工作信号已有任务' })
        }
        claims.push({ key, revision: existing?.revision ?? 0, at: primary.at })
      }
    }
    const brief = outcome.rules?.includes(GROUP_BRIEF_RULE.id)
    const bounded = brief || hint || claims.length > 0
    const decision = decide({ ...outcome, audit: { ...outcome.audit, ...(hint && { contextOpportunity: hint.id }),
      ...(bounded && { contextSourceIds: brief ? priorIds : ids }) } })
    if (decision.kind === 'accept' && decision.ticketId) {
      if (hint && opportunity) await tx.put('source-state', opportunityId(hint.id), { id: hint.id, state: 'accepted', ticketId: decision.ticketId } satisfies Opportunity, opportunity.revision)
      for (const claim of claims) await tx.put('source-state', claim.key, { at: claim.at, ticketId: decision.ticketId }, claim.revision)
      const reads = KV.group.reads(decision.ticketId), old = await tx.get<string[]>('kv', reads)
      await tx.put('kv', reads, [...new Set([...(old?.value ?? []), ...ids])], old?.revision ?? 0)
    }
    return decision
  }
}

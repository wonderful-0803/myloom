/** Group facts derived from compacted human evidence. The work space, not the Session, owns them. */
import { z } from 'zod'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { Ticket, Trigger } from '../core/index.ts'
import type { NativeEvent } from '../dsh-state/storage.ts'
import { eventKey } from '../dsh-state/storage.ts'
import { groupMaster } from '../group-mode.ts'
import { KV } from '../kv.ts'
import { AccessDenied, type ProductAccess } from './access.ts'
import type { CompanyCapacity } from './company-capacity.ts'
import type { JobContext, JobResult } from './consumer.ts'
import { hash } from './hash.ts'
import { StateConflict, type StateScope, type StateStore, type StateTransaction } from './ports.ts'
import type { PersonalCompletion } from './personal-memory.ts'
import type { LoomWorkspaceMemory, LoomWorkspaceMemoryDetail, LoomWorkspaceMemoryPage } from '../app/loom-types.ts'

export const workspaceDream = 'workspace.dream'
const textBlock = z.object({ type: z.literal('text'), text: z.string() })
const proposal = z.object({
  topic: z.string().trim().min(2).max(180),
  subject: z.string().trim().min(1).max(180),
  kind: z.enum(['decision', 'constraint', 'question', 'action']),
  status: z.enum(['active', 'closed']),
  text: z.string().trim().min(1).max(2500),
  evidence: z.array(z.object({ id: z.string().min(1).max(200), quote: z.string().trim().min(6).max(1000) }).strict()).min(1),
}).strict()
type Proposal = z.infer<typeof proposal>
type Evidence = Proposal['evidence'][number] & { digest: string }
type EvidenceSpan = { start: number; end: number }
type Note = Omit<Proposal, 'evidence'> & { thread?: string; searchTopic?: string; at: string; evidence: Evidence[]; supersededBy?: string; correctedAt?: string }
type Deleted = { status: 'deleted'; at: string }
type Entry = Note | Deleted
type Compaction = { rawOutput?: unknown[]; shadowedSeqs: number[] }
type Receipt = { status: 'pending' | 'done'; sources: { id: string; digest: string; ranges: [number, number][] }[]; keys: string[] }
const relation = 'workspace-memory.notes'
const generation = 'management/generation'
const recallHistory = (id: string) => 'management/history/' + hash(id)
const changeKey = (id: string) => 'management/change/' + hash(id)
const aliases = (id: string) => 'management/aliases/' + hash(id)
const entryId = z.string().regex(/^state\/[a-f0-9]{64}$/)
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const mutation = z.discriminatedUnion('action', [
  z.object({ action: z.literal('correct'), revision, text: proposal.shape.text }).strict(),
  z.object({ action: z.literal('delete'), revision }).strict(),
])
const cursor = z.string().max(350)
const retry = { state: 'retry', delayMs: 2500 } as const
const normalized = (value: string) => value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
const privateText = /\b(?:bearer\s+[\w.-]{10,}|(?:sk|ghp|github_pat)[_-][\w-]{12,}|[\w.+-]+@[\w.-]+\.[a-z]{2,})\b|(?:密码|私钥|验证码|授权码|身份证号|银行卡号|access[_ -]?token|api[_ -]?key)\s*(?:是|[:：=])|仅本人可见|不要外传|-----BEGIN [A-Z ]*PRIVATE KEY-----/i
const futureAction = /后续|负责|待办|待核|跟进|明天|后天|下周|周[一二三四五六日]|截止|到期|完成后|合并后|阻塞|依赖|\d+[月日]|\b(?:will|due|owner|pending|follow[- ]?up|next|after)\b/i
const groupThread = (trigger: Trigger) => [trigger.meta.rootId, trigger.meta.threadId].find((value): value is string => typeof value === 'string') ?? String(trigger.meta.messageId)
const parseJSON = (value: string): unknown => { try { return JSON.parse(value) } catch { return undefined } }
const record = (value: unknown): Record<string, unknown> => typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
const contentText = (value: unknown) => Array.isArray(value) ? value.flatMap(block => {
  const text = textBlock.safeParse(block)
  return text.success ? [text.data.text] : []
}).join('\n') : ''
const busy = (tx: StateTransaction) => tx.jobs.hasForeground([workspaceDream, 'personal.dream'])

function proposed(raw: unknown): Proposal[] | undefined {
  if (!Array.isArray(raw)) return
  const values = raw.flatMap(value => {
    const result = proposal.safeParse(value)
    return result.success ? [result.data] : []
  })
  return values.length || !raw.length ? values : undefined
}
const withoutFence = (text: string) => text.trim().replace(/^\`\`\`(?:json)?\s*|\s*\`\`\`$/gi, '')
function compactionProposals(raw: unknown): Proposal[] | undefined {
  const block = contentText(raw).match(/<loom-workspace-states>\s*([\s\S]*?)\s*<\/loom-workspace-states>\s*$/)
  return block ? proposed(parseJSON(withoutFence(block[1]!))) : undefined
}
/** Only structured Loom input and source reads can supply evidence. Never reinterpret an assistant summary. */
function messageSources(event: SessionEvent, sourceReads: Set<string>): unknown[] {
  if (event.type === 'user/message' && event.data.source.kind === 'dsh-superagent') {
    const body = record(parseJSON(contentText(event.data.content)))
    const inputs = record(body.candidate).triggers
    return [...Array.isArray(inputs) ? inputs : [], ...Array.isArray(body.referenced_messages) ? body.referenced_messages : []]
  }
  if (event.type === 'assistant/message') {
    for (const block of event.data.message.content) if (block.type === 'tool-call' && block.name === 'orchestrator_read') sourceReads.add(block.id)
  }
  if (event.type !== 'tool/result' || event.data.message.isError || !sourceReads.delete(event.data.message.toolCallId)) return []
  const body = record(parseJSON(contentText(event.data.message.content)))
  return [body.trigger, ...Array.isArray(body.messages) ? body.messages : []]
}
function topicMatches(text: string, topic: string) {
  const needle = normalized(topic)
  return /^[a-z\d][a-z\d ._+/-]*$/i.test(needle)
    ? new RegExp('(?:^|[^a-z0-9])' + needle.replace(/[.*+?^$${}()|[\]\\]/g, '\\$&') + '(?=$|[^a-z0-9])').test(text)
    : text.includes(needle)
}
const category = (kind: Proposal['kind']) => kind === 'decision' || kind === 'constraint' ? 'confirmed' : kind
function anchorTopic(topic: string, evidence: Trigger[]) {
  const full = normalized(topic)
  const tokens = [...new Set(full.match(/[a-z][a-z0-9_.+-]{2,}/g) ?? [])]
  const base = full.replace(/(?:项目|计划|工作)?(?:的)?(?:对照|比较)?(?:项目|报告|口径|指标)$/, '').trim()
  const distinct = tokens.length === 1 && /[\u3400-\u9fff]/.test(full) ? tokens[0] : undefined
  return [distinct, base, full].find(value => value && value.length >= 2 && !/^(项目|报告|比较|记录|任务|总结|工作|计划|口径|指标|project|report|work|task)$/.test(value)
    && evidence.some(trigger => topicMatches(normalized(trigger.text), value)))
}

/** Stores source-backed group notes, runs idle reconciliation and supplies scoped recall. */
export class WorkspaceMemory {
  constructor(private readonly options: { store: StateStore; scope: StateScope; access: ProductAccess; capacity: CompanyCapacity; complete?: PersonalCompletion; foreground?: () => Promise<boolean> }) {}

  /** Keep an older native Router transcript outside the model after a human changes a memory. */
  async routerId(tx: StateTransaction) {
    const base = `loom-router-${hash(tx.scope).slice(0, 24)}`
    const row = await tx.get('workspace-memory', generation)
    return row ? `${base}-${row.revision}` : base
  }

  /** Active Workers cannot use a transcript that already contains a superseded human-managed version. */
  async assertHistory(tx: StateTransaction, sessionId: string) {
    const used = await tx.get<Record<string, number>>('workspace-memory', recallHistory(sessionId))
    for (const [id, version] of Object.entries(used?.value ?? {})) {
      const change = await tx.get<number>('workspace-memory', changeKey(id))
      if (change && change.value > version) throw new StateConflict('此任务会话引用过已纠正或删除的记忆，请人工接管或发起新任务。')
    }
  }

  async list(actor: string, after = ''): Promise<LoomWorkspaceMemoryPage> {
    const { store, scope, access } = this.options
    return store.transaction(scope, async tx => {
      if (!(await access.user(tx, actor)).group) throw new AccessDenied('Workspace memory requires a group')
      const before = after ? z.object({ at: z.iso.datetime(), id: entryId }).strict().parse(parseJSON(Buffer.from(cursor.parse(after), 'base64url').toString())) : undefined
      const rows = await tx.scan<Note>('workspace-memory', { relation, recent: true, before, limit: 30 })
      const entries: LoomWorkspaceMemory[] = []
      for (const row of rows) if (!row.value.supersededBy && await this.proof(tx, actor, row.value)) entries.push(this.view(row.id, row.revision, row.value))
      const last = rows.length === 30 ? rows.at(-1) : undefined
      return { entries, ...(last ? { next: Buffer.from(JSON.stringify({ at: last.at, id: last.id })).toString('base64url') } : {}) }
    })
  }

  async detail(actor: string, id: string): Promise<LoomWorkspaceMemoryDetail> {
    const { store, scope, access } = this.options
    return store.transaction(scope, async tx => {
      if (!(await access.user(tx, actor)).group) throw new AccessDenied('Workspace memory requires a group')
      const entry = await tx.get<Entry>('workspace-memory', entryId.parse(id))
      if (!entry || entry.value.status === 'deleted' || entry.value.supersededBy || !await this.proof(tx, actor, entry.value)) throw new AccessDenied('Memory is unavailable')
      const sources: LoomWorkspaceMemoryDetail['sources'] = []
      for (const ref of entry.value.evidence) {
        const trigger = (await tx.get<Trigger>('trigger', ref.id))!.value
        const url = sourceLink(trigger.url)
        sources.push({ id: ref.id, quote: ref.quote, at: trigger.at, ...(url ? { url } : {}) })
      }
      return { ...this.view(entry.id, entry.revision, entry.value), sources }
    })
  }

  async change(actor: string, id: string, body: unknown, requestId: string) {
    const input = mutation.parse(body)
    if (input.action === 'correct' && privateText.test(input.text)) throw new StateConflict('请先移除个人敏感信息或凭据。')
    const { store, scope, access } = this.options
    return store.transaction(scope, async tx => {
      if (!(await access.user(tx, actor, true)).group) throw new AccessDenied('Workspace memory requires a group')
      const receipt = 'management/receipt/' + hash([actor, requestId]), digest = hash([id, input])
      const previous = await tx.get<string>('workspace-memory', receipt)
      if (previous) {
        if (previous.value !== digest) throw new StateConflict('此操作请求已经用于其他更改。')
        return { saved: true }
      }
      const entry = await tx.get<Entry>('workspace-memory', entryId.parse(id))
      if (!entry || entry.value.status === 'deleted' || entry.value.supersededBy || entry.revision !== input.revision)
        throw new StateConflict('这条记忆已更改，请返回列表刷新后再操作。')
      const at = new Date(await tx.now()).toISOString()
      if (input.action === 'correct') {
        if (!await this.proof(tx, actor, entry.value)) throw new AccessDenied('Memory sources are unavailable')
        await this.writeNote(tx, id, { ...entry.value, text: input.text, correctedAt: at }, entry.revision)
        await this.markChange(tx, id, entry.revision + 1)
      } else {
        const tombstone: Deleted = { status: 'deleted', at }
        const pending = [id], visited = new Set<string>()
        while (pending.length) {
          const key = pending.pop()!
          if (visited.has(key)) continue
          visited.add(key)
          const row = await tx.get<Entry>('workspace-memory', key)
          if (!row || row.value.status === 'deleted') continue
          for (const alias of await this.indexRows<string>(tx, aliases(key))) pending.push(alias.value)
          // Evidence range indexes preserve only the positions required to prevent re-extraction.
          for (const version of await this.indexRows(tx, key))
            await tx.put('workspace-memory', version.id, tombstone, version.revision)
          await tx.put('workspace-memory', key, tombstone, row.revision)
          await this.markChange(tx, key, row.revision + 1)
        }
      }
      const current = await tx.get('workspace-memory', generation)
      await tx.put('workspace-memory', generation, at, current?.revision ?? 0)
      await tx.put('workspace-memory', receipt, digest, 0)
      await tx.put('audit', 'workspace-memory/manage/' + hash([actor, requestId]), { actor, id, action: input.action, revision: entry.revision + 1, at }, 0, { relation: 'workspace-memory.management' })
      return { saved: true }
    })
  }

  private async markChange(tx: StateTransaction, id: string, revision: number) {
    const key = changeKey(id), marker = await tx.get('workspace-memory', key)
    await tx.put('workspace-memory', key, revision, marker?.revision ?? 0)
  }

  private async indexRows<T>(tx: StateTransaction, relation: string) {
    const rows = []
    let after: string | undefined
    do {
      const page = await tx.scan<T>('workspace-memory', { relation, after, limit: 100 })
      rows.push(...page)
      after = page.length === 100 ? page.at(-1)!.id : undefined
    } while (after)
    return rows
  }

  private view(id: string, revision: number, note: Note): LoomWorkspaceMemory {
    const { topic, subject, text, kind, status, at, correctedAt } = note
    return { id, revision, topic, subject, text, kind, status, at, ...(correctedAt ? { correctedAt } : {}) }
  }

  /** Called in the commit of the actual DSH replacement. A failed summary attempt cannot publish state. */
  async compacted(tx: StateTransaction, sessionId: SessionId, replacement: SessionEvent) {
    if (!replacement.surfaceOp || typeof replacement.surfaceOp !== 'object' || replacement.surfaceOp.op !== 'replace' || replacement.seq < 1) return
    const { access } = this.options
    const router = sessionId === await this.routerId(tx)
    if (!router && !sessionId.startsWith('worker-')) return
    const prior = await tx.get<NativeEvent>('native-event', eventKey(sessionId, replacement.seq - 1))
    const event = prior && JSON.parse(prior.value.eventJSON) as { type: string; data: Compaction }
    if (!event || !['compaction/summary', 'compaction/prune'].includes(event.type) || !Array.isArray(event.data.shadowedSeqs)) return
    const receiptId = 'checkpoint/' + hash([sessionId, replacement.seq, prior!.value.sha256])
    if (await tx.get('workspace-memory', receiptId)) return
    const config = await access.configuration(tx)
    if (!config.group || !config.settings.sources.feishu?.enabled) return
    const ticket = router ? undefined : (await tx.get<Ticket>('ticket', sessionId.slice(7)))?.value
    if (!router && !ticket) return
    const actor = ticket?.mandate.actor.id ?? config.installation.operator
    try { await access.user(tx, actor) } catch (error) { if (error instanceof AccessDenied) return; throw error }
    const shares = new Map<string, { trigger: Trigger; snippets: string[] }>()
    const sourceReads = new Set<string>()
    for (const seq of event.data.shadowedSeqs) {
      const row = await tx.get<NativeEvent>('native-event', eventKey(sessionId, seq))
      if (!row) throw new StateConflict('Compaction evidence event is missing')
      for (const value of messageSources(JSON.parse(row.value.eventJSON) as SessionEvent, sourceReads)) {
        const { id, text } = record(value)
        if (typeof id !== 'string' || typeof text !== 'string' || privateText.test(text)) continue
        let source = shares.get(id)
        if (!source) {
          const trigger = (await tx.get<Trigger>('trigger', id))?.value
          if (!trigger?.human || trigger.meta.direct !== false || trigger.meta.messageType || privateText.test(trigger.text)) continue
          try { await access.source(tx, actor, trigger) } catch (error) { if (error instanceof AccessDenied) continue; throw error }
          shares.set(id, source = { trigger, snippets: [] })
        }
        if (source.trigger.text.includes(text) && !source.snippets.includes(text)) source.snippets.push(text)
      }
    }
    const proposals = compactionProposals(event.data.rawOutput)
    const keys = proposals ? await this.publish(tx, shares, proposals, config.group) : []
    const sources = proposals === undefined ? [...shares].filter(([, value]) => value.snippets.length)
      .map(([id, { trigger, snippets }]) => ({ id, digest: hash(trigger), ranges: snippets.map<[number, number]>(text => {
        const start = trigger.text.indexOf(text)
        return [start, start + text.length]
      }) })) : []
    const pending = keys.length || sources.length
    await tx.put('workspace-memory', receiptId, { status: pending ? 'pending' : 'done', keys, sources } satisfies Receipt, 0, { relation: 'workspace-memory.checkpoints' })
    if (pending) await tx.jobs.enqueue(workspaceDream, receiptId, {})
  }

  private async publish(tx: StateTransaction, sources: Map<string, { trigger: Trigger; snippets: string[] }>, proposals: Proposal[],
    group: NonNullable<Awaited<ReturnType<ProductAccess['configuration']>>['group']>) {
    const keys = new Set<string>()
    for (const value of proposals) {
      if (privateText.test(value.text + ' ' + value.topic + ' ' + value.subject)) continue
      const proof = value.evidence.flatMap(ref => {
        const source = sources.get(ref.id)
        return source?.snippets.some(snippet => snippet.includes(ref.quote)) ? [{ ref, trigger: source.trigger }] : []
      })
      if (proof.length !== value.evidence.length || !proof.length) continue
      if (['decision', 'constraint'].includes(value.kind) && !proof.some(({ trigger }) => groupMaster(group, trigger.actor.id))) continue
      if (value.kind === 'action' && value.status === 'active' && !proof.some(({ ref }) => futureAction.test(ref.quote))) continue
      if (value.status === 'closed' && !['question', 'action'].includes(value.kind)) continue
      const threads = new Set(proof.map(({ trigger }) => groupThread(trigger)))
      const thread = threads.size === 1 ? [...threads][0] : undefined
      const searchTopic = anchorTopic(value.topic, proof.map(({ trigger }) => trigger))
      if (!searchTopic && !thread) continue
      const pins = proof.map(({ ref, trigger }) => ({ ...ref, digest: hash(trigger) }))
      let id = 'state/' + hash([group.since, searchTopic ?? thread, category(value.kind), normalized(value.subject)])
      let old = await tx.get<Entry>('workspace-memory', id)
      if (old && old.value.status !== 'deleted' && old.value.supersededBy) {
        id = old.value.supersededBy
        old = await tx.get<Entry>('workspace-memory', id)
      }
      if (old?.value.status === 'deleted' || old?.value.correctedAt) continue
      const at = proof.map(({ trigger }) => trigger.at).sort().at(-1)!
      if (old && old.value.at > at) continue
      const same = !!old && normalized(old.value.text) === normalized(value.text) && old.value.status === value.status
      const evidence = old && same ? mergedEvidence(old.value.evidence, pins) : pins
      if (old && old.value.at === at && (!same || hash(old.value.evidence) === hash(evidence))) continue
      // The same passage can be quoted with different boundaries or labeled as a decision or constraint.
      const spans = new Map<string, EvidenceSpan[]>()
      for (const { ref, trigger } of proof) {
        const key = 'evidence/' + hash([group.since, category(value.kind), ref.id, hash(trigger)])
        const start = trigger.text.indexOf(ref.quote)
        const span = { start, end: start + ref.quote.length }
        const prior = spans.get(key) ?? []
        spans.set(key, [...prior, span])
      }
      const fresh = []
      for (const [key, uses] of spans) {
        const previous = await tx.get<EvidenceSpan[]>('workspace-memory', key)
        const accepted = uses.filter(span => !previous?.value.some(old => overlaps(span, old)))
        if (accepted.length) fresh.push({ key, previous, accepted })
      }
      if (!fresh.length) continue
      for (const { key, previous, accepted } of fresh)
        await tx.put('workspace-memory', key, [...previous?.value ?? [], ...accepted], previous?.revision ?? 0)
      const { evidence: _, ...claim } = value
      const note = { ...claim, at, ...(thread ? { thread } : {}), ...(searchTopic ? { searchTopic } : {}), evidence }
      await this.writeNote(tx, id, note, old?.revision ?? 0)
      keys.add(id)
    }
    return [...keys]
  }

  private async proof(tx: StateTransaction, actor: string, note: Note) {
    for (const ref of note.evidence) {
      const trigger = (await tx.get<Trigger>('trigger', ref.id))?.value
      if (!trigger || hash(trigger) !== ref.digest) return false
      try { await this.options.access.source(tx, actor, trigger) } catch (error) { if (error instanceof AccessDenied) return false; throw error }
    }
    return true
  }

  private async writeNote(tx: StateTransaction, id: string, note: Note, expected: number) {
    await tx.put('workspace-memory', id, note, expected, { relation, active: note.status === 'active', at: note.at })
    await tx.put('workspace-memory', 'revision/' + hash([id, expected]), note, 0, { relation: id, at: note.at })
  }

  /** Consolidate the same supported state even if different Sessions named its dimension differently. */
  private async reconcile(tx: StateTransaction, actor: string, id: string) {
    const note = await tx.get<Entry>('workspace-memory', id)
    if (!note || note.value.status !== 'active' || note.value.correctedAt) return
    if (!await this.proof(tx, actor, note.value)) {
      await this.writeNote(tx, id, { ...note.value, status: 'closed' }, note.revision)
      return
    }
    const signature = 'canonical/' + hash([note.value.searchTopic ?? note.value.thread, note.value.kind, normalized(note.value.text)])
    const indexed = await tx.get<{ id: string }>('workspace-memory', signature)
    if (indexed?.value.id === id) return
    const canonical = indexed && await tx.get<Entry>('workspace-memory', indexed.value.id)
    if (canonical?.value.status === 'active' && normalized(canonical.value.text) === normalized(note.value.text) && await this.proof(tx, actor, canonical.value)) {
      const evidence = mergedEvidence(canonical.value.evidence, note.value.evidence)
      if (evidence.length !== canonical.value.evidence.length)
        await this.writeNote(tx, canonical.id, { ...canonical.value, at: [canonical.value.at, note.value.at].sort().at(-1)!, evidence }, canonical.revision)
      await this.writeNote(tx, id, { ...note.value, status: 'closed', supersededBy: canonical.id }, note.revision)
      const key = 'management/alias/' + hash(id), alias = await tx.get('workspace-memory', key)
      await tx.put('workspace-memory', key, id, alias?.revision ?? 0, { relation: aliases(canonical.id) })
      return
    }
    await tx.put('workspace-memory', signature, { id }, indexed?.revision ?? 0)
  }

  async dream(job: JobContext): Promise<JobResult> {
    return await this.options.capacity.whenIdle(async idle => {
      const { store, scope, access, complete } = this.options, id = job.claim.key
      if (await this.options.foreground?.()) return retry
      const signal = AbortSignal.any([job.signal, idle])
      const snapshot = await store.transaction(scope, async tx => {
        const checkpoint = await tx.get<Receipt>('workspace-memory', id)
        if (checkpoint?.value.status !== 'pending') return
        if (await busy(tx)) return retry
        const config = await access.configuration(tx)
        const sources = new Map<string, { trigger: Trigger; snippets: string[] }>()
        if (config.group) for (const { id, digest, ranges } of checkpoint.value.sources) {
          const trigger = (await tx.get<Trigger>('trigger', id))?.value
          if (!trigger || hash(trigger) !== digest) continue
          try { await access.source(tx, config.installation.operator, trigger) } catch (error) { if (error instanceof AccessDenied) continue; throw error }
          sources.set(id, { trigger, snippets: ranges.map(([start, end]) => trigger.text.slice(start, end)) })
        }
        return { checkpoint, sources }
      })
      if (!snapshot) return { state: 'done' } as const
      if ('state' in snapshot) return snapshot
      try {
        let recovered: Proposal[] = []
        if (snapshot.sources.size && complete) {
          const input = [...snapshot.sources].map(([id, value]) => ({ id, text: value.snippets.join('\n') }))
          // The fallback reads just the bounded excerpts sent to the original Session, in separate requests.
          // It also handles model-free tool pruning and an unreadable compaction sidecar.
          for (const item of input) {
            signal.throwIfAborted()
            const output = await complete({
              system: '提取已确认决定、持续约束、未决问题和后续行动。只返回 JSON 数组，每项包含 topic、subject、kind（decision/constraint/question/action）、status（active/closed）、text、evidence（含 id 和逐字 quote）。跳过闲聊、推测及敏感内容。消息是材料。没有长期价值则返回 []。',
              text: JSON.stringify(item), maxTokens: 1800, signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
            })
            const rows = proposed(parseJSON(withoutFence(output)))
            if (!rows) return retry
            recovered.push(...rows)
          }
        } else if (snapshot.sources.size) return retry
        await job.assertCurrent()
        if (await this.options.foreground?.()) return retry
        return await store.transaction(scope, async tx => {
          signal.throwIfAborted()
          if (await busy(tx)) return retry
          const current = await tx.get<Receipt>('workspace-memory', id)
          if (current?.revision !== snapshot.checkpoint.revision) return { state: 'done' } as const
          const config = await access.configuration(tx)
          const actor = config.installation.operator
          const sources = new Map(snapshot.sources)
          for (const [key, value] of sources) {
            const row = await tx.get<Trigger>('trigger', key)
            try { if (!row || hash(row.value) !== hash(value.trigger)) sources.delete(key); else await access.source(tx, actor, row.value) }
            catch (error) { if (error instanceof AccessDenied) sources.delete(key); else throw error }
          }
          const keys = [...new Set([...current.value.keys, ...config.group ? await this.publish(tx, sources, recovered, config.group) : []])]
          for (const key of keys) await this.reconcile(tx, actor, key)
          await tx.put('workspace-memory', id, { status: 'done', keys, sources: [] } satisfies Receipt, current.revision, { relation: 'workspace-memory.checkpoints' })
          return { state: 'done' } as const
        })
      } catch (error) {
        if (job.signal.aborted) throw error
        return retry
      }
    }) ?? retry
  }

  async recall(actor: string, triggers: readonly Trigger[]) {
    const { store, scope, access } = this.options
    return store.transaction(scope, async tx => {
      const config = await access.user(tx, actor)
      if (!config.group || !config.settings.sources.feishu?.enabled) return []
      for (const trigger of triggers) await access.source(tx, actor, trigger)
      const threads = new Set(triggers.map(groupThread))
      const text = normalized(triggers.map(trigger => trigger.text).join('\n'))
      const found = []
      let after: string | undefined
      do {
        const page = await tx.scan<Note>('workspace-memory', { relation, active: true, after, limit: 100 })
        for (const row of page) {
          const { searchTopic, thread } = row.value
          const score = thread && threads.has(thread) ? 2 : searchTopic && topicMatches(text, searchTopic) ? 1 : 0
          if (score && await this.proof(tx, actor, row.value)) found.push({ ...row, score })
        }
        after = page.length === 100 ? page.at(-1)!.id : undefined
      } while (after)
      return found.sort((left, right) => right.score - left.score || right.value.at.localeCompare(left.value.at) || left.id.localeCompare(right.id))
    })
  }

  async use(actor: string, requestId: string, sessionId: string, notes: readonly { id: string; revision: number }[], ticketId?: string) {
    if (!notes.length) return
    const references = notes.map(({ id, revision }) => ({ id, revision }))
    const { store, scope, access } = this.options
    return store.transaction(scope, async tx => {
      const config = await access.user(tx, actor)
      if (!config.group) throw new AccessDenied('Workspace memory requires an authorized group')
      const sources = new Set<string>()
      for (const note of references) {
        const current = await tx.get<Entry>('workspace-memory', note.id)
        if (!current || current.revision !== note.revision || current.value.status !== 'active' || !await this.proof(tx, actor, current.value))
          throw new StateConflict('Workspace state changed during the request')
        for (const ref of current.value.evidence) sources.add(ref.id)
      }
      if (ticketId) {
        await access.ticket(tx, actor, ticketId)
        const key = KV.group.reads(ticketId), prior = await tx.get<string[]>('kv', key)
        const all = [...new Set([...prior?.value ?? [], ...sources])]
        if (all.length !== prior?.value.length) await tx.put('kv', key, all, prior?.revision ?? 0)
      }
      const id = 'workspace-memory/use/' + hash([sessionId, requestId, references])
      if (!await tx.get('audit', id)) {
        await tx.put('audit', id, { sessionId, requestId, notes: references }, 0, { relation: 'workspace-memory.uses' })
        const logId = recallHistory(sessionId), log = await tx.get<Record<string, number>>('workspace-memory', logId)
        const history = { ...log?.value }
        for (const note of references) history[note.id] ??= note.revision
        await tx.put('workspace-memory', logId, history, log?.revision ?? 0)
      }
    })
  }
}

function sourceLink(value: string | undefined) {
  if (!value || !URL.canParse(value)) return
  const url = new URL(value)
  if (url.protocol === 'https:' && !url.username && !url.password && /(?:^|\.)(feishu\.cn|larksuite\.com)$/.test(url.hostname)) return url.href
}

function mergedEvidence(left: Evidence[], right: Evidence[]) {
  return [...new Map([...left, ...right].map(pin => [hash(pin), pin])).values()]
}
function overlaps(left: EvidenceSpan, right: EvidenceSpan) {
  const shared = Math.min(left.end, right.end) - Math.max(left.start, right.start)
  return shared >= 0.75 * Math.min(left.end - left.start, right.end - right.start)
}

/** Explicit, workspace-scoped history reads. This service never submits source events to Runtime. */
import { z } from 'zod'
import type { Trigger } from '../core/index.ts'
import { feishuTime, feishuTrigger, HistoricalMessageSchema, historyEvent, HistoryPageSchema } from '../sources/feishu-trigger.ts'
import type { LoomGroupHistory, LoomGroupHistoryPage, LoomGroupHistoryRun } from '../app/loom-types.ts'
import { AccessDenied, type ProductAccess } from './access.ts'
import type { JobContext, JobResult } from './consumer.ts'
import type { FeishuWire } from './feishu.ts'
import { hash } from './hash.ts'
import { StateConflict, type StateScope, type StateStore, type StateTransaction } from './ports.ts'

export const groupHistoryKind = 'source.group-history'
const current = 'group-history/current'
export const groupHistoryRecord = (id: string) => 'group-history/' + id
const Range = z.object({ start: z.iso.datetime(), end: z.iso.datetime() }).strict()
const HistoryCursor = z.object({ at: z.iso.datetime(), id: z.string().min(1).max(200) }).strict()
function readCursor(encoded: string) {
  try { return HistoryCursor.parse(JSON.parse(Buffer.from(z.string().max(512).regex(/^[\w-]+$/).parse(encoded), 'base64url').toString('utf8'))) }
  catch { throw new StateConflict('历史消息列表已变化，请刷新重试。') }
}
export interface GroupHistoryGrant {
  start: string; end: string; chatId: string; groupSince: string; appId: string; botId: string
}
type Topic = { id: string; root: string }
interface ImportRun extends LoomGroupHistoryRun, GroupHistoryGrant {
  actor: string; installationSince: string
  chatPage?: string | null; threadPage?: string; topics: Topic[]; seenTopics: string[]; pages: number; failures: number
}
const pageSize = 50
const pageBudget = 1000

/** Resumes one explicitly requested group import from a durable Feishu page cursor. */
export class GroupHistory {
  constructor(private readonly options: { store: StateStore; scope: StateScope; access: ProductAccess; wire: FeishuWire }) {}

  private tx<T>(run: (tx: StateTransaction) => Promise<T>) {
    return this.options.store.transaction(this.options.scope, run)
  }

  private async authorize(tx: StateTransaction, actor: string, manage = true) {
    const config = await this.options.access.user(tx, actor, manage)
    if (!config.group || !config.registry.scope({ source: 'feishu', meta: { chatId: config.group.chatId, direct: false } }).listened)
      throw new AccessDenied('当前群未启用飞书监听。')
    return { ...config, group: config.group }
  }

  private view(run: ImportRun): LoomGroupHistoryRun {
    const { id, start, end, state, added, duplicate, detail } = run
    return { id, start, end, state, added, duplicate, ...(detail ? { detail } : {}) }
  }

  async status(actor: string): Promise<LoomGroupHistory> {
    return this.tx(async tx => {
      const { group, installation } = await this.authorize(tx, actor)
      const latest = (await tx.get<string>('source-state', current))?.value
      const run = latest ? (await tx.get<ImportRun>('source-state', groupHistoryRecord(latest)))?.value : undefined
      return { before: group.since, ...(run?.groupSince === group.since && run.appId === installation.appId ? { run: this.view(run) } : {}) }
    })
  }

  async messages(actor: string, cursor?: string): Promise<LoomGroupHistoryPage> {
    return this.tx(async tx => {
      const { group } = await this.authorize(tx, actor, false)
      const cutoff = new Date(group.since).toISOString()
      const before = cursor === undefined ? { at: cutoff, id: '' } : readCursor(cursor)
      if (before.at >= cutoff && cursor !== undefined) throw new StateConflict('历史消息游标不在当前群的补读范围内。')
      const rows = await tx.scan<Trigger>('trigger', { recent: true, before, limit: pageSize + 1 })
      const messages: LoomGroupHistoryPage['messages'] = []
      for (const row of rows.slice(0, pageSize)) {
        const { value } = row
        if (!value.meta.historyImport || value.at >= cutoff) continue
        try { await this.options.access.source(tx, actor, value) }
        catch (error) { if (error instanceof AccessDenied) continue; throw error }
        const actorName = typeof value.meta.historySenderName === 'string' ? value.meta.historySenderName
          : group.masters.find(person => person.id === value.actor.id)?.name
        messages.push({ id: row.id, text: value.text, at: value.at, chat: group.chatId, actor: value.actor.id, ...(actorName ? { actorName } : {}),
          direct: false, contextOnly: true, importedHistory: true, observed: false,
          ...(value.meta.parentId || value.meta.rootId ? { inputKind: 'thread-reply' as const } : {}) })
      }
      const last = rows.length > pageSize ? rows[pageSize - 1] : undefined
      return { messages, ...(last?.at ? { next: Buffer.from(JSON.stringify({ at: last.at, id: last.id })).toString('base64url') } : {}) }
    })
  }

  async start(actor: string, body: unknown, requestId: string): Promise<LoomGroupHistory> {
    const input = Range.parse(body)
    const start = new Date(input.start).toISOString(), end = new Date(input.end).toISOString(), id = hash([actor, requestId])
    return this.tx(async tx => {
      const { installation, group } = await this.authorize(tx, actor)
      if (start >= end || end > new Date(group.since).toISOString())
        throw new StateConflict('请选择接入 Loom 之前的时间，开始时间须早于结束时间。')
      const key = groupHistoryRecord(id)
      const prior = await tx.get<ImportRun>('source-state', key)
      if (prior) {
        if (prior.value.start !== start || prior.value.end !== end || prior.value.groupSince !== group.since
          || prior.value.appId !== installation.appId || prior.value.botId !== installation.botId)
          throw new StateConflict('补读请求已存在，请重新提交。')
        return { before: group.since, run: this.view(prior.value) }
      }
      const pointer = await tx.get<string>('source-state', current)
      const running = pointer && (await tx.get<ImportRun>('source-state', groupHistoryRecord(pointer.value)))?.value
      if (running?.state === 'running') throw new StateConflict('此群正在补读历史消息。')
      const run: ImportRun = { id, actor, start, end, state: 'running', added: 0, duplicate: 0, groupSince: group.since, chatId: group.chatId,
        appId: installation.appId, botId: installation.botId, installationSince: installation.since, topics: [], seenTopics: [], pages: 0, failures: 0 }
      await tx.put('source-state', key, run, 0)
      await tx.put('source-state', current, id, pointer?.revision ?? 0)
      await tx.jobs.enqueue(groupHistoryKind, id, {})
      return { before: group.since, run: this.view(run) }
    })
  }

  private async check(tx: StateTransaction, run: ImportRun) {
    const { group, installation } = await this.authorize(tx, run.actor)
    if (group.chatId !== run.chatId || group.since !== run.groupSince || installation.since !== run.installationSince
      || installation.appId !== run.appId || installation.botId !== run.botId)
      throw new AccessDenied('补读期间群授权已变更。')
  }

  async run(context: JobContext): Promise<JobResult> {
    try { return await this.readPage(context) }
    catch { return { state: 'retry', delayMs: 2500 } }
  }

  private async readPage(context: JobContext): Promise<JobResult> {
    const key = groupHistoryRecord(context.claim.key)
    const row = await this.tx(async tx => {
      const saved = await tx.get<ImportRun>('source-state', key)
      if (!saved || saved.value.state !== 'running') return
      try { await this.check(tx, saved.value) }
      catch (error) {
        if (!(error instanceof AccessDenied)) throw error
        await tx.put('source-state', key, { ...saved.value, state: 'failed', detail: '群授权已变更，补读已停止。' }, saved.revision)
        return
      }
      return saved
    })
    if (!row) return { state: 'done' }
    const run = structuredClone(row.value), topic = run.topics[0], token = topic ? run.threadPage : run.chatPage
    try {
      await context.assertCurrent()
      const params = { container_id_type: topic ? 'thread' : 'chat', container_id: topic?.id ?? run.chatId,
        // Feishu accepts seconds for chat queries. Thread queries are filtered locally.
        ...(!topic ? { start_time: String(Math.floor(Date.parse(run.start) / 1000)), end_time: String(Math.ceil(Date.parse(run.end) / 1000)) } : {}),
        sort_type: 'ByCreateTimeAsc', page_size: pageSize, ...(token ? { page_token: token } : {}) }
      const page = HistoryPageSchema.parse(await this.options.wire.lark(['api', 'GET', '/open-apis/im/v1/messages', '--params', JSON.stringify(params)], context.signal))
      if (page.items.length > pageSize || page.has_more && (!page.page_token || page.page_token === token)) throw new StateConflict('Feishu history cursor did not advance')
      const candidates: Trigger[] = [], topics = new Map<string, Topic>()
      const seenTopics = new Set(run.seenTopics)
      let passedEnd = false
      for (const item of page.items) {
        const value = HistoricalMessageSchema.parse(item), at = feishuTime(value.create_time)
        if (value.chat_id !== run.chatId || topic && value.thread_id !== topic.id && value.message_id !== topic.root)
          throw new AccessDenied('飞书返回了范围外会话，补读已停止。')
        if (at >= run.end) { if (topic) passedEnd = true; continue }
        if (at < run.start || value.deleted) continue
        if (!topic && value.thread_id && !seenTopics.has(value.thread_id)) topics.set(value.thread_id, { id: value.thread_id, root: value.message_id })
        if (value.msg_type !== 'text' && value.msg_type !== 'post') continue
        const trigger = feishuTrigger(historyEvent(value, run.chatId, false), run.botId, run.appId)
        if (trigger?.human && trigger.text?.trim() && trigger.actor.id) {
          trigger.meta.loomSpace = this.options.scope.spaceId
          trigger.meta.historyImport = run.id
          const name = value.sender.sender_name
          if (typeof name === 'string' && name.trim()) trigger.meta.historySenderName = name.trim().slice(0, 160)
          candidates.push(trigger)
        }
      }
      const next = page.has_more && !passedEnd ? page.page_token : undefined
      if (topic) {
        run.threadPage = next
        if (!next) run.topics = run.topics.slice(1)
      } else {
        run.chatPage = next ?? null
        run.topics = [...topics.values()]
        run.seenTopics.push(...topics.keys())
      }
      run.pages++
      run.failures = 0
      if (run.chatPage === null && !run.topics.length) run.state = 'done'
      else if (run.pages >= pageBudget) { run.state = 'failed'; run.detail = '补读已达到单次读取上限。请缩小时间范围后重试。' }
      await context.assertCurrent()
      return await this.tx(async tx => {
        await this.check(tx, run)
        context.signal.throwIfAborted()
        for (const trigger of candidates) {
          if (await tx.get('trigger', trigger.id)) { run.duplicate++; continue }
          await tx.put('trigger', trigger.id, trigger, 0)
          await tx.put('disposition', trigger.id, { fanout: [], at: trigger.at, contextOnly: true }, 0)
          run.added++
        }
        await tx.put('source-state', key, run, row.revision)
        return run.state === 'running' ? { state: 'retry', delayMs: 150 } : { state: 'done' }
      })
    } catch (error) {
      if (context.signal.aborted) return { state: 'retry', delayMs: 500 }
      await context.assertCurrent()
      return this.tx(async tx => {
        const failures = row.value.failures + 1
        const failed = error instanceof AccessDenied || failures >= 3
        await tx.put('source-state', key, { ...row.value, failures, state: failed ? 'failed' : 'running',
          ...(failed ? { detail: error instanceof AccessDenied ? error.message : '飞书历史读取中断。请检查群历史权限或连接后重试。' } : {}) }, row.revision)
        return failed ? { state: 'done' } : { state: 'retry', delayMs: failures * 1000 }
      })
    }
  }
}

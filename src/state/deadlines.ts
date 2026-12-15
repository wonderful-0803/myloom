import { z } from 'zod'
import { key, type Decision, type Outcome, type Trigger } from '../core/index.ts'
import type { LoomTaskDeadline } from '../app/loom-types.ts'
import { AccessDenied, type ProductAccess } from './access.ts'
import type { JobContext, JobResult } from './consumer.ts'
import type { FeishuWire } from './feishu.ts'
import { StateConflict, type SessionLease, type StateScope, type StateStore, type StateTransaction } from './ports.ts'
import type { AsyncTaskRuntime } from './runtime.ts'
import { GROUP_BRIEF_RULE } from '../group-mode.ts'

export const deadlineJobs = ['deadline.ask', 'deadline.start'] as const
const relation = 'deadline.requests'
const record = (id: string) => 'deadline/' + id
const question = '收到。你希望哪天几点开始处理？'
const hour = 3600_000, day = 24 * hour
const datePart = /(?:(?:本|这|下)?(?:周|星期|礼拜)[一二三四五六日天]|今天|明天|后天|\d{4}-\d{2}-\d{2}|(?:\d{4}年)?\d{1,2}月\d{1,2}[日号])/
const clockPart = /(?:(上午|早上|中午|下午|晚上|傍晚)\s*)?(\d{1,2}|[〇零一二两三四五六七八九十]{1,3})\s*(?:[:：]\s*(\d{2})|点(?:\s*(半|(?:\d{1,2}|[〇零一二两三四五六七八九十]{1,3})\s*分))?)/
const timetable = new RegExp(datePart.source + '\\s*' + clockPart.source, 'g')
const vagueDate = new RegExp(
  '(?:' + datePart.source + '|[本这下]周|周末|今晚|明晚|(?:本)?月底)(?:下班前|之前|以前|前|上午|下午|晚上)?', 'g',
)
const concreteWork = /合并|汇总|总结|整理|制作|生成|完成|输出|编写|撰写|核对|检查|更新|调研|查阅|提交|交付|修订|统计|归档/
const speculative = /要不要|要不|是否|能否|可不可以|有空|如果|要是|可能|比如|例如|计划讨论|建议讨论|已经|已完成|已合并|不用|别做|取消|[？?]/
const replyText = new RegExp('^(?:(?:可以|好的|就|那就|最晚|截止(?:到)?|(?:开工|开始|执行|交付)时间(?:是|为)?)[，,：:\\s]*)*' + datePart.source)
const absolute = z.iso.datetime({ offset: true })
export const deadlineEvidence = z.object({ title: z.string().trim().min(1).max(160), quote: z.string().trim().min(2).max(80) }).strict()
const clockNumber = (value: string) => {
  if (/^\d+$/.test(value)) return Number(value)
  const digit = (part: string) => '零一二三四五六七八九'.indexOf(part.replace('两','二').replace('〇','零'))
  const [tens, rest] = value.split('十')
  return rest === undefined ? digit(tens!) : (tens ? digit(tens) : 1) * 10 + (rest ? digit(rest) : 0)
}

export function deliveryTime(text: string, anchor: string): string | undefined {
  text = text.normalize('NFKC')
  const offset = 8 * hour
  const iso = text.trim().match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/)?.[0]
  if (iso && absolute.safeParse(iso).success) return new Date(iso).toISOString()
  const time = clockPart.exec(text)
  if (!time) return
  const [part, period, digits, minute, suffix] = time
  // A calendar date without a new clock value cannot be interpreted as an hour.
  const dateText = text.slice(0, time.index) + text.slice(time.index + part.length)
  const local = new Date(Date.parse(anchor) + offset)
  const base = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate())
  const weekday = /([本这下]?)(?:周|星期|礼拜)([一二三四五六日天])/.exec(dateText)
  const calendar = /(?:(\d{4})[-年])?(\d{1,2})[-月](\d{1,2})(?:[日号]|\b)/.exec(dateText)
  const relative = /今天|明天|后天/.exec(dateText)?.[0]
  let date: number
  if (weekday) {
    const wanted = '一二三四五六日'.indexOf(weekday[2]!.replace('天','日'))
    const current = (local.getUTCDay() + 6) % 7
    date = base + (wanted - current + (weekday[1] === '下' ? 7 : !weekday[1] && wanted < current ? 7 : 0)) * day
  } else if (calendar) {
    const [_, year, month, datePart] = calendar
    date = Date.UTC(Number(year ?? local.getUTCFullYear()), Number(month) - 1, Number(datePart))
    if (new Date(date).getUTCMonth() !== Number(month) - 1 || new Date(date).getUTCDate() !== Number(datePart)) return
  } else if (relative) date = base + ({今天:0,明天:1,后天:2}[relative] ?? 0) * day
  else return
  let hours = clockNumber(digits!)
  const minutes = minute ? Number(minute) : suffix === '半' ? 30 : suffix ? clockNumber(suffix.replace(/\s*分$/, '')) : 0
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59 || period && (hours > 12 || hours < 1)) return
  if (period && /下午|晚上|傍晚/.test(period) && hours < 12 || period === '中午' && hours < 11) hours += 12
  if (period && /上午|早上/.test(period) && hours === 12) return
  return new Date(date + hours * hour + minutes * 60000 - offset).toISOString()
}

/** An execution-time clause may lead a request or explicitly modify starting it. Time spans used as source material are excluded. */
function executionClause(text: string, quote: string, index: number) {
  const before = text.slice(0, index).split(/[。！；;，,\n]/).at(-1)!.trim()
  const after = text.slice(index + quote.length).trimStart()
  if (/^(?:(?:之前|以前|前|以后|之后|后|以来|为止|上|时|当天)\s*)*的/.test(after)) return false
  return /^(?:(?:@\S+\s+|【[^】]+】\s*|请|帮我|麻烦|可以|安排在|定在|等到|到了|在|于|到)\s*)*$/.test(before)
    || /(?:安排在|定在|开工时间[是为]?|执行时间[是为]?|开始时间[是为]?|等到|于)$/.test(before)
    || /^(?:(?:开始|再|启动|执行)|(?:之前|前|时|以后|之后|后)\s*(?:开始|再|启动|执行))/.test(after)
}

export function proposedDeadline(trigger: Trigger, outcome: Outcome) {
  const text = trigger.text.normalize('NFKC').trim()
  if (speculative.test(text.split(/[。！；;\n]/, 1)[0] ?? '')) return
  const model = deadlineEvidence.safeParse(outcome.audit?.deliveryTime)
  const modelQuote = model.success && trigger.text.includes(model.data.quote) ? model.data.quote.normalize('NFKC') : undefined
  const exact = [...text.matchAll(timetable)]
  const exactOffsets = new Set(exact.map(match => match.index))
  const candidates = [...exact, ...[...text.matchAll(vagueDate)].filter(match => !exactOffsets.has(match.index))]
  for (const match of candidates) {
    const quote = match[0]
    if (!executionClause(text, quote, match.index)) continue
    // Leave week-wide phrases such as “本周总结” to normal routing unless they carry a scheduling cue.
    if (/^[本这下]周$/.test(quote) && !/安排在|定在|开始|再做|执行/.test(text)) continue
    const work = (text.slice(0, match.index) + text.slice(match.index + quote.length)).trim()
    const modelConfirmed = model.success && modelQuote?.includes(quote)
    if (!modelConfirmed && !concreteWork.test(work)) continue
    const title = modelConfirmed ? model.data.title : work.replace(/^(?:(?:之前|以前|前|时|再|开始|请|帮我|麻烦|把)\s*)+|[。！!]$/g, '')
    if (title) return { title: title.slice(0, 160), quote, scheduledAt: deliveryTime(quote, trigger.at) }
  }
}
type Request = LoomTaskDeadline & {
  triggerId: string; actor: string; chatId: string; messageId: string; ticketId?: string
  root?: string; thread?: string; installationSince: string; appId: string; confirmedBy?: string; execution?: string
}
const stored = (tx: StateTransaction, id: string) => tx.get<Request>('source-state', record(id))
const index = (value: Request) => ({ relation, at: value.at, active: !value.ticketId })
const done = { state: 'done' } as const
const deferred = new StateConflict('当前开工条件未满足。')
const scheduledTime = (row: Request) => row.scheduledAt ?? row.dueAt
const beforeStart = (at: string, now: number) => Math.min(day, Math.max(0, Date.parse(at) - now))
const retry = (delayMs: number): JobResult => ({ state: 'retry', delayMs })

/** Stores the original work request and schedules an authorized ticket from database time. */
export class DeadlineRequests {
  constructor(private options: { store: StateStore; scope: StateScope; access: ProductAccess; wire: FeishuWire; runtime(): AsyncTaskRuntime }) {}

  private tx<T>(fn: (tx: StateTransaction) => Promise<T>) { return this.options.store.transaction(this.options.scope, fn) }

  private async authority(tx: StateTransaction, row: Request) {
    const config = await this.options.access.user(tx, row.actor)
    const source = (await tx.get<Trigger>('trigger', row.triggerId))?.value
    if (!source || config.group?.chatId !== row.chatId || config.installation.appId !== row.appId || config.installation.since !== row.installationSince)
      throw new AccessDenied('任务来源授权已变更。')
    await this.options.access.source(tx, row.actor, source)
    if (row.confirmedBy) await this.options.access.user(tx, row.confirmedBy)
    return { source, config }
  }

  async deciding(tx: StateTransaction, id: string, outcome: Outcome): Promise<Outcome | undefined> {
    const trigger = (await tx.get<Trigger>('trigger', id))?.value
    if (!trigger?.human || trigger.meta.direct || trigger.meta.historyImport || trigger.meta.messageType) return
    if (typeof trigger.meta.deadlineRequest === 'string') {
      const row = (await stored(tx, trigger.meta.deadlineRequest))?.value
      const at = row && scheduledTime(row)
      if (!row || row.execution !== id || outcome.kind !== 'accept' || row.ticketId || !at) throw new AccessDenied('开工时间尚未确认。')
      const { config } = await this.authority(tx, row)
      if (config.settings.paused || config.settings.eval.mode !== 'auto' || Date.parse(at) > await tx.now()) throw deferred
      return
    }
    if (!outcome.evalId || outcome.kind === 'stop' || outcome.audit?.workSignal === true) return
    const signal = outcome.audit?.workFrequency
    if (signal && typeof signal === 'object' && 'kind' in signal && signal.kind !== 'request') return
    if (outcome.kind === 'accept' && outcome.rules?.includes(GROUP_BRIEF_RULE.id)
      || !!trigger.meta.groupSignalSender && outcome.kind !== 'accept') return
    const candidate = proposedDeadline(trigger, outcome)
    if (!candidate?.title) return
    const config = await this.options.access.user(tx, trigger.actor.id).catch(error => {
      if (!(error instanceof AccessDenied)) throw error
    })
    if (!config?.group || config.settings.eval.mode === 'off' && !trigger.addressed) return
    await this.options.access.source(tx, trigger.actor.id, trigger)
    const itemId = key('deadline', id)
    const previous = await stored(tx, itemId)
    if (!previous) {
      const origin = trigger.meta.rootId ?? trigger.meta.messageId
      const row: Request = { id: itemId, triggerId: id, title: candidate.title, original: trigger.text, quote: candidate.quote,
        question, prompt: 'silent', at: trigger.at, actor: trigger.actor.id, chatId: config.group.chatId,
        messageId: String(trigger.meta.messageId), installationSince: config.installation.since, appId: config.installation.appId, url: trigger.url,
        ...(typeof origin === 'string' ? { root: origin } : {}), ...(typeof trigger.meta.threadId === 'string' ? { thread: trigger.meta.threadId } : {}) }
      const now = await tx.now()
      if (candidate.scheduledAt && Date.parse(candidate.scheduledAt) > now) {
        await this.arm(tx, row, 0, trigger, trigger.actor.id, candidate.scheduledAt, 'request')
        return { kind: 'ignore', evalId: outcome.evalId, reason: '已安排开工时间', audit: { ...outcome.audit, deadlineRequest: itemId } }
      }
      if (config.settings.eval.mode === 'auto' && !config.settings.paused && now - Date.parse(trigger.at) <= 600_000 && Date.parse(trigger.at) <= now + 30_000) {
        row.prompt = 'queued'
        await tx.jobs.enqueue(deadlineJobs[0], itemId, {})
      }
      await tx.put('source-state', record(itemId), row, 0, index(row))
    }
    return { kind: 'ignore', evalId: outcome.evalId, reason: '等待确认开工时间', audit: { ...outcome.audit, deadlineRequest: itemId } }
  }

  async decided(tx: StateTransaction, decision: Decision) {
    if (!decision.ticketId || decision.kind !== 'accept') return
    const trigger = (await tx.get<Trigger>('trigger', decision.triggerIds[0]!))?.value
    if (typeof trigger?.meta.deadlineRequest !== 'string') return
    const row = await stored(tx, trigger.meta.deadlineRequest)
    if (!row) throw new StateConflict('Missing confirmed deadline')
    const value = { ...row.value, scheduledAt: scheduledTime(row.value), ticketId: decision.ticketId }
    await tx.put('source-state', row.id, value, row.revision, index(value))
  }

  async list(tx: StateTransaction, actor: string) {
    const rows = await tx.scan<Request>('source-state', { relation, recent: true, limit: 100 })
    const visible: Request[] = []
    for (const row of rows) {
      try { const { source } = await this.authority(tx, row.value); await this.options.access.source(tx, actor, source); visible.push(row.value) }
      catch (error) { if (!(error instanceof AccessDenied)) throw error }
    }
    return visible
  }

  async reply(trigger: Trigger, lease: SessionLease): Promise<boolean> {
    if (!trigger.meta.parentId && !trigger.meta.rootId && !trigger.meta.threadId) return false
    const consumed = await this.tx(async tx => {
      await tx.leases.assert(lease)
      const key = 'deadline-reply/' + trigger.id
      if (await tx.get('source-state', key)) return true
      const entries = (await tx.scan<Request>('source-state', { relation, active: true, recent: true, limit: 100 })).map(row => row.value)
        .filter(row => row.chatId === trigger.meta.chatId && !scheduledTime(row) && row.prompt !== 'silent' && trigger.at >= row.at)
      const replies = entries.filter(row => row.questionId && row.questionId === trigger.meta.parentId)
      const choices = replies.length ? replies : entries.filter(row => row.messageId === trigger.meta.parentId
        || row.root && row.root === trigger.meta.rootId || row.thread && row.thread === trigger.meta.threadId)
      if (choices.length !== 1) return false
      const text = trigger.text.normalize('NFKC').replace(/^@[^\s]+\s+/, '').trim()
      const looksLikeTime = absolute.safeParse(text).success || replyText.test(text)
      if (!looksLikeTime && !replies.length && !/^(?:尽快|越快越好|还没定)[。！!]?$/u.test(text)) return false
      const item = (await stored(tx, choices[0]!.id))!
      const at = looksLikeTime ? deliveryTime(text, trigger.at) : undefined
      if (at && Date.parse(at) > await tx.now()) await this.confirm(tx, item, trigger.actor.id, at, trigger)
      if (!await tx.get('trigger', trigger.id)) {
        await tx.put('trigger', trigger.id, trigger, 0)
        await tx.put('disposition', trigger.id, { fanout: [], at: trigger.at, contextOnly: true }, 0)
      }
      await tx.put('source-state', key, { id: item.value.id, at: trigger.at }, 0)
      return true
    })
    if (consumed) this.options.runtime().consumer.kick()
    return consumed
  }

  async manual(actor: string, id: string, input: unknown) {
    const data = z.union([z.object({ scheduledAt: absolute }).strict(), z.object({ dueAt: absolute }).strict()]).parse(input)
    const at = 'scheduledAt' in data ? data.scheduledAt : data.dueAt
    await this.tx(async tx => {
      const row = await stored(tx, id)
      if (!row) throw new AccessDenied('待确认事项不存在。')
      await this.confirm(tx, row, actor, new Date(at).toISOString())
    })
    this.options.runtime().consumer.kick()
    return { saved: true }
  }

  private async confirm(tx: StateTransaction, row: NonNullable<Awaited<ReturnType<typeof stored>>>, actor: string, at: string, reply?: Trigger) {
    const { source } = await this.authority(tx, row.value)
    await this.options.access.user(tx, actor)
    if (reply) await this.options.access.source(tx, actor, reply)
    if (scheduledTime(row.value) === at) return
    if (scheduledTime(row.value) || row.value.ticketId || Date.parse(at) <= await tx.now()) throw new StateConflict('开工时间已经确认或不是未来时间。')
    await this.arm(tx, row.value, row.revision, source, actor, at, reply ? 'feishu' : 'workbench', reply?.id)
  }

  private async arm(tx: StateTransaction, row: Request, revision: number, source: Trigger, actor: string, at: string,
    confirmedVia: NonNullable<LoomTaskDeadline['confirmedVia']>, confirmationId?: string) {
    const execution = key('deadline-execution', row.id)
    // The authorized reply or workbench confirmation supplies explicit intent. Delivery stays on the original topic.
    const origin: Trigger = { ...source, id: execution, addressed: 'mention', actor: { ...source.actor, id: actor },
      text: row.original + '\n已确认开工时间（北京时间）：' + new Date(Date.parse(at) + 8 * hour).toISOString().slice(0, 16).replace('T', ' '),
      threads: source.threads.filter(thread => !thread.id.includes(':batch:')),
      meta: { ...source.meta, deadlineRequest: row.id, scheduledAt: at, ...(confirmationId ? { confirmationId } : {}) } }
    if (!origin.threads.length) origin.threads = [{ source: 'feishu', id: row.chatId + ':' + row.messageId }]
    await tx.put('trigger', execution, origin, 0)
    await tx.put('disposition', execution, { fanout: [], at: source.at, contextOnly: true }, 0)
    const next = { ...row, scheduledAt: at, confirmedBy: actor, execution, confirmedVia }
    await tx.put('source-state', record(row.id), next, revision, index(next))
    await tx.jobs.cancel(deadlineJobs[0], row.id)
    await tx.jobs.enqueue(deadlineJobs[1], row.id, {}, beforeStart(at, await tx.now()))
  }

  async handle(job: JobContext): Promise<JobResult> {
    const id = job.claim.key
    await job.assertCurrent()
    if (job.claim.kind === deadlineJobs[1]) {
      const row = await this.tx(async tx => {
        const status = (await stored(tx, id))?.value
        const at = status && scheduledTime(status)
        if (!status?.execution || !at || status.ticketId || !status.confirmedBy) return
        const { config } = await this.authority(tx, status)
        const delay = beforeStart(at, await tx.now())
        if (delay) return { state: 'wait' as const, delay }
        if (config.settings.eval.mode !== 'auto' || config.settings.paused) return { state: 'wait' as const, delay: 30_000 }
        return { state: 'start' as const, execution: status.execution, confirmedBy: status.confirmedBy, title: status.title, original: status.original }
      }).catch(error => { if (!(error instanceof AccessDenied)) throw error })
      if (!row) return done
      if (row.state === 'wait') return retry(row.delay)
      await job.assertCurrent()
      try {
        await this.options.runtime().app.decide({ id: 'deadline-start/' + id, userId: row.confirmedBy }, row.execution,
          { kind: 'accept', title: row.title, scope: row.original + '\n已到开工时间，请处理这个事项。涉及外部写入时仅使用已获授权的工具。', reason: '已到开工时间' })
      } catch (error) {
        if (error === deferred) return retry(30_000)
        if (!(error instanceof AccessDenied)) throw error
      }
      return done
    }
    const row = await this.tx(async tx => {
      const saved = await stored(tx, id)
      if (!saved || scheduledTime(saved.value)) return
      const value = saved.value
      if (value.prompt === 'sending') {
        await tx.put('source-state', saved.id, { ...value, prompt: 'unknown' }, saved.revision, index(value)); return
      }
      if (value.prompt !== 'queued') return
      const { config } = await this.authority(tx, value)
      if (config.settings.eval.mode !== 'auto' || config.settings.paused || await tx.now() - Date.parse(value.at) > 600_000) {
        await tx.put('source-state', saved.id, { ...value, prompt: 'silent' }, saved.revision, index(value)); return
      }
      await tx.put('source-state', saved.id, { ...value, prompt: 'sending' }, saved.revision, index(value))
      return value
    }).catch(error => { if (!(error instanceof AccessDenied)) throw error })
    if (!row) return done
    let questionId: string | undefined
    try {
      await job.assertCurrent()
      await this.tx(tx => this.authority(tx, row))
      const receipt = await this.options.wire.lark(['im', '+messages-reply', '--message-id', row.messageId, '--markdown', question,
        '--reply-in-thread', '--idempotency-key', key('deadline-question', row.id)], job.signal)
      questionId = z.object({ message_id: z.string().min(1) }).parse(receipt).message_id
    } catch { /* An ambiguous outbound request must not be resent. */ }
    await this.tx(async tx => {
      const saved = await stored(tx, id)
      if (!saved || saved.value.prompt !== 'sending') return
      const value = { ...saved.value, question, prompt: questionId ? 'sent' : 'unknown', ...(questionId ? { questionId } : {}) }
      await tx.put('source-state', saved.id, value, saved.revision, index(saved.value))
    })
    return done
  }
}

import { key } from './core/ids.ts'
/**
 * Shared opportunity assessment for bounded discussions. The live source applies
 * workspace authority and admission separately from this pure classifier.
 */

export interface OpportunityMessage {
  id: string
  scopeKey: string
  authorId: string
  at: string
  text: string
}

export type OpportunityDecisionKind = 'candidate' | 'handled' | 'ignore'

export interface OpportunityAssessment {
  kind: OpportunityDecisionKind
  helpful: boolean
  confidence: number
  topicKey: string | null
  question: string | null
  reason: 'open_research_question' | 'undecided_comparison' | 'unclaimed_research' | 'already_answered' | 'sensitive_scope' | 'not_researchable' | 'no_open_question'
  sourceMessageIds: string[]
  taskTitle?: string
}

export type OpportunityTaskStatus = 'candidate' | 'running' | 'completed' | 'handled'

export interface OpportunityTask {
  id: string
  opportunityKey: string
  scopeKey: string
  topicKey: string
  title: string
  status: OpportunityTaskStatus
  sourceMessageIds: string[]
  createdAt: string
  updatedAt: string
}

export type LedgerAction = 'created' | 'reused' | 'handled' | 'ignored' | 'duplicate'

export interface LedgerResult {
  action: LedgerAction
  assessment: OpportunityAssessment | null
  task?: OpportunityTask
  reason: string
}

export interface ReplayCase {
  name: string
  events: OpportunityMessage[]
}

export interface ReplayCaseResult {
  name: string
  results: LedgerResult[]
  tasks: OpportunityTask[]
  activeTaskCount: number
  createdTaskIds: string[]
  duplicateCount: number
}

export interface OfflineReplayReport {
  cases: ReplayCaseResult[]
  metrics: {
    caseCount: number
    eventCount: number
    createdTaskCount: number
    activeTaskCount: number
    duplicateMessageCount: number
    handledOpportunityCount: number
    ignoredEventCount: number
  }
}

const LATIN_TOKEN = /[a-z][a-z0-9_-]{1,40}/gi
const CJK_TOKEN = /[\u4e00-\u9fff]{2,12}/g
const QUESTION_MARKERS = /[?？]|为什么|为何|怎么|如何|是什么|原理|机制|好在哪|区别是什么|有什么区别|区别在哪|能否|是否|有没有/u
const RESEARCH_MARKERS = /原理|机制|为什么|为何|如何|怎么实现|资料|调研|研究|查一下|查阅|参考|解释/u
// An unresolved choice needs a fact to investigate. A missing assignee alone grants no work.
function implicitResearch(text: string) {
  if (/(?:尚未决定|还没定|没定下来|选哪个|如何取舍|选型未定)/u.test(text)
    && /(?:性能|延迟|成本|准确率|兼容性|吞吐|基准|评测)/u.test(text)) return 'undecided_comparison' as const
  if (/(?:还没人|尚无人|无人|没人跟进|一直没人)/u.test(text)
    && /(?:核实|查证|对照|查过|核对|查阅|调研)/u.test(text)) return 'unclaimed_research' as const
}
const ANSWER_MARKERS = /答案是|原理是|机制是|因为|结论是|查到了|资料显示|区别在于|本质是|可以理解为|已经确认/u
const SENSITIVE_MARKERS = /密码|口令|密钥|客户合同|薪资|工资|身份证|内部机密|私有仓库|个人信息/u
export const OPPORTUNITY_HISTORY_LIMIT = 32
const STOP_WORDS = new Set([
  'this', 'that', 'with', 'from', 'have', 'will', 'what', 'when', 'where', 'which', 'there', 'about',
  'the', 'and', 'for', 'are', 'you', 'can', 'not', 'just', 'more', 'than', 'into', 'does', 'like',
])

function normalize(text: string): string {
  return text.toLowerCase().replace(/[?？。！!，,、；;：:（）()\[\]{}]/g, ' ').replace(/\s+/g, ' ').trim()
}

function questionText(messages: readonly OpportunityMessage[]): { message: OpportunityMessage; index: number } | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message && (QUESTION_MARKERS.test(message.text) || implicitResearch(message.text))) return { message, index }
  }
  return undefined
}

function topicFrom(messages: readonly OpportunityMessage[], question: OpportunityMessage): string | null {
  const counts = new Map<string, { count: number; first: number }>()
  for (const [index, message] of messages.entries()) {
    for (const raw of message.text.match(LATIN_TOKEN) ?? []) {
      const token = raw.toLowerCase()
      if (STOP_WORDS.has(token) || token.length < 2) continue
      const current = counts.get(token)
      counts.set(token, current ? { count: current.count + 1, first: current.first } : { count: 1, first: index })
    }
  }
  const questionTokens = new Set((question.text.match(LATIN_TOKEN) ?? []).map(token => token.toLowerCase()).filter(token => !STOP_WORDS.has(token)))
  const ranked = [...counts.entries()].sort((left, right) => {
    const leftInQuestion = questionTokens.has(left[0]) ? 1 : 0
    const rightInQuestion = questionTokens.has(right[0]) ? 1 : 0
    return rightInQuestion - leftInQuestion || right[1].count - left[1].count || left[1].first - right[1].first || right[0].length - left[0].length
  })
  if (ranked[0]) return ranked[0][0]

  const chinese = question.text.match(CJK_TOKEN)?.find(token => !/什么|为什么|如何|怎么|原理|机制|区别|资料|调研/u.test(token))
  return chinese ?? null
}

function topicCount(messages: readonly OpportunityMessage[], topic: string): number {
  return messages.filter(message => normalize(message.text).includes(topic)).length
}

function sameScope(messages: readonly OpportunityMessage[], scopeKey: string): OpportunityMessage[] {
  return messages.filter(message => message.scopeKey === scopeKey)
}

function questionFingerprint(question: string): string {
  return normalize(question)
}

export function contextOpportunityKey(scopeKey: string, assessment: Pick<OpportunityAssessment, 'topicKey' | 'question'>): string {
  if (!assessment.topicKey || !assessment.question) throw new Error('A context opportunity needs a topic and question')
  const question = questionFingerprint(assessment.question)
  // Two terms named in the same question can change rank as the window moves.
  // Only a topic inferred from earlier messages is needed to disambiguate identical wording.
  const implicitTopic = question.match(LATIN_TOKEN)?.includes(assessment.topicKey) ? '' : assessment.topicKey
  return key('context-opportunity', scopeKey, implicitTopic, question)
}

export function contextOpportunityTaskId(opportunityKey: string): string {
  return `ctx-${key('context-task', opportunityKey)}`
}

/**
 * Applies the experiment's deterministic opportunity policy to a bounded
 * conversation snapshot. It only proposes public, research-shaped questions.
 */
export function assessContextOpportunity(messages: readonly OpportunityMessage[]): OpportunityAssessment {
  const current = messages.at(-1)
  if (!current) return { kind: 'ignore', helpful: false, confidence: 0, topicKey: null, question: null, reason: 'no_open_question', sourceMessageIds: [] }

  const scopeMessages = sameScope(messages, current.scopeKey)
  const question = questionText(scopeMessages)
  if (!question) return { kind: 'ignore', helpful: false, confidence: 0, topicKey: null, question: null, reason: 'no_open_question', sourceMessageIds: scopeMessages.map(message => message.id) }

  const topic = topicFrom(scopeMessages, question.message)
  const sensitive = SENSITIVE_MARKERS.test(scopeMessages.map(message => message.text).join('\n'))
  const answerAfterQuestion = scopeMessages.slice(question.index + 1).some(message => ANSWER_MARKERS.test(message.text))
  if (answerAfterQuestion) {
    return { kind: 'handled', helpful: false, confidence: 90, topicKey: topic, question: question.message.text, reason: 'already_answered', sourceMessageIds: scopeMessages.map(message => message.id) }
  }
  if (sensitive) {
    return { kind: 'ignore', helpful: false, confidence: 100, topicKey: topic, question: question.message.text, reason: 'sensitive_scope', sourceMessageIds: scopeMessages.map(message => message.id) }
  }

  const researchQuestion = RESEARCH_MARKERS.test(question.message.text)
  const repeatedTopic = topic !== null && topicCount(scopeMessages, topic) >= 2
  const implicit = implicitResearch(question.message.text)
  const technicalQuestion = researchQuestion || (implicit && repeatedTopic)
  if (current.id !== question.message.id || !technicalQuestion || topic === null) {
    return { kind: 'ignore', helpful: false, confidence: 35, topicKey: topic, question: question.message.text, reason: 'not_researchable', sourceMessageIds: scopeMessages.map(message => message.id) }
  }

  const confidence = Math.min(100, 45 + (researchQuestion ? 25 : 0) + (repeatedTopic ? 20 : 0) + (QUESTION_MARKERS.test(question.message.text) ? 10 : 0))
  return {
    kind: 'candidate',
    helpful: true,
    confidence,
    topicKey: topic,
    question: question.message.text,
    reason: implicit ?? 'open_research_question',
    sourceMessageIds: scopeMessages.map(message => message.id),
    taskTitle: `查阅 ${topic} 相关资料`,
  }
}

function parseTime(value: string): number {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * In-memory task ledger used by the replay experiment. The key is scoped by
 * conversation and normalized question, so a replay cannot create a second
 * task while two different chats may research the same topic independently.
 */
export class OpportunityTaskLedger {
  private readonly messages = new Map<string, OpportunityMessage[]>()
  private readonly seen = new Set<string>()
  private readonly tasks = new Map<string, OpportunityTask>()
  private readonly cooldownMs: number
  private readonly historyLimit: number

  constructor(cooldownMs = 24 * 60 * 60 * 1000, historyLimit = OPPORTUNITY_HISTORY_LIMIT) {
    this.cooldownMs = cooldownMs
    this.historyLimit = historyLimit
  }

  ingest(message: OpportunityMessage): LedgerResult {
    const eventKey = `${message.scopeKey}:${message.id}`
    if (this.seen.has(eventKey)) return { action: 'duplicate', assessment: null, reason: 'message_replay' }
    this.seen.add(eventKey)
    const history = this.messages.get(message.scopeKey) ?? []
    history.push(message)
    if (history.length > this.historyLimit) history.splice(0, history.length - this.historyLimit)
    this.messages.set(message.scopeKey, history)

    const assessment = assessContextOpportunity(history)
    if (assessment.kind === 'handled') {
      const task = this.findOpenTask(message.scopeKey, assessment.topicKey)
      if (task) {
        task.status = 'handled'
        task.updatedAt = message.at
        task.sourceMessageIds = [...new Set([...task.sourceMessageIds, ...assessment.sourceMessageIds])]
        return { action: 'handled', assessment, task, reason: 'later_message_answered_the_question' }
      }
      return { action: 'handled', assessment, reason: 'question_was_already_answered' }
    }
    if (assessment.kind !== 'candidate' || assessment.topicKey === null || assessment.question === null || !assessment.taskTitle) {
      return { action: 'ignored', assessment, reason: assessment.reason }
    }

    const opportunityKey = contextOpportunityKey(message.scopeKey, assessment)
    const existing = this.tasks.get(opportunityKey)
    if (existing) {
      const age = parseTime(message.at) - parseTime(existing.updatedAt)
      if (existing.status !== 'completed' || age < this.cooldownMs) {
        existing.updatedAt = message.at
        existing.sourceMessageIds = [...new Set([...existing.sourceMessageIds, ...assessment.sourceMessageIds])]
        return { action: 'reused', assessment, task: existing, reason: 'same_opportunity_is_already_tracked' }
      }
    }

    const task: OpportunityTask = {
      id: contextOpportunityTaskId(opportunityKey),
      opportunityKey,
      scopeKey: message.scopeKey,
      topicKey: assessment.topicKey,
      title: assessment.taskTitle,
      status: 'candidate',
      sourceMessageIds: assessment.sourceMessageIds,
      createdAt: message.at,
      updatedAt: message.at,
    }
    this.tasks.set(opportunityKey, task)
    return { action: 'created', assessment, task, reason: 'new_open_research_opportunity' }
  }

  markRunning(taskId: string): OpportunityTask | undefined {
    const task = this.findTask(taskId)
    if (task) { task.status = 'running'; task.updatedAt = new Date().toISOString() }
    return task
  }

  markCompleted(taskId: string, at = new Date().toISOString()): OpportunityTask | undefined {
    const task = this.findTask(taskId)
    if (task) { task.status = 'completed'; task.updatedAt = at }
    return task
  }

  list(): OpportunityTask[] {
    return [...this.tasks.values()].map(task => ({ ...task, sourceMessageIds: [...task.sourceMessageIds] }))
  }

  private findTask(taskId: string): OpportunityTask | undefined {
    return [...this.tasks.values()].find(task => task.id === taskId)
  }

  private findOpenTask(scopeKey: string, topicKey: string | null): OpportunityTask | undefined {
    if (!topicKey) return undefined
    return [...this.tasks.values()].reverse().find(task => task.scopeKey === scopeKey && task.topicKey === topicKey && (task.status === 'candidate' || task.status === 'running'))
  }
}

export function replayOpportunityCase(replay: ReplayCase): ReplayCaseResult {
  const ledger = new OpportunityTaskLedger()
  const results = replay.events.map(event => ledger.ingest(event))
  const tasks = ledger.list()
  return {
    name: replay.name,
    results,
    tasks,
    activeTaskCount: tasks.filter(task => task.status === 'candidate' || task.status === 'running').length,
    createdTaskIds: results.flatMap(result => result.action === 'created' && result.task ? [result.task.id] : []),
    duplicateCount: results.filter(result => result.action === 'duplicate').length,
  }
}

export function runOfflineReplay(replays: readonly ReplayCase[]): OfflineReplayReport {
  const cases = replays.map(replayOpportunityCase)
  return {
    cases,
    metrics: {
      caseCount: cases.length,
      eventCount: replays.reduce((sum, replay) => sum + replay.events.length, 0),
      createdTaskCount: cases.reduce((sum, result) => sum + result.createdTaskIds.length, 0),
      activeTaskCount: cases.reduce((sum, result) => sum + result.activeTaskCount, 0),
      duplicateMessageCount: cases.reduce((sum, result) => sum + result.duplicateCount, 0),
      handledOpportunityCount: cases.reduce((sum, result) => sum + result.results.filter(item => item.action === 'handled').length, 0),
      ignoredEventCount: cases.reduce((sum, result) => sum + result.results.filter(item => item.action === 'ignored').length, 0),
    },
  }
}

const event = (id: string, scopeKey: string, authorId: string, at: string, text: string): OpportunityMessage => ({ id, scopeKey, authorId, at, text })

/** Synthetic replay fixtures. They contain no real Feishu messages or credentials. */
export const CONTEXT_OPPORTUNITY_REPLAY_CASES: readonly ReplayCase[] = [
  {
    name: 'jev-open-question-and-message-replay',
    events: [
      event('jev-1', 'feishu:chat-a', 'alice', '2026-11-19T09:00:00.000Z', '这个场景使用 jev 模型效果很好。'),
      event('jev-2', 'feishu:chat-a', 'bob', '2026-11-19T09:01:00.000Z', 'jev 好在哪？我感觉 jev 和 bert 没区别呀，就是更强大的 bert。'),
      event('jev-3', 'feishu:chat-a', 'alice', '2026-11-19T09:02:00.000Z', '有区别呀，jev 不止能够做 bert 的分类，可以做很多判断向的工作。'),
      event('jev-4', 'feishu:chat-a', 'bob', '2026-11-19T09:03:00.000Z', '那 jev 原理是什么呢？它判断得很快，但是如果这个模型有 decode 就不会特别快的呀。'),
      event('jev-4', 'feishu:chat-a', 'bob', '2026-11-19T09:03:00.000Z', '那 jev 原理是什么呢？它判断得很快，但是如果这个模型有 decode 就不会特别快的呀。'),
    ],
  },
  {
    name: 'question-answered-before-replay-ends',
    events: [
      event('cache-1', 'feishu:chat-b', 'alice', '2026-11-19T10:00:00.000Z', 'cache invalidation 的原理是什么？'),
      event('cache-2', 'feishu:chat-b', 'bob', '2026-11-19T10:01:00.000Z', '答案是先使旧版本失效，再用版本号校验新值。'),
    ],
  },
  {
    name: 'ordinary-chatter',
    events: [
      event('chat-1', 'feishu:chat-c', 'alice', '2026-11-19T11:00:00.000Z', '今天下午喝咖啡吗？'),
      event('chat-2', 'feishu:chat-c', 'bob', '2026-11-19T11:01:00.000Z', '可以，三点楼下见。'),
    ],
  },
  {
    name: 'sensitive-question-is-not-public-research',
    events: [
      event('secret-1', 'feishu:chat-d', 'alice', '2026-11-19T12:00:00.000Z', '内部客户合同的签约原理是什么？'),
    ],
  },
  {
    name: 'two-topics-in-one-scope',
    events: [
      event('multi-1', 'feishu:chat-e', 'alice', '2026-11-19T13:00:00.000Z', 'RAG 检索在这个方案里很关键。'),
      event('multi-2', 'feishu:chat-e', 'bob', '2026-11-19T13:01:00.000Z', 'RAG 的原理是什么？'),
      event('multi-3', 'feishu:chat-e', 'alice', '2026-11-19T13:02:00.000Z', 'SQL 查询计划为什么快？'),
    ],
  },
  {
    name: 'same-topic-different-scope',
    events: [
      event('scope-a-1', 'feishu:chat-f', 'alice', '2026-11-19T14:00:00.000Z', 'jev 的原理是什么？'),
      event('scope-b-1', 'feishu:chat-g', 'carol', '2026-11-19T14:00:00.000Z', 'jev 的原理是什么？'),
    ],
  },
]

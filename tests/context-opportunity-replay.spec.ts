import { describe, expect, it } from 'vitest'
import {
  assessContextOpportunity,
  CONTEXT_OPPORTUNITY_REPLAY_CASES,
  OpportunityTaskLedger,
  replayOpportunityCase,
  runOfflineReplay,
} from '../src/context-opportunity.ts'

describe('offline context opportunity replay', () => {
  it('recognizes the unresolved JEV research question after reading the discussion context', () => {
    const replay = CONTEXT_OPPORTUNITY_REPLAY_CASES.find(item => item.name === 'jev-open-question-and-message-replay')!
    const assessment = assessContextOpportunity(replay.events.slice(0, 4))
    expect(assessment).toMatchObject({ kind: 'candidate', helpful: true, topicKey: 'jev', reason: 'open_research_question', taskTitle: '查阅 jev 相关资料' })
    expect(assessment.sourceMessageIds).toEqual(['jev-1', 'jev-2', 'jev-3', 'jev-4'])
  })

  it('requires a researchable information gap for undecided choices and unclaimed work', () => {
    const history = [{ id: '1', scopeKey: 'group', authorId: 'a', at: '2026-11-19T08:00:00Z', text: 'JEV 和 BERT 都是备选模型。' }]
    const classify = (text: string) => assessContextOpportunity([...history, { ...history[0]!, id: '2', text }])
    expect(classify('JEV 和 BERT 选哪个还没定，公开的延迟数据有分歧。').reason).toBe('undecided_comparison')
    expect(classify('JEV 的基准报告一直没人核实。').reason).toBe('unclaimed_research')
    expect(classify('周五聚餐的地点还没定。').helpful).toBe(false)
    expect(classify('JEV 这件事还没人认领。').helpful).toBe(false)
  })

  it('creates one task for a replayed message and keeps the opportunity scoped', () => {
    const report = runOfflineReplay(CONTEXT_OPPORTUNITY_REPLAY_CASES)
    const jev = report.cases.find(item => item.name === 'jev-open-question-and-message-replay')!
    expect(jev.createdTaskIds).toHaveLength(1)
    expect(jev.duplicateCount).toBe(1)
    expect(jev.activeTaskCount).toBe(1)
    expect(jev.results.map(item => item.action)).toEqual(['ignored', 'ignored', 'ignored', 'created', 'duplicate'])

    const sameTopic = report.cases.find(item => item.name === 'same-topic-different-scope')!
    expect(sameTopic.createdTaskIds).toHaveLength(2)
    expect(new Set(sameTopic.tasks.map(task => task.scopeKey))).toEqual(new Set(['feishu:chat-f', 'feishu:chat-g']))
  })

  it('marks a candidate handled when a later answer arrives and does not leave active work', () => {
    const replay = CONTEXT_OPPORTUNITY_REPLAY_CASES.find(item => item.name === 'question-answered-before-replay-ends')!
    const result = replayOpportunityCase(replay)
    expect(result.results.map(item => item.action)).toEqual(['created', 'handled'])
    expect(result.activeTaskCount).toBe(0)
    expect(result.tasks).toEqual([expect.objectContaining({ status: 'handled', topicKey: 'invalidation' })])
  })

  it('does not turn ordinary chatter or sensitive questions into public research', () => {
    const report = runOfflineReplay(CONTEXT_OPPORTUNITY_REPLAY_CASES)
    for (const name of ['ordinary-chatter', 'sensitive-question-is-not-public-research']) {
      const result = report.cases.find(item => item.name === name)!
      expect(result.createdTaskIds).toEqual([])
      expect(result.activeTaskCount).toBe(0)
    }
  })

  it('allows a completed opportunity to be reopened only after the cooldown', () => {
    const ledger = new OpportunityTaskLedger(60 * 60 * 1000)
    const first = { id: 'q-1', scopeKey: 'feishu:chat-h', authorId: 'alice', at: '2026-11-19T08:00:00.000Z', text: 'RAG 的原理是什么？' }
    const created = ledger.ingest(first)
    expect(created.action).toBe('created')
    ledger.markCompleted(created.task!.id, '2026-11-19T08:30:00.000Z')
    expect(ledger.ingest({ ...first, id: 'q-2', at: '2026-11-19T08:45:00.000Z' }).action).toBe('reused')
    expect(ledger.ingest({ ...first, id: 'q-3', at: '2026-11-19T10:00:00.000Z' }).action).toBe('created')
  })
})

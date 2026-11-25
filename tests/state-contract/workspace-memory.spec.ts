import { expect, it } from 'vitest'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { eventKey } from '../../src/dsh-state/storage.ts'
import { feishuTrigger } from '../../src/sources/feishu-trigger.ts'
import { CompanyCapacity, WorkspaceMemory } from '../../src/state/index.ts'
import { hash } from '../../src/state/hash.ts'
import { productFixture, testURL } from './fixtures/product.ts'

for (const dialect of ['sqlite', 'postgres'] as const) {
  it.skipIf(dialect === 'postgres' && !testURL)(dialect + ' recalls all relevant authorized states and rejects modified sources', async () => {
    const f = await productFixture(dialect, true)
    try {
      const memory = new WorkspaceMemory({ ...f, capacity: new CompanyCapacity() })
      const facts = Array.from({ length: 7 }, (_, i) => ({
        subject: '指标' + i, text: 'Quartz 项目已确认指标' + i + '采用测试口径。',
      }))
      const input = { ...feishuTrigger(f.raw('old', facts.map(fact => fact.text).join('\n')), 'ou_bot', 'cli_test')! }
      input.meta.loomSpace = f.scope.spaceId
      const current = { ...input, id: 'current', text: 'Quartz 新一轮请沿用已确认的口径。', meta: { ...input.meta, messageId: 'om_current' } }
      const session = ('loom-router-' + hash(f.scope).slice(0, 24)) as SessionId
      const candidates = facts.map(fact => ({ ...fact, topic: 'Quartz', kind: 'constraint', status: 'active', evidence: [{ id: input.id, quote: fact.text }] }))
      const falseEvidence = { ...candidates[0], subject: '猜测', evidence: [{ id: input.id, quote: '这句话从没出现过' }] }
      const compaction = (seq: number, values: unknown[]) => ({ seq, type: 'compaction/summary',
        data: { shadowedSeqs: [1], rawOutput: [{ type: 'text', text: '<loom-workspace-states>' + JSON.stringify(values) + '</loom-workspace-states>' }] } })
      const event = { seq: 1, type: 'user/message', data: { source: { kind: 'dsh-superagent' },
        content: [{ type: 'text', text: JSON.stringify({ candidate: { triggers: [input] } }) }] } }
      const persistCompaction = async (seq: number, values: unknown[], onSession = session) => {
        await f.store.transaction(f.scope, async tx => {
          if (!await tx.get('native-event', eventKey(onSession, 1)))
            await tx.put('native-event', eventKey(onSession, 1), { eventJSON: JSON.stringify(event), sha256: hash(event) }, 0)
          const summary = compaction(seq - 1, values)
          await tx.put('native-event', eventKey(onSession, summary.seq), { eventJSON: JSON.stringify(summary), sha256: hash(summary) }, 0)
          const replacement = { seq, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } } as SessionEvent
          await memory.compacted(tx, onSession, replacement)
          await memory.compacted(tx, onSession, replacement)
        })
      }
      await f.store.transaction(f.scope, tx => tx.put('trigger', input.id, input, 0))
      await persistCompaction(3, [...candidates, falseEvidence])
      await persistCompaction(5, [])
      await persistCompaction(7, candidates)
      const found = await memory.recall('ou_owner', [current])
      expect(found).toHaveLength(7)
      expect(found.every(record => record.revision === 1)).toBe(true)
      expect(await memory.recall('ou_owner', [{ ...current, text: '随便写个日报' }])).toHaveLength(0)
      await expect(memory.recall('ou_unlisted', [current])).rejects.toThrow('not authorized')
      await expect(memory.recall('ou_owner', [{ ...current, meta: { ...current.meta, chatId: 'oc_other' } }])).rejects.toThrow('outside')
      const [sample] = (await memory.list('ou_second')).entries
      const details = await memory.detail('ou_second', sample!.id)
      expect(details.sources[0]?.id).toBe(input.id)
      await memory.use('ou_owner', 'prior-task', 'worker-old', [found.find(row => row.id === sample!.id)!])
      const [receipt] = await f.store.transaction(f.scope, tx => tx.scan('audit', { relation: 'workspace-memory.uses' }))
      expect(receipt?.value).toEqual({ sessionId: 'worker-old', requestId: 'prior-task', notes: [{ id: sample!.id, revision: sample!.revision }] })
      const update = { action: 'correct', revision: sample!.revision, text: 'Quartz 改用管理员校正的口径。' }
      await expect(memory.change('ou_second', sample!.id, update, 'viewer')).rejects.toThrow('not authorized')
      await memory.change('ou_owner', sample!.id, update, 'owner-correct')
      await expect(f.store.transaction(f.scope, tx => memory.assertHistory(tx, 'worker-old'))).rejects.toThrow('已纠正或删除')
      const corrected = await memory.detail('ou_owner', sample!.id)
      expect(corrected).toMatchObject({ text: update.text, revision: sample!.revision + 1 })
      expect((await memory.recall('ou_owner', [current])).find(item => item.id === sample!.id)?.value.text).toBe(update.text)
      await expect(memory.change('ou_owner', sample!.id, { action: 'delete', revision: sample!.revision }, 'stale-delete')).rejects.toThrow('已更改')
      const remove = { action: 'delete', revision: corrected.revision }
      await memory.change('ou_owner', sample!.id, remove, 'owner-delete')
      await memory.change('ou_owner', sample!.id, remove, 'owner-delete')
      const newRouter = await f.store.transaction(f.scope, tx => memory.routerId(tx)) as SessionId
      expect(newRouter).not.toBe(session)
      await persistCompaction(9, candidates, newRouter)
      expect(await memory.recall('ou_owner', [current])).toHaveLength(6)
      await expect(memory.detail('ou_owner', sample!.id)).rejects.toThrow('unavailable')
      await f.store.transaction(f.scope, async tx => {
        expect(await tx.scan('workspace-memory', { relation: sample!.id })).toEqual([])
        expect((await tx.get('workspace-memory', sample!.id))?.value).toMatchObject({ status: 'deleted' })
      })
      await f.store.transaction(f.scope, async tx => {
        const source = (await tx.get('trigger', input.id))!
        await tx.put('trigger', input.id, { ...input, text: input.text + '更新了来源' }, source.revision)
      })
      expect(await memory.recall('ou_owner', [current])).toHaveLength(0)
      await expect(memory.use('ou_owner', 'request', session, found)).rejects.toThrow('changed')
    } finally { await f.close() }
  })
}

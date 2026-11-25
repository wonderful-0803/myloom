import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { eventKey } from '../../src/dsh-state/storage.ts'
import type { Trigger } from '../../src/core/index.ts'
import { feishuTrigger, feishuTriggerId } from '../../src/sources/feishu-trigger.ts'
import { DurableFeishuSource } from '../../src/state/feishu.ts'
import type { FeishuWire } from '../../src/state/feishu.ts'
import { GroupHistory, groupHistoryKind } from '../../src/state/group-history.ts'
import { CompanyCapacity } from '../../src/state/company-capacity.ts'
import { WorkspaceMemory } from '../../src/state/workspace-memory.ts'
import { hash } from '../../src/state/hash.ts'
import { productFixture, testURL } from './fixtures/product.ts'

for (const dialect of ['sqlite', 'postgres'] as const) {
  it.skipIf(dialect === 'postgres' && !testURL)(dialect + ' imports old chat and thread text without evaluating it and preserves the cursor on reopen', async () => {
    const f = await productFixture(dialect, true)
    let store = f.store
    const tx = <T>(work: Parameters<typeof store.transaction<T>>[1]) => store.transaction(f.scope, work)
    try {
      const cutoff = Date.parse(f.installation.since)
      const iso = (ms: number) => new Date(cutoff + ms).toISOString()
      const range = { start: iso(-120_000), end: iso(-1000) }
      const text = 'Quartz 之后所有对照报告都使用紫杉-731。'
      const historyMessage = (id: string, at: number, other = {}) => ({ message_id: `om_${id}`, create_time: String(cutoff + at), chat_id: 'oc_test', msg_type: 'text',
        sender: { id: 'ou_owner', sender_type: 'user', sender_name: '合成用户' }, mentions: [{ id: 'ou_bot' }], body: { content: JSON.stringify({ text }) }, ...other })
      const api = vi.fn((_method, _verb, _path, _flag, data) => {
        const params = JSON.parse(data)
        if (params.container_id_type === 'thread') {
          expect(params).toMatchObject({ container_id: 'omt_old' })
          expect(params.start_time).toBeUndefined()
          return { items: [
            historyMessage('before', -123_000, { thread_id: 'omt_old' }),
            historyMessage('reply', -9_000, { root_id: 'om_root', thread_id: 'omt_old' }),
            historyMessage('after', 100, { thread_id: 'omt_old' }),
          ], has_more: true, page_token: 'irrelevant-later' }
        }
        expect(params).toMatchObject({ container_id: 'oc_test', start_time: String(Math.floor(Date.parse(range.start) / 1000)) })
        if (params.page_token) {
          expect(params.page_token).toBe('old-page-2')
          return { items: [historyMessage('root', -12_000, { thread_id: 'omt_old' }),
            historyMessage('attachment', -9000, { msg_type: 'file' }), historyMessage('recalled', -10_000, { deleted: true })] }
        }
        return { items: [historyMessage('root', -12_000, { thread_id: 'omt_old' })], has_more: true, page_token: 'old-page-2' }
      })
      const wire: FeishuWire = { async *events() {}, lark: async <T>(args: string[]) => api(...args as [string, string, string, string, string]) as T }
      const service = () => new GroupHistory({ store, scope: f.scope, access: f.access, wire })
      const id = randomUUID()
      await expect(service().start('ou_second', range, id)).rejects.toThrow('not authorized')
      await expect(service().start('ou_owner', { ...range, end: iso(1000) }, id)).rejects.toThrow('接入 Loom 之前')
      await expect(service().start('ou_owner', { ...range, chatId: 'oc_other' }, id)).rejects.toThrow()
      const begun = await service().start('ou_owner', range, id)
      expect(begun).toEqual(await service().start('ou_owner', range, id))
      await expect(service().start('ou_owner', range, randomUUID())).rejects.toThrow('正在补读')
      const step = async () => {
        const claim = await tx(t => t.jobs.claim('importer', 10_000, [groupHistoryKind]))
        expect(claim).toBeDefined()
        const result = await service().run({ claim: claim!, signal: new AbortController().signal, assertCurrent: async () => {} })
        if (result.state === 'retry') await tx(t => t.jobs.retry(claim!, 0))
        else await tx(t => t.jobs.complete(claim!))
        return result.state
      }
      expect(await step()).toBe('retry')
      await store.close()
      store = await f.open()
      expect(await step()).toBe('retry')
      expect(await step()).toBe('done')
      expect((await service().status('ou_owner')).run).toMatchObject({ state: 'done', added: 2, duplicate: 1 })
      const imported = (await tx(t => t.get<Trigger>('trigger', feishuTriggerId('om_root'))))!.value
      const live = feishuTrigger(f.raw('new', 'Quartz 下一份报告请沿用上一版编号。', { root_id: 'om_root' }), 'ou_bot', 'cli_test')!
      live.meta.loomSpace = f.scope.spaceId
      expect(await tx(t => f.access.referencedSources(t, 'ou_second', [live]))).toEqual([imported])
      await expect(tx(t => f.access.source(t, 'ou_second', { ...imported, meta: { ...imported.meta, historyImport: undefined } }))).rejects.toThrow('precedes')
      await expect(tx(t => f.access.source(t, 'ou_second', { ...imported, meta: { ...imported.meta, chatId: 'oc_other' } }))).rejects.toThrow('outside')
      const lease = await tx(t => t.leases.acquire('test-source', 'live', 10_000)), receive = vi.fn()
      const source = new DurableFeishuSource({ store, scope: f.scope, access: f.access, wire, bot: { ...f.installation, cli: '', brand: 'feishu' },
        runtime: { receive } as unknown as import('../../src/state/runtime.ts').AsyncTaskRuntime })
      expect(await source.ingest(f.raw('root', text, { create_time: String(cutoff - 12_000) }), lease!)).toBe('filtered')
      expect(receive).not.toHaveBeenCalled()
      await tx(async t => {
        expect((await t.scan('trigger')).map(row => row.id).sort()).toEqual(['om_root', 'om_reply'].map(feishuTriggerId).sort())
        for (const family of ['source-event', 'decision', 'ticket', 'thread', 'outbox'] as const) expect(await t.scan(family)).toEqual([])
        expect(await t.get('source-state', 'history/oc_test')).toBeUndefined()
        expect(await t.jobs.list()).toEqual([])
        expect((await t.get('disposition', imported.id))?.value).toMatchObject({ contextOnly: true, fanout: [] })
      })
      const memory = new WorkspaceMemory({ store, scope: f.scope, access: f.access, capacity: new CompanyCapacity() })
      await tx(async t => {
        const session = await memory.routerId(t) as SessionId
        const evidence = { seq: 1, type: 'user/message', data: { source: { kind: 'dsh-superagent' },
          content: [{ type: 'text', text: JSON.stringify({ candidate: { triggers: [live] }, referenced_messages: [imported] }) }] } }
        const value = [{ topic: 'Quartz', subject: '分桶编号', kind: 'constraint', status: 'active', text, evidence: [{ id: imported.id, quote: text }] }]
        const summary = { seq: 2, type: 'compaction/summary', data: { shadowedSeqs: [1],
          rawOutput: [{ type: 'text', text: '<loom-workspace-states>' + JSON.stringify(value) + '</loom-workspace-states>' }] } }
        for (const event of [evidence, summary])
          await t.put('native-event', eventKey(session, event.seq), { eventJSON: JSON.stringify(event), sha256: hash(event) }, 0)
        await memory.compacted(t, session, { seq: 3, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } } as SessionEvent)
      })
      expect(await memory.recall('ou_second', [live])).toMatchObject([{ value: { text, evidence: [{ id: imported.id }] } }])

      // The history view works independently of the bounded recent message snapshot.
      await tx(async t => {
        for (let i = 0; i < 50; i++) {
          const older = { ...imported, at: iso(-20_000 - i), id: feishuTriggerId('om_older_' + i) }
          await t.put('trigger', older.id, older, 0)
        }
        await t.put('trigger', live.id, live, 0)
      })
      const calls = api.mock.calls.length
      await expect(service().messages('ou_not_in_group')).rejects.toThrow('not authorized')
      await expect(service().messages('ou_owner', 'bad-cursor')).rejects.toThrow('请刷新重试')
      const first = await service().messages('ou_second')
      expect(first.messages).toHaveLength(50)
      expect(first.messages[0]).toMatchObject({ actorName:'合成用户', inputKind:'thread-reply', importedHistory:true, contextOnly:true })
      expect(first.next).toBeDefined()
      const last = await service().messages('ou_second', first.next)
      expect(last.messages).toHaveLength(2)
      expect(last.next).toBeUndefined()
      expect(new Set([...first.messages, ...last.messages].map(event => event.id)).size).toBe(52)
      expect(api.mock.calls).toHaveLength(calls)
    } finally {
      if (store !== f.store) await store.close()
      await f.close()
    }
  })
}

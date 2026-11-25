import { afterEach, describe, expect, it } from 'vitest'
import type { Decision, Ticket } from '../../src/core/index.ts'
import { KV } from '../../src/kv.ts'
import { AsyncTaskRuntime, DurableFeishuSource, type SettingsRecord } from '../../src/state/index.ts'
import { LiveContextResearch } from '../../src/state/live-context.ts'
import { productFixture, testURL } from './fixtures/product.ts'

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

for (const dialect of ['sqlite', 'postgres'] as const) (dialect === 'postgres' && !testURL ? describe.skip : describe)(`live Feishu opportunity intake on ${dialect}`, () => {
  for (const mode of ['observe', 'auto'] as const) it(`preserves source authority, opportunity and admission in ${mode}`, async () => {
    const f = await productFixture(dialect, true)
    cleanup.push(f.close)
    await f.store.transaction(f.scope, async tx => {
      const row = (await tx.get<SettingsRecord>('settings', 'current'))!
      row.value.settings.policy.rules = [{ id: 'office-research', name: '资料查阅', instruction: 'Research a public question', enabled: true }]
      row.value.settings.eval.mode = mode
      await tx.put('settings', 'current', row.value, row.revision)
    })
    const base = Date.now() - 30_000, contextResearch = new LiveContextResearch(f.access, new Date(base).toISOString())
    const runtime = new AsyncTaskRuntime({ ...f, actorId: 'ou_owner', authorize: f.access.authorize, contextResearch, pollMs: 25,
      assess: async c => {
        const hint = await f.store.transaction(f.scope, tx => contextResearch.hint(tx, c))
        return hint ? { kind: 'accept', title: 'Research JEV', scope: 'Public sources', rules: ['office-research'], reason: 'fixture', audit: { contextOpportunity: hint.id } }
          : { kind: 'ignore', reason: 'No candidate' }
      }, work: async () => ({ state: 'done' }), stop: async () => ({ state: 'done' }), delivery: { authorize: async () => {}, send: async () => 'fake' } })
    cleanup.push(() => runtime.stop())
    const source = new DurableFeishuSource({ ...f, runtime, contextResearch, wire: { async *events() {}, lark: async () => { throw Error('unexpected') } },
      bot: { cli: 'fixture', appId: 'cli_test', botId: 'ou_bot', name: 'Fixture', brand: 'feishu' } })
    const lease = (await f.store.transaction(f.scope, tx => tx.leases.acquire('subscription/installed', 'test-consumer', 60_000)))!
    const event = (id: string, msg: string, at: number, actor: string) => f.raw(id, msg, { mentions: [], sender_id: actor, create_time: String(base + at) })
    const q = 'JEV 的原理是什么？'
    const first = event('topic', 'JEV 这个模型在我们的例子里表现很好。', 3000, 'ou_member')
    const question = event('question', q, 9000, 'ou_owner')
    await source.ingest(event('old', q, -5000, 'ou_member'), lease)
    await source.ingest(first, lease)
    await source.ingest(event('member', q, 6000, 'ou_member'), lease)
    await source.ingest(question, lease)
    expect(await source.ingest(question, lease)).toBe('duplicate')
    await source.ingest(event('repeated-question', q, 14000, 'ou_owner'), lease)
    runtime.start()
    await expect.poll(async () => f.store.transaction(f.scope, async tx => (await tx.scan<Decision>('decision')).length), { timeout: 12_000 }).toBe(5)
    await f.store.transaction(f.scope, async tx => {
      const receipts = await tx.scan<{ disposition: string; opportunityId?: string }>('audit', { relation: 'context.decisions' })
      expect(receipts).toHaveLength(4)
      const opportunities = receipts.filter(r => r.value.opportunityId)
      expect(opportunities).toHaveLength(3)
      expect(new Set(opportunities.map(r => r.value.opportunityId)).size).toBe(1)
      expect(opportunities.every(r => r.value.disposition === (mode === 'auto' ? 'eligible' : 'observed'))).toBe(true)
      const tickets = await tx.scan<Ticket>('ticket')
      expect(tickets).toHaveLength(mode === 'auto' ? 1 : 0)
      if (tickets[0]) {
        expect(tickets[0].value.mandate.actor.id).toBe('ou_owner')
        expect((await tx.get<string[]>('kv', KV.group.reads(tickets[0].id)))?.value.length).toBeGreaterThanOrEqual(2)
      }
    })
  }, 18_000)
})

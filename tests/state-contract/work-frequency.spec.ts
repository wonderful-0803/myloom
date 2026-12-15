import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assessmentOutcome, SettingsSchema } from '../../src/policy.ts'
import { feishuTrigger, feishuTriggerId } from '../../src/sources/feishu-trigger.ts'
import { workFrequencies, type WorkSignal } from '../../src/work-frequency.ts'
import { frequencyAt, reviewWorkSignal } from '../../src/state/work-frequency.ts'
import { CompanyServer, type FeishuWire, type SettingsRecord } from '../../src/state/index.ts'
import { NativeOfficeBackend } from '../../src/state/native.ts'
import { LiveContextResearch } from '../../src/state/live-context.ts'
import type { Candidate, Outcome } from '../../src/core/index.ts'
import { companyNativeFixture } from '../dsh-state/fixtures/company.ts'
import { productFixture, testURL } from './fixtures/product.ts'

const research = { id: 'office-research', name: '资料查阅', enabled: true, instruction: '根据已授权材料做有依据的对照和查证' }
const groupText = (id: string, text: string) => {
  const trigger = feishuTrigger({ message_id: id, chat_id: 'oc_test', chat_type: 'group', sender_id: 'ou_owner',
    sender_type: 'user', mentions: [], content: text, create_time: '1000' }, 'ou_bot', 'cli_test')!
  return { ...trigger, meta: { ...trigger.meta, loomSpace: 'test-space' } }
}
const earlier = groupText('scope', '星桥的对照表要放两套数据。')
const cases: [WorkSignal['kind'], string][] = [
  ['request', '帮我整理星桥对照表。'], ['question-or-update', 'JEV 的原理是什么？'],
  ['gap', '星桥的延迟一列还空着，评审材料齐不了。'], ['risk', '星桥第二组只记模型耗时，第一组用了端到端耗时。'],
]

it('makes the four levels cumulative in auto and observe, with verifiable evidence and separate rule authorization', () => {
  for (const mode of ['auto', 'observe'] as const) for (const [index, level] of workFrequencies.entries()) {
    const settings = SettingsSchema.parse({ policy: { rules: [research] }, eval: { mode, workFrequency: level } })
    for (const [rank, [kind, text]] of cases.entries()) {
      const primary = groupText(kind, text)
      const assessment = { decision: 'accept' as const, reason: '合成判断', title: '星桥对照', scope: '仅用已提供的材料',
        rule_assessments: [{ rule_id: research.id, matched: true, reason: '场景在规则内' }], intent_evidence: text,
        direction: { implementation_requested: kind === 'request', target_basis: 'specified', requires_design_decision: false, evidence: text } }
      const signal = { kind, subject: '星桥延迟', evidence: [{ id: primary.id, quote: text }, { id: earlier.id, quote: earlier.text }] }
      const review = reviewWorkSignal(signal, level, assessment.reason, [primary], [earlier], primary.id)
      const outcome = assessmentOutcome(assessment, settings, 'inferred', [primary], review)
      expect(outcome.kind).toBe(rank <= index && mode === 'auto' ? 'accept' : 'ignore')
      expect(!!outcome.audit?.would_accept).toBe(rank <= index && mode === 'observe')
      expect(outcome.audit?.workFrequency).toMatchObject({ kind, frequency: level })
      if (rank <= index) {
        const unmatched = assessmentOutcome({ ...assessment, rule_assessments: [{ rule_id: research.id, matched: false, reason: '超出范围' }] }, settings, 'inferred', [primary], review)
        expect(unmatched.kind).toBe('ignore')
        expect(unmatched.audit?.workSignal).toBe(true)
      }
      expect(assessmentOutcome({ ...assessment, decision: 'ignore' }, settings, 'inferred', [primary]).kind).toBe('ignore')
    }
    const explicit = assessmentOutcome({ decision: 'accept', reason: '明确点名', title: '制作清单', scope: '本群', direction: undefined,
      intent_evidence: '请制作清单', rule_assessments: [{ rule_id: research.id, matched: false, reason: '单独指令' }] }, settings, 'explicit')
    expect(explicit.kind).toBe('accept')
  }
  const current = groupText('actual', '还缺验收数据。')
  const valid = { kind: 'gap' as const, subject: '验收数据', evidence: [{ id: current.id, quote: current.text }] }
  for (const evidence of [[{ id: earlier.id, quote: earlier.text }], [{ id: current.id, quote: '伪造引文' }],
    [...valid.evidence, { id: 'another-space', quote: '未授权材料' }]]) {
    expect(() => reviewWorkSignal({ ...valid, evidence }, 'very-high', '依据', [current], [earlier], current.id)).toThrow()
  }
})

const cleanup: (() => Promise<unknown>)[] = []
it('respects an independently authorized delegation at low frequency and with base automation off', () => {
  const primary = groupText('delegated', '丙组验收的缺项已经标出，需要整理。')
  primary.meta.loomSpace = randomUUID()
  const start = new Date(0).toISOString()
  const delegation = { owner: 'ou_owner', chatIds: ['oc_test'], groupSpace: primary.meta.loomSpace, keywords: ['丙组'], mode: 'auto',
    createdAt: start, updatedAt: start, since: start, requestId: randomUUID(), initialHash: 'a'.repeat(32) }
  const settings = SettingsSchema.parse({ eval: { mode: 'off', workFrequency: 'low' }, policy: { rules: [research,
    { id: 'delegated', enabled: true, name: '丙组缺项', instruction: '整理丙组缺项', delegation }] } })
  const evidence = primary.text
  const assessment = { decision: 'accept' as const, title: '整理缺项', scope: '丙组', reason: '命中委托', intent_evidence: evidence,
    rule_assessments: settings.policy.rules.map(rule => ({ rule_id: rule.id, matched: true, reason: '有依据' })),
    direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence } }
  const review = reviewWorkSignal({ kind: 'gap', subject: '丙组缺项', evidence: [{ id: primary.id, quote: evidence }] }, 'low', '有依据', [primary], [], primary.id)
  const result = assessmentOutcome(assessment, settings, 'inferred', [primary], review)
  expect(result).toMatchObject({ kind: 'accept', rules: ['delegated'] })
  expect(assessmentOutcome(assessment, settings, 'inferred', [{ ...primary, meta: { ...primary.meta, chatId: 'oc_other' } }], review).kind).toBe('ignore')
})

afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
for (const dialect of ['sqlite', 'postgres'] as const) (dialect === 'postgres' && !testURL ? describe.skip : describe)(`group work frequency on ${dialect}`, () => {
  it('suppresses a decision when the missing input arrives in the same thread while the Router is working', async () => {
    const f = await productFixture(dialect, true); cleanup.push(f.close)
    const now = Date.now(), context = new LiveContextResearch(f.access, f.installation.since, false)
    const make = (id: string, text: string, offset: number) => {
      const t = feishuTrigger(f.raw(id, text, { root_id: 'om_discussion', mentions: [], create_time: String(now + offset) }), 'ou_bot', 'cli_test')!
      t.meta.loomSpace = f.scope.spaceId; return t
    }
    const first = make('missing', '星桥乙组指标还空着。', 0), answer = make('resolved', '乙组的指标已补齐，已经复核。', 1)
    const version = await f.store.transaction(f.scope, async tx => {
      const row = (await tx.get<SettingsRecord>('settings', 'current'))!
      row.value.settings.eval.workFrequency = 'high'
      await tx.put('settings', 'current', row.value, row.revision)
      for (const t of [first, answer]) { await tx.put('trigger', t.id, t, 0); await context.record(tx, t) }
      return (await f.access.configuration(tx)).contextRevision
    })
    const candidate: Candidate = { evalId: 'turn', strength: 'inferred', triggers: [first], policyVersion: 'fixture', tickets: [],
      thread: { key: 'topic', ref: first.threads[0]!, subscriptions: [], correlated: [], pending: [], createdAt: first.at, meta: {} } }
    const workFrequency = { frequency: 'high', kind: 'gap', subject: '乙组指标', reason: '缺少指标', evidence: [{ id: first.id, quote: first.text }] }
    const accept: Outcome = { kind: 'accept', scope: '查本群指标', title: '指标对照', reason: '缺项', rules: ['office-data'], audit: { workFrequency } }
    await f.store.transaction(f.scope, async tx => {
      expect(await context.nearby(tx, first, version)).toContain(answer.id)
      const decision = await context.decide(tx, candidate, accept, reviewed => ({
        id: 'decision', evalId: 'turn', threadKey: 'topic', triggerIds: [first.id], at: first.at, kind: reviewed.kind === 'accept' ? 'accept' : 'ignore',
        strength: 'inferred', policyVersion: 'fixture', reason: [],
      }))
      expect(decision.kind).toBe('ignore')
      expect(await tx.scan('ticket')).toHaveLength(0)
    })
  })

  it('persists per-event thresholds, scopes group writes, and opens just one evidenced task for a repeated contextual gap', async () => {
    const f = await productFixture(dialect, true); cleanup.push(f.close)
    await f.store.transaction(f.scope, async tx => {
      const row = (await tx.get<SettingsRecord>('settings', 'current'))!
      row.value.settings.policy.rules = [research]
      await tx.put('settings', 'current', row.value, row.revision)
    })
    const statement = (id: string, content: string, at: number) => f.raw(id, content, { mentions: [], sender_id: 'ou_member', create_time: String(at) })
    const question = '另一组的延迟还空着，对照表现在缺一列。'
    const root = '演示评审要比较星桥的两组延迟，甲组为 12 毫秒。'
    let events: ReturnType<typeof statement>[] = []
    const afterContext = Promise.withResolvers<void>(), afterTask = Promise.withResolvers<void>()
    const reviewing = Promise.withResolvers<void>(), releaseReview = Promise.withResolvers<void>()
    const files: string[] = [], opportunities: string[] = [], summaries: string[][] = []
    const host = await companyNativeFixture(f.store, f.scope, async (agent, invoke) => {
      const envelope = JSON.parse(agent.session.snapshotEvents().findLast((e: any) => e.type === 'user/message').data.content[0].text)
      if (envelope.candidate) {
        const primary = envelope.candidate.triggers.find((t: { id: string }) => t.id === envelope.candidate.thread.evaluating.primary)
        const gap = primary.text.includes('缺一列'), reason = gap ? '两组数据待对照，乙组缺延迟' : '仅提供背景'
        const source = envelope.referenced_messages?.find((msg: { text: string }) => msg.text === root)
        if (gap) {
          expect(source).toBeDefined(); opportunities.push(primary.id)
          if (opportunities.length === 1) { reviewing.resolve(); await releaseReview.promise }
        }
        await invoke('orchestrator_eval_decide', { decision: gap ? 'accept' : 'ignore', title: '星桥延迟对照', scope: '仅用本群给出的数据区分缺项',
          direction: { implementation_requested: false, target_basis: 'specified', requires_design_decision: false, evidence: primary.text },
          rule_assessments: envelope.rules.map((r: { id: string }) => ({ rule_id: r.id, matched: gap, reason })),
          ...(gap && { work_signal: { kind: 'gap', subject: '星桥乙组延迟', evidence: [{ id: source.id, quote: root }, { id: primary.id, quote: primary.text }] },
            intent_evidence: primary.text }), reason })
      } else {
        const result = await invoke('orchestrator_read', { resource: 'group-context' })
        summaries.push(result.messages.map((x: { text: string }) => x.text))
        await invoke('orchestrator_report', { state: 'ready', summary: '星桥甲组 12 毫秒，乙组数据待补。' })
      }
    }); cleanup.push(() => host.close())
    const wire: FeishuWire = { verify: async () => {}, lark: async args => args.includes('/open-apis/im/v1/messages')
      ? { items: [], has_more: false } as any : { message_id: 'om_receipt' } as any,
      file: async (_target, _name, bytes) => { files.push(Buffer.from(bytes).toString()); return 'om_file' },
      async *events(signal, ready) {
        ready?.(); yield events[0]!; await afterContext.promise; if (signal.aborted) return
        yield events[1]!; await afterTask.promise; if (signal.aborted) return
        yield* events.slice(2)
        if (!signal.aborted) await new Promise<void>(r => signal.addEventListener('abort', () => r(), { once: true }))
      } }
    const server = await CompanyServer.open({ store: f.store, scope: f.scope, installationId: 'installed', blobRoot: join(f.folder, 'objects'), scratch: join(f.folder, 'compute'),
      assets: join(f.folder, 'assets'), origin: 'http://127.0.0.1:3085', port: 0, cli: 'unused', wire, development: true,
      login: { authorizeUrl: s => 'https://example.test/' + s, exchange: async () => ({ openId: 'ou_owner', tenantKey: 'test-tenant', expiresIn: 3600 }) },
      backend: async services => new NativeOfficeBackend({ ...services, context: host.context, nativeState: host.provider }) })
    cleanup.push(async () => { afterContext.resolve(); afterTask.resolve(); releaseReview.resolve(); await server.stop() })
    const save = (user: string, revision: number, workFrequency: string) => server.product.handle(user, 'PUT', ['automation'], {}, { revision, workFrequency }, randomUUID())
    const original = (await server.product.snapshot('ou_owner')).automation
    expect(original.workFrequency).toBe('medium')
    await expect(save('ou_member', original.revision, 'high')).rejects.toThrow()
    await expect(save('ou_second', original.revision, 'high')).rejects.toThrow()
    await expect(save('ou_owner', original.revision, 'all')).rejects.toThrow()
    const past = new Date(Date.now() - 1000).toISOString()
    await save('ou_owner', original.revision, 'high')
    await expect(save('ou_owner', original.revision, 'very-high')).rejects.toThrow(/version/)
    const base = Date.now() + 10
    const check = await f.open()
    try {
      expect(await check.transaction(f.scope, tx => frequencyAt(tx, past, 'high'))).toBe('medium')
      expect(await check.transaction(f.scope, tx => frequencyAt(tx, new Date(base).toISOString()))).toBe('high')
      expect(await check.transaction({ ...f.scope, spaceId: randomUUID() }, tx => frequencyAt(tx, new Date(base).toISOString()))).toBe('medium')
    } finally { await check.close() }
    const gap = statement('gap-a', question, base + 3000)
    events = [statement('origin', root, base), gap, gap, statement('gap-b', '还是缺一列。', base + 6000)]
    await server.start()
    await expect.poll(async () => (await server.product.snapshot('ou_owner')).events.find(e => e.text === root)?.decision, { timeout: 10000 }).toBe('ignore')
    afterContext.resolve()
    await reviewing.promise
    await save('ou_owner', original.revision + 1, 'very-high')
    releaseReview.resolve()
    await expect.poll(() => files.length, { timeout: 15000 }).toBe(1)
    afterTask.resolve()
    await expect.poll(() => opportunities.length, { timeout: 10000 }).toBe(2)
    await server.runtime.idle()
    expect(host.failures).toEqual([])
    const snapshot = await server.product.snapshot('ou_owner')
    expect(snapshot.tasks).toHaveLength(1)
    expect(summaries).toEqual([[root, question]])
    const progress = await server.product.progress('ou_owner', snapshot.tasks[0]!.id)
    expect(progress.workSignal).toMatchObject({ frequency: 'high', kind: 'gap', evidence: [{ id: feishuTriggerId('om_origin'), quote: root }, { quote: question }] })
    await expect(server.product.progress('ou_member', snapshot.tasks[0]!.id)).rejects.toThrow()
  }, 30_000)
})

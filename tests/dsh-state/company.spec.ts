import { agentEvents } from '@deepseek-ai/dsh-agent'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { rm } from 'node:fs/promises'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AsyncOrchestrator } from '../../src/state/application.ts'
import { DurableArtifacts } from '../../src/state/artifacts.ts'
import { ConsumerStopping } from '../../src/state/consumer.ts'
import { parseTaskIntervention } from '../../src/state/task-material.ts'
import { requestsRunner } from '../../src/execution/company.ts'
import { RunnerOffline } from '../../src/execution/router.ts'
import type { ExecutionPort } from '../../src/execution/port.ts'
import { NativeOfficeBackend } from '../../src/state/native.ts'
import { ReportOutputLimit } from '../../src/state/report-batches.ts'
import { GroupSummaries, summaryPeriod } from '../../src/state/group-summaries.ts'
import { validateDocx } from '../../src/state/docx.ts'
import { groupWorkspace } from '../../src/group-mode.ts'
import { SqlSessionHandle } from '../../src/dsh-state/handle.ts'
import { feishuTrigger } from '../../src/sources/feishu-trigger.ts'
import { hash } from '../../src/state/hash.ts'
import { messageId } from '../../src/app/delivery.ts'
import type { JobContext, SessionLease, SettingsRecord } from '../../src/state/index.ts'
import type { Ticket } from '../../src/core/index.ts'
import type { WorkRequest } from '../../src/state/runtime.ts'
import { productFixture, testURL } from '../state-contract/fixtures/product.ts'
import { companyNativeFixture } from './fixtures/company.ts'
const closes: (() => Promise<unknown>)[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const close of closes.splice(0).reverse()) await close().catch(() => {}) })
const job = (): JobContext => ({ signal: new AbortController().signal, claim: {} as never, assertCurrent: async () => {} })
async function task(dialect: 'sqlite' | 'postgres', options: { text?: string; title?: string; root?: string; automatic?: boolean } = {}) {
  const f = await productFixture(dialect, true); closes.push(f.close)
  if (options.automatic) await f.store.transaction(f.scope, async tx => {
    const row = (await tx.get<SettingsRecord>('settings', 'current'))!
    row.value.settings.policy.rules.push({ id: 'office-summary', enabled: true, name: '本群通知', instruction: '根据群里确认的材料起草通知。' })
    await tx.put('settings', 'current', row.value, row.revision)
  })
  const app = new AsyncOrchestrator({ ...f, authorize: f.access.authorize, requireWorkerBindings: true })
  const raw = f.raw('managed', options.text ?? '仅根据虚构记录 R1 整理工作总结。', {
    ...(options.root && { root_id: options.root }), ...(options.automatic && { mentions: [] }),
  })
  const trigger = feishuTrigger(raw, 'ou_bot', 'cli_test')!; trigger.meta.loomSpace = f.scope.spaceId
  await app.receive({ id: randomUUID(), userId: 'ou_owner' }, 'installed', 'om_managed', trigger)
  await app.evaluateDue({ id: randomUUID(), userId: 'ou_owner' })
  const candidate = await app.candidate({ id: randomUUID(), userId: 'ou_owner' }, trigger.id)
  const decision = await app.decide({ id: randomUUID(), userId: 'ou_owner' }, trigger.id, { kind: 'accept', title: options.title ?? 'Synthetic summary',
    scope: options.automatic ? '按本群引用的资料制作一份正式通知。' : 'R1 only', reason: 'fixture', ...(options.automatic && { rules: ['office-summary'] }),
  })
  const ticket = (await f.store.transaction(f.scope, tx => tx.get<Ticket>('ticket', decision.ticketId!)))!.value
  const artifacts = new DurableArtifacts({ ...f, requireWorkerBindings: true, authorize: (...args) => f.access.artifact(...args) })
  const request: WorkRequest = { requestId: `domain.launch/${ticket.id}/1`, kind: 'domain.launch', ticket, assignmentId: ticket.assignments.at(-1)!.id, controlRevision: 0 }
  const host = async (work: Parameters<typeof companyNativeFixture>[2], overrides: { scratch?: string; legacyWorkspaceRoots?: string[]; execution?: ExecutionPort } = {}) => {
    const fixture = await companyNativeFixture(f.store, f.scope, work); closes.push(() => fixture.close())
    const backend = new NativeOfficeBackend({ ...f, app, artifacts, scratch: join(f.folder, 'compute'), context: fixture.context, nativeState: fixture.provider, ...overrides })
    return { ...fixture, backend }
  }
  return { ...f, app, ticket, artifacts, request, host, candidate }
}
for (const dialect of ['sqlite', 'postgres'] as const) (dialect === 'postgres' && !testURL ? describe.skip : describe)(`company/provider unified lease: ${dialect}`, () => {
  it('propagates the native token finish reason only for the current summary session', async () => {
    const f = await task(dialect)
    const limits:(number|undefined)[] = []
    const host = await f.host(async agent=>{
      const route = { provider:'dashscope', model:'deepseek-v4.1-flash-1017' }
      for (const config of [route,{...route,maxTokens:4096},{...route,provider:'other'},{...route,model:'other'}]) {
        const actual = await agentEvents(host.context, agent).waterfall('agent/request',
          {turn:1,step:1,signal:new AbortController().signal}, async()=>config)
        limits.push(actual.maxTokens)
      }
      const append = agent.session.append.bind(agent.session)
      agent.session.append = (kind:string,data:unknown,...args:unknown[]) => append(kind,
        kind==='turn/end' ? {turn:1,reason:{kind:'max-tokens'}} : data,...args)
    })
    const {z} = await import('zod')
    const request = {owner:'test',requestId:'test-truncated',reportImport:true,signal:new AbortController().signal,
      schema:z.object({}),system:'summary',data:{},validate:async()=>{}}
    await expect(host.backend.groupSummary(request)).rejects.toBeInstanceOf(ReportOutputLimit)
    await expect(host.backend.groupSummary(request)).rejects.toBeInstanceOf(ReportOutputLimit)
    expect(limits).toEqual([65_536,4096,undefined,undefined])
    await expect(host.backend.groupSummary({...request,requestId:'regular-summary',reportImport:false})).rejects.toBeInstanceOf(ReportOutputLimit)
    expect(limits.slice(4)).toEqual([undefined,4096,undefined,undefined])
    expect(host.failures).toEqual([])
  })
  it('publishes an imported weekly report without a stated period or next steps', async () => {
    const f = await task(dialect)
    const owner = { actor:'ou_owner',tenantKey:'test-tenant' }
    const text = '灯塔项目已通过验收。\n灯塔项目已完成归档。'
    const host = await f.host(async (agent, invoke) => {
      const events: SessionEvent[] = agent.session.snapshotEvents()
      const content = events.find(event => event.type==='user/message')?.data.content[0]
      if (content?.type!=='text') throw Error('Expected the uploaded report input')
      const { sourceId, knownProjects } = JSON.parse(content.text) as { sourceId:string; knownProjects?:unknown[] }
      await invoke('loom_submit_summary', { period:'',projects:[{ name:'灯塔项目',items:[
        { title:'项目验收',status:'progress',text:'已通过验收',evidence:[{ id:sourceId,text:'灯塔项目已通过验收。' }] },
        { title:'资料归档',status:'progress',text:'已完成归档',next:null,evidence:[{ id:sourceId,text:'灯塔项目已完成归档。' }] },
      ] }], ...(knownProjects && { maintenance: [
        { project:'灯塔项目', anchor:'灯塔项目已通过验收。', name:'灯塔项目', kind:'project', certainty:'confirmed', newProject:true,
          fields:{ progress:'已通过验收' }, source:sourceId, quotes:['灯塔项目已通过验收。'] },
        { project:'灯塔项目', anchor:'灯塔项目已通过验收。', name:'项目验收', kind:'milestone', certainty:'confirmed', newItem:true,
          status:'completed', mention:'通过验收', fields:{}, source:sourceId, quotes:['灯塔项目已通过验收。'] },
      ] }) })
    })
    const summaries = new GroupSummaries({ store:f.store,scope:{ ...f.scope,spaceId:'report-import' },
      directory:{ choices:async()=>[],resolve:async()=>{ throw Error('Imported report must not read group data') } },
      turn:input=>host.backend.groupSummary(input) })
    closes.push(()=>summaries.stop())
    summaries.start()
    const input = { source:'file',cadence:'weekly',name:'灯塔周报.txt',data:Buffer.from(text).toString('base64') }
    const result = await summaries.importReport(owner,'browser',input,'no-period-or-next-steps')
    if (!('id' in result)) throw Error('Expected a local report')
    const run = await vi.waitFor(async () => {
      const [run] = await summaries.runs(owner)
      expect(run?.state).toMatch(/^(done|failed)$/)
      return run!
    }, { timeout:3000 })
    expect(run).toMatchObject({ state:'done',phase:'已整理，可在个人看板查看' })
    expect(host.failures).toEqual([])
    const { report, delegation } = await summaries.report(owner,result.id)
    expect(delegation.weeklyProjects).toBe(true)
    expect(report).toMatchObject({ label:'导入的周报',projects:[{ name:'灯塔项目',items:[
      { text:'已通过验收',next:'',evidence:[{ text:'灯塔项目已通过验收。' }] },
      { text:'已完成归档',next:'',evidence:[{ text:'灯塔项目已完成归档。' }] },
    ] }] })
    expect(report?.period).toBeUndefined()
    expect(await summaries.weeklyProjects(owner,result.id)).toMatchObject({
      projects:[{name:'灯塔项目', items:[{name:'项目验收',kind:'milestone',status:'completed'}]}], pending:[],
    })
  })
  it('uses the same managed lease protocol for Router assessment and drains its native writer', async () => {
    const f = await task(dialect)
    const rules = (await f.store.transaction(f.scope, tx => f.access.configuration(tx))).settings.policy.rules
    const host = await f.host(async (_agent, invoke) => {
      await invoke('orchestrator_eval_decide', { decision: 'ignore', title: 'Synthetic router check', scope: '', rule_assessments: rules.filter(rule => rule.enabled).map(rule => ({ rule_id: rule.id, matched: false, reason: 'Synthetic ignore' })),
        direction: { implementation_requested: false, target_basis: 'undetermined', requires_design_decision: true, evidence: 'Synthetic contract only' }, reason: 'Synthetic ignore' })
    })
    expect(f.candidate).toBeDefined()
    const outcome = await host.backend.assess(f.candidate!, job())
    expect(host.failures).toEqual([]); expect(host.agents.size).toBe(0)
    expect(outcome).toMatchObject({ kind: 'ignore' })
    expect(await f.store.transaction(f.scope, tx => tx.leases.current(`loom-router-${hash(f.scope).slice(0, 24)}`))).toMatchObject({ until: 0 })
  })
  it('uses exactly the application epoch for native writes, tools, artifact and a real lifecycle drain receipt', async () => {
    const f = await task(dialect)
    let current!: SessionLease
    const host = await f.host(async (agent, invoke) => {
      await expect(invoke('bash', {})).rejects.toThrow('denied')
      const actual = await f.store.transaction(f.scope, async tx => {
        const lease = (await tx.leases.current(agent.id))!, binding = (await tx.get<any>('grant', `worker-binding/${f.ticket.id}/${f.request.assignmentId}`))!.value
        expect(binding).toMatchObject({ owner: lease.owner, epoch: lease.epoch, nativeState: 'sql-lease-v1' })
        return lease
      })
      current = actual
      const result = await invoke('orchestrator_read', { resource: `ticket/${f.ticket.id}` })
      expect(result.ticket.inputs.every((input: any) => input.readAt)).toBe(true)
      await invoke('orchestrator_report', { state: 'ready', summary: '已完成：R1 已整理。' })
    })
    expect(await host.backend.work(f.request, job())).toEqual({ state: 'done' })
    expect(host.failures).toEqual([]); expect(host.agents.size).toBe(0)
    expect(host.order.indexOf('guarded')).toBeLessThan(host.order.indexOf('preset-mounted'))
    expect(host.order.indexOf('permissions')).toBeLessThan(host.order.indexOf('published'))
    await expect(host.provider.open(`worker-${f.ticket.id}` as never, 'write')).rejects.toThrow('owned')
    const manifest = await f.artifacts.manifest('ou_owner', f.ticket.id); expect(manifest?.version).toBe(1)
    const sessionId = `worker-${f.ticket.id}`, reader = await host.provider.open(sessionId as never, 'read'), events = (await reader.read()).events
    expect(events.filter(event => event.type === 'user/message' && event.data.id === messageId(f.request.requestId))).toHaveLength(1)
    await f.store.transaction(f.scope, async tx => {
      expect(await tx.leases.current(sessionId)).toMatchObject({ owner: current.owner, epoch: current.epoch, until: 0 })
      expect((await tx.get<any>('grant', `native-quiescent/${sessionId}/${current.epoch}`))?.value).toMatchObject({ owner: current.owner, epoch: current.epoch, flushed: true })
      expect((await tx.get<any>('grant', `native-input/${hash({ session: sessionId, requestId: f.request.requestId })}`))?.value.status).toBe('consumed')
    })
  })
  it.each([false, true])('limits the work summary to the original week and validates the Word copy when revision=%s', async revision => {
    const original = '@Friday 总结上周的进展'
    const f = await task(dialect, { text: revision ? '说人话' : original, title: '上周进展总结', ...(revision && { root: 'om_root' }) })
    const now = Date.parse(f.ticket.createdAt)
    const originalAt = revision ? Date.parse(summaryPeriod(now, 'weekly').start) + 60_000 : now
    const week = summaryPeriod(originalAt, 'weekly')
    const start = Date.parse(week.start), end = Date.parse(week.end)
    const inPeriod = revision ? '有同事问旧版导出的入口在哪里。' : '登录通过验收，导出还缺测试账号。'
    await f.store.transaction(f.scope, async tx => {
      const record = (await tx.get<SettingsRecord>('settings', 'current'))!
      record.value.settings.policy.sources.feishu!.workspace = { ...groupWorkspace(record.value.settings)!, since: new Date(start - 2000).toISOString() }
      await tx.put('settings', 'current', record.value, record.revision)
      const sources = [
        f.raw('old', '上上周讨论了一个尚未开始的项目。', { create_time: String(start - 1) }),
        f.raw('in-period', inPeriod, { create_time: String(start) }),
        f.raw('after', '周一发布了新版。', { create_time: String(end) }),
        f.raw('elsewhere', '隔离群的项目材料。', { create_time: String(start + 1), chat_id: 'oc_other' }),
        ...(revision ? [f.raw('root', original, { create_time: String(originalAt) })] : []),
      ]
      for (const raw of sources) {
        const trigger = feishuTrigger(raw, 'ou_bot', 'cli_test')!; trigger.meta.loomSpace = f.scope.spaceId
        await tx.put('trigger', trigger.id, trigger, 0, { at: trigger.at })
      }
    })
    const draft = '# 工作总结\n\n' + '讨论了项目背景，逐条复述发言。'.repeat(100)
    const final = revision ? '上周群里问了旧版导出的入口，没有记录到新进展。' : '登录已通过验收。导出还缺测试账号。'
    const host = await f.host(async (_agent, invoke) => {
      for (const range of [undefined, { start: new Date(start - 2000).toISOString(), end: new Date(end + 2000).toISOString() }]) {
        const result = await invoke('orchestrator_read', { resource: 'group-context', ...(range && { range }) })
        expect(result.messages.map((message: { text: string }) => message.text)).toEqual([inPeriod])
      }
      expect(await invoke('loom_review_copy', { draft })).toMatchObject({ hints: expect.arrayContaining([expect.stringContaining('正文过长')]) })
      await expect(invoke('orchestrator_report', { state: 'ready', summary: draft })).rejects.toThrow('正文过长')
      expect(await f.artifacts.manifest('ou_owner', f.ticket.id)).toBeUndefined()
      await invoke('orchestrator_report', { state: 'ready', summary: final })
    })
    expect(await host.backend.work(f.request, job())).toEqual({ state: 'done' })
    expect(host.failures).toEqual([])
    const output = await f.artifacts.read('ou_owner', f.ticket.id, 1, true)
    expect(output.manifest.file?.filename).toBe('上周进展总结.docx')
    validateDocx(output.bytes)
    expect((await f.artifacts.read('ou_owner', f.ticket.id)).bytes.toString()).toBe(final)
  })
  it('hands actual topic references to an automatic Worker while keeping other chats outside its sources', async () => {
    const f = await task(dialect, { automatic: true, root: 'om_notice', title: '给供应商的正式通知', text: '按上面的材料写一份正式通知。' })
    expect(f.ticket.mandate.strength).toBe('inferred')
    const original = '旧接口 12 月 4 日 18:00 停用，已给供应商发过新地址。'
    const { context, other } = await f.store.transaction(f.scope, async tx => {
      const origin = (await tx.get<import('../../src/core/index.ts').Trigger>('trigger', f.ticket.origin.triggerId))!.value
      const at = String(Date.parse(origin.at) - 1000)
      const context = feishuTrigger(f.raw('notice', original, { create_time: at }), 'ou_bot', 'cli_test')!
      const other = feishuTrigger(f.raw('other', '另一个群的合同资料。', { create_time: at, chat_id: 'oc_other' }), 'ou_bot', 'cli_test')!
      for (const message of [context, other]) {
        message.meta.loomSpace = f.scope.spaceId
        await tx.put('trigger', message.id, message, 0, { at: message.at })
      }
      return { context, other }
    })
    const host = await f.host(async (_agent, invoke) => {
      const output = await invoke('orchestrator_read', { resource: `ticket/${f.ticket.id}` })
      expect(output.referenced_messages).toEqual([expect.objectContaining({ id: context.id, text: original })])
      await expect(invoke('orchestrator_read', { resource: `trigger/${other.id}` })).rejects.toThrow('not part of this task')
      await invoke('orchestrator_report', { state: 'ready', summary: '# 接口切换通知\n\n旧接口将于 12 月 4 日 18:00 停用。请使用已发送的新接口地址。' })
    })
    expect(await host.backend.work(f.request, job())).toEqual({ state: 'done' })
    expect(host.failures).toEqual([])
    const output = await f.artifacts.read('ou_owner', f.ticket.id, 1, true)
    validateDocx(output.bytes)
    expect(output.manifest.sources.map(source => source.triggerId)).toContain(context.id)
    expect(output.manifest.sources.map(source => source.triggerId)).not.toContain(other.id)
  })
  it('waits for owned Agent disposal and provider close before confirming human takeover', async () => {
    const f = await task(dialect), entered = Promise.withResolvers<void>()
    const host = await f.host(async (_agent, _invoke, signal) => {
      entered.resolve(); await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    })
    const running = host.backend.work(f.request, job()); void running.catch(() => {})
    await entered.promise
    await f.app.changeControl({ id: randomUUID(), userId: 'ou_owner' }, f.ticket.id, 0, 'takeover')
    expect(await host.backend.stop({ ticket: f.ticket, revision: 1 }, job())).toEqual({ state: 'retry', delayMs: 1000 })
    await running.catch(() => {})
    expect(host.order).toContain('disposed'); expect(host.agents.size).toBe(0)
    expect(await host.backend.stop({ ticket: f.ticket, revision: 1 }, job())).toEqual({ state: 'done' })
    expect((await f.store.transaction(f.scope, tx => tx.get<any>('control', f.ticket.id)))!.value).toMatchObject({ mode: 'human', drained: true })
    expect(await f.artifacts.manifest('ou_owner', f.ticket.id)).toBeUndefined()
  })
  it('recovers a held Runner takeover from verified stops and continues the same task with operator material', async () => {
    const f = await task(dialect), actor = (id = randomUUID()) => ({ id, userId: 'ou_owner' }), ticket = f.ticket
    const origin = (await f.store.transaction(f.scope, tx => tx.get<import('../../src/core/index.ts').Trigger>('trigger', ticket.origin.triggerId)))!.value
    expect(requestsRunner(ticket, { ...origin, text: '调研端侧 Agent，参考这条飞书讨论和公开资料' })).toBe(false)
    expect(requestsRunner(ticket, { ...origin, text: '请读取我的电脑上的 notes.md' })).toBe(true)
    expect(requestsRunner(ticket, { ...origin, text: '不要读取个人设备，只使用群聊记录' })).toBe(false)
    expect(requestsRunner(ticket, { ...origin, text: 'List files on my computer', actor: { ...origin.actor, id:'ou_other' } })).toBe(false)
    ticket.execution = { name:'legacy-remote', directory:join(f.folder,'remote'), assignment:'',target:{ kind:'runner',environmentId:'linux',workspaceId:'test' } }
    await f.store.transaction(f.scope, async tx => {
      const row = (await tx.get('ticket',ticket.id))!
      await tx.put('ticket',ticket.id,ticket,row.revision,{active:true,at:ticket.updatedAt})
    })
    const nextStep = { kind: 'material', prompt: '请粘贴原始记录的正文。' } as const
    const host = await f.host(async (_agent, invoke) => {
      const context = await invoke('orchestrator_read', { resource:`ticket/${ticket.id}` })
      const supplement = context.ticket.inputs.find((entry: { kind: string }) => entry.kind==='material')
      if (!supplement) {
        await expect(invoke('loom_remote_read',{path:'test.txt'})).rejects.toThrow('offline')
        await invoke('orchestrator_report',{state:'waiting',summary:'需要原文，Runner 离线。',next_step:nextStep})
        return
      }
      expect(supplement.material.text).toBeUndefined()
      const material = await invoke('orchestrator_read', { resource:supplement.material.resource })
      expect(material.text).toBe('合成资料 R1 已核实。')
      await invoke('orchestrator_report',{state:'ready',summary:material.text,artifact_version:1})
    }, { execution:{ run:async () => { throw new RunnerOffline('offline') } } })
    expect(await host.backend.work(f.request,job())).toEqual({ state:'done' })
    expect((await f.store.transaction(f.scope, tx => tx.get<Ticket>('ticket', ticket.id)))?.value.assignments.at(-1)?.report?.nextStep).toEqual(nextStep)
    const assignment = f.request.assignmentId
    await f.app.changeControl(actor(),ticket.id,0,'takeover')
    await f.store.transaction(f.scope, async tx => {
      const claim = (await tx.jobs.claim('old-runner-stop',10_000,['control.stop']))!
      await tx.jobs.hold(claim,'Handler failed; reconcile external receipts before retrying')
      await tx.put('execution','gateway/request/fixture',{ request:{ticketId:ticket.id},receipt:{status:'unknown'} },0,{relation:'gateway.request'})
    })
    await host.backend.recover(ticket.id)
    expect((await f.store.transaction(f.scope,tx=>tx.jobs.get('control.stop',ticket.id)))?.held).toBeDefined()
    expect(await host.backend.stop({ticket,revision:1},job())).toEqual({state:'hold',reason:'runner-receipt-pending'})
    await f.store.transaction(f.scope, async tx => {
      await tx.put('execution','gateway/request/fixture',{request:{ticketId:ticket.id},receipt:{status:'cancelled'}},1,{relation:'gateway.request'})
    })
    await host.backend.recover(ticket.id)
    expect((await f.store.transaction(f.scope,tx=>tx.jobs.get('control.stop',ticket.id)))?.held).toBeUndefined()
    expect(await host.backend.stop({ticket,revision:1},job())).toEqual({state:'done'})
    expect((await f.store.transaction(f.scope,tx=>tx.get('control',ticket.id)))?.value).toMatchObject({mode:'human',drained:true,operations:[]})
    await f.artifacts.publish(actor(),{subject:ticket.id,expectedVersion:0,body:'人工初稿',author:'human'})
    const change = parseTaskIntervention({ action:'continue',assignment,revision:1,
      file:{name:'合成证据.md',data:Buffer.from('合成资料 R1 已核实。').toString('base64')},instruction:'按证据补齐报告。' })
    const user = actor()
    await expect(f.app.intervene({...user,userId:'ou_outsider'},ticket.id,change)).rejects.toThrow('not authorized')
    await f.app.intervene(user,ticket.id,change)
    await f.app.intervene(user,ticket.id,change)
    await expect(f.app.intervene(actor(),ticket.id,change)).rejects.toThrow('任务状态已变化')
    const updated = (await f.store.transaction(f.scope,tx=>tx.get<Ticket>('ticket',ticket.id)))!.value
    expect(updated.execution?.target?.kind).toBe('local')
    expect(updated.inputs.filter(entry=>entry.kind==='material')).toHaveLength(1)
    expect(updated.assignments).toHaveLength(2)
    expect(await host.backend.work({...f.request,requestId:'domain.launch/continued/2',ticket:updated,assignmentId:updated.assignments.at(-1)!.id,controlRevision:2},job())).toEqual({state:'done'})
    expect(host.failures).toEqual([])
    expect((await f.artifacts.read('ou_owner',ticket.id,1)).bytes.toString()).toBe('人工初稿')
    expect((await f.artifacts.read('ou_owner',ticket.id,2)).bytes.toString()).toBe('合成资料 R1 已核实。')
  }, 15_000)
  it('rejects old tool/report writes after epoch replacement, without issuing a false stop receipt or releasing the new owner', async () => {
    const f = await task(dialect), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    let invoke!: (name: string, args: unknown) => Promise<unknown>
    const host = await f.host(async (_agent, call) => { invoke = call; entered.resolve(); await release.promise })
    const running = host.backend.work(f.request, job()); void running.catch(() => {})
    await entered.promise
    const sessionId = `worker-${f.ticket.id}`
    const { old, next } = await f.store.transaction(f.scope, async tx => {
      const old = (await tx.leases.current(sessionId))!; await tx.leases.release(old)
      const next = (await tx.leases.acquire(sessionId, 'replacement', 10_000))!; return { old, next }
    })
    await expect(invoke('orchestrator_report', { state: 'ready', summary: 'Must never be published' })).rejects.toThrow()
    await expect(f.app.report({ id: randomUUID(), userId: 'ou_owner' }, f.ticket.id, f.request.assignmentId, old, 0, { state: 'ready', summary: 'Stale callback' })).rejects.toThrow()
    release.resolve(); await expect(running).rejects.toThrow()
    expect(await f.artifacts.manifest('ou_owner', f.ticket.id)).toBeUndefined()
    await f.store.transaction(f.scope, async tx => {
      expect(await tx.leases.current(sessionId)).toMatchObject({ owner: next.owner, epoch: next.epoch, until: next.until })
      expect(await tx.get('grant', `native-quiescent/${sessionId}/${old.epoch}`)).toBeUndefined()
    })
    await f.store.transaction(f.scope, tx => tx.leases.release(next))
    expect((await host.backend.work(f.request, job())).state).toBe('hold')
    expect((await f.store.transaction(f.scope, tx => tx.get<any>('grant', `worker-binding/${f.ticket.id}/${f.request.assignmentId}`)))!.value.epoch).toBe(old.epoch)
  })
  it('applies global pause inside report and artifact transactions even while the native lease remains valid', async () => {
    const f = await task(dialect), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const host = await f.host(async () => { entered.resolve(); await release.promise })
    const running = host.backend.work(f.request, job()); void running.catch(() => {})
    await entered.promise
    const lease = await f.store.transaction(f.scope, async tx => {
      const row = (await tx.get<any>('settings', 'current'))!; row.value.settings.paused = true; await tx.put('settings', 'current', row.value, row.revision)
      return (await tx.leases.current(`worker-${f.ticket.id}`))!
    })
    await expect(f.app.report({ id: randomUUID(), userId: 'ou_owner' }, f.ticket.id, f.request.assignmentId, lease, 0, { state: 'ready', summary: 'Should not commit' })).rejects.toThrow('paused')
    await expect(f.artifacts.publish({ id: randomUUID(), userId: 'ou_owner' }, { subject: f.ticket.id, author: 'agent', body: 'Should not publish', expectedVersion: 0,
      writer: { lease, assignmentId: f.request.assignmentId, controlRevision: 0 } })).rejects.toThrow('paused')
    release.resolve(); await expect(running).rejects.toThrow()
    expect(await f.artifacts.manifest('ou_owner', f.ticket.id)).toBeUndefined()
  })
  it('reschedules an orderly proved drain without inventing a failed report, preserving the original input', async () => {
    const f = await task(dialect), entered = Promise.withResolvers<void>(), aborter = new AbortController()
    const first = await f.host(async (_agent, _invoke, signal) => {
      entered.resolve(); await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    })
    const running = first.backend.work(f.request, { ...job(), signal: aborter.signal })
    await entered.promise; aborter.abort(new ConsumerStopping('Consumer stopping'))
    expect(await running).toEqual({ state: 'retry', delayMs: 0 })
    const ticket = (await f.store.transaction(f.scope, tx => tx.get<Ticket>('ticket', f.ticket.id)))!.value
    expect(ticket.assignments.at(-1)?.report).toBeUndefined()
    expect(await f.artifacts.manifest('ou_owner', f.ticket.id)).toBeUndefined()
    await first.close()
    const next = await f.host(async (_agent, invoke) => { await invoke('orchestrator_report', { state: 'ready', summary: 'Resumed R1' }) })
    expect(await next.backend.work({ ...f.request, ticket }, job())).toEqual({ state: 'done' })
    const reader = await next.provider.open(`worker-${ticket.id}` as never, 'read')
    const events = (await reader.read()).events; await reader.close()
    expect(events.filter(event => event.type === 'user/message' && event.data.id === messageId(f.request.requestId))).toHaveLength(1)
    expect((await f.artifacts.manifest('ou_owner', ticket.id))?.version).toBe(1)
  })
  it.each(['pause', 'unknown'] as const)('holds an orderly drain if %s requires reconciliation', async mode => {
    const f = await task(dialect), entered = Promise.withResolvers<void>(), aborter = new AbortController()
    const host = await f.host(async (_agent, _invoke, signal) => {
      entered.resolve(); await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    })
    const running = host.backend.work(f.request, { ...job(), signal: aborter.signal }); await entered.promise
    await f.store.transaction(f.scope, async tx => {
      if (mode === 'pause') {
        const row = (await tx.get<any>('settings', 'current'))!; row.value.settings.paused = true; await tx.put('settings', 'current', row.value, row.revision)
      } else {
        const row = (await tx.get<any>('control', f.ticket.id))!; row.value.operations.push({ id: 'unconfirmed-write', status: 'unknown', at: await tx.now() }); await tx.put('control', f.ticket.id, row.value, row.revision)
      }
    })
    aborter.abort(new ConsumerStopping('Consumer stopping'))
    expect(await running).toMatchObject({ state: 'hold' })
    expect(await f.artifacts.manifest('ou_owner', f.ticket.id)).toBeUndefined()
  })
  it('does not convert an ownership-loss abort into an automatic retry', async () => {
    const f = await task(dialect), entered = Promise.withResolvers<void>(), aborter = new AbortController()
    const host = await f.host(async (_agent, _invoke, signal) => {
      entered.resolve(); await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    })
    const running = host.backend.work(f.request, { ...job(), signal: aborter.signal }); void running.catch(() => {})
    await entered.promise; aborter.abort(new Error('Job ownership unavailable'))
    await expect(running).rejects.toThrow()
    expect(await f.artifacts.manifest('ou_owner', f.ticket.id)).toBeUndefined()
  })
  it('does not acknowledge a failed input flush and resumes the same persisted input once under a fresh epoch', async () => {
    const f = await task(dialect)
    const host = await f.host(async (_agent, invoke) => { await invoke('orchestrator_report', { state: 'ready', summary: 'Recovered synthetic summary' }) })
    const original = SqlSessionHandle.prototype.flush, sessionId = `worker-${f.ticket.id}`
    let once = true
    const spy = vi.spyOn(SqlSessionHandle.prototype, 'flush').mockImplementation(async function(this: SqlSessionHandle, options) {
      await original.call(this, options)
      if (once && this.id === sessionId && (await this.read()).events.some(event => event.type === 'user/message')) { once = false; throw new Error('Fixture flush acknowledgement lost') }
    })
    await expect(host.backend.work(f.request, job())).rejects.toThrow()
    spy.mockRestore()
    expect(await f.artifacts.manifest('ou_owner', f.ticket.id)).toBeUndefined()
    const row = await f.store.transaction(f.scope, tx => tx.get<any>('grant', `native-input/${hash({ session: sessionId, requestId: f.request.requestId })}`))
    expect(row!.value.status).not.toBe('consumed')
    expect(await host.backend.work(f.request, job())).toEqual({ state: 'done' })
    const events = (await (await host.provider.open(sessionId as never, 'read')).read()).events
    expect(events.filter(event => event.type === 'user/message' && event.data.id === messageId(f.request.requestId))).toHaveLength(1)
    expect((await f.artifacts.manifest('ou_owner', f.ticket.id))?.version).toBe(1)
  })
  it('keeps an imported immutable cwd only in an explicit existing compatibility root', async () => {
    const f = await task(dialect)
    const first = await f.host(async (_agent, invoke) => { await invoke('orchestrator_report', { state: 'progress', summary: 'Legacy office checkpoint' }) })
    await first.backend.work(f.request, job()); const before = (await first.provider.stat(`worker-${f.ticket.id}` as never))!.header
    await first.close()
    const current = (await f.store.transaction(f.scope, tx => tx.get<Ticket>('ticket', f.ticket.id)))!.value
    const denied = await f.host(async () => {}, { scratch: join(f.folder, 'fresh-compute') })
    await expect(denied.backend.work({ ...f.request, ticket: current }, job())).rejects.toThrow('workspace')
    await denied.close()
    const next = await f.host(async (_agent, invoke) => { await invoke('orchestrator_report', { state: 'ready', summary: 'Compatible R1 result' }) },
      { scratch: join(f.folder, 'fresh-compute'), legacyWorkspaceRoots: [join(f.folder, 'compute')] })
    expect(await next.backend.work({ ...f.request, ticket: current }, job())).toEqual({ state: 'done' })
    expect((await next.provider.stat(`worker-${f.ticket.id}` as never))?.header).toEqual(before)
  })
  it('continues a running assignment in a new scoped host with changed delivery facts, preserving the original input snapshot', async () => {
    const f = await task(dialect)
    const first = await f.host(async (_agent, invoke) => {
      await invoke('orchestrator_report', { state: 'progress', summary: 'Synthetic intermediate checkpoint' })
      const active = (await f.store.transaction(f.scope, tx => tx.get<Ticket>('ticket', f.ticket.id)))!.value
      expect(active.assignments.at(-1)?.report?.state).toBe('progress')
    })
    expect(await first.backend.work(f.request, job())).toEqual({ state: 'done' })
    expect(first.failures).toEqual([])
    await first.close(); await rm(join(f.folder, 'compute'), { recursive: true, force: true })
    const current = (await f.store.transaction(f.scope, tx => tx.get<Ticket>('ticket', f.ticket.id)))!.value
    expect(current.undelivered).toEqual([])
    expect(current.ended).toBeUndefined()
    expect(current.assignments.at(-1)).toMatchObject({
      idleAt: expect.any(String), report: { state: 'waiting', nextStep: { kind: 'continue' }, summary: expect.stringContaining('Synthetic intermediate checkpoint') },
    })
    expect(await f.artifacts.manifest('ou_owner', f.ticket.id)).toBeUndefined()
    const next = await f.host(async (_agent, invoke) => { await invoke('orchestrator_report', { state: 'ready', summary: 'Synthetic resumed final report' }) })
    expect(await next.backend.work({ ...f.request, ticket: current }, job())).toEqual({ state: 'done' })
    expect(next.failures).toEqual([])
    const events = (await (await next.provider.open(`worker-${f.ticket.id}` as never, 'read')).read()).events
    expect(events.filter(event => event.type === 'user/message' && event.data.id === messageId(f.request.requestId))).toHaveLength(1)
    expect((await f.artifacts.manifest('ou_owner', f.ticket.id))?.version).toBe(1)
  })
})

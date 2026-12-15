import { randomUUID } from 'node:crypto'
import { createServer, get as httpGet } from 'node:http'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccessDenied, AsyncTaskRuntime, bytesHash, confirmDrained, DurableArtifacts, DurableResults, LocalBlobStore, PostgresStateStore,
  ProductAccess, ProductSessions, productHttp, SqliteStateStore, StateConflict, StateProduct } from '../../src/state/index.ts'
import type { BlobCatalog, StateStore, SettingsRecord, ArtifactPublish } from '../../src/state/index.ts'
import { KV } from '../../src/kv.ts'
import { specialistFor, mountSpecialist, selectSpecialist } from '../../src/worker-team.ts'
import type { Ticket } from '../../src/core/index.ts'
import { hash } from '../../src/state/hash.ts'
import { SettingsSchema } from '../../src/policy.ts'
import { feishuTrigger } from '../../src/sources/feishu-trigger.ts'
import { renderDocx } from '../../src/document-render.ts'
import { DOCX_MIME } from '../../src/document-format.ts'
import { validateDocx } from '../../src/state/docx.ts'
import { issueOperatorCode, OperatorLogin, requireConsoleOrigin } from '../../src/state/operator-login.ts'
import { productFixture } from './fixtures/product.ts'

const url = process.env.LOOM_STATE_TEST_DATABASE_URL
if (url && !new URL(url).pathname.endsWith('_test')) throw new Error('Product tests require disposable _test database')
const stores: StateStore[] = [], folders: string[] = [], stops: (() => Promise<unknown>)[] = []
afterEach(async () => { await Promise.all(stops.splice(0).map(stop => stop())); await Promise.all(stores.splice(0).map(store => store.close())); await Promise.all(folders.splice(0).map(folder => rm(folder, { recursive: true, force: true }))) })
for (const kind of ['sqlite', 'postgres'] as const) (kind === 'postgres' && !url ? describe.skip : describe)(`external-state product: ${kind}`, () => {
  async function fixture(holdWork = true, { deferJobs = false } = {}) {
    const folder = await mkdtemp(join(tmpdir(), 'loom-product-')); folders.push(folder)
    const scope = { tenantId: `test-${randomUUID()}`, spaceId: 'personal' }, path = join(folder, 'state.sqlite')
    const open = async () => { const store = kind === 'postgres' ? await PostgresStateStore.open({ connectionString: url }) : await SqliteStateStore.open(path); stores.push(store); return store }
    const store = await open(), blobs = await LocalBlobStore.open(join(folder, 'objects')), access = new ProductAccess('installed')
    await store.transaction(scope, async tx => {
      await tx.put('installation', 'installed', { id: 'installed', appId: 'cli_test', botId: 'ou_bot', tenantKey: 'test-tenant', operator: 'ou_owner', name: 'Test', enabled: true, since: '2026-11-10T00:00:00.000Z' }, 0)
      await tx.put<SettingsRecord>('settings', 'current', { revision: 1, actor: 'ou_owner', at: '2026-11-10T00:00:00.000Z', settings: SettingsSchema.parse({ sources: { github: { enabled: false }, feishu: { enabled: true, config: { ownerOnly: true, directMessages: true, chats: [{ chatId: 'oc_test', listen: 'all' }] } } }, policy: { sources: { feishu: { allowed: [{ id: 'ou_owner' }] } } }, eval: { mode: 'auto' } }) }, 0)
    })
    const artifacts = new DurableArtifacts({ store, scope, blobs, authorize: (tx, actor, subject, operation, version) => access.artifact(tx, actor, subject, operation, version) })
    const runtime = new AsyncTaskRuntime({ store, scope, actorId: 'ou_owner', authorize: access.authorize,
      assess: async () => ({ kind: 'ignore', reason: 'fixture' }), work: async () => holdWork ? { state: 'hold', reason: 'Explicit fixture backend' } : { state: 'done' }, stop: async () => ({ state: 'done' }),
      delivery: { authorize: async () => {}, send: async () => { throw new Error('No external messages in this test') } } })
    if (deferJobs) vi.spyOn(runtime.consumer, 'kick').mockImplementation(() => {})
    stops.push(() => runtime.stop())
    const product = new StateProduct({ store, scope, access, runtime, artifacts }), identity = (id: string = randomUUID()) => ({ id, userId: 'ou_owner' })
    const trigger = feishuTrigger({ message_id: 'om_test', chat_id: 'oc_test', chat_type: 'group', sender_id: 'ou_owner', sender_type: 'user', content: 'Summarize fictional record R1', create_time: String(Date.parse('2026-11-11T00:00:00Z')), mentions: [{ id: 'ou_bot' }] }, 'ou_bot', 'cli_test')!
    await runtime.app.receive(identity(), 'installed', 'om_test', trigger)
    const decision = await runtime.app.decide(identity(), trigger.id, { kind: 'accept', title: 'Fictional summary', scope: 'Only R1', reason: 'explicit' })
    const subject = decision.ticketId!, ticket = (await store.transaction(scope, tx => tx.get<import('../../src/core/index.ts').Ticket>('ticket', subject)))!.value
    const lease = (await store.transaction(scope, tx => tx.leases.acquire('session-fixture', 'fixture-backend', 60_000)))!
    const writer = { assignmentId: ticket.assignments.at(-1)!.id, lease, controlRevision: 0 }
    const publish = (overrides: Partial<ArtifactPublish> = {}) => artifacts.publish(identity(), { subject, body: 'Fictional R1 report', expectedVersion: 0, author: 'agent', writer, ...overrides })
    return { folder, scope, store, open, blobs, access, artifacts, runtime, product, identity, subject, writer, trigger, publish }
  }

  it.each([false, true])('finds older task receipts beyond the workspace limit (shared: %s)', async shared => {
    const f = await productFixture(kind, shared)
    const owner = 'ou_owner', viewer = shared ? 'ou_second' : owner
    const artifacts = new DurableArtifacts({ ...f, authorize: (...args) => f.access.artifact(...args) })
    const wire = { async *events() {}, lark: async () => { throw new Error('Receipt lookup must not call Feishu') } }
    const results = new DurableResults({ ...f, artifacts, wire })
    const runtime = new AsyncTaskRuntime({ ...f, actorId: owner, authorize: f.access.authorize,
      assess: async () => ({ kind: 'ignore', reason: 'fixture' }), work: async () => ({ state: 'done' }),
      stop: async () => ({ state: 'done' }), delivery: { authorize: async () => {}, send: async () => { throw new Error('Unexpected send') } },
    })
    vi.spyOn(runtime.consumer, 'kick').mockImplementation(() => {})
    stops.push(async () => { await runtime.stop(); await f.close() })
    const product = new StateProduct({ ...f, runtime, artifacts, results })
    const trigger = feishuTrigger(f.raw('receipt', 'Fictional receipt history'), f.installation.botId, f.installation.appId)!
    if (shared) trigger.meta.loomSpace = f.scope.spaceId
    await runtime.receive({ id: 'receive', userId: owner }, f.installation.id, 'om_receipt', trigger)
    const { ticketId } = await runtime.app.decide({ id: 'decide', userId: owner }, trigger.id,
      { kind: 'accept', title: 'Selected task', scope: 'Fictional', reason: 'fixture' })
    const old = { id: 'z-selected', owner, ticketId, version: 1, mode: 'feishu', status: 'sent', at: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z', destination: '飞书原线程' }
    await f.store.transaction(f.scope, async tx => {
      const put = (receipt: typeof old) => tx.put('kv', KV.results.receipt(receipt.id), receipt, 0, { relation: 'results.receipt' })
      for (let i = 0; i < 100; i++) await put({ ...old, id: `a-other-${i}`, ticketId: 'other', at: '2026-02-01T00:00:00Z', updatedAt: '2026-02-01T00:00:00Z' })
      await put(old)
      await put({ ...old, id: 'another-owner', owner: 'ou_unrelated' })
    })
    const read = (actor: string, id = ticketId!) => product.handle(actor, 'GET', ['tasks', id, 'delivery'], {}, undefined, 'delivery')
    await expect(read(viewer)).resolves.toMatchObject({ receipts: [old] })
    await expect(read('ou_unrelated')).rejects.toBeInstanceOf(AccessDenied)
    await expect(read(viewer, 'other')).rejects.toBeInstanceOf(AccessDenied)
  })
  it('deletes only the authorized delegation, pauses its inferred work and rejects stale and replayed creates', async () => {
    const f = await fixture(), actor = 'ou_owner'
    const draft = { title: 'Fictional status', chatIds: ['oc_test'], keywords: ['R1'], enabled: true, mode: 'auto', requestId: randomUUID(), revision: 1 }
    const created = await f.product.delegation(actor, undefined, draft)
    const trigger = feishuTrigger({ message_id: 'om_delete', chat_id: 'oc_test', chat_type: 'group', sender_id: actor, sender_type: 'user',
      content: 'R1 completed', create_time: String(Date.now() + 1000) }, 'ou_bot', 'cli_test')!
    await f.runtime.app.receive(f.identity(), 'installed', 'om_delete', trigger)
    const task = await f.runtime.app.decide(f.identity(), trigger.id, { kind: 'accept', title: 'Fictional status', scope: 'R1',
      reason: 'fixture', rules: [created.id] })
    expect(task.mandate?.strength).toBe('inferred')
    await f.publish()
    const remove = (who: string, revision: number, id = created.id) =>
      f.product.handle(who, 'DELETE', ['delegations', id], {}, { revision }, randomUUID())
    await expect(remove('ou_other', 2)).rejects.toBeInstanceOf(AccessDenied)
    await expect(remove(actor, 1)).rejects.toBeInstanceOf(StateConflict)
    await expect(remove(actor, 2, 'office-summary')).rejects.toBeInstanceOf(AccessDenied)
    const [first, replay] = await Promise.all([remove(actor, 2), remove(actor, 2)])
    expect(first).toMatchObject({ id: created.id, revision: 3 }); expect(replay).toEqual(first)
    const reopened = new StateProduct({ ...f.product.options, store: await f.open() })
    const snapshot = await reopened.snapshot(actor)
    expect(snapshot.delegations).toEqual([])
    expect(snapshot.tasks).toContainEqual(expect.objectContaining({ id: task.ticketId, control: { mode: 'pausing', revision: 1, pending: 0 } }))
    expect((await reopened.artifact(actor, f.subject)).body).toBe('Fictional R1 report')
    await expect(reopened.delegation(actor, undefined, { ...draft, revision: 3 })).rejects.toThrow('已删除')
  })
  it('routes authorized tickets to stable session plugins and projects real lease status', async () => {
    const f = await fixture(false), product = new StateProduct({ ...f.product.options, workerTeam: true })
    const ticket = (await f.store.transaction(f.scope, tx => tx.get<Ticket>('ticket', f.subject)))!.value
    const roleFor = (title: string, recording = false) => selectSpecialist({ ...ticket, title }, recording)
    expect([roleFor('撰写活动文案'), roleFor('整理会议纪要'), roleFor('汇总资料', true), roleFor('供应商调研'), roleFor('销售数据分析'), roleFor('处理工单')])
      .toEqual(['writing', 'meeting', 'meeting', 'research', 'data', 'general'])
    expect(roleFor('调研会议纪要工具')).toBe('research')
    expect(roleFor('调研会议纪要工具', true)).toBe('meeting')
    expect(roleFor('生成群聊项目周报')).toBe('summary')
    expect(roleFor('把讨论整理成日报')).toBe('summary')
    const original = await product.snapshot('ou_owner')
    expect(original.workerTeam?.map(worker => worker.id)).toEqual(['writing', 'meeting', 'research', 'data', 'summary', 'general'])
    expect(original.tasks[0]).toMatchObject({ specialist: { assigned: false }, executionState: 'queued' })
    const lease = await f.store.transaction(f.scope, async tx => {
      const first = specialistFor(ticket, false)
      await tx.put('kv', KV.workerTeam.binding(ticket.id), first, 0, { relation: ticket.id })
      expect(specialistFor({ ...ticket, title: '整理会议纪要' }, false, first)).toEqual(first)
      return (await tx.leases.acquire('worker-' + ticket.id, 'actual-worker', 30000))!
    })
    expect((await product.snapshot('ou_owner')).tasks[0]).toMatchObject({ specialist: { assigned: true }, executionState: 'running' })
    await f.store.transaction(f.scope, tx => tx.leases.release(lease))
    const reopened = new StateProduct({ ...product.options, store: await f.open() })
    expect((await reopened.snapshot('ou_owner')).tasks[0]).toMatchObject({ specialist: { assigned: true }, executionState: 'queued' })
    await expect(reopened.snapshot('ou_other')).rejects.toBeInstanceOf(AccessDenied)
    expect(await f.store.transaction({ ...f.scope, spaceId: 'other' }, tx => tx.scan('kv', { relation: ticket.id }))).toEqual([])
  })
  it('mounts ASR only on a meeting session with a recording connector', () => {
    const tools = (role: 'meeting' | 'writing' | 'research', recorded: boolean) => {
      const registered: string[] = []
      mountSpecialist({ role, version: 1 }, { section: () => {}, tool: name => { registered.push(name) },
        ...(recorded ? { transcribe: async () => ({}) } : {}) })
      return registered
    }
    expect(tools('meeting', true)).toEqual(['orchestrator_transcribe_recording'])
    expect(tools('meeting', false)).toEqual([])
    expect(tools('writing', true)).toEqual(['loom_review_copy'])
    expect(tools('research', false)).toEqual([])
  })
  it('projects a drained legacy progress turn as actionable and resumes the original ticket only when allowed', async () => {
    const f = await fixture(true, { deferJobs: true }), user = 'ou_owner'
    const product = new StateProduct({ ...f.product.options, workerTeam: true })
    const { subject, writer: { assignmentId } } = f
    const continueTask = (actor = user, id = randomUUID()) => product.handle(actor, 'POST', ['tasks', subject, 'intervention'], {},
      { action: 'continue', assignment: assignmentId, revision: 0 }, id)
    await f.store.transaction(f.scope, async tx => {
      const row = (await tx.get<Ticket>('ticket', subject))!
      const at = new Date(await tx.now()).toISOString(), assignment = row.value.assignments.at(-1)!
      row.value.undelivered = []
      assignment.state = 'running'
      assignment.startedAt = at
      assignment.deliveredAt = at
      assignment.idleAt = at
      assignment.report = { state: 'progress', at, summary: '已核对两组测试的计时起点。' }
      await tx.put('ticket', subject, row.value, row.revision, { active: true, at })
      await tx.put('kv', KV.workerTeam.binding(subject), specialistFor(row.value, false), 0)
    })
    expect((await product.snapshot(user)).tasks[0]).toMatchObject({ executionState: 'queued', intervention: { waiting: false } })
    await expect(continueTask()).rejects.toBeInstanceOf(StateConflict)

    const activeLease = await f.store.transaction(f.scope, async tx => {
      await tx.jobs.cancel('domain.launch', assignmentId)
      await tx.jobs.cancel('domain.input', assignmentId)
      return (await tx.leases.acquire('worker-' + subject, 'fixture-owner', 30_000))!
    })
    expect((await product.snapshot(user)).tasks[0]).toMatchObject({ executionState: 'running', intervention: { waiting: false } })
    await expect(continueTask()).rejects.toBeInstanceOf(StateConflict)
    await f.store.transaction(f.scope, tx => tx.leases.release(activeLease))
    expect((await product.snapshot(user)).tasks[0]).toMatchObject({
      id: subject, executionState: 'waiting', intervention: { waiting: true, nextStep: { kind: 'continue' } }, summary: '已核对两组测试的计时起点。',
    })
    expect(await product.progress(user, subject)).toMatchObject({ phase: 'waiting', label: 'Worker 本轮已结束，待提交最终结果' })
    await expect(continueTask('ou_other')).rejects.toBeInstanceOf(AccessDenied)
    const requestId = randomUUID()
    await expect(continueTask(user, requestId)).resolves.toEqual({ ticketId: subject })
    await expect(continueTask(user, requestId)).resolves.toEqual({ ticketId: subject })
    await f.store.transaction(f.scope, async tx => {
      const ticket = (await tx.get<Ticket>('ticket', subject))!.value
      expect(ticket.assignments).toHaveLength(2)
      expect(ticket.assignments[0]?.report?.summary).toBe('已核对两组测试的计时起点。')
      expect(ticket.inputs.filter(input => input.kind === 'material')).toHaveLength(0)
      expect(await tx.jobs.get('domain.launch', ticket.assignments[1]!.id)).toBeDefined()
    })
  })
  it('stores immutable scoped bytes, rejects symlinks and corruption, and refuses arbitrary object paths', async () => {
    const f = await fixture(), ref = await f.blobs.put(f.scope, Buffer.from('bytes'))
    expect(await f.blobs.put(f.scope, Buffer.from('bytes'))).toEqual(ref)
    await expect(f.blobs.read({ ...f.scope, spaceId: 'other' }, ref)).rejects.toThrow()
    await expect(f.blobs.head(f.scope, '../secret')).rejects.toThrow('digest')
    const target = join(f.folder, 'objects', hash(f.scope), ref.sha256)
    await writeFile(target, 'wrong'); await expect(f.blobs.read(f.scope, ref)).rejects.toThrow('integrity')
    await expect(f.blobs.put(f.scope, Buffer.from('bytes'))).rejects.toThrow('integrity')
    const unrelated = join(f.folder, 'unrelated-file'); await writeFile(unrelated, 'unchanged')
    await rm(target); await symlink(unrelated, target)
    await expect(f.blobs.read(f.scope, ref)).rejects.toThrow()
    expect(await readFile(unrelated, 'utf8')).toBe('unchanged')
  })
  it('authorizes recovery inspection and exposes the concrete held-job reason without accepting client death claims', async () => {
    const f = await fixture(); let inspected = 0
    f.product.options.recover = async id => { expect(id).toBe(f.subject); inspected++ }
    await expect(f.product.handle('intruder', 'POST', ['tasks', f.subject, 'recovery'], {}, {}, randomUUID())).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.product.handle('ou_owner', 'POST', ['tasks', f.subject, 'recovery'], {}, { force: true }, randomUUID())).rejects.toThrow()
    expect(inspected).toBe(0)
    await f.store.transaction(f.scope, async tx => {
      await tx.put('grant', `native-recovery-status/${f.subject}`, { state: 'unverifiable', epoch: 1, at: await tx.now() }, 0)
      const claim = await tx.jobs.claim('held-fixture', 10000, ['domain.launch'])
      if (claim) await tx.jobs.hold(claim, 'Native stop proof missing')
    })
    const progress = await f.product.handle('ou_owner', 'POST', ['tasks', f.subject, 'recovery'], {}, {}, randomUUID())
    expect(inspected).toBe(1); expect(progress).toMatchObject({ phase: 'blocked', unavailable: expect.stringContaining('无法核验') })
    expect((await f.product.snapshot('ou_owner')).tasks[0]).toMatchObject({ status: 'blocked', intervention: { recoveryRequired: true } })
  })
  it('adds materials directly to a waiting ticket and supports closing it without assistant delivery after takeover', async () => {
    const f = await fixture(false), user = 'ou_owner'
    await f.runtime.app.assignmentStarted(f.identity(),f.subject,f.writer.assignmentId,f.writer.lease)
    const nextStep = { kind: 'material', prompt: '请提供产品说明的正文，或粘贴可打开的来源链接。' } as const
    await f.runtime.app.report(f.identity(),f.subject,f.writer.assignmentId,f.writer.lease,0,{state:'waiting',summary:'需要资料。',nextStep})
    const path = ['tasks',f.subject,'intervention']
    const snapshot = await f.product.snapshot(user), starting = snapshot.tasks.find(task=>task.id===f.subject)!
    expect(starting.intervention).toMatchObject({ waiting: true, nextStep })
    const noMaterial = { action:'continue',assignment:f.writer.assignmentId,revision:0 }
    await expect(f.product.handle(user,'POST',path,{},noMaterial,randomUUID())).rejects.toThrow('请先补充当前任务需要的信息')
    const action = { ...noMaterial,url:'https://example.org/source',instruction:'仅用此来源' }
    await expect(f.product.handle('ou_other','POST',path,{},action,randomUUID())).rejects.toBeInstanceOf(AccessDenied)
    await f.product.handle(user,'POST',path,{},action,randomUUID())
    const active = (await f.product.snapshot(user)).tasks.find(task=>task.id===f.subject)!
    expect(active.intervention).toMatchObject({waiting:false,materialCount:1,assignment:expect.not.stringMatching(f.writer.assignmentId)})
    expect(active.intervention?.nextStep).toBeUndefined()
    await expect(f.product.handle('ou_other','GET',path,{},undefined,'read')).rejects.toBeInstanceOf(AccessDenied)
    expect(await f.product.handle(user,'GET',path,{},undefined,'read')).toMatchObject([{ url:action.url,instruction:action.instruction }])
    await f.runtime.app.changeControl(f.identity(),f.subject,0,'takeover')
    await f.store.transaction(f.scope,tx=>confirmDrained(tx,f.subject,1))
    await f.product.handle(user,'POST',path,{},{
      action:'save',assignment:active.intervention!.assignment,revision:1,text:'保存后仍由人处理。',
    },randomUUID())
    await f.product.handle(user,'PUT',['artifacts',f.subject],{},{ version:0,body:'人工整理的报告' },randomUUID())
    await f.product.handle(user,'POST',path,{},{ action:'complete',assignment:active.intervention!.assignment,revision:1 },randomUUID())
    expect((await f.product.snapshot(user)).tasks.find(task=>task.id===f.subject)).toMatchObject({completed:true,intervention:{manualCompletion:true,materialCount:2}})
    expect((await f.product.artifact(user,f.subject)).body).toBe('人工整理的报告')
    expect(await f.store.transaction(f.scope,tx=>tx.scan('outbox',{relation:f.subject}))).toEqual([])
  })
  it('publishes a real Word file and retained body, reauthorizes historical downloads and survives adapter replacement', async () => {
    const f = await fixture(), bytes = await renderDocx('Fictional', '# R1\n\nOnly a test'), sha256 = bytesHash(bytes)
    validateDocx(bytes)
    const manifest = await f.publish({ document: { bytes, metadata: { format: 'docx', filename: 'report.docx', mediaType: DOCX_MIME, sha256, byteLength: bytes.length } } })
    expect(manifest.version).toBe(1)
    expect((await f.artifacts.read('ou_owner', f.subject, 1, true)).bytes).toEqual(bytes)
    await f.runtime.stop(); await f.store.close()
    const next = await f.open(), artifacts = new DurableArtifacts({ store: next, scope: f.scope, blobs: f.blobs, authorize: (tx, actor, subject, op, version) => f.access.artifact(tx, actor, subject, op, version) })
    expect((await artifacts.read('ou_owner', f.subject, 1)).bytes.toString()).toBe('Fictional R1 report')
    await next.transaction(f.scope, async tx => {
      const row = (await tx.get<SettingsRecord>('settings', 'current'))!
      row.value.settings.policy.sources.feishu!.allowed = []
      await tx.put('settings', row.id, row.value, row.revision)
    })
    await expect(artifacts.read('ou_owner', f.subject, 1)).rejects.toBeInstanceOf(AccessDenied)
  })
  it('preserves human v2, rejects late worker publications and resolves concurrent edit requests with CAS', async () => {
    const f = await fixture(); await f.publish()
    await f.runtime.app.changeControl(f.identity(), f.subject, 0, 'takeover')
    await f.store.transaction(f.scope, tx => confirmDrained(tx, f.subject, 1))
    const results = await Promise.allSettled([f.publish({ author: 'human', expectedVersion: 1, body: 'Human v2' }), f.publish({ author: 'human', expectedVersion: 1, body: 'Other edit' })])
    expect(results.filter(value => value.status === 'fulfilled')).toHaveLength(1)
    expect((await f.artifacts.manifest('ou_owner', f.subject))?.version).toBe(2)
    expect((await f.artifacts.read('ou_owner', f.subject, 1)).bytes.toString()).toBe('Fictional R1 report')
    await expect(f.publish({ expectedVersion: 1 })).rejects.toBeInstanceOf(StateConflict)
  })
  it('requires the persisted native Session binding, rather than accepting another task’s valid lease', async () => {
    const f = await fixture(), artifacts = new DurableArtifacts({ ...f, requireWorkerBindings: true, authorize: (...args) => f.access.artifact(...args) })
    const input: ArtifactPublish = { subject: f.subject, expectedVersion: 0, body: 'Bound native publication', author: 'agent', writer: f.writer }
    await expect(artifacts.publish(f.identity(), input)).rejects.toThrow('Session binding')
    await f.store.transaction(f.scope, tx => tx.put('grant', `worker-binding/${f.subject}/${f.writer.assignmentId}`, { ...f.writer.lease, userId: 'ou_owner' }, 0))
    expect((await artifacts.publish(f.identity(), input)).version).toBe(1)
  })
  it('never publishes a missing object; failed metadata commits leave recoverable catalogued orphans', async () => {
    const f = await fixture(); let deny = false
    const artifacts = new DurableArtifacts({ ...f, authorize: async (tx, actor, subject, op, version) => {
      await f.access.artifact(tx, actor, subject, op, version)
      if (version) { deny = true; throw new AccessDenied('Source revoked during generation') }
    } })
    await expect(artifacts.publish(f.identity(), { subject: f.subject, expectedVersion: 0, body: 'Orphan test', author: 'agent', writer: f.writer })).rejects.toThrow('revoked')
    expect(deny).toBe(true); expect(await f.artifacts.manifest('ou_owner', f.subject)).toBeUndefined()
    await f.store.transaction(f.scope, async tx => {
      for (const row of await tx.scan<BlobCatalog>('blob')) await tx.put('blob', row.id, { ...row.value, updatedAt: await tx.now() - 120_000 }, row.revision, { active: true })
    })
    expect((await f.artifacts.collect('ou_owner', 60_000)).deleted).toHaveLength(1)
    expect(await f.blobs.list(f.scope)).toEqual([])
  })
  it('shows the explicit backend hold and queries do not create work or expose another identity', async () => {
    const f = await fixture(); await f.runtime.consumer.idle()
    const before = await f.store.transaction(f.scope, tx => tx.jobs.list())
    const snapshot = await f.product.snapshot('ou_owner')
    expect(snapshot.tasks[0]).toMatchObject({ id: f.subject, executionState: 'waiting', status: 'blocked', description: 'Only R1' })
    expect((await f.product.progress('ou_owner', f.subject)).phase).toBe('blocked')
    await expect(f.product.snapshot('ou_other')).rejects.toBeInstanceOf(AccessDenied)
    expect(await f.store.transaction(f.scope, tx => tx.jobs.list())).toEqual(before)
    expect(JSON.stringify(snapshot)).not.toContain('state.sqlite')
  })
  it('projects catalog rows, searches beyond the first page and rechecks task and report authorization', async () => {
    const f = await fixture(false, { deferJobs: true }), actor = 'ou_owner'
    await f.publish()
    await f.store.transaction(f.scope, async tx => {
      const original = (await tx.get<Ticket>('ticket', f.subject))!.value
      const fence = (await tx.get('control', f.subject))!.value
      const createdAt = '2099-01-01T00:00:00.000Z'
      for (let index = 0; index < 100; index++) {
        const id = 'newer-' + index
        await tx.put('ticket', id, { ...original, id, title: 'More recent task', createdAt, mandate: { ...original.mandate, scope: 'Other material' } }, 0, { at: createdAt })
        await tx.put('control', id, fence, 0)
      }
      const id = 'zz-another-owner'
      await tx.put('ticket', id, { ...original, id, title: 'Fictional summary restricted', createdAt,
        mandate: { ...original.mandate, actor: { ...original.mandate.actor, id: 'ou_other' } } }, 0, { at: createdAt })
    })
    const page = await f.product.handle(actor, 'GET', ['catalog'], {}, undefined, 'read') as Awaited<ReturnType<StateProduct['catalog']>>
    expect(page.next).toBeTruthy()
    expect(page).not.toHaveProperty('events')
    expect(page).not.toHaveProperty('connection')
    expect(page.tasks).toHaveLength(99)
    expect(page.tasks[0]).not.toHaveProperty('createdAt')
    expect(page.tasks[0]?.control).not.toHaveProperty('revision')
    const readHits = (q: string, after?: string) => f.product.handle(actor, 'GET', ['catalog', 'search'], { q, ...(after && { after }) }, undefined, 'read') as
      Promise<Awaited<ReturnType<StateProduct['catalogSearch']>>>
    const first = await readHits('fictional summary')
    expect(first.hits).toEqual([])
    expect((await readHits('fictional summary', first.next)).hits).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: f.subject, kind: 'task' }), expect.objectContaining({ id: f.subject, kind: 'doc' }),
    ]))
    const old = await f.product.catalog(actor, page.next)
    expect(old.artifacts[0]).toMatchObject({ subject: f.subject, version: 1 })
    expect(old.artifacts[0]).not.toHaveProperty('body')
    expect(old.artifacts[0]).not.toHaveProperty('sources')
    const detail = await f.product.taskDetail(actor, f.subject)
    expect(detail.task.control.revision).toBe(0)
    expect((await f.product.artifact(actor, f.subject)).body).toBe('Fictional R1 report')
    expect(await f.product.catalogSources(actor)).toEqual([{
      event: expect.objectContaining({ id: f.trigger.id, text: 'Summarize fictional record R1' }), hash: hash(f.trigger),
    }])
    await expect(f.product.taskDetail(actor, 'zz-another-owner')).rejects.toBeInstanceOf(AccessDenied)

    await f.store.transaction(f.scope, async tx => {
      const row = (await tx.get<SettingsRecord>('settings', 'current'))!
      row.value.settings.sources.feishu!.enabled = false
      await tx.put('settings', row.id, row.value, row.revision)
    })
    expect((await f.product.catalog(actor, page.next)).artifacts).toEqual([])
    expect(await f.product.catalogSources(actor)).toEqual([])
    expect((await readHits('fictional summary', first.next)).hits).toEqual([])
    await expect(f.product.taskDetail(actor, f.subject)).rejects.toBeInstanceOf(AccessDenied)
  })
  it('rejects invalid installed source configuration instead of silently disabling the Feishu connection', async () => {
    const f = await fixture()
    await f.store.transaction(f.scope, async tx => { const row = (await tx.get<SettingsRecord>('settings', 'current'))!; row.value.settings.sources.feishu!.config.unrecognizedIdentityField = 'fixture'; await tx.put('settings', row.id, row.value, row.revision) })
    await expect(f.product.snapshot('ou_owner')).rejects.toThrow()
  })
  it('requires one-use browser-bound login and current owner/tenant authority; tokens survive server recreation', async () => {
    const f = await fixture()
    const provider = { authorizeUrl: (state: string) => `https://login.example/?state=${state}`, exchange: async () => ({ openId: 'ou_owner', tenantKey: 'test-tenant', expiresIn: 3600 }) }
    const sessions = new ProductSessions(f.store, f.scope, f.access, provider), login = await sessions.begin(), state = new URL(login.location).searchParams.get('state')!
    await expect(sessions.callback(state, 'wrong-browser', 'code')).rejects.toBeInstanceOf(AccessDenied)
    const granted = await sessions.callback(state, login.browser, 'code')
    await expect(sessions.callback(state, login.browser, 'code')).rejects.toBeInstanceOf(AccessDenied)
    const next = new ProductSessions(f.store, f.scope, f.access, provider)
    expect((await next.authenticate(granted.token)).actor).toBe('ou_owner')
    await expect(next.authenticate(granted.token, 'wrong-csrf')).rejects.toBeInstanceOf(AccessDenied)
    await next.revoke(granted.token); await expect(sessions.authenticate(granted.token)).rejects.toBeInstanceOf(AccessDenied)
    const wrong = new ProductSessions(f.store, f.scope, f.access, { ...provider, exchange: async () => ({ openId: 'ou_owner', tenantKey: 'other-company', expiresIn: 3600 }) })
    const pending = await wrong.begin(); await expect(wrong.callback(new URL(pending.location).searchParams.get('state')!, pending.browser, 'code')).rejects.toBeInstanceOf(AccessDenied)
  })
  it('keeps multiple login tabs bound to a current server-issued browser nonce without adopting forged or expired values', async () => {
    const f = await fixture(), provider = { authorizeUrl: (state: string) => `https://login.example/?state=${state}`, exchange: async () => ({ openId: 'ou_owner', tenantKey: 'test-tenant', expiresIn: 3600 }) }
    const sessions = new ProductSessions(f.store, f.scope, f.access, provider), first = await sessions.begin()
    const second = await sessions.begin(first.browser)
    expect(second.browser).toBe(first.browser); expect(second.location).not.toBe(first.location)
    const state = new URL(first.location).searchParams.get('state')!
    await expect(sessions.callback(state, second.browser, 'fixture')).resolves.toHaveProperty('token')
    const forged = 'X'.repeat(43); expect((await sessions.begin(forged)).browser).not.toBe(forged)
    await f.store.transaction(f.scope, async tx => {
      const pending = await tx.scan<any>('auth-session', { relation: 'pending-login', limit: 500 })
      for (const row of pending) await tx.put('auth-session', row.id, { ...row.value, until: 0 }, row.revision, { relation: 'pending-login' })
    })
    expect((await sessions.begin(first.browser)).browser).not.toBe(first.browser)
  })
  it('serves the authenticated product API, rejects forged actors/CSRF and returns a persisted control change', async () => {
    const f = await fixture(), sessions = new ProductSessions(f.store, f.scope, f.access, { authorizeUrl: state => `https://login.example/?state=${state}`, exchange: async () => ({ openId: 'ou_owner', tenantKey: 'test-tenant', expiresIn: 3600 }) })
    let handler!: ReturnType<typeof productHttp>
    const server = createServer((req, res) => { void handler(req, res) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    stops.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    handler = productHttp({ product: f.product, sessions, origin, assets: f.folder, development: true })
    expect((await fetch(`${origin}/orchestrator/api/loom`, { headers: { 'x-user-id': 'ou_owner' } })).status).toBe(401)
    const login = await fetch(`${origin}/auth/login`, { redirect: 'manual' }), state = new URL(login.headers.get('location')!).searchParams.get('state')!
    const browserCookie = login.headers.getSetCookie()[0]!.split(';')[0]!
    const callback = await fetch(`${origin}/auth/callback?state=${state}&code=fixture`, { redirect: 'manual', headers: { cookie: browserCookie } })
    const sessionCookie = callback.headers.getSetCookie()[0]!.split(';')[0]!
    const session = await (await fetch(`${origin}/auth/session`, { headers: { cookie: sessionCookie } })).json() as { csrf: string }
    const command = { method: 'POST', headers: { cookie: sessionCookie, origin, 'content-type': 'application/json', 'idempotency-key': 'pause-request' }, body: JSON.stringify({ revision: 0, action: 'pause' }) }
    const endpoint = `${origin}/orchestrator/api/loom/tasks/${f.subject}/control`
    expect((await fetch(endpoint, command)).status).toBe(403)
    const response = await fetch(endpoint, { ...command, headers: { ...command.headers, 'x-loom-csrf': session.csrf } })
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ mode: 'pausing', revision: 1 })
    expect((await fetch(endpoint, { ...command, headers: { ...command.headers, 'x-loom-csrf': session.csrf } })).status).toBe(200)
  })
  it('uses explicit loopback-only operator login, one-use codes and browser-bound POST without weakening API authorization', async () => {
    const f = await fixture()
    for (const origin of ['http://192.168.0.158:3085', 'http://localhost:3085', 'https://example.com']) expect(() => requireConsoleOrigin(origin)).toThrow()
    let handler!: ReturnType<typeof productHttp>
    const server = createServer((req, res) => { void handler(req, res) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    stops.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`, provider = new OperatorLogin(f.store, f.scope, f.access, origin)
    const sessions = new ProductSessions(f.store, f.scope, f.access, provider)
    handler = productHttp({ product: f.product, sessions, origin, assets: f.folder, operatorLogin: true })
    const forged = await new Promise<number | undefined>((resolve, reject) => { httpGet(`${origin}/auth/login`, { headers: { host: 'attacker.example' } }, response => { response.resume(); response.once('end', () => resolve(response.statusCode)) }).once('error', reject) })
    expect(forged).toBe(403)
    expect((await fetch(`${origin}/orchestrator/api/loom`)).status).toBe(401)
    const code = await issueOperatorCode(f.store, f.scope, f.access), login = await fetch(`${origin}/auth/login`, { redirect: 'manual' })
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!, browser = login.headers.getSetCookie()[0]!.split(';')[0]!
    const form = { method: 'POST', redirect: 'manual' as const, headers: { origin, cookie: browser, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ state, code }).toString() }
    const loginPage = await fetch(`${origin}/auth/operator?state=${state}`)
    expect(loginPage.status).toBe(200); expect(loginPage.headers.get('referrer-policy')).toBe('same-origin')
    const foreignOrigin = await fetch(`${origin}/auth/operator`, { ...form, headers: { ...form.headers, origin: 'https://evil.example' } })
    expect(foreignOrigin.status).toBe(403); expect(await foreignOrigin.text()).toContain('login_origin')
    const nullOrigin = await fetch(`${origin}/auth/operator`, { ...form, headers: { ...form.headers, origin: 'null' } })
    expect(nullOrigin.status).toBe(403); expect(await nullOrigin.text()).toContain('login_origin')
    const missingBrowser = await fetch(`${origin}/auth/operator`, { ...form, headers: { ...form.headers, cookie: '' } })
    expect(missingBrowser.status).toBe(403); expect(await missingBrowser.text()).toContain('login_browser_missing')
    const logged = await fetch(`${origin}/auth/operator`, form)
    expect(logged.status).toBe(303)
    const cookie = logged.headers.getSetCookie()[0]!.split(';')[0]!
    expect(await (await fetch(`${origin}/auth/session`, { headers: { cookie } })).json()).toMatchObject({ actor: 'ou_owner' })
    const reused = await fetch(`${origin}/auth/operator`, form)
    expect(reused.status).toBe(403); expect(await reused.text()).toContain('重新打开登录页')
    await expect(provider.exchange(code)).rejects.toBeInstanceOf(AccessDenied)
    expect((await fetch(`${origin}/orchestrator/api/loom/tasks/${f.subject}/control`, { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: '{}' })).status).toBe(403)
    const expired = await issueOperatorCode(f.store, f.scope, f.access)
    await f.store.transaction(f.scope, async tx => { const row = (await tx.get<any>('auth-session', `operator-code/${hash(expired)}`))!; await tx.put('auth-session', row.id, { ...row.value, until: 0 }, row.revision) })
    await expect(provider.exchange(expired)).rejects.toBeInstanceOf(AccessDenied)
    const revoked = await issueOperatorCode(f.store, f.scope, f.access)
    await f.store.transaction(f.scope, async tx => { const row = (await tx.get<any>('installation', 'installed'))!; await tx.put('installation', row.id, { ...row.value, enabled: false }, row.revision) })
    await expect(provider.exchange(revoked)).rejects.toBeInstanceOf(AccessDenied)
    await expect(sessions.authenticate(cookie.split('=')[1])).rejects.toBeInstanceOf(AccessDenied)
  })
  it('opens an explicitly selected local console without login or cookies, retaining host, CSRF and resource authorization', async () => {
    const f = await fixture(), bytes = 'Only fictional R1 report'; await f.publish({ body: bytes })
    await writeFile(join(f.folder, 'index.html'), '<html><head></head><body>Local console</body></html>')
    const provider = { authorizeUrl: () => { throw Error('Login is not used') }, exchange: async () => { throw Error('Login is not used') } }
    const sessions = new ProductSessions(f.store, f.scope, f.access, provider)
    let handler!: ReturnType<typeof productHttp>
    const server = createServer((req, res) => { void handler(req, res) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); stops.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    handler = productHttp({ product: f.product, sessions, origin, assets: f.folder, localOperator: true })
    expect(() => productHttp({ product: f.product, sessions, origin: 'https://public.example', assets: f.folder, localOperator: true })).toThrow()
    const page = await fetch(origin + '/orchestrator/loom/')
    expect(page.status).toBe(200); expect(page.headers.has('set-cookie')).toBe(false)
    expect(await page.text()).toContain('Local console')
    expect((await fetch(origin + '/orchestrator/api/loom', { headers: { cookie: 'loom_session=invalid', 'x-user-id': 'ou_intruder' } })).status).toBe(200)
    const entry = await fetch(origin + '/auth/login', { redirect: 'manual' }); expect(entry.status).toBe(302); expect(entry.headers.get('location')).toBe('/orchestrator/loom/')
    expect((await fetch(origin + '/auth/operator', { method: 'POST', body: 'code=obsolete' })).status).toBe(404)
    const session = await (await fetch(origin + '/auth/session')).json() as { actor: string; csrf: string; until: null }
    expect(session.actor).toBe('ou_owner'); expect(session.until).toBeNull()
    const restored = new ProductSessions(f.store, f.scope, f.access, provider)
    expect((await restored.localOperator()).csrf).toBe(session.csrf)
    const write = { method: 'PUT', headers: { origin, 'content-type': 'application/json', 'idempotency-key': 'local-pause-request' }, body: JSON.stringify({ revision: 1, paused: true }) }
    expect((await fetch(origin + '/orchestrator/api/loom/pause', write)).status).toBe(403)
    expect((await fetch(origin + '/orchestrator/api/loom/pause', { ...write, headers: { ...write.headers, 'x-loom-csrf': 'X'.repeat(43) } })).status).toBe(403)
    expect((await fetch(origin + '/orchestrator/api/loom/pause', { ...write, headers: { ...write.headers, origin: 'https://evil.example', 'x-loom-csrf': session.csrf } })).status).toBe(403)
    expect((await fetch(origin + '/orchestrator/api/loom', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' } })).status).toBe(403)
    const forgedHost = await new Promise<number | undefined>((resolve, reject) => httpGet(origin + '/auth/session', { headers: { host: 'attacker.example' } }, response => { response.resume(); response.once('end', () => resolve(response.statusCode)) }).once('error', reject))
    expect(forgedHost).toBe(403)
    expect((await fetch(origin + '/orchestrator/api/loom/artifacts/' + f.subject + '/download')).status).toBe(200)
    expect((await fetch(origin + '/orchestrator/api/loom/artifacts/foreign-task/download')).status).toBe(403)
    expect((await fetch(origin + '/orchestrator/api/loom/pause', { ...write, headers: { ...write.headers, 'x-loom-csrf': session.csrf } })).status).toBe(200)
    await f.store.transaction(f.scope, async tx => { const row = (await tx.get<any>('installation', 'installed'))!; await tx.put('installation', row.id, { ...row.value, enabled: false }, row.revision) })
    expect((await fetch(origin + '/auth/session')).status).toBe(403)
  })
})

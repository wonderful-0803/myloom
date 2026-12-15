import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { CompanyServer, CompanyGroups, CodexWorkerDirectory, AppGroupAdmins, GroupEventBroker, CompanyCapacity, productHttp, groupCompanyConfig, AccessDenied } from '../../src/state/index.ts'
import type { FeishuWire, SettingsRecord, CompanyGroupRecord, CompanyBackend } from '../../src/state/index.ts'
import { codexWorkerDevicePath, codexWorkerSetupPath, personalAgentPath } from '../../src/app/codex-worker-types.ts'
import { NativeOfficeBackend } from '../../src/state/native.ts'
import { proposedDeadline } from '../../src/state/deadlines.ts'
import { FeishuBotOutsideChat } from '../../src/state/feishu-cli.ts'
import { GroupSummaries, nextSummaryRun, summaryPeriod } from '../../src/state/group-summaries.ts'
import { feishuTrigger } from '../../src/sources/feishu-trigger.ts'
import { nativeFixture } from './fixtures/native.ts'
import { productFixture, testURL } from './fixtures/product.ts'
const closes: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close() })
async function until(check: () => boolean | Promise<boolean>) { const end = performance.now() + 8000; while (performance.now() < end) { if (await check()) return; await delay(10) } throw Error('Multi-group checkpoint timeout') }
for (const dialect of ['sqlite', 'postgres'] as const) (dialect === 'postgres' && !testURL ? describe.skip : describe)(`independent group host: ${dialect}`, () => {
  async function fixture(failFirstBoot = false, pilot = false, workers = false) {
    const f = await productFixture(dialect, true); closes.push(f.close)
    const workerDirectory = workers ? new CodexWorkerDirectory(f.store, f.scope) : undefined
    const lifetime = new AbortController(), queue: unknown[] = []; let wake: (() => void) | undefined, watches = 0
    const files: { target: { messageId?: string }; body: string }[] = []
    const questions: { target: string; id: string; text: string }[] = []
    let loginActor = 'ou_owner', administrator: string | undefined = 'ou_third'
    let roleReads = 0, botOutsideChat: string | undefined
    let documentShared = true, hiddenDocumentRead = false
    const wire: FeishuWire = { verify: async () => {}, async *events(signal, ready) {
      watches++; ready?.(); const abort = () => wake?.(); signal.addEventListener('abort', abort, { once: true })
      try { while (!signal.aborted) { if (queue.length) yield queue.shift(); else await new Promise<void>(done => { wake = done; if (signal.aborted) done() }) } }
      finally { signal.removeEventListener('abort', abort) }
    }, lark: async <T>(args: string[]): Promise<T> => {
      if (args.includes('/open-apis/im/v1/messages/mget') && args.some(arg => arg.includes('om_shixu-file')))
        return {items:[{message_id:'om_shixu-file',chat_id:'oc_test',create_time:'1',msg_type:'file',
          sender:{id:'ou_owner',sender_type:'user'},body:{content:JSON.stringify({file_key:'file_summary',file_name:'Atlas 进展.md'})}}]} as T
      if (args.includes('/open-apis/drive/v1/permissions/FixtureDoc/members')) return { items:documentShared ? [{member_type:'openchat',member_id:'oc_test',perm:'view'}] : [] } as T
      if (args.includes('/open-apis/drive/v1/permissions/HiddenDoc/members')) return { items:[{member_type:'openchat',member_id:'oc_second',perm:'view'}] } as T
      if (args.includes('/open-apis/docx/v1/documents/FixtureDoc/raw_content')) return { content:'Atlas 飞书文档记录了交付验收通过' } as T
      if (args.includes('/open-apis/docx/v1/documents/HiddenDoc/raw_content')) { hiddenDocumentRead = true; throw Error('This document is outside the selected group') }
      if (args.includes('/open-apis/application/v6/applications/cli_test/collaborators')) {
        roleReads++
        expect(JSON.parse(args[args.indexOf('--params') + 1]!)).toEqual({user_id_type: 'open_id'})
        if (administrator === undefined) throw Error('permission unavailable')
        return {collaborators: [{type:'developer', user_id:'ou_developer'}, {type:'operator', user_id:'ou_ops'}, {type:'administrator', user_id:administrator}]} as T
      }
      if (args.includes('/open-apis/im/v1/messages')) return { items: [], has_more: false } as T
      if (args.includes('/open-apis/im/v1/chats')) return { items: [{ chat_id: 'oc_test', name: 'A' }, { chat_id: 'oc_second', name: 'B' }, ...(pilot ? [{chat_id:'oc_other',name:'Other group'},{chat_id:'oc_partial',name:'Unavailable group'}] : [])], has_more: false } as T
      if (args.some(arg => arg.startsWith('/open-apis/im/v1/chats/'))) return { name: 'Verified B' } as T
      if (args.includes('+chat-members-list') && args.includes('oc_other')) return {users:[{member_id:'ou_other'}],has_more:false} as T
      if (args.includes('+chat-members-list') && args.includes('oc_partial')) return {users:[{member_id:'ou_third'}],has_more:true} as T
      if (args.includes('+chat-members-list') && botOutsideChat && args.includes(botOutsideChat)) throw new FeishuBotOutsideChat()
      if (args.includes('+chat-members-list')) return { users: [{ member_id: 'ou_owner', name: 'Owner' }, { member_id: 'ou_third', name: 'Third' }], has_more: false } as T
      if (args.includes('+messages-reply') && args.includes('收到。你希望哪天几点开始处理？')) {
        const id = 'om_question_' + randomUUID()
        questions.push({ id, target: args[args.indexOf('--message-id') + 1]!, text: args[args.indexOf('--markdown') + 1]! })
        return { message_id: id } as T
      }
      return { message_id: 'om_text_' + randomUUID() } as T
    }, download: async (message, key, folder) => {
      if (message!=='om_shixu-file' || key!=='file_summary') throw new Error('Unknown fixture resource')
      await writeFile(join(folder,'test.md'),'Atlas 附件确认封板版本已发布')
      return 'test.md'
    }, file: async (target, _filename, bytes) => { files.push({ target, body: Buffer.from(bytes).toString() }); return 'om_file_' + randomUUID() } }
    const broker = new GroupEventBroker(wire, { store: f.store, scope: f.scope, access: f.access, appId: 'cli_test', botId: 'ou_bot' }), capacity = new CompanyCapacity(2, 1)
    const assets = join(f.folder, 'assets'); await mkdir(assets); await writeFile(join(assets, 'index.html'), '<html><head></head><body>groups</body></html>')
    const hosts: ReturnType<typeof nativeFixture>[] = [], servers: CompanyServer[] = []
    const make = async (spaceId: string, chatId: string) => {
      // Separate contexts even when task/session IDs happen to be equal.
      const host = nativeFixture(async (agent, invoke) => {
        const envelope = JSON.parse(agent.session.snapshotEvents().find((e: any) => e.type === 'user/message').data.content[0].text)
        const { ticket } = await invoke('orchestrator_read', { resource: `ticket/${envelope.ticket_id}` })
        const { trigger } = await invoke('orchestrator_read', { resource: `trigger/${ticket.origin.triggerId}` })
        await invoke('orchestrator_report', { state: 'ready', summary: String(trigger.text) })
      }); hosts.push(host)
      const server = await CompanyServer.open({ store: f.store, scope: { ...f.scope, spaceId }, installationId: 'installed', blobRoot: join(f.folder, 'objects'), scratch: join(f.folder, 'compute', spaceId), assets,
        origin: workers ? 'https://loom.example' : 'http://127.0.0.1:3085', port: 0, cli: 'never-called', wire: broker.subscribe(chatId), embedded: true, development: true,
        workerDirectory, ...(workers && chatId === 'oc_test' && { teamProjects: { spaceId, since: f.installation.since } }),
        login: { authorizeUrl: state => `https://login.example/?state=${state}`, exchange: async () => ({ openId: loginActor, tenantKey: 'test-tenant', expiresIn: 3600 }) },
        backend: async services => { const native = new NativeOfficeBackend({ ...services, context: host.context }); return capacity.wrap({ assess: async () => ({ kind: 'accept', title: 'Fictional summary', scope: 'Only supplied records', reason: 'test' }), work: (...args) => native.work(...args), stop: (...args) => native.stop(...args), close: () => native.close() }) } })
      servers.push(server); await server.start(); return server
    }
    const primary = await make(f.scope.spaceId, 'oc_test')
    const groups = await CompanyGroups.open({ store: f.store, primary, wire, admission: pilot ? new AppGroupAdmins(wire, 'cli_test', 'ou_owner') : undefined, factory: (record: CompanyGroupRecord) => {
      if (failFirstBoot) { failFirstBoot = false; throw Error('Synthetic native boot interruption') }
      return make(record.spaceId, record.chatId)
    } })
    const running = broker.run(lifetime.signal)
    closes.push(async () => { lifetime.abort(); await groups.close(); await running })
    const publish = (raw: unknown) => { queue.push(raw); wake?.() }
    const create = (patch = {}) => groups.create('ou_owner', { chatId: 'oc_second', masters: ['ou_owner', 'ou_third'], mode: 'auto', requestId: randomUUID(), ...patch })
    await until(() => primary.sourceHealth === 'ready')
    return { ...f, workerDirectory, setAdmin: (value?: string) => { administrator = value }, roleReads: () => roleReads, groups, broker, primary, servers, wire, files, hosts, create, publish, questions, make, watches: () => watches, actor: (value: string) => { loginActor = value }, assets,
      unshare: () => { documentShared = false }, hiddenDocumentRead: () => hiddenDocumentRead,
      setBotOutsideChat: (chat?: string) => { botOutsideChat = chat } }
  }
  it('resolves historical senders for authorized group readers without exposing the roster or granting task authority', async () => {
    const f = await fixture()
    f.publish(f.raw('sender-display', 'ordinary group discussion', { sender_id: 'ou_third', mentions: [] }))
    await until(async () => {
      const snapshot = await f.primary.product.snapshot('ou_second')
      return snapshot.events.some(event => event.actor === 'ou_third' && event.actorName === 'Third')
    })
    const snapshot = await f.primary.product.snapshot('ou_second')
    expect(snapshot.events[0]).toMatchObject({ chat: 'oc_test', actor: 'ou_third', actorName: 'Third', taskIds: [] })
    expect(snapshot.events[0]!.explicitRequest).not.toBe(true)
    expect(snapshot.workspace?.group?.masters.map(person => person.id)).not.toContain('ou_third')
    expect(snapshot.tasks).toHaveLength(0)
    await expect(f.primary.product.snapshot('ou_third')).rejects.toThrow()
    await expect(f.primary.product.handle('ou_second','GET',['workspace','members'],{chatId:'oc_test'},undefined,'read')).rejects.toThrow()
  })
  it('shares one real connection and creates distinct task/context/artifact authorities with original-thread delivery', async () => {
    const f = await fixture(), added = await f.create(), second = f.servers[1]!
    await until(() => second.sourceHealth === 'ready')
    f.publish(f.raw('groupA', 'A_ONLY fictional R1', { sender_id: 'ou_second' }))
    f.publish(f.raw('groupB', 'B_ONLY fictional R2', { chat_id: 'oc_second', sender_id: 'ou_third' }))
    f.publish(f.raw('ignored', 'UNREGISTERED', { chat_id: 'oc_unregistered' }))
    await until(() => f.files.length === 2)
    expect(f.watches()).toBe(1); const a = await f.primary.product.snapshot('ou_second'), b = await second.product.snapshot('ou_third')
    expect(a.tasks).toHaveLength(1); expect(b.tasks).toHaveLength(1)
    expect(a.events.every(event => !event.text.includes('B_ONLY'))).toBe(true); expect(b.events.every(event => !event.text.includes('A_ONLY'))).toBe(true)
    expect(f.files).toEqual(expect.arrayContaining([{ target: { messageId: 'om_groupA', threaded: true }, body: 'A_ONLY fictional R1' }, { target: { messageId: 'om_groupB', threaded: true }, body: 'B_ONLY fictional R2' }]))
    await expect(f.groups.resolve('ou_second', added.spaceId)).rejects.toBeInstanceOf(AccessDenied)
    await expect(second.product.artifact('ou_second', b.tasks[0]!.id)).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.primary.product.artifact('ou_owner', b.tasks[0]!.id)).rejects.toBeInstanceOf(AccessDenied)
    await expect(second.product.handle('ou_owner', 'POST', ['tasks', a.tasks[0]!.id, 'control'], {}, { action: 'pause', revision: 0 }, 'wrong-group-control')).rejects.toBeInstanceOf(AccessDenied)
    expect(f.hosts.every(host => host.failures.length === 0)).toBe(true)
  }, 15000)

  it('checks authorized workspace versions without projecting snapshots and invalidates only the changed group', async () => {
    const f = await fixture(), added = await f.create(), second = f.servers[1]!
    await until(() => second.sourceHealth === 'ready')
    const sessions = f.primary.sessions.withMembership(actor => f.groups.authorize(actor))
    const login = async (actor: string) => {
      f.actor(actor)
      const begin = await sessions.begin()
      return (await sessions.callback(new URL(begin.location).searchParams.get('state')!, begin.browser, 'fixture')).token
    }
    const owner = await login('ou_owner'), peer = await login('ou_third')
    const summaries = new GroupSummaries({ store: f.store, scope: f.scope, directory: { choices: async () => [],
      resolve: async () => { throw new AccessDenied() } }, turn: async () => { throw new Error('Read-only fixture') } })
    const runs = vi.spyOn(summaries, 'runs')
    const snapshot = vi.spyOn(second.product, 'snapshot')
    const handler = productHttp({ product: f.primary.product, sessions, origin: 'http://127.0.0.1:3085',
      assets: f.assets, development: true, workspaces: f.groups, summaries })
    const check = async (token?: string, since?: string) => {
      let status = 0, body = ''
      const url = '/orchestrator/api/loom/workspaces?updates=1&runs=1' + (since ? '&since=' + since : '')
      await handler({ url, method: 'GET', headers: { cookie: token ? 'loom_session=' + token : undefined } } as IncomingMessage,
        { setHeader() {}, writeHead(code: number) { status = code }, end(value: string) { body = value } } as unknown as ServerResponse)
      return { status, body: JSON.parse(body) }
    }
    const first = await check(owner), restricted = await check(peer, first.body.version)
    expect(first).toMatchObject({ status: 200, body: { data: { runs: [] } } })
    expect(restricted.body.data.directory.groups.map((group: { spaceId: string }) => group.spaceId)).toEqual([added.spaceId])
    expect(runs.mock.calls.map(([identity]) => identity.actor)).toEqual(['ou_owner', 'ou_third'])
    expect(await check(owner, first.body.version)).toEqual({ status: 200, body: { version: first.body.version } })
    expect((await check(undefined, first.body.version)).status).toBe(401)

    f.publish(f.raw('watched', 'Fictional task and delivery', { chat_id: 'oc_second', sender_id: 'ou_third' }))
    await until(() => f.files.length === 1)
    const watched = (await check(owner, first.body.version)).body
    const [unchanged, changed] = watched.data.directory.groups
    expect(unchanged.snapshotVersion).toBe(first.body.data.directory.groups[0].snapshotVersion)
    expect(changed.snapshotVersion).not.toBe(first.body.data.directory.groups[1].snapshotVersion)
    expect(snapshot).not.toHaveBeenCalled()
    const delivered = await second.product.snapshot('ou_owner')
    expect(delivered.tasks).toHaveLength(1)
    await until(async () => (await second.product.snapshot('ou_owner')).resultDeliveries.some(receipt => receipt.status === 'sent'))

    const revision = delivered.policyRevision
    await second.product.handle('ou_owner', 'PUT', ['workspace'], {}, { mode: 'group', revision, chatId: 'oc_second', masters: [{ id: 'ou_owner' }] }, 'revoke-watched-group')
    expect((await check(peer, restricted.body.version)).status).toBe(403)
    await expect(second.product.progress('ou_third', delivered.tasks[0]!.id)).rejects.toBeInstanceOf(AccessDenied)
  }, 15000)
  it('asks once and records an authorized exact answer without starting the Worker before that time', async () => {
    const f = await fixture(), code = '周五前合并loom和项目管理表'
    const request = f.raw('delivery-root', code, { mentions: [] })
    f.publish(request)
    await until(async () => (await f.primary.product.snapshot('ou_owner')).tasks[0]?.deadline?.prompt === 'sent')
    const initial = await f.primary.product.snapshot('ou_owner')
    expect(initial.tasks).toMatchObject([{ awaitingDeadline: true, deadlinePending: true, deadline: { quote: '周五前' } }])
    expect(initial.events.find(event => event.text === code)).toMatchObject({ receivedDeadline: true, taskIds: [initial.tasks[0]!.id] })
    expect(f.questions).toEqual([{ id: expect.any(String), target: 'om_delivery-root', text: '收到。你希望哪天几点开始处理？' }])
    expect(f.files).toHaveLength(0)
    const topic = { mentions: [], root_id: 'om_delivery-root', parent_id: f.questions[0]!.id }
    f.publish(request)
    f.publish(f.raw('delivery-other-member', '明天下午3点前', { ...topic, sender_id: 'ou_third' }))
    f.publish(f.raw('delivery-still-unclear', '尽快', topic))
    await until(async () => (await f.primary.product.snapshot('ou_owner')).events.some(event => event.text === '尽快'))
    expect(f.questions).toHaveLength(1)
    expect((await f.primary.product.snapshot('ou_owner')).tasks[0]?.awaitingDeadline).toBe(true)
    const answer = f.raw('delivery-confirm', '下周五 １７：００', { ...topic, sender_id: 'ou_second', parent_id: 'om_delivery-root' })
    f.publish(answer)
    await until(async () => !!(await f.primary.product.snapshot('ou_owner')).tasks[0]?.deadline?.scheduledAt)
    f.publish(answer)
    await f.primary.runtime.idle()
    const after = await f.primary.product.snapshot('ou_owner')
    expect(after.tasks).toMatchObject([{ awaitingDeadline: false, deadlinePending: true, completed: false,
      deadline: { confirmedVia: 'feishu', scheduledAt: expect.stringMatching(/T09:00:00/) } }])
    expect(after.events.find(event => event.text === code)?.taskIds).toEqual([after.tasks[0]!.id])
    expect(f.questions).toHaveLength(1)
    const task = after.tasks[0]!
    const jobs = async () => f.store.transaction(f.scope, tx => tx.jobs.list())
    expect((await jobs()).filter(job => job.kind === 'deadline.start')).toHaveLength(1)
    expect((await jobs()).find(job => job.kind === 'deadline.start')!.due).toBeGreaterThan(Date.now() + 80_000_000)
    // An early claim left by the old release must still defer, using the persisted start time.
    await f.store.transaction(f.scope, tx => tx.jobs.enqueue('deadline.start',task.id,{}))
    await until(async () => (await jobs()).some(job => job.kind === 'deadline.start' && job.attempts > 0 && job.due > Date.now() + 80_000_000))
    expect(f.files).toHaveLength(0)
    expect(await f.store.transaction(f.scope, tx => tx.scan('ticket'))).toHaveLength(0)
    expect(f.hosts.every(host => host.failures.length === 0)).toBe(true)
  }, 20000)
  it('launches a scheduled task once after restarting past its start time and runs untimed summaries immediately', async () => {
    const f = await fixture()
    const initial = f.raw('scheduled-restart', '明天下午整理虚构工作记录，只用本消息。')
    f.publish(initial)
    await until(() => f.questions.length === 1)
    const due = Date.now()+3000
    const topicReply = f.raw('scheduled-iso',new Date(due).toISOString(),{
      mentions:[], root_id:'om_scheduled-restart', parent_id:f.questions[0]!.id,
    })
    f.publish(topicReply)
    await until(async () => (await f.primary.product.snapshot('ou_owner')).tasks[0]?.deadline?.scheduledAt === new Date(due).toISOString())
    expect(f.files).toHaveLength(0)
    await f.primary.stop()
    f.broker.forget('oc_test')
    await delay(Math.max(0,due-Date.now())+30)
    const reopened=await f.make(f.scope.spaceId,'oc_test')
    closes.push(() => reopened.stop())
    await until(() => reopened.sourceHealth==='ready')
    await until(() => f.files.length===1)
    f.publish(topicReply)
    f.publish(f.raw('latest-summary','把这周的群聊消息总结成工作总结'))
    await until(() => f.files.length===2)
    const after = await reopened.product.snapshot('ou_owner')
    expect(after.tasks).toHaveLength(2)
    expect(after.tasks).toEqual(expect.arrayContaining([expect.objectContaining({ completed:true, deadline:expect.objectContaining({
      scheduledAt:new Date(due).toISOString(),
    }) })]))
    expect(f.files.map(file=>file.target.messageId)).toEqual(['om_scheduled-restart','om_latest-summary'])
    expect(f.questions).toHaveLength(1)
  }, 20000)
  it('stores an exact start time from an initial request without asking again', async () => {
    const f = await fixture()
    f.publish(f.raw('scheduled-exact','下周五１７：００开始总结这周的群聊消息',{ mentions: [] }))
    await until(async () => !!(await f.primary.product.snapshot('ou_owner')).tasks[0]?.deadline?.scheduledAt)
    expect((await f.primary.product.snapshot('ou_owner')).tasks[0]).toMatchObject({ awaitingDeadline:false, deadlinePending:true, deadline:{
      confirmedVia:'request', scheduledAt:expect.stringMatching(/T09:00:00/),
    } })
    await f.primary.runtime.idle()
    expect(f.questions).toHaveLength(0)
    expect(f.files).toHaveLength(0)
  }, 15000)
  it('publishes a private scheduled report with authorized materials, progress edits and restart-safe task status', async () => {
    const f = await fixture(), added = await f.create(), owner = { actor: 'ou_owner', tenantKey: 'test-tenant' }
    const other = { ...owner, actor: 'ou_second' }, scope = { ...f.scope, spaceId: 'summaries' }, data = { used: 0 }
    let releaseFirst!: () => void
    const firstTurn = new Promise<void>(resolve => { releaseFirst = resolve })
    const first = { installation:'shared' as const, workspace: f.scope.spaceId }, second = { ...first, workspace: added.spaceId }
    const build = () => new GroupSummaries({ store: f.store, scope, directory: {
      choices: async identity => (await f.groups.list(identity.actor)).groups.map(g => ({ installation:'shared', workspace:g.spaceId, name:g.name })),
      resolve: async (identity, source) => ({ product: await f.groups.resolve(identity.actor, source.workspace), actor:identity.actor }),
    }, turn: async ({ schema, data: input, validate }) => {
      await validate(); data.used++
      if (data.used === 1) await firstTurn
      type Row = { id: string; text: string; thread: string }
      if (Array.isArray(input)) {
        const rows = input as Row[], evidence = (source:Row) => ({ id:source.id,text:source.text })
        const named = rows.filter(row => /Atlas|Quartz/.test(row.text))
        return schema.parse({
          rows: [...named.flatMap(row => {
            const project = row.text.includes('Atlas') ? 'Atlas' : 'Quartz'
            const children = row.text.split('；').filter(section => /登录链路|报表导出/.test(section) && !section.includes('Atlas 项目的报表导出'))
            if (!children.length) return [{project, anchor:evidence(row), evidence:evidence(row)}]
            return children.map(section => ({ project, anchor:evidence(row), evidence:{id:row.id,text:section},
              subproject:{name:section.includes('登录链路')?'登录链路':'报表导出',anchor:evidence(row)} }))
          }),
            ...named.filter(row => row.text.includes('Atlas')).flatMap(row => rows.filter(candidate => candidate.text.includes('随便聊聊')).map(candidate =>
              ({ project:'Atlas',anchor:evidence(row),evidence:evidence(candidate) }))),
            ...named.filter(row => row.text.includes('Atlas 证书轮换')).flatMap(row => rows.filter(candidate => candidate.text.includes('证书轮换已完成')).map(candidate =>
              ({ project:'Atlas',anchor:evidence(row),evidence:evidence(candidate),bridge:'证书轮换' })))],
          unassigned: rows.filter(row => /周四补交材料|已完成灰度|待补日志/.test(row.text)).map(evidence),
        })
      }
      const project = input as { project:string; material:(Row & { subproject?: string })[] }
      const items = project.material.map(row => ({ title:project.project, status:row.text.includes('没有推进')?'stalled':row.text.includes('卡在权限')?'blocked':'progress',
        text:row.text, next:row.text.includes('已完成灰度')?'扩大试用':'', evidence:[{id:row.id,text:row.text}], subproject:row.subproject }))
      const launch = project.material.find(row=>row.text.includes('已完成灰度'))
      const exportItem = project.material.find(row=>row.text.includes('卡在权限'))
      if (launch && exportItem) items.push({ title:'混错了子项目', status:'progress', text:'不应出现', next:'', subproject:'登录链路',
        evidence:[{id:launch.id,text:launch.text},{id:exportItem.id,text:exportItem.text}] })
      return schema.parse({ items })
    } })
    let service = build(); service.start(); closes.push(() => { releaseFirst(); return service.stop() })
    const request = { cadence:'daily', time:'18:00', day:1, enabled:true, groups:[first,second] }
    await expect(service.save(other,request,'no-B-access')).rejects.toBeInstanceOf(AccessDenied)
    const config = await service.save(owner,request,'schedule-once')
    expect((await service.save(owner,request,'schedule-once')).id).toBe(config.id)
    expect((await service.board(other)).delegations).toEqual([])
    const insert = async (space: string, chat_id:string, id:string, line:string, kind?:string) => {
      const event = f.raw(id,line,{chat_id,mentions:[],sender_id:'ou_owner',message_type:kind,message_app_link:'https://applink.feishu.cn/test/' + id})
      const trigger = feishuTrigger(event, 'ou_bot', 'cli_test')!
      trigger.meta.loomSpace = space
      await f.store.transaction({ ...f.scope,spaceId:space },tx=>tx.put('trigger',trigger.id,trigger,0,{at:trigger.at}))
    }
    await insert(first.workspace,'oc_test','shixu-atlas-a','Atlas 交付首版文档')
    await insert(first.workspace,'oc_test','shixu-quartz','Quartz 本周没有推进')
    await insert(first.workspace,'oc_test','shixu-ambiguous','周四补交材料')
    await insert(first.workspace,'oc_test','shixu-unrelated','随便聊聊天气')
    await insert(first.workspace,'oc_test','shixu-atlas-parts','Atlas 项目；登录链路已通过回归；Atlas 项目的报表导出卡在权限')
    await insert(first.workspace,'oc_test','shixu-atlas-tail','登录链路已完成灰度，下周扩大试用')
    await insert(first.workspace,'oc_test','shixu-quartz-parts','Quartz 项目；报表导出本周没有推进')
    await insert(first.workspace,'oc_test','shixu-parts-ambiguous','报表导出待补日志')
    await insert(first.workspace,'oc_test','shixu-cert','Atlas 证书轮换进入验证')
    await insert(first.workspace,'oc_test','shixu-cert-done','证书轮换已完成并留存日志')
    await insert(first.workspace,'oc_test','shixu-file','[file]','file')
    await insert(first.workspace,'oc_test','shixu-cloud','Atlas 验收材料 https://luxi.feishu.cn/docx/FixtureDoc')
    await insert(first.workspace,'oc_test','shixu-hidden','https://luxi.feishu.cn/docx/HiddenDoc')
    await insert(second.workspace,'oc_second','shixu-atlas-b','Atlas 完成独立应用的验证')
    await delay(15)
    const key='summary/config/'+config.id, due = new Date().toISOString()
    const scheduleToday = () => f.store.transaction(scope,async tx=>{
      const old=(await tx.scan<object>('kv',{includeIndex:true})).find(row=>row.id===key)!
      await tx.put('kv',key,{...old.value,nextRun:due},old.revision,old.index)
      await tx.jobs.enqueue('summary.run',config.id,{revision:config.revision})
    })
    await delay(10)
    await scheduleToday()
    await until(() => data.used === 1)
    expect(await service.runs(owner)).toMatchObject([{ state:'running', phase:'核对项目归属', groups:[first,second], delegationId:config.id }])
    expect(await service.runs(other)).toEqual([])
    releaseFirst()
    await until(async () => !!(await service.report(owner,config.id)).report)
    const result = (await service.report(owner,config.id)).report!
    expect(result.projects.map(p=>[p.name,p.scope?.workspace,p.status])).toEqual(expect.arrayContaining([
      ['Atlas',first.workspace,'blocked'],['Quartz',first.workspace,'stalled'],['Atlas',second.workspace,'progress'],
    ]))
    expect(JSON.stringify(result)).not.toContain('随便聊聊')
    expect(result.unassigned).toMatchObject([{text:'周四补交材料'},{text:'报表导出待补日志'}])
    const atlas = result.projects.find(p=>p.name==='Atlas' && p.scope?.workspace===first.workspace)!
    expect(atlas.items).toEqual(expect.arrayContaining([
      expect.objectContaining({text:'Atlas 交付首版文档'}),
      expect.objectContaining({text:'登录链路已完成灰度，下周扩大试用',subproject:'登录链路',next:'扩大试用'}),
      expect.objectContaining({text:'Atlas 项目的报表导出卡在权限',subproject:'报表导出',status:'blocked'}),
      expect.objectContaining({text:'证书轮换已完成并留存日志'}),
      expect.objectContaining({text:expect.stringContaining('封板版本已发布')}),
      expect.objectContaining({text:expect.stringContaining('交付验收通过')}),
    ]))
    expect(JSON.stringify(result)).not.toContain('混错了子项目')
    expect(result.sources).toEqual(expect.arrayContaining([expect.objectContaining({label:'Atlas 进展.md'}),
      expect.objectContaining({label:'飞书云文档',url:'https://luxi.feishu.cn/docx/FixtureDoc'})]))
    expect(result.unavailableMaterials).toBe(1)
    expect(f.hiddenDocumentRead()).toBe(false)
    expect(await service.runs(owner)).toMatchObject([{ state:'done', reportId:result.id }])
    await expect(service.report(other,config.id)).rejects.toBeInstanceOf(AccessDenied)
    const edit = { reportId:result.id, projectId:atlas.id, revision:0, text:'已人工核对，首版完成。' }
    await expect(service.editProgress(other,config.id,edit,'other-edit')).rejects.toBeInstanceOf(AccessDenied)
    const calls = data.used
    const saved = await service.editProgress(owner,config.id,edit,'single-edit')
    expect(await service.editProgress(owner,config.id,edit,'single-edit')).toEqual(saved)
    await expect(service.editProgress(owner,config.id,edit,'stale-edit')).rejects.toThrow('进展已被更新')
    const afterEdit = (await service.report(owner,config.id,undefined,result.id)).report!
    expect(afterEdit.progressEdits).toEqual([saved])
    expect(afterEdit.projects).toEqual(result.projects)
    expect(data.used).toEqual(calls)
    await service.stop()
    const before = data.used
    await scheduleToday()
    service = build(); service.start()
    await until(async () => (await service.board(owner)).delegations[0]?.nextRun !== due)
    expect(data.used).toBe(before)
    expect((await service.report(owner,config.id)).report?.id).toBe(result.id)
    expect(await service.runs(owner)).toHaveLength(1)
    const kept = await service.save(owner,{ ...request,groups:[first],time:'19:00' },'keep-schedule')
    f.unshare()
    await expect(service.report(owner,config.id)).rejects.toThrow('无法核验群共享权限')
    const cfg = await f.store.transaction(f.servers[1]!.scope,tx=>f.servers[1]!.access.configuration(tx))
    await f.servers[1]!.product.handle('ou_owner','PUT',['workspace','source'],{},{revision:cfg.row.value.revision,enabled:false},'disable-summary-input')
    await expect(service.report(owner,config.id)).rejects.toBeInstanceOf(AccessDenied)
    expect(await service.runs(owner)).toEqual([])
    await expect(service.remove(owner,config.id,{revision:config.revision},'remove-revoked-source-board')).resolves.toEqual({ deleted:true })
    expect((await service.board(owner)).delegations.map(item => item.id)).toEqual([kept.id])
    await expect(service.report(owner,config.id,undefined,result.id)).rejects.toBeInstanceOf(AccessDenied)
    await expect(service.editProgress(owner,config.id,edit,'edit-removed-board')).rejects.toBeInstanceOf(AccessDenied)
    expect(await f.store.transaction(scope,tx => tx.get('kv','summary/report/'+result.id))).toBeDefined()
    expect(f.files).toHaveLength(0)
    const monday = nextSummaryRun({cadence:'weekly',time:'09:00',day:1},Date.parse('2026-11-22T12:00:00Z'))
    expect(new Date(monday).toISOString()).toBe('2026-11-23T01:00:00.000Z')
    expect(summaryPeriod(monday,'weekly')).toEqual({start:'2026-11-15T16:00:00.000Z',end:'2026-11-22T16:00:00.000Z',label:'2026-11-16 – 2026-11-22'})
  }, 30000)
  it('deletes only the signed-in owner’s selected board and cancels its in-flight run', async () => {
    const f = await fixture(), scope = { ...f.scope,spaceId:'summaries' }
    const identity = { actor:'ou_owner',tenantKey:'test-tenant' }
    const source = { installation:'shared' as const,workspace:f.scope.spaceId }
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    let entered = false, fenced = false
    const service = new GroupSummaries({ store:f.store,scope,directory:{
      choices:async () => [{ ...source,name:'Fictional group' }],
      resolve:async (identity,source) => ({ actor:identity.actor,product:await f.groups.resolve(identity.actor,source.workspace) }),
    },turn:async ({validate,schema}) => {
      await validate()
      entered = true
      await pending
      try { await validate() } catch (error) { fenced = true; throw error }
      return schema.parse({ rows:[] })
    } })
    closes.push(() => { release(); return service.stop() })
    const settings = { cadence:'daily',time:'18:00',groups:[source] }
    const target = await service.save(identity,settings,'target-board')
    const other = await service.save(identity,{ ...settings,time:'19:00' },'other-board')
    const trigger = feishuTrigger(f.raw('pending-board','Atlas 交付首版文档'),'ou_bot','cli_test')!
    trigger.meta.loomSpace = source.workspace
    await f.store.transaction(f.scope,tx => tx.put('trigger',trigger.id,trigger,0,{ at:trigger.at }))
    await delay(10)
    await f.store.transaction(scope,async tx => {
      const row = (await tx.scan<object>('kv',{ includeIndex:true })).find(row => row.id==='summary/config/'+target.id)!
      await tx.put('kv',row.id,{ ...row.value,nextRun:new Date().toISOString() },row.revision,row.index)
      await tx.jobs.enqueue('summary.run',target.id,{ revision:target.revision })
    })
    const sessions = f.primary.sessions
    const login = async (actor: string) => {
      f.actor(actor)
      const start = await sessions.begin()
      return sessions.callback(new URL(start.location).searchParams.get('state')!,start.browser,'fixture')
    }
    const own = await login(identity.actor), peer = await login('ou_second')
    const origin = 'http://127.0.0.1:3085'
    const server = createServer(productHttp({ product:f.primary.product,sessions,origin,assets:f.assets,development:true,summaries:service }))
    await new Promise<void>(done => server.listen(0,'127.0.0.1',done))
    closes.push(() => new Promise<void>(done => server.close(() => done())))
    const url = `http://127.0.0.1:${(server.address() as { port:number }).port}/orchestrator/api/loom/workbench/summaries/${target.id}`
    const remove = (actor: typeof own, revision: number, requestId: string, requestOrigin = origin) => fetch(url, { method:'DELETE',
      headers:{ origin:requestOrigin,'x-loom-csrf':actor.csrf,'idempotency-key':requestId,'content-type':'application/json',cookie:'loom_session='+actor.token },
      body:JSON.stringify({ revision }),
    })
    service.start()
    await until(() => entered)
    expect(await service.runs(identity)).toMatchObject([{ delegationId:target.id,state:'running' }])
    expect((await remove(peer,target.revision,'peer-delete')).status).toBe(403)
    expect((await remove(own,target.revision,'foreign-origin','http://example.test')).status).toBe(403)
    expect((await remove(own,target.revision+1,'stale-delete')).status).toBe(409)
    expect(await (await remove(own,target.revision,'owner-delete')).json()).toEqual({ deleted:true })
    expect(await (await remove(own,target.revision,'owner-delete')).json()).toEqual({ deleted:true })
    release()
    await until(() => fenced)
    await service.stop()
    expect(await service.runs(identity)).toEqual([])
    expect((await service.board(identity)).delegations.map(item => item.id)).toEqual([other.id])
    expect((await f.store.transaction(scope,tx => tx.jobs.list())).map(job => job.key)).toEqual([other.id])
    await expect(service.report(identity,target.id)).rejects.toBeInstanceOf(AccessDenied)
  }, 20000)
  it('requires verified membership and immutable registration; fresh scopes default to no copied business rules or history', async () => {
    const f = await fixture(), requestId = randomUUID(), input = { requestId, mode: 'observe' }
    await expect(f.groups.create('ou_second', { chatId: 'oc_second', masters: ['ou_owner'], mode: 'auto', requestId })).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.create({ masters: ['ou_owner', 'ou_invented'] })).rejects.toBeInstanceOf(AccessDenied)
    const first = await f.create(input), again = await f.create(input); expect(first.spaceId).toBe(again.spaceId); expect(f.servers).toHaveLength(2)
    await expect(f.create({ requestId, mode: 'auto' })).rejects.toThrow('变化')
    const settings = await f.store.transaction({ ...f.scope, spaceId: first.spaceId }, tx => tx.get<SettingsRecord>('settings', 'current'))
    expect(settings!.value.settings.policy.rules.map(rule => rule.id)).toEqual(['office-summary', 'office-data', 'office-research'])
    expect(settings!.value.settings.eval.mode).toBe('observe')
    expect((await f.groups.list('ou_second')).groups).toHaveLength(1)
    expect((await f.groups.list('ou_third')).groups.map(group => group.spaceId)).toEqual([first.spaceId])
    expect((await f.servers[1]!.product.snapshot('ou_owner')).events).toHaveLength(0)
  })
  it('uses shared login while checking the selected group on every HTTP request, revocation and source toggle', async () => {
    const f = await fixture(), added = await f.create(), second = f.servers[1]!, sessions = f.primary.sessions.withMembership(actor => f.groups.authorize(actor))
    f.actor('ou_third'); const begin = await sessions.begin(), auth = await sessions.callback(new URL(begin.location).searchParams.get('state')!, begin.browser, 'fixture')
    const server = createServer(productHttp({ product: f.primary.product, sessions, origin: 'http://127.0.0.1:3085', assets: f.assets, development: true, workspaces: f.groups }))
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done)); closes.push(() => new Promise<void>(done => server.close(() => done())))
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`, cookie = `loom_session=${auth.token}`
    const request = (path: string, init = {}) => fetch(origin + path, { ...init, headers: { cookie } })
    expect((await request('/orchestrator/api/loom?workspace=' + added.spaceId)).status).toBe(200)
    expect((await request('/orchestrator/api/loom/group-history?workspace=' + added.spaceId)).status).toBe(403)
    expect(await (await request('/orchestrator/api/loom/group-history/messages?workspace=' + added.spaceId)).json()).toEqual({ messages: [] })
    expect((await request('/orchestrator/api/loom/group-history/messages?workspace=' + f.scope.spaceId)).status).toBe(403)
    expect((await request('/orchestrator/api/loom?workspace=' + f.scope.spaceId)).status).toBe(403)
    expect((await request('/orchestrator/api/loom?workspace=' + added.spaceId + '&workspace=' + f.scope.spaceId)).status).toBe(403)
    expect((await request('/orchestrator/api/loom?workspace=' + randomUUID())).status).toBe(403)
    f.actor('ou_owner')
    const ownerLogin = await sessions.begin()
    const owner = await sessions.callback(new URL(ownerLogin.location).searchParams.get('state')!, ownerLogin.browser, 'fixture-owner')
    const historyURL = origin + '/orchestrator/api/loom/group-history?workspace=' + added.spaceId
    const since = await f.store.transaction(second.scope, async tx => (await second.access.configuration(tx)).group!.since)
    const cutoff = Date.parse(since), headers = { cookie: 'loom_session=' + owner.token, origin: 'http://127.0.0.1:3085',
      'x-loom-csrf': owner.csrf, 'idempotency-key': 'fixture-group-history', 'content-type': 'application/json' }
    const started = await fetch(historyURL, { method: 'POST', headers, body: JSON.stringify({
      start: new Date(cutoff - 86_400_000).toISOString(), end: new Date(cutoff).toISOString(),
    }) })
    expect(started.status).toBe(200)
    expect(await started.json()).toMatchObject({ before: since, run: { state: 'running' } })
    await until(async () => ((await (await fetch(historyURL, { headers: { cookie: headers.cookie } })).json()).run?.state === 'done'))
    expect((await f.primary.product.handle('ou_owner', 'GET', ['group-history'], {}, undefined, 'read'))).not.toHaveProperty('run')
    const before = (await second.product.snapshot('ou_owner')).policyRevision!
    await second.product.handle('ou_owner', 'PUT', ['workspace', 'source'], {}, { revision: before, enabled: false }, 'disable-source-only-B')
    expect(f.primary.sourceHealth).toBe('ready')
    const disabled = await f.store.transaction(second.scope, tx => second.access.configuration(tx))
    const skipped = f.raw('disabled-period', 'MUST_NOT_REPLAY', { chat_id: 'oc_second', sender_id: 'ou_third' })
    await delay(5)
    await second.product.handle('ou_owner', 'PUT', ['workspace', 'source'], {}, { revision: disabled.row.value.revision, enabled: true }, 'reenable-source-only-B')
    const enabled = await f.store.transaction(second.scope, tx => second.access.configuration(tx))
    expect(Date.parse(enabled.installation.since)).toBeGreaterThan(Number(skipped.create_time))
    expect(enabled.settings.paused).toBe(true)
    expect(enabled.group!.since).toBe(disabled.group!.since)
    f.publish(skipped); await delay(60)
    expect((await second.product.snapshot('ou_owner')).events).toHaveLength(0)
    await second.product.handle('ou_owner', 'PUT', ['workspace', 'source'], {}, { revision: enabled.row.value.revision, enabled: false }, 'disable-B-again')
    const config = await f.store.transaction(second.scope, tx => second.access.configuration(tx))
    await second.product.handle('ou_owner', 'PUT', ['workspace'], {}, { mode: 'group', revision: config.row.value.revision, chatId: 'oc_second', masters: [{ id: 'ou_owner' }] }, 'remove-third-user')
    expect((await request('/orchestrator/api/loom?workspace=' + added.spaceId)).status).toBe(403)
    expect((await f.groups.list('ou_owner')).groups.find(group => group.spaceId === added.spaceId)?.enabled).toBe(false)
  })
  it('authorizes Personal Agent per enrolled group and routes opaque setup and device tokens across a restart', async () => {
    const f = await fixture(false, true, true), directory = f.workerDirectory!
    const added = await f.groups.create('ou_third', { chatId: 'oc_second', masters: ['ou_owner', 'ou_third'], mode: 'auto', requestId: randomUUID() })
    const second = f.servers[1]!
    const sessions = f.primary.sessions.withMembership(actor => f.groups.authorize(actor))
    const login = async (actor: string) => {
      f.actor(actor)
      const begin = await sessions.begin()
      return sessions.callback(new URL(begin.location).searchParams.get('state')!, begin.browser, 'synthetic-login')
    }
    const alice = await login('ou_owner'), bob = await login('ou_third')
    const origin = 'https://loom.example'
    const routes = productHttp({ product: f.primary.product, sessions, origin, assets: f.assets, workspaces: f.groups, workerDirectory: directory })
    const server = createServer(routes)
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    closes.push(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections() }))
    const base = 'http://127.0.0.1:' + (server.address() as {port: number}).port
    const browser = (identity: typeof alice, path: string, space: string, input?: unknown) => fetch(base + path + '?workspace=' + space, {
      method: input === undefined ? 'GET' : 'POST',
      headers: { cookie: '__Host-loom_session=' + identity.token, origin, 'x-loom-csrf': identity.csrf,
        'idempotency-key': randomUUID(), 'content-type': 'application/json' },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    })
    const bearer = (secret: string, path: string, input?: unknown) => fetch(base + path, {
      method: input === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + secret, origin, 'content-type': 'application/json' },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    })
    const prefix = '/orchestrator/api/loom', settings = prefix + personalAgentPath
    expect(await (await browser(alice, prefix, added.spaceId)).json()).toMatchObject({
      workspace: { codexWorkerAvailable: true, codexWorkerCanManage: false },
    })
    expect((await browser(alice, settings + '/setup', added.spaceId, {})).status).toBe(403)
    expect((await browser(bob, settings + '/setup', f.scope.spaceId, {})).status).toBe(403)
    expect((await browser(bob, settings + '/setup', randomUUID(), {})).status).toBe(403)

    f.setBotOutsideChat('oc_second')
    const unavailable = await browser(bob, settings, added.spaceId)
    expect(unavailable.status).toBe(503)
    expect(await unavailable.json()).toMatchObject({ error: expect.stringContaining('请群管理员在「群设置 → 群机器人」添加该机器人') })
    expect((await browser(bob, settings + '/setup', added.spaceId, {})).status).toBe(503)
    expect((await browser(alice, settings, f.scope.spaceId)).status).toBe(200)
    f.setBotOutsideChat()

    const setupA = await (await browser(alice, settings + '/setup', f.scope.spaceId, {})).json() as {code: string}
    const setupB = await (await browser(bob, settings + '/setup', added.spaceId, { agent: 'gemini' })).json() as {code: string}
    expect(await (await bearer(setupA.code, codexWorkerSetupPath)).json()).toMatchObject({ group: 'Fictional group', member: 'Owner' })
    expect(await (await bearer(setupB.code, codexWorkerSetupPath)).json()).toMatchObject({ group: 'Verified B', member: 'Third', agent: 'gemini' })
    const tokenA = randomBytes(32).toString('hex'), tokenB = randomBytes(32).toString('hex')
    expect((await bearer(setupA.code, codexWorkerSetupPath, { token: tokenA, name: 'Device A' })).status).toBe(200)
    expect((await bearer(setupB.code, codexWorkerSetupPath, { token: tokenA, name: 'Wrong device', agent: 'gemini' })).status).toBe(403)
    expect((await bearer(setupB.code, codexWorkerSetupPath, { token: tokenB, name: 'Device B', agent: 'gemini' })).status).toBe(200)
    const confirmB = { token: tokenB, name: 'Device B', agent: 'gemini' }
    const replay = await bearer(setupB.code, codexWorkerSetupPath, confirmB)
    expect(replay.status).toBe(200)
    expect((await bearer(setupB.code, codexWorkerSetupPath, { ...confirmB, token: randomBytes(32).toString('hex') })).status).toBe(403)
    const restarted = new CodexWorkerDirectory(f.store, f.scope)
    restarted.register(f.primary.scope, f.primary.product.options.codexWorker!, true)
    restarted.register(second.scope, second.product.options.codexWorker!)
    expect(await restarted.resolve('device', tokenA)).toBe(f.primary.product.options.codexWorker)
    expect(await restarted.resolve('device', tokenB)).toBe(second.product.options.codexWorker)

    const statusA = await (await browser(alice, settings, f.scope.spaceId)).json()
    const statusB = await (await browser(bob, settings, added.spaceId)).json()
    expect(statusA).toMatchObject({ enabled: false, device: { name: 'Device A' } })
    expect(statusB).toMatchObject({ enabled: false, device: { name: 'Device B', agent: 'gemini' } })
    expect((await browser(bob, settings, added.spaceId, { action: 'enable', revision: statusB.revision })).status).toBe(200)
    expect((await browser(alice, settings, f.scope.spaceId, { action: 'enable', revision: statusA.revision })).status).toBe(200)
    f.publish(f.raw('only-a', '@Friday 请整理 A 群的发布计划，仅用本消息。', { chat_id: 'oc_test' }))
    f.publish(f.raw('only-b', '@Friday 请整理 B 群的验收计划，仅用本消息。', { chat_id: 'oc_second', sender_id: 'ou_third' }))
    const poll = async (token: string) => (await (await bearer(token, codexWorkerDevicePath, { action: 'poll' })).json()).offer as
      { id: string; attempt: string; prompt: string } | undefined
    let offerA: Awaited<ReturnType<typeof poll>>, offerB: Awaited<ReturnType<typeof poll>>
    await until(async () => !!(offerA ??= await poll(tokenA)) && !!(offerB ??= await poll(tokenB)))
    expect(offerA!.prompt).toContain('A 群的发布计划')
    expect(offerA!.prompt).not.toContain('B 群的验收计划')
    expect(offerB!.prompt).toContain('B 群的验收计划')
    expect(offerB!.prompt).not.toContain('A 群的发布计划')
    const beginA = { action: 'start', id: offerA!.id, attempt: offerA!.attempt }
    expect((await bearer(tokenB, codexWorkerDevicePath, beginA)).status).toBe(403)
    expect((await bearer(tokenA, codexWorkerDevicePath, beginA)).status).toBe(200)
    const resultA = { action: 'finish', id: beginA.id, attempt: beginA.attempt, result: { kind: 'ready', markdown: 'A 群发布计划', format: 'text' } }
    expect((await bearer(tokenB, codexWorkerDevicePath, resultA)).status).toBe(403)
    expect((await bearer(tokenA, codexWorkerDevicePath, resultA)).status).toBe(200)
    expect((await bearer(tokenA, codexWorkerDevicePath, resultA)).status).toBe(200)
    await until(async () => (await f.primary.product.snapshot('ou_owner')).tasks.some(task => task.completed))
    expect((await second.product.snapshot('ou_third')).tasks.some(task => task.completed)).toBe(false)
    const enabledA = await (await browser(alice, settings, f.scope.spaceId)).json()
    expect((await browser(alice, settings, f.scope.spaceId, { action: 'revoke', revision: enabledA.revision })).status).toBe(200)
    expect((await bearer(tokenA, codexWorkerDevicePath, { action: 'poll' })).status).toBe(403)
    expect((await bearer(tokenB, codexWorkerDevicePath, { action: 'poll' })).status).toBe(200)
  }, 30_000)
  it('lets a verified app admin register only a group they belong to, preserving independent workspace authority', async () => {
    const f = await fixture(false, true)
    const actor = 'ou_third', input = { chatId: 'oc_second', masters: [actor], mode: 'observe', requestId: randomUUID() }
    const [directory, developer, ops] = await Promise.all([actor, 'ou_developer', 'ou_ops'].map(user => f.groups.list(user)))
    expect(directory).toMatchObject({ groups: [], operator: actor, canManage: true, canBrowseChats: true })
    expect(developer?.canManage).toBe(false); expect(ops?.canManage).toBe(false); expect(f.roleReads()).toBe(1)
    expect(await f.groups.chats(actor)).toEqual({chats:[{chatId:'oc_second',name:'B'}],incomplete:true})
    await expect(f.groups.chats('ou_developer')).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.groups.resolve(actor, f.scope.spaceId)).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.groups.create('ou_developer',input)).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.groups.create(actor, {...input, masters:['ou_owner']})).rejects.toBeInstanceOf(AccessDenied)
    expect(await f.groups.members(actor,'B')).toMatchObject({chatId:'oc_second',name:'Verified B'})
    const {spaceId} = await f.groups.create(actor, input)
    expect((await f.groups.chats(actor)).chats).toEqual([])
    expect((await f.groups.create(actor,input)).spaceId).toBe(spaceId)
    expect((await f.groups.list(actor)).groups.map(g=>g.spaceId)).toEqual([spaceId])
    await expect(f.groups.resolve('ou_owner', spaceId)).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.groups.retry(actor, f.scope.spaceId)).rejects.toBeInstanceOf(AccessDenied)
    f.setAdmin('ou_outside')
    await expect(f.groups.create(actor, {...input, chatId:'oc_new',requestId:randomUUID()})).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.groups.members('ou_outside','oc_new')).rejects.toBeInstanceOf(AccessDenied)
    expect((await f.groups.list(actor)).groups).toHaveLength(1)
    expect((await f.groups.list(actor)).canManage).toBe(false)
  })
  it('resolves a named group in one registration, defaults to only the actor and observes on replay', async () => {
    const f = await fixture(false,true), actor = 'ou_third'
    const input = { reference:'B', requestId:randomUUID() }
    await expect(f.groups.create('ou_developer',input)).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.groups.create(actor,{...input, masters:['ou_owner']})).rejects.toThrow()
    await expect(f.groups.create(actor,{...input, reference:'UNKNOWN'})).rejects.toThrow('群 ID')
    const {spaceId} = await f.groups.create(actor,input)
    expect((await f.groups.create(actor,input)).spaceId).toBe(spaceId)
    const cfg = await f.store.transaction({...f.scope, spaceId}, tx=>f.primary.access.configuration(tx))
    expect(cfg.group?.masters.map(m=>m.id)).toEqual([actor])
    expect(cfg.settings.eval.mode).toBe('observe')
    await expect(f.groups.resolve('ou_owner',spaceId)).rejects.toBeInstanceOf(AccessDenied)
  })
  it('keeps access to existing tasks independent from a missing collaborator scope and refuses new admissions', async () => {
    const f = await fixture(false, true); f.setAdmin(undefined)
    expect(await f.groups.list('ou_third')).toMatchObject({ groups: [], canManage: false, admissionRole:'unavailable' })
    await expect(f.groups.create('ou_third', {chatId:'oc_second',masters:['ou_third'],mode:'auto',requestId:randomUUID()})).rejects.toThrow('暂时无法核验')
    expect(await f.groups.list('ou_owner')).toMatchObject({ canManage:true, groups:[{spaceId:f.scope.spaceId}] })
  })
  it('persists failed registration for an explicit retry with the same scope and rejects a corrupt group directory', async () => {
    const f = await fixture(true), requestId = randomUUID()
    await expect(f.create({ requestId })).rejects.toThrow('Synthetic native boot')
    const pending = (await f.groups.list('ou_owner')).groups.find(group => group.chatId === 'oc_second')!
    expect(pending.state).toBe('error')
    expect((await f.groups.retry('ou_owner', pending.spaceId)).spaceId).toBe(pending.spaceId)
    expect((await f.create({ requestId })).spaceId).toBe(pending.spaceId)
    expect(f.servers).toHaveLength(2)
    await f.store.transaction(f.scope, async tx => {
      const row = (await tx.get<any>('installation', 'group-directory'))!
      await tx.put('installation', row.id, { ...row.value, groups: [...row.value.groups, row.value.groups[0]] }, row.revision)
    })
    await expect(f.groups.resolve('ou_owner', f.scope.spaceId)).rejects.toThrow('unique')
  })
})

it('separates Beijing start times from source date ranges mentioned in Feishu requests', () => {
  const read = (text:string, quote?:string) => proposedDeadline(feishuTrigger({
    message_id:'om_clock', chat_id:'oc_test', chat_type:'group', sender_id:'ou_owner', sender_type:'user',
    content:text, create_time:'2026-11-25T01:46:00Z',
  },'ou_bot','cli_test')!, {kind:'ignore',reason:'test',audit:quote?{deliveryTime:{title:'总结',quote}}:undefined})
  expect(read('周五 17：00 前整理这两条记录')).toMatchObject({ scheduledAt:'2026-11-27T09:00:00.000Z' })
  expect(read('帮我定在周五下午五点总结这周的群聊')).toMatchObject({ scheduledAt:'2026-11-27T09:00:00.000Z' })
  expect(read('周五前整理这两条记录')).toMatchObject({ quote:'周五前', scheduledAt:undefined })
  expect(read('把这周的群聊消息总结成工作总结','这周')).toBeUndefined()
  expect(read('把周五 17:00 前的群聊消息总结成工作总结','周五 17:00')).toBeUndefined()
  expect(read('周五 17:00 的记录整理一下','周五 17:00')).toBeUndefined()
})
it('holds the legacy bot lease and interrupts only the overflowing subscription without losing the other group', async () => {
  const f = await productFixture('sqlite', true); closes.push(f.close)
  const lifetime = new AbortController(), queue: unknown[] = []; let wake: (() => void) | undefined, received = 0, opens = 0
  const wire: FeishuWire = { lark: async () => ({}) as any, async *events(signal, ready) {
    opens++; ready?.(); const abort = () => wake?.(); signal.addEventListener('abort', abort)
    try { while (!signal.aborted) { if (queue.length) { received++; yield queue.shift() } else await new Promise<void>(done => { wake = done; if (signal.aborted) done() }) } }
    finally { signal.removeEventListener('abort', abort) }
  } }
  const broker = new GroupEventBroker(wire, { store: f.store, scope: f.scope, access: f.access, appId: 'cli_test', botId: 'ou_bot', maxPending: 1 })
  const a = broker.subscribe('oc_test'), b = broker.subscribe('oc_second')
  expect(() => broker.subscribe('oc_test')).toThrow('already')
  const running = broker.run(lifetime.signal); closes.push(async () => { lifetime.abort(); await running })
  await until(() => broker.ready)
  expect(await f.store.transaction(f.scope, tx => tx.leases.acquire('source/installed', 'old-single-source', 1000))).toBeUndefined()
  const stream = a.events(lifetime.signal)[Symbol.asyncIterator](), first = stream.next()
  queue.push(f.raw('one', 'A1')); wake?.(); expect((await first).done).toBe(false)
  queue.push(f.raw('two', 'A2'), f.raw('three', 'A3'), f.raw('B', 'B_ONLY', { chat_id: 'oc_second' })); wake?.()
  await until(() => received === 4)
  expect((await stream.next()).done).toBe(true) // Source runs persisted history recovery before resubscribing.
  const other = b.events(lifetime.signal)[Symbol.asyncIterator](); expect((await other.next()).value).toEqual(expect.objectContaining({ content: 'B_ONLY' })); await other.return?.()
  const resumed = a.events(lifetime.signal)[Symbol.asyncIterator](), pending = resumed.next()
  queue.push(f.raw('four', 'A4')); wake?.(); expect((await pending).value).toEqual(expect.objectContaining({ content: 'A4' })); await resumed.return?.()
  expect(opens).toBe(1)
  lifetime.abort(); await running
  expect(await f.store.transaction(f.scope, tx => tx.leases.acquire('source/installed', 'new-owner', 1000))).toBeDefined()
})
describe('group company config', () => {
  it('keeps host-owned gateway, remote execution and shared context out of generated group files', () => {
    const primary = { tenantId: 'tenant', spaceId: 'primary', installationId: 'installed', databaseUrlEnv: 'LOOM_DATABASE_URL', origin: 'http://127.0.0.1:3084',
      cli: 'lark', blobRoot: '/var/lib/loom/objects', scratch: '/var/lib/loom/compute', legacyWorkspaceRoots: ['/old'], workerTools: { read: true },
      gateway: { host: '192.168.0.158', port: 3443 }, remoteExecution: { environmentId: 'linux-2' }, sharedContext: { spaceId: 'group' } }
    const value = groupCompanyConfig(primary, { spaceId: 'group', attachmentHome: '/var/lib/loom/groups/group/native', scratch: '/var/lib/loom/groups/group/compute' })
    expect(value).not.toHaveProperty('gateway'); expect(value).not.toHaveProperty('remoteExecution'); expect(value).not.toHaveProperty('sharedContext')
    expect(value).toMatchObject({ tenantId: 'tenant', installationId: 'installed', databaseUrlEnv: 'LOOM_DATABASE_URL', spaceId: 'group',
      attachmentHome: '/var/lib/loom/groups/group/native', scratch: '/var/lib/loom/groups/group/compute', legacyWorkspaceRoots: [], workerTools: { read: true } })
    expect(primary.gateway).toBeDefined(); expect(primary.remoteExecution).toBeDefined(); expect(primary.legacyWorkspaceRoots).toEqual(['/old'])
  })
})
it('shares model/worker slots without blocking stop or starting another worker on a full host', async () => {
  const gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>(), work = vi.fn(async () => { started.resolve(); await gate.promise; return { state: 'done' as const } }), stop = vi.fn(async () => ({ state: 'done' as const }))
  const capacity = new CompanyCapacity(1, 1), backend = capacity.wrap({ work, stop, assess: async () => ({ kind: 'ignore', reason: 'fixture' }), close: async () => {} } satisfies CompanyBackend)
  const job = { signal: AbortSignal.timeout(5000), assertCurrent: async () => {} } as any
  const first = backend.work({} as any, job); await started.promise
  expect(await backend.work({} as any, job)).toEqual({ state: 'retry', delayMs: 1000 }); expect(work).toHaveBeenCalledOnce()
  await backend.stop({} as any, job); expect(stop).toHaveBeenCalledOnce(); gate.resolve(); await first
})

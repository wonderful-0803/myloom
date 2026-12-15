import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { CompanyServer, DurableFeishuSource, AsyncTaskRuntime, DurableArtifacts, productHttp } from '../../src/state/index.ts'
import { NativeOfficeBackend } from '../../src/state/native.ts'
import { fridayReplyStyle } from '../../src/app/context.ts'
import { validateDocx } from '../../src/state/docx.ts'
import { GROUP_BRIEF_RULE, LEGACY_GROUP_BRIEF_INSTRUCTION, groupWorkspace } from '../../src/group-mode.ts'
import { feishuTrigger } from '../../src/sources/feishu-trigger.ts'
import type { FeishuWire, SettingsRecord, StateStore } from '../../src/state/index.ts'
import { productFixture, testURL } from './fixtures/product.ts'
import { nativeFixture } from './fixtures/native.ts'
import { companyNativeFixture } from '../dsh-state/fixtures/company.ts'
const closes: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close() })
// Result delivery may retry after the native stop receipt; its durable backoff can exceed three seconds.
async function until(check: () => Promise<boolean>) { const end = performance.now() + 10000; while (performance.now() < end) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 20)) } throw new Error('Expected durable service state was not reached') }
for (const dialect of ['sqlite', 'postgres'] as const) (dialect === 'postgres' && !testURL ? describe.skip : describe)(`company service: ${dialect}`, () => {
  it('shows the same named request outcome in the topic and workbench and resumes the waiting task with the requester’s reply', async () => {
    const f = await productFixture(dialect, true); closes.push(f.close)
    const direct = f.raw('friday-direct', '@Friday 用 R1 拟一份验收清单。')
    const denied = f.raw('friday-denied', '@Friday 用 R2 拟一份验收清单。', { sender_id: 'ou_member' })
    const missing = f.raw('friday-missing', '@Friday 把验收计划改成新版本的格式。')
    const outside = f.raw('friday-other', missing.content, { chat_id: 'oc_other' })
    const prompt = '请贴一下新版本的验收计划格式。'
    const answer = '用两栏，左边是事项，右边是通过标准。'
    const queued: unknown[] = [direct, denied, missing, outside, denied, missing]
    const replies: { target: string; text: string; threaded: boolean }[] = []
    const assessed: string[] = [], worked: string[] = []
    const host = await companyNativeFixture(f.store, f.scope, async (agent, invoke) => {
      const input = JSON.parse(agent.session.snapshotEvents().findLast((event: any) => event.type === 'user/message').data.content[0].text)
      if (input.candidate) {
        const trigger = input.candidate.triggers[0]
        if (trigger.text === '我也在等新版。') return invoke('orchestrator_eval_decide', {
          decision: 'ignore', title: '群讨论', scope: '', reason: '仅讨论',
          direction: { implementation_requested: false, target_basis: 'undetermined', requires_design_decision: false, evidence: trigger.text },
          rule_assessments: input.rules.map((rule: { id: string }) => ({ rule_id: rule.id, matched: false, reason: '不匹配' })),
        })
        assessed.push(trigger.meta.messageId)
        const clarify = trigger.meta.messageId === missing.message_id
        const route = { decision: clarify ? 'clarify' : 'accept', title: clarify ? '调整验收计划' : '拟验收清单', scope: trigger.text,
          reason: '原话题请求', intent_evidence: trigger.text,
          rule_assessments: input.rules.map((rule: { id: string }) => ({ rule_id: rule.id, matched: false, reason: '无需委托' })) }
        if (clarify) await expect(invoke('orchestrator_eval_decide', { ...route, missing_information: '什么格式？什么时间？' })).rejects.toThrow('一项')
        await invoke('orchestrator_eval_decide', { ...route, ...(clarify && { missing_information: prompt }) })
        return
      }
      const { ticket } = await invoke('orchestrator_read', { resource: `ticket/${input.ticket_id}` })
      worked.push(ticket.id)
      if (ticket.title === '调整验收计划') {
        const triggerInput = ticket.inputs.find((item: { kind: string }) => item.kind === 'trigger')
        const { trigger } = await invoke('orchestrator_read', { resource: `trigger/${triggerInput.triggerId}` })
        expect(trigger.text).toBe(answer)
      }
      await invoke('orchestrator_report', { state: 'ready', summary: '虚构验收记录。' })
    }); closes.push(host.close)
    const wire: FeishuWire = {
      async *events(signal, ready) {
        ready?.()
        while (!signal.aborted) {
          if (queued.length) yield queued.shift()
          else await delay(10, undefined, { signal }).catch(() => {})
        }
      },
      async lark<T>(args: string[]): Promise<T> {
        if (args.includes('/open-apis/im/v1/messages')) return { items: [], has_more: false } as T
        if (args.includes('+messages-reply')) replies.push({ target: args[args.indexOf('--message-id') + 1]!,
          text: args[args.indexOf(args.includes('--text') ? '--text' : '--markdown') + 1]!, threaded: args.includes('--reply-in-thread') })
        return { message_id: `om_receipt_${replies.length}` } as T
      },
      file: async () => 'om_file',
    }
    const origin = 'https://workbench.example', assets = join(f.folder, 'assets')
    const open = () => CompanyServer.open({ store: f.store, scope: f.scope, installationId: 'installed', blobRoot: join(f.folder, 'objects'),
      scratch: join(f.folder, 'compute'), assets, origin, port: 0, cli: 'never-invoked',
      login: { authorizeUrl: state => `https://login.example/?state=${state}`, exchange: async () => ({ openId: 'ou_owner', tenantKey: 'test-tenant', expiresIn: 3600 }) },
      embedded: true, wire, backend: async services => new NativeOfficeBackend({ ...services, context: host.context, nativeState: host.provider }) })
    let service = await open(); const first = service; closes.push(() => first.stop()); await service.start()
    const snapshot = () => service.product.snapshot('ou_owner')
    await until(async () => { if (host.failures[0]) throw host.failures[0]; return replies.length === 3 && (await snapshot()).tasks.some(task => task.completed) })
    const waiting = await snapshot()
    const events = new Map(waiting.events.map(event => [event.text, event]))
    const accepted = events.get(direct.content)!, refusal = events.get(denied.content)!, clarification = events.get(missing.content)!
    const id = clarification.taskIds![0]!, directId = accepted.taskIds![0]!
    expect(accepted.requestFeedback?.kind).toBe('accepted')
    expect(refusal.requestFeedback?.kind).toBe('permission')
    expect(refusal.taskIds).toEqual([])
    expect(clarification.requestFeedback?.kind).toBe('clarification')
    expect(replyFor(missing.message_id)).toEqual([{ target: missing.message_id, text: clarification.requestFeedback!.text, threaded: true }])
    expect(replyFor(denied.message_id)).toEqual([{ target: denied.message_id, text: refusal.requestFeedback!.text, threaded: true }])
    expect(replyFor(direct.message_id)).toEqual([{ target: direct.message_id,
      text: `${accepted.requestFeedback!.text} [打开任务](https://workbench.example/orchestrator/loom/?workspace=${f.scope.spaceId}&task=${directId}#tasks)`, threaded: true }])
    const entry = `/orchestrator/loom/?workspace=${f.scope.spaceId}&task=${directId}`
    const handler = productHttp({ product: service.product, sessions: service.sessions, origin, assets })
    const get = async (url: string, cookie?: string) => {
      let status = 0, headers: { location?: string; 'set-cookie'?: string | string[] } = {}
      await handler({ url, method: 'GET', headers: { accept: 'text/html', cookie } } as IncomingMessage,
        { setHeader() {}, writeHead(code: number, values: typeof headers) { status = code; headers = values }, end() {} } as unknown as ServerResponse)
      const cookieHeader = headers['set-cookie']
      return { status, location: headers.location!, cookie: (Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader)?.split(';')[0] }
    }
    const unauthenticated = await get(entry)
    expect(unauthenticated).toMatchObject({ status: 302, location: `/auth/login?workspace=${f.scope.spaceId}&task=${directId}` })
    const login = await get(unauthenticated.location)
    const state = new URL(login.location).searchParams.get('state')
    expect(await get(`/auth/callback?state=${state}&code=fixture`, login.cookie)).toMatchObject({ status: 302, location: entry + '#tasks' })
    expect(waiting.tasks.find(task => task.id === id)?.intervention?.nextStep).toEqual({ kind: 'answer', prompt })
    expect(worked).toEqual([directId]); expect(assessed.sort()).toEqual([direct.message_id, missing.message_id].sort())
    await expect(service.product.snapshot('ou_member')).rejects.toThrow('not authorized')

    await service.stop()
    const otherMember = f.raw('friday-wrong-author', '我也在等新版。', { parent_id: missing.message_id, sender_id: 'ou_second', mentions: [] })
    const response = f.raw('friday-answer', answer, { parent_id: missing.message_id, mentions: [] })
    queued.push(otherMember)
    const restarted = await open(); service = restarted; closes.push(() => restarted.stop()); await service.start()
    await until(async () => (await snapshot()).events.some(event => event.text === otherMember.content))
    expect(worked).toEqual([directId])
    queued.push(response, response)
    await until(async () => { if (host.failures[0]) throw host.failures[0]; return replyFor(missing.message_id).length === 2 && (await snapshot()).tasks.find(task => task.id === id)?.completed === true })
    const after = await snapshot()
    expect(after.tasks).toHaveLength(2)
    expect(worked).toEqual([directId, id])
    expect(after.events.find(event => event.text === missing.content)).toMatchObject({ taskIds: [id], requestFeedback: { kind: 'accepted' } })
    expect(after.events.find(event => event.text === answer)?.taskIds).toEqual([id])
    expect(replyFor(missing.message_id)[1]?.text).toContain(`task=${id}#tasks`)
    expect(replyFor(outside.message_id)).toEqual([])
    function replyFor(target: string) { return replies.filter(reply => reply.target === target) }
  }, 25_000)

  it('answers authorized mentions with no matching rule and delivers each answer once in its own topic', async () => {
    const f = await productFixture(dialect, true); closes.push(f.close)
    await f.store.transaction(f.scope, async tx => {
      const row = (await tx.get<SettingsRecord>('settings', 'current'))!
      row.value.settings.eval.mode = 'off'
      await tx.put('settings', 'current', row.value, row.revision)
    })
    const namingContext = f.raw('name-context', '青岚项目需要一个核对指标的工具。', { sender_id: 'ou_member', mentions: [] })
    const naming = f.raw('name', '@Friday 你觉得给虚构的青岚工具取一个什么名字好？', {
      sender_id: 'ou_second', root_id: namingContext.message_id, parent_id: namingContext.message_id,
    })
    const joke = f.raw('joke', '@Friday 讲一个笑话')
    const bare = f.raw('bare', '@Friday')
    const edit = f.raw('edit', '@Friday 把下一版的设计改一下')
    const outsider = f.raw('outsider', joke.content, { sender_id: 'ou_outsider' })
    const otherGroup = f.raw('other-group', joke.content, { chat_id: 'oc_other' })
    const answers = new Map([
      [naming.message_id, { title: '给青岚工具起名', text: '建议叫「青岚」，简短，也延续了项目代号。' }],
      [joke.message_id, { title: '讲一个笑话', text: '医生问程序员哪里不舒服。程序员说：复现不了，只在昨天的环境里疼。' }],
    ])
    const workers: string[] = [], replies: string[][] = []
    const host = await companyNativeFixture(f.store, f.scope, async (agent, invoke) => {
      const input = JSON.parse(agent.session.snapshotEvents().findLast((event: any) => event.type === 'user/message').data.content[0].text)
      const { sections } = await agent.ctx.systemPrompt.assemble({ scope: scopeOf(agent.ctx) })
      expect(sections.map((section: { text: string }) => section.text).join('\n')).toContain(fridayReplyStyle)
      if (input.candidate) {
        const trigger = input.candidate.triggers[0]
        expect(input.candidate.strength).toBe('explicit')
        const answer = answers.get(trigger.meta.messageId)
        await invoke('orchestrator_eval_decide', {
          decision: answer ? 'reply' : trigger.text === edit.content ? 'accept' : 'ignore',
          title: answer?.title ?? '调整设计', scope: trigger.text, intent_evidence: trigger.text,
          ...(answer && { acknowledgement: '测试多余的接单提示不会发送。' }),
          reason: '按当前消息要求判断', rule_assessments: input.rules.map((rule: { id: string }) => ({ rule_id: rule.id, matched: false, reason: '无匹配规则' })),
          // An undecided choice is the subject of the naming request. It only blocks carrying out the unspecified edit.
          ...(trigger.text === naming.content || trigger.text === edit.content ? {
            direction: { implementation_requested: trigger.text === edit.content, target_basis: 'undetermined', requires_design_decision: true, evidence: trigger.text },
          } : {}),
        })
        return
      }
      const { ticket, referenced_messages } = await invoke('orchestrator_read', { resource: `ticket/${input.ticket_id}` })
      const { trigger } = await invoke('orchestrator_read', { resource: `trigger/${ticket.origin.triggerId}` })
      const answer = answers.get(trigger.meta.messageId)
      expect(answer).toBeDefined()
      expect(ticket.mandate.basis.rules ?? []).toEqual([])
      workers.push(ticket.id)
      if (trigger.meta.messageId === naming.message_id) {
        expect(referenced_messages).toEqual([expect.objectContaining({ text: namingContext.content })])
        await expect(invoke('orchestrator_report', { state: 'ready', summary: 'Extra '.repeat(101) })).rejects.toThrow('maximum is 100')
      } else expect(referenced_messages).toBeUndefined()
      await invoke('orchestrator_report', { state: 'ready', summary: answer!.text })
    }, 30_000); closes.push(host.close)
    const wire: FeishuWire = { verify: async () => {}, lark: async args => {
      if (args.includes('/open-apis/im/v1/messages')) return { items: [], has_more: false } as any
      if (args.includes('+messages-reply')) replies.push(args)
      return { message_id: `om_reply_${replies.length}` } as any
    }, async *events(signal, ready) {
      ready?.()
      for (const raw of [namingContext, naming, joke, bare, edit, outsider, otherGroup, naming, joke]) yield raw
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    } }
    const assets = join(f.folder, 'assets'); await mkdir(assets); await writeFile(join(assets, 'index.html'), '<html><body>fixture</body></html>')
    const open = () => CompanyServer.open({ store: f.store, scope: f.scope, installationId: 'installed', blobRoot: join(f.folder, 'objects'),
      scratch: join(f.folder, 'compute'), assets, origin: 'http://127.0.0.1:3085', port: 0, cli: 'never-invoked', wire, development: true, embedded: true,
      login: { authorizeUrl: state => `https://login.example/?state=${state}`, exchange: async () => ({ openId: 'ou_owner', tenantKey: 'test-tenant', expiresIn: 3600 }) },
      backend: async services => new NativeOfficeBackend({ ...services, context: host.context, nativeState: host.provider }) })
    const server = await open(); closes.push(() => server.stop()); await server.start()
    await until(async () => {
      if (host.failures[0]) throw host.failures[0]
      const snapshot = await server.product.snapshot('ou_owner')
      return snapshot.resultDeliveries.filter(receipt => receipt.status === 'sent').length === 2
        && [bare.content, edit.content].every(text => snapshot.events.some(event => event.text === text && event.decision === 'ignore'))
    })
    await server.stop()
    await rm(join(f.folder, 'compute'), { recursive: true, force: true })
    const next = await open(); closes.push(() => next.stop()); await next.start(); await next.runtime.idle()
    const snapshot = await next.product.snapshot('ou_owner')
    expect(snapshot.tasks).toHaveLength(2)
    expect(workers).toHaveLength(2)
    expect(host.failures).toEqual([])
    expect(replies.filter(reply => reply.includes('--text'))).toHaveLength(2)
    for (const [messageId, answer] of answers) {
      const task = snapshot.tasks.find(task => task.title === answer.title)!
      expect(task.completed).toBe(true)
      expect(await next.product.artifact('ou_owner', task.id)).toMatchObject({ body: answer.text })
      if (messageId === naming.message_id) {
        const saved = await next.artifacts.read('ou_owner', task.id)
        expect(saved.manifest.sources).toContainEqual(expect.objectContaining({ triggerId: feishuTrigger(namingContext, 'ou_bot', 'cli_test')!.id }))
      }
      expect(replies).toContainEqual(['im', '+messages-reply', '--message-id', messageId, '--text', answer.text,
        '--reply-in-thread', '--idempotency-key', expect.any(String)])
    }
    expect(snapshot.events.filter(event => event.explicitRequest && event.decision === 'accept')).toHaveLength(2)
  }, 25_000)

  it.each(['comparison', 'update'])('runs explicit work and a grounded member brief (%s), but only records unmatched signals', async scene => {
    const f = await productFixture(dialect, true); closes.push(f.close)
    await f.store.transaction(f.scope, async tx => {
      const row = (await tx.get<SettingsRecord>('settings', 'current'))!
      row.value.settings.policy.rules.push({ ...GROUP_BRIEF_RULE, instruction: LEGACY_GROUP_BRIEF_INSTRUCTION })
      await tx.put('settings', 'current', row.value, row.revision)
    })
    const title = '制定上线核对清单'
    const explicit = f.raw('sql-native', '请根据虚构材料 R1 制定上线核对清单')
    const inferred = f.raw('other-intent', '周五前要制定一份上线核对清单', { mentions: [] })
    const outside = f.raw('no-authority', explicit.content, { sender_id:'ou_outsider' })
    const comparison = scene === 'comparison'
    const context = f.raw('demo-context', comparison ? '我们考虑把讨论记录共享给同事。需求交接、项目同步、前后端联调、测试回归和发版，哪个场景更适合？'
      : '默认体验包需要联网，断网时怎么验收？', { sender_id:'ou_outsider', mentions: [] })
    const quotes = comparison ? [
      '研发只看定稿，多位产品一起磨需求时共享讨论记录或许有用。',
      '用周报跟进、群里补细节，现有做法更容易找。',
      '大家目标一致，共享接口上下文最能省对齐时间。',
      '测试同事只需用例和结果，失败时再查讨论。',
      '发版先看核对清单，有疑问再展开原话。',
    ] : ['这周默认离线启动，明天用断网机器验收导出。']
    const update = f.raw('demo-update', comparison
      ? `我对比了几个场景。需求交接：${quotes[0]}项目同步：${quotes[1]}前后端联调：${quotes[2]}测试回归：${quotes[3]}发版：${quotes[4]}`
      : `研发刚结束启动流程和文件导出的测试。结果发给了体验组，我们最后决定${quotes[0]}`, {
      sender_id:'ou_outsider', mentions: [], root_id: 'om_demo-context', parent_id: 'om_demo-context',
    })
    const brief = comparison ? [
      '1. 需求交接：研发拿定稿就够了。多位产品一起打磨需求时，共享讨论记录可能有用。',
      '2. 项目同步：用周报更新进展、群里补细节，现有做法更方便回查。',
      '3. 前后端联调：大家目标一致，共享接口上下文最能减少来回确认。',
      '4. 测试回归：先看用例和结果，失败时再查讨论。',
      '5. 发版：先看核对清单，有疑问再看原话。',
    ].join('\n') : '体验包这周默认离线启动，明天用断网机器验证导出。'
    const routerCalls: string[] = [], files: Buffer[] = [], replies: string[][] = []
    const host = await companyNativeFixture(f.store, f.scope, async (agent, invoke) => {
      const input = JSON.parse(agent.session.snapshotEvents().findLast((event: any) => event.type === 'user/message').data.content[0].text)
      if (input.candidate) {
        const text = input.candidate.triggers[0].text
        routerCalls.push(input.candidate.strength)
        const isBrief = text === update.content
        if (isBrief) {
          expect(input.referenced_messages).toEqual([expect.objectContaining({ text: context.content })])
          expect(input.rules).toContainEqual(GROUP_BRIEF_RULE)
        }
        const discussionOnly = text === context.content
        await invoke('orchestrator_eval_decide', { decision:discussionOnly ? 'ignore' : 'accept', title:isBrief ? 'Demo 进展精简汇报' : title, scope:'虚构测试',
          rule_assessments: input.rules.map((rule: { id: string }) => ({rule_id:rule.id, matched:isBrief && rule.id === 'office-brief', reason:'Synthetic assessment'})),
          ...(input.candidate.strength === 'inferred' ? { direction:{ implementation_requested:true, target_basis:'specified', requires_design_decision:false, evidence:text },
            ...(!discussionOnly && { work_signal: { kind: isBrief ? 'question-or-update' : 'request', subject: title, evidence: [{ id: input.candidate.triggers[0].id, quote: text }] } }) } : {}),
          ...(text !== inferred.content && { intent_evidence:text }), reason:'Clear work request',
          ...(text.includes('周五前') ? { delivery_time:'周五前' } : {}),
          ...(isBrief ? { delivery_time:'预计周一', acknowledgement:'不应发送接单消息', worktree_name:'demo-brief' } : {}) })
        return
      }
      const { ticket } = await invoke('orchestrator_read', { resource: `ticket/${input.ticket_id}` })
      if (ticket.mandate.basis.rules?.includes('office-brief')) {
        await expect(invoke('web_fetch', { url: 'https://example.org/' })).rejects.toThrow('denied')
        const report = { state: 'ready', summary: brief }
        await expect(invoke('orchestrator_report', report)).rejects.toThrow('先用 group-context')
        const sources = await invoke('orchestrator_read', { resource: 'group-context' })
        expect(sources.current_message).toMatchObject({ text: update.content, next_offset: null })
        expect(sources.messages.map((message: { text: string }) => message.text)).toEqual([context.content])
        const evidence = quotes.map((quote, index) => ({ line: index + 1, source_id: sources.current_message.id, quote }))
        await expect(invoke('orchestrator_report', report)).rejects.toThrow('每个正文行')
        await expect(invoke('orchestrator_report', { ...report, brief_evidence: [{ ...evidence[0], quote: '已经确认全面上线。' }] })).rejects.toThrow('逐字原话')
        await expect(invoke('orchestrator_report', { ...report, brief_evidence: [{ ...evidence[0], source_id: feishuTrigger(outside, 'ou_bot', 'cli_test')!.id, quote: outside.content }] })).rejects.toThrow('已读消息')
        await expect(invoke('orchestrator_report', { ...report, summary: 'extra '.repeat(101), brief_evidence: evidence })).rejects.toThrow('maximum is 100')
        await invoke('orchestrator_report', { ...report, brief_evidence: evidence })
      } else await invoke('orchestrator_report', { state: 'ready', summary: 'R1 · 核对测试环境。' })
    }); closes.push(() => host.close())
    const wire: FeishuWire = { verify: async () => {}, lark: async args => {
      if (args.includes('/open-apis/im/v1/messages')) return { items: [], has_more: false } as any
      if (args.includes('+messages-reply')) replies.push(args)
      return { message_id: 'om_sql_receipt' } as any
    },
      file: async (_target, _filename, bytes) => { files.push(Buffer.from(bytes)); return 'om_sql_file' },
      async *events(signal, ready) { ready?.(); yield explicit; yield inferred; yield outside; yield inferred; yield context; yield update; yield update;
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })) } }
    const assets = join(f.folder, 'sql-assets'); await mkdir(assets); await writeFile(join(assets, 'index.html'), '<html><head></head><body>fixture</body></html>')
    const server = await CompanyServer.open({ store: f.store, scope: f.scope, installationId: 'installed', blobRoot: join(f.folder, 'objects'), scratch: join(f.folder, 'sql-compute'), assets,
      origin: 'http://127.0.0.1:3085', port: 0, cli: 'never-invoked', wire, development: true, embedded: true,
      login: { authorizeUrl: state => `https://login.example/?state=${state}`, exchange: async () => ({ openId: 'ou_owner', tenantKey: 'test-tenant', expiresIn: 3600 }) },
      backend: async services => new NativeOfficeBackend({ ...services, context: host.context, nativeState: host.provider }) })
    closes.push(() => server.stop()); await server.start()
    await until(async () => files.length === 1 && replies.some(reply => reply.includes(brief)) && (await server.product.snapshot('ou_owner')).events.some(event => event.workSignal))
    await server.runtime.idle()
    expect(host.failures).toEqual([]); expect(host.agents.size).toBe(0)
    expect(files[0]!.toString()).toBe('R1 · 核对测试环境。')
    expect(routerCalls.filter(strength => strength === 'explicit')).toEqual(['explicit'])
    expect(replies.filter(reply => reply.includes('om_demo-update'))).toEqual([
      ['im', '+messages-reply', '--message-id', 'om_demo-update', '--text', brief, '--reply-in-thread', '--idempotency-key', expect.any(String)],
    ])
    const snapshot = await server.product.snapshot('ou_owner')
    expect(snapshot.tasks).toHaveLength(2)
    const manual = snapshot.tasks.find(task => task.title === title)!
    const briefTask = snapshot.tasks.find(task => task.title === 'Demo 进展精简汇报')!
    expect(manual.completed && briefTask.completed).toBe(true)
    const briefArtifact = await server.artifacts.read('ou_owner', briefTask.id)
    expect(briefArtifact.manifest.file).toBeUndefined()
    expect(briefArtifact.manifest.sources.map(source => source.triggerId)).toContain(feishuTrigger(context, 'ou_bot', 'cli_test')!.id)
    await expect(server.product.snapshot('ou_outsider')).rejects.toThrow('not authorized')
    expect(snapshot.events).toEqual(expect.arrayContaining([
      expect.objectContaining({text:explicit.content, explicitRequest:true, decision:'accept', taskIds:[manual.id]}),
      expect.objectContaining({text:inferred.content, workSignal:true, decision:'ignore', taskIds:[]}),
      expect.objectContaining({text:outside.content, actor:'ou_outsider', requestFeedback:{kind:'permission',text:expect.any(String)}, taskIds:[]}),
    ]))
    const record = await host.provider.stat(`worker-${manual.id}` as never); expect(record?.eventCount).toBeGreaterThan(0)
  }, 20_000)
  it.each([false, true])('runs source → native Session → report → file with unknown delivery=%s and reopens without resending', async uncertain => {
    const f = await productFixture(dialect, true); closes.push(f.close)
    const files: { target: unknown; bytes: Buffer }[] = [], texts: string[] = [], raw = f.raw('native', '仅用以下虚构记录整理工作总结：R1 完成整理。')
    const wire: FeishuWire = { verify: async () => {}, lark: async args => {
      if (args.includes('/open-apis/im/v1/messages')) return { items: [], has_more: false } as any
      texts.push(args[args.indexOf('--markdown') + 1]!); return { message_id: `om_receipt${texts.length}` } as any
    }, file: async (target, _filename, bytes) => { files.push({ target, bytes: Buffer.from(bytes) }); if (uncertain) throw new Error('Fixture: accepted file, response lost'); return 'om_file_receipt' },
      async *events(signal, ready) { ready?.(); yield raw; if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })) } }
    const host = nativeFixture(async (_agent, invoke) => {
      await expect(invoke('orchestrator_unregistered_plugin', {})).rejects.toThrow('denied')
      // Deliberately invoke before the native delivery flush has finished to exercise the input barrier.
      const inbox = JSON.parse(_agent.session.snapshotEvents().find((e: any) => e.type === 'user/message').data.content[0].text)
      const result = await invoke('orchestrator_read', { resource: `ticket/${inbox.ticket_id}` })
      expect(result.ticket.inputs.every((value: any) => !!value.readAt)).toBe(true)
      await invoke('orchestrator_report', { state: 'ready', summary: '已完成：完成整理。[R1]' })
    })
    const assets = join(f.folder, 'assets'); await mkdir(assets); await writeFile(join(assets, 'index.html'), '<html><head></head><body>fixture</body></html>')
    const open = () => CompanyServer.open({ store: f.store, scope: f.scope, installationId: 'installed', blobRoot: join(f.folder, 'objects'), scratch: join(f.folder, 'compute'), assets,
      origin: 'http://127.0.0.1:3085', port: 0, cli: 'never-invoked', wire, development: true,
      login: { authorizeUrl: state => `https://login.example/?state=${state}`, exchange: async () => ({ openId: 'ou_owner', tenantKey: 'test-tenant', expiresIn: 3600 }) },
      backend: async services => { const native = new NativeOfficeBackend({ ...services, context: host.context }); return { assess: async () => ({ kind: 'accept', title: 'Synthetic summary', scope: 'R1 only', reason: 'fixture' }), work: (...args) => native.work(...args), stop: (...args) => native.stop(...args), close: () => native.close() } } })
    const server = await open(); closes.push(() => server.stop()); const address = await server.start()
    await until(async () => files.length === 1)
    await server.runtime.idle()
    expect(host.failures).toEqual([]); expect(host.denied).toEqual(['orchestrator_unregistered_plugin'])
    const snapshot = await server.product.snapshot('ou_owner'), task = snapshot.tasks[0]!
    expect(snapshot.tasks).toHaveLength(1); expect(task.completed).toBe(true)
    expect(files[0]!.target).toEqual({ messageId: 'om_native', threaded: true })
    validateDocx(files[0]!.bytes)
    expect((await server.product.artifact('ou_owner', task.id)).body).toBe('已完成：完成整理。[R1]')
    expect(files[0]!.bytes.equals((await server.artifacts.read('ou_owner', task.id, 1, true)).bytes)).toBe(true)
    expect((await server.product.progress('ou_owner', task.id))).toMatchObject({ phase: uncertain ? 'pausing' : 'completed', toolCalls: 2, outputTokens: 23 })
    if (uncertain) {
      const receipt = snapshot.resultDeliveries[0]!
      expect(receipt.status).toBe('unknown'); expect(task.control.pending).toBe(1)
      await expect(server.product.handle('ou_owner', 'POST', ['tasks', task.id, 'reconcile'], {}, { kind: 'result', id: receipt.id, revision: task.control.revision, outcome: 'succeeded', evidence: 'Fixture provider lookup confirmed the original file exists.' }, 'reconcile-no-receipt')).rejects.toThrow('receipt')
      await server.product.handle('ou_owner', 'POST', ['tasks', task.id, 'reconcile'], {}, { kind: 'result', id: receipt.id, revision: task.control.revision, outcome: 'succeeded', receipt: 'om_file_receipt', evidence: 'Fixture provider lookup confirmed the original file exists.' }, 'reconcile-with-receipt')
      const after = (await server.product.snapshot('ou_owner')).tasks[0]!
      expect(after.control).toMatchObject({ mode: 'paused', pending: 0 })
    }
    const begin = await server.sessions.begin(), session = await server.sessions.callback(new URL(begin.location).searchParams.get('state')!, begin.browser, 'fixture-code')
    const response = await fetch(`http://127.0.0.1:${address.port}/orchestrator/api/loom`, { headers: { cookie: `loom_session=${session.token}` } })
    expect(response.status).toBe(200); expect((await response.json() as any).tasks[0].id).toBe(task.id)
    await server.stop(); await rm(join(f.folder, 'compute'), { recursive: true, force: true })
    const next = await open(); closes.push(() => next.stop()); await next.start(); await next.runtime.idle()
    expect((await next.product.artifact('ou_owner', task.id)).body).toContain('完成整理')
    expect((await next.product.progress('ou_owner', task.id)).outputTokens).toBe(23)
    expect(files).toHaveLength(1)
  }, 20_000)
  it('reauthorizes group context, fences a second listener and retains a failed history cursor instead of skipping events', async () => {
    const f = await productFixture(dialect, true); closes.push(f.close)
    const raw = f.raw('context', 'Other participant context', { sender_id: 'ou_observer', mentions: [] })
    const runtime = new AsyncTaskRuntime({ store: f.store, scope: f.scope, actorId: 'ou_owner', authorize: f.access.authorize,
      assess: async () => { throw new Error('Context must not start Router') }, work: async () => { throw new Error('Context must not start Worker') }, stop: async () => ({ state: 'done' }),
      delivery: { authorize: async () => {}, send: async () => { throw new Error('No sends') } } }); closes.push(() => runtime.stop())
    const wire: FeishuWire = { async *events() {}, lark: async () => ({ items: [], has_more: true } as any) }
    const source = new DurableFeishuSource({ store: f.store, scope: f.scope, access: f.access, runtime, wire, bot: { cli: 'fixture', appId: 'cli_test', botId: 'ou_bot', name: 'Fixture', brand: 'feishu' } })
    const lease = (await f.store.transaction(f.scope, tx => tx.leases.acquire('source/installed', 'first', 30_000)))!
    expect(await f.store.transaction(f.scope, tx => tx.leases.acquire('source/installed', 'second', 30_000))).toBeUndefined()
    expect(await source.ingest(raw, lease)).toBe('stored'); expect(await source.ingest(raw, lease)).toBe('duplicate')
    expect(await f.store.transaction(f.scope, tx => tx.scan('ticket'))).toEqual([])
    const signalRows = await f.store.transaction(f.scope, tx => tx.scan<any>('audit', { relation: 'signal.feishu', recent: true, limit: 10 }))
    expect(signalRows).toHaveLength(1); expect(signalRows[0]!.value).toMatchObject({ kind: 'message' })
    await expect(source.recover(lease, AbortSignal.timeout(2000))).rejects.toThrow('cursor did not advance')
    expect(await f.store.transaction(f.scope, tx => tx.get('source-state', 'history/oc_test'))).toBeUndefined()
    const containers: string[] = []
    wire.lark = async args => {
      const params = JSON.parse(args[args.indexOf('--params') + 1]!)
      containers.push(params.container_id_type)
      const message = { message_id: params.container_id_type === 'chat' ? 'om_new_root' : 'om_offline_reply', chat_id: 'oc_test', create_time: String(Date.now()), msg_type: 'text', thread_id: 'omt_new',
        ...(params.container_id_type === 'thread' ? { root_id: 'om_new_root' } : {}), sender: { id: 'ou_observer', sender_type: 'user' }, body: { content: JSON.stringify({ text: 'Offline topic context' }) } }
      return { items: [message], has_more: false } as any
    }
    await source.recover(lease, AbortSignal.timeout(2000))
    expect(containers).toEqual(['chat', 'thread'])
    const watermark = (await f.store.transaction(f.scope, tx => tx.get<{ recoveredThrough: string }>('source-state', 'history/oc_test')))!.value.recoveredThrough
    await source.ingest(f.raw('live_reply', 'A later live reply', { sender_id: 'ou_observer', mentions: [], thread_id: 'omt_live', root_id: 'om_live_root' }), lease)
    expect((await f.store.transaction(f.scope, tx => tx.get<{ recoveredThrough: string }>('source-state', 'history/oc_test')))!.value.recoveredThrough).toBe(watermark)
    await f.store.transaction(f.scope, async tx => { const row = (await tx.get<SettingsRecord>('settings', 'current'))!; row.value.settings.policy.sources.feishu!.workspace = { ...groupWorkspace(row.value.settings)!, masters: [{ id: 'ou_owner', name: 'Owner' }] }; await tx.put('settings', 'current', row.value, row.revision) })
    await expect(f.store.transaction(f.scope, tx => f.access.user(tx, 'ou_second'))).rejects.toThrow('authorized')
    await f.store.transaction(f.scope, tx => tx.leases.release(lease))
    await expect(source.ingest(raw, lease)).rejects.toThrow()
    let failFirst = true, sourceErrors = 0, sourceReady = false
    const lifetime = new AbortController(), recoveringStore: StateStore = { dialect: f.store.dialect, close: () => f.store.close(), transaction: (scope, work) => {
      if (failFirst) { failFirst = false; return Promise.reject(new Error('Fixture transient database outage')) }
      return f.store.transaction(scope, work)
    } }
    const recovering = new DurableFeishuSource({ store: recoveringStore, scope: f.scope, access: f.access, runtime,
      bot: { cli: 'fixture', appId: 'cli_test', botId: 'ou_bot', name: 'Fixture', brand: 'feishu' },
      wire: { lark: async () => ({ items: [], has_more: false } as any), async *events(_signal, ready) { ready?.() } },
      health: state => { if (state === 'error') sourceErrors++; if (state === 'ready') { sourceReady = true; lifetime.abort() } } })
    await recovering.run(lifetime.signal)
    expect(sourceErrors).toBe(1); expect(sourceReady).toBe(true)
  })
  it('batches unaddressed owner messages in one short-lived Feishu intake thread', async () => {
    const f = await productFixture(dialect, true); closes.push(f.close)
    const runtime = new AsyncTaskRuntime({ store: f.store, scope: f.scope, actorId: 'ou_owner', authorize: f.access.authorize,
      assess: async () => ({ kind: 'ignore', reason: 'fixture' }), work: async () => ({ state: 'done' as const }), stop: async () => ({ state: 'done' as const }),
      delivery: { authorize: async () => {}, send: async () => 'never' } }); closes.push(() => runtime.stop())
    const source = new DurableFeishuSource({ ...f, runtime, wire: { async *events() {}, lark: async () => ({ items: [], has_more: false }) as any }, bot: { cli: 'fixture', appId: 'cli_test', botId: 'ou_bot', name: 'Fixture', brand: 'feishu' } })
    const lease = (await f.store.transaction(f.scope, tx => tx.leases.acquire('source/installed', 'batch-test', 30_000)))!
    const first = f.raw('batch-1', '先给出记录', { mentions: [], create_time: String(Date.now()) }), second = f.raw('batch-2', '再整理成总结', { mentions: [], create_time: String(Date.now() + 500) })
    await source.ingest(first, lease); await source.ingest(second, lease)
    const threads = await f.store.transaction(f.scope, tx => tx.scan<any>('thread', { limit: 20 }))
    const batch = threads.find(row => row.id.startsWith('feishu:feishu:batch:'))
    expect(batch?.value.pending).toHaveLength(2); expect(batch?.value.evaluateAfter).toBeTruthy()
  })
  it('recovers the CLI/history image representation without changing the committed source or accepting another image', async () => {
    const f = await productFixture(dialect, true); closes.push(f.close)
    const runtime = new AsyncTaskRuntime({ store: f.store, scope: f.scope, actorId: 'ou_owner', authorize: f.access.authorize,
      assess: async () => { throw Error('Not started') }, work: async () => { throw Error('Not started') }, stop: async () => ({ state: 'done' }), delivery: { authorize: async () => {}, send: async () => 'never' } }); closes.push(() => runtime.stop())
    const timestamp = String(Date.now() - 100), raw = f.raw('picture', '[Image: img_fictional]', { create_time: timestamp, mentions: [], msg_type: 'image' })
    const message = { message_id: 'om_picture', chat_id: 'oc_test', create_time: timestamp, msg_type: 'image', sender: { id: 'ou_owner', sender_type: 'user' }, body: { content: JSON.stringify({ image_key: 'img_fictional' }) } }
    const wire: FeishuWire = { async *events() {}, lark: async () => ({ items: [message], has_more: false }) as any }
    const source = new DurableFeishuSource({ ...f, runtime, wire, bot: { cli: 'never', appId: 'cli_test', botId: 'ou_bot', name: 'Fixture', brand: 'feishu' } })
    let lease = (await f.store.transaction(f.scope, tx => tx.leases.acquire('subscription/installed', 'picture-test', 30000)))!
    expect(await source.ingest(raw, lease)).toBe('stored')
    await source.recover(lease, AbortSignal.timeout(3000))
    expect((await f.store.transaction(f.scope, tx => tx.scan<any>('trigger')))[0]!.value.text).toBe('[Image: img_fictional]')
    await f.store.transaction(f.scope, tx => tx.leases.release(lease))
    lease = (await f.store.transaction(f.scope, tx => tx.leases.acquire('subscription/installed', 'picture-recovery', 30000)))!
    expect(await source.ingest({ ...raw, content: message.body.content }, lease)).toBe('duplicate')
    await expect(source.ingest({ ...raw, content: '{"image_key":"img_another"}' }, lease)).rejects.toThrow(/changed content|different parameters/)
    await expect(source.ingest({ ...raw, content: '{"image_key":"img_fictional","caption":"extra input"}' }, lease)).rejects.toThrow(/changed content|different parameters/)
    await expect(source.ingest({ ...raw, content: message.body.content, sender_id: 'ou_second' }, lease)).rejects.toThrow(/changed content|different parameters/)
    const reverse = { ...raw, message_id: 'om_reverse', content: message.body.content }
    expect(await source.ingest(reverse, lease)).toBe('stored')
    await f.store.transaction(f.scope, tx => tx.leases.release(lease))
    lease = (await f.store.transaction(f.scope, tx => tx.leases.acquire('subscription/installed', 'picture-recovery-again', 30000)))!
    expect(await source.ingest({ ...reverse, content: raw.content }, lease)).toBe('duplicate')
  })
  it('keeps a threaded history replay idempotent after canonicalizing its root', async () => {
    const f = await productFixture(dialect, true); closes.push(f.close)
    const runtime = new AsyncTaskRuntime({ store: f.store, scope: f.scope, actorId: 'ou_owner', authorize: f.access.authorize,
      assess: async () => { throw Error('Not started') }, work: async () => { throw Error('Not started') }, stop: async () => ({ state: 'done' }), delivery: { authorize: async () => {}, send: async () => 'never' } }); closes.push(() => runtime.stop())
    const timestamp = String(Date.now() - 100), raw = f.raw('threaded-picture', '原始线程内容', { sender_id: 'ou_observer', mentions: [], create_time: timestamp, thread_id: 'omt_threaded', root_id: 'om_root' })
    const message = { message_id: 'om_threaded-picture', chat_id: 'oc_test', create_time: String(Number(timestamp) - 50), msg_type: 'text', thread_id: 'omt_threaded', root_id: 'om_root', sender: { id: 'ou_observer', sender_type: 'user' }, body: { content: JSON.stringify({ text: '历史接口的同一条消息' }) } }
    const source = new DurableFeishuSource({ ...f, runtime, wire: { async *events() {}, lark: async () => ({ items: [message], has_more: false }) as any }, bot: { cli: 'never', appId: 'cli_test', botId: 'ou_bot', name: 'Fixture', brand: 'feishu' } })
    const lease = (await f.store.transaction(f.scope, tx => tx.leases.acquire('subscription/installed', 'threaded-replay', 30000)))!
    expect(await source.ingest(raw, lease)).toBe('stored')
    await expect(source.recover(lease, AbortSignal.timeout(3000))).resolves.toBeUndefined()
  })
})

import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { summaryProjectRows } from '../../src/app/summary-project-rows.ts'
import { ReportOutputLimit } from '../../src/state/report-batches.ts'
import { KV } from '../../src/kv.ts'
import { FeishuLogin } from '../../src/state/auth.ts'
import { GroupSummaries, nextSummaryRun } from '../../src/state/group-summaries.ts'
import { productFixture, testURL } from './fixtures/product.ts'

const owner = { actor:'ou_owner', tenantKey:'test-tenant' }
const other = { ...owner, actor:'ou_second' }
const latest = 'NovemberReport'
const old = 'OctoberReport'
const appended = 'DecemberReport'
const later = 'FollowingReport'
const unrelated = 'ProjectBudget'
const undated = ['UndatedReportA','UndatedReportB']
const directory = 'Directory123'
const wiki = 'DirectoryWiki'
const latestWiki = 'NovemberWiki'
const shiftedMember = 'MemberReport0'
const subscriptionJob = 'summary-subscription.sync'
const doc = (id: string) => 'https://example.feishu.cn/docx/' + id
const wikiUrl = (id: string) => 'https://example.feishu.cn/wiki/' + id

it('schedules Monday at 15:00 Beijing time before the slot and the following week at the slot', () => {
  const schedule = { cadence:'weekly',day:1,time:'15:00' } as const
  expect(nextSummaryRun(schedule,Date.parse('2026-12-07T06:59:59Z'))).toBe(Date.parse('2026-12-07T07:00:00Z'))
  expect(nextSummaryRun(schedule,Date.parse('2026-12-07T07:00:00Z'))).toBe(Date.parse('2026-12-14T07:00:00Z'))
})

const dialects = testURL ? ['sqlite','postgres'] as const : ['sqlite'] as const
for (const dialect of dialects) describe(dialect, () => {
  it('imports a Wiki directory by its child pages and selects actual report periods on one board', async () => {
    const f = await productFixture(dialect)
    const root = 'WikiEntry123', rootDoc = 'WikiEntryDocument', leaf = 'WikiLeaf123', leafDoc = 'StandaloneDocument'
    const current = 'CurrentPeriodDoc', earlier = 'EarlierPeriodDoc', newDoc = 'NewPeriodDocument', linked = 'BodyOnlyReportDoc'
    const child = (node_token: string, obj_token: string, title: string, obj_type = 'docx') =>
      ({ node_token,obj_type,obj_token,title })
    const pages: string[] = [], reads: string[] = [], turns: string[] = []
    let changed = false, incomplete = false, incompleteRoot = false, denied = false
    const ok = (data: unknown) => Response.json({code:0,data})
    const login = new FeishuLogin({
      appId:'cli_test',appSecret:async()=> 'fixture-app',redirectUri:'https://loom.example/auth/callback',
      request:async (input,options)=>{
        const url = new URL(String(input))
        expect(url.origin).toBe('https://open.feishu.cn')
        if (url.pathname.endsWith('/oauth/token')) return Response.json({code:0,access_token:'fixture-access',
          expires_in:3600,refresh_token:'fixture-refresh',refresh_token_expires_in:36000,scope:'docx:document:readonly wiki:wiki:readonly offline_access'})
        if (url.pathname.endsWith('/user_info')) return ok({open_id:owner.actor,tenant_key:owner.tenantKey})
        expect(options?.headers).toEqual({authorization:'Bearer fixture-access'})
        if (url.pathname==='/open-apis/wiki/v2/spaces/get_node') {
          const token = url.searchParams.get('token')
          if (token===leaf) return ok({node:{...child(leaf,leafDoc,'独立周报'),space_id:'12345',has_child:false}})
          if (token==='RetiredWiki') return new Response(null,{status:403})
          expect([root,'WikiAlias123','LegacyWiki','OtherWiki']).toContain(token)
          return ok({node:{...child(token==='OtherWiki' ? token : root,rootDoc,'合成产品周报入口'),space_id:'12345',has_child:true}})
        }
        if (url.pathname==='/open-apis/wiki/v2/spaces/12345/nodes') {
          expect([root,'OtherWiki']).toContain(url.searchParams.get('parent_node_token'))
          expect(url.searchParams.get('page_size')).toBe('50')
          const cursor = url.searchParams.get('page_token') ?? ''
          pages.push(cursor)
          if (!cursor) return ok({items:[child('CurrentNode',current,'2026-12-07')],has_more:true,page_token:'page + 2'})
          expect(cursor).toBe('page + 2')
          if (incomplete) return ok({items:[],has_more:true,page_token:cursor})
          return ok({items:[
            child('EarlierNode',earlier,'2026-11-23 – 2026-11-27'),
            child('ShortcutNode',current,'2026-12-07'),
            child('SheetNode','BudgetSheet','预算','sheet'),
            ...(changed ? [child('NewPeriodNode',newDoc,'2026-12-07')] : []),
          ],has_more:false})
        }
        const id = url.pathname.split('/')[5]!
        if (url.pathname.endsWith('/'+leafDoc)) return ok({document:{title:'独立周报'}})
        if (url.pathname.endsWith('/'+rootDoc)) return ok({document:{title:'合成产品周报入口'}})
        if (url.pathname.endsWith('/'+linked)) return ok({document:{title:'2026-11-16 周报'}})
        if (id===rootDoc && url.pathname.endsWith('/blocks')) {
          if (incompleteRoot) return ok({items:[],has_more:true})
          return ok({items:[{text:{elements:[{mention_doc:{url:doc(linked),title:'2026-11-16 周报'}}]}}],has_more:false})
        }
        expect(url.pathname).toBe('/open-apis/docx/v1/documents/'+id+'/raw_content')
        reads.push(id)
        if (id===earlier && denied) return new Response(null,{status:403})
        const contents: Record<string,string> = {
          [current]:'报告周期 2026-11-30 – 2026-12-04\n灯塔项目：'+(changed ? '修订版' : '初稿'),
          [earlier]:'灯塔项目：历史一期', [newDoc]:'灯塔项目：新增一期', [leafDoc]:'灯塔项目：独立文档',
          [rootDoc]:'灯塔项目：目录说明\n2026-11-30 周报 '+doc(current),
          [linked]:'灯塔项目：'+(changed ? '正文目录修订' : '正文目录初稿'),
        }
        expect(contents[id]).toBeDefined()
        return ok({content:contents[id]})
      },
    })
    const service = new GroupSummaries({
      store:f.store,scope:f.scope,documents:login,directory:{choices:async()=>[],resolve:async()=>{throw Error('Unexpected group access')}},
      turn:async ({schema,data,validate})=>{
        await validate()
        const { sourceId,text } = data as {sourceId:string;text:string}
        turns.push(text)
        return schema.parse({projects:[{name:'灯塔项目',items:[
          {title:'同步',status:'progress',text,evidence:[{id:sourceId,text:text.split('\n').at(-1)}]},
        ]}]})
      },
    })
    const importWiki = async (token: string, options: { subscribe?: boolean } = {}) => {
      const result = await service.importReport(owner,'browser',{source:'feishu',url:wikiUrl(token),...options},token)
      if ('id' in result) return result
      const query = new URL(result.location).searchParams
      expect(query.get('scope')?.split(' ').includes('offline_access')).toBe(options.subscribe===true)
      const state = query.get('state')!.slice('summary-import.'.length)
      return service.finishDocumentImport(owner,'browser',state,'fixture-code',async()=>{})
    }
    try {
      const standalone = await importWiki(leaf)
      expect((await service.report(owner,standalone.id)).delegation.subscription).toBeUndefined()
      const oneShot = await importWiki(root,{subscribe:false})
      expect((await service.report(owner,oneShot.id)).delegation.subscription).toBeUndefined()
      expect(pages).toEqual([])
      expect(reads).toEqual([leafDoc,rootDoc])
      reads.length = 0
      const { id } = await importWiki(root,{subscribe:true})
      const key = KV.groupSummaries.config(id)
      // Existing subscriptions stored only the resolved cloud-document ID.
      const useLegacyEntryId = (token = root) => f.store.transaction(f.scope,async tx=>{
        const rows = await tx.scan<{subscription:{entryId:string;document:{kind:string;token:string;url:string}}}>('kv',{textFields:{id},includeIndex:true})
        const row = rows.find(item=>item.id===key)!
        await tx.put('kv',key,{...row.value,subscription:{...row.value.subscription,entryId:rootDoc,
          document:{kind:'wiki',token,url:wikiUrl(token)}}},row.revision,row.index)
      })
      await useLegacyEntryId('LegacyWiki')
      expect(await importWiki('WikiAlias123',{subscribe:true})).toEqual({id})
      await useLegacyEntryId()
      const wait = async (status: 'synced' | 'failed', previous?: string) => {
        for (let attempt=0;attempt<160;attempt++) {
          const value = await service.report(owner,id)
          if (value.delegation.subscription?.status===status && value.delegation.subscription.checkedAt!==previous) return value
          await delay(25)
        }
        throw Error('Expected Wiki synchronization to settle')
      }
      service.start()
      const first = await wait('synced')
      expect(pages).toEqual(['','page + 2'])
      expect(reads).toEqual([current,earlier,rootDoc,linked])
      expect(first.delegation.subscription?.wikiCounts).toEqual({children:4,documents:2,read:2})
      expect(first.periods?.map(period=>period.date)).toEqual(['2026-11-30','2026-11-23','2026-11-16'])
      expect(first.report?.sources[0]).toMatchObject({
        url:wikiUrl('CurrentNode'),text:expect.stringContaining('初稿'),period:{start:'2026-11-30',end:'2026-12-04'},
      })
      const historicalId = first.periods![1]!.id
      const historical = (await service.report(owner,id,undefined,historicalId)).report
      expect(historical?.sources[0]).toMatchObject({text:'灯塔项目：历史一期',url:wikiUrl('EarlierNode')})
      const linkedId = first.periods![2]!.id
      const previousLinked = (await service.report(owner,id,undefined,linkedId)).report
      expect(previousLinked?.sources[0]).toMatchObject({text:'灯塔项目：正文目录初稿',url:doc(linked)})

      changed = true
      incompleteRoot = true
      await f.store.transaction(f.scope,async tx=>{
        const row = (await tx.get<{nextRun:string}>('kv',key))!
        const job = (await tx.jobs.get(subscriptionJob,id))!
        await tx.put('kv',key,{...row.value,nextRun:new Date(await tx.now()-1).toISOString()},row.revision,row.index)
        await tx.jobs.enqueue(subscriptionJob,id,job.value)
      })
      const partialLinks = await wait('failed',first.delegation.subscription?.checkedAt)
      expect(partialLinks.delegation.lastFailure).toContain('正文链接未能完整核验')
      expect(partialLinks.delegation.subscription?.wikiCounts).toEqual({children:5,documents:3,read:3})
      expect(partialLinks.report?.sources[0]?.text).toBe('灯塔项目：新增一期')
      expect((await service.report(owner,id,undefined,linkedId)).report).toEqual(previousLinked)
      incompleteRoot = false
      await service.updateSubscription(owner,id,{action:'refresh'},'retry-root-links')
      const auto = await wait('synced',partialLinks.delegation.subscription?.checkedAt)
      expect(auto.delegation.subscription?.wikiCounts).toEqual({children:5,documents:3,read:3})
      expect(auto.periods?.map(period=>period.date)).toEqual(['2026-12-07','2026-11-30','2026-11-23','2026-11-16'])
      expect(auto.report?.sources[0]?.text).toBe('灯塔项目：新增一期')
      expect((await service.report(owner,id,undefined,first.report!.id)).report?.sources[0]?.text).toContain('修订版')
      expect((await service.report(owner,id,undefined,linkedId)).report?.sources[0]?.text).toContain('正文目录修订')
      expect(turns.filter(text=>text==='灯塔项目：历史一期')).toHaveLength(1)

      incomplete = true
      await useLegacyEntryId()
      await service.updateSubscription(owner,id,{action:'refresh'},'incomplete-wiki-page')
      const partial = await wait('failed',auto.delegation.subscription?.checkedAt)
      expect(partial.periods).toEqual(auto.periods)
      expect(partial.delegation.subscription?.wikiCounts).toBeUndefined()
      const stored = await f.store.transaction(f.scope,tx=>tx.get<{subscription:{entryId:string}}>('kv',key))
      expect(stored?.value.subscription.entryId).toBe(rootDoc)
      incomplete = false
      denied = true
      await service.updateSubscription(owner,id,{action:'refresh'},'unreadable-child')
      const unreadable = await wait('failed',partial.delegation.subscription?.checkedAt)
      expect(unreadable.delegation.subscription?.wikiCounts).toEqual({children:5,documents:3,read:2})
      expect((await service.report(owner,id,undefined,historicalId)).report).toEqual(historical)
      expect(await importWiki(root,{subscribe:true})).toEqual({id})
      expect(await importWiki('WikiAlias123',{subscribe:true})).toEqual({id})
      expect((await service.board(owner)).delegations.filter(board=>board.subscription).map(board=>board.id)).toEqual([id])
      await useLegacyEntryId('RetiredWiki')
      expect((await importWiki('OtherWiki',{subscribe:true})).id).not.toBe(id)
    } finally {
      await service.stop()
      await f.close()
    }
  }, 15_000)

  it('backfills all pages, coalesces aliases, resumes automatic sync and keeps history on failure', async () => {
    const f = await productFixture(dialect), scope = {...f.scope,spaceId:'weekly-reports'}
    const drafts = new Map([[old,'旧版'],[latest,'首稿'],[unrelated,'项目预算不应进入周报']])
    for (let i=0;i<33;i++) drafts.set('MemberReport'+i,'成员周报')
    const rawReads = new Set<string>()
    let denied = '', refreshes = 0, turns = 0, identity = owner.actor, store = f.store
    let offlineAccess = true, incompleteDirectory = false, incompleteReport = false, emptySynthesis = false
    let omitEdited = false, includeParent = false, recovered = false, aliasLatest = false, moveMember = false
    let latestDate = '2026-11-23 – 2026-11-27'
    let laterDate = '2026-12-14', laterResult: 'ok' | 'failed' | 'empty' | 'limit' = 'ok'
    const links = (ids: string[]) => ({text:{elements:ids.map(id=>({mention_doc:{
      url:aliasLatest && id===latest ? wikiUrl(latestWiki) : doc(id),title:id+' 周报',
    }}))}})
    const listing = (ids: string[], date: string) => [
      {heading2:{elements:[{text_run:{content:date}}]}},
      links(ids),
    ]
    const login = new FeishuLogin({
      appId:'cli_test',appSecret:async()=> 'fixture-app',redirectUri:'https://loom.example/auth/callback',
      request:async (input,options)=>{
        const url = new URL(String(input)), parts = url.pathname.split('/'), action = parts.at(-1), id = parts[5]!
        expect(url.origin).toBe('https://open.feishu.cn')
        if (action==='token') {
          const grant = JSON.parse(String(options?.body))
          if (grant.refresh_token==='fixture-used-refresh') return Response.json({code:20073},{status:400})
          if (grant.grant_type==='refresh_token') refreshes++
          return Response.json({code:0,access_token:'fixture-access',expires_in:refreshes ? 3600 : 30,
            ...(offlineAccess && {refresh_token:'fixture-refresh',refresh_token_expires_in:36000}),
            scope:'docx:document:readonly wiki:wiki:readonly' + (offlineAccess ? ' offline_access' : '')})
        }
        if (action==='user_info') return Response.json({code:0,data:{open_id:identity,tenant_key:owner.tenantKey}})
        if (action==='get_node') return Response.json({code:0,data:{node:{obj_type:'docx',
          obj_token:url.searchParams.get('token')===latestWiki ? latest : directory,
          has_child:false,
        }}})
        if (action==='blocks') {
          if (id!==directory) {
            if (incompleteReport && url.searchParams.has('page_token')) return new Response(null,{status:403})
            return Response.json({code:0,data:{items:[],has_more:incompleteReport,page_token:'report-table'}})
          }
          if (url.searchParams.has('page_token')) {
            if (incompleteDirectory) return new Response(null,{status:403})
            const june = [...drafts.keys()].filter(id=>id.startsWith('Member') && (!moveMember || id!==shiftedMember))
            return Response.json({code:0,data:{items:[
              ...listing([old],'2026-10-26 – 2026-10-30'),...listing(june,'2026-06-01'),
              ...(moveMember ? listing([shiftedMember],'2026-06-08') : []),
            ]}})
          }
          return Response.json({code:0,data:{has_more:true,page_token:'earlier',items:[
            ...listing([latest,unrelated],latestDate),
            ...(drafts.has(appended) ? listing([appended],'2026-12-07 – 2026-12-11') : []),
            ...(drafts.has(later) ? listing([later],laterDate) : []),
          ]}})
        }
        if (id===denied || id===undated[0] && !recovered) return new Response(null,{status:403})
        if (action==='raw_content') {
          rawReads.add(id)
          if (undated.includes(id) && !recovered) return new Response(null,{status:403})
          const period = undated.includes(id) ? '2026-12-21 – 2026-12-25 周报\n' : ''
          const text = id===directory ? ['产品部周报',...undated.filter(id=>drafts.has(id)).map(doc)].join('\n')
            : period+'灯塔项目：'+drafts.get(id)
          return Response.json({code:0,data:{content:text}})
        }
        if (id===directory || drafts.has(id)) {
          const title = id===directory ? '产品部周报' : id===unrelated ? '项目预算' : id+' 周报'
          return Response.json({code:0,data:{document:{title}}})
        }
        throw Error('Unexpected Feishu request')
      },
    })
    const makeService = () => new GroupSummaries({
      store,scope,documents:login,
      directory:{choices:async()=>[],resolve:async()=>{throw Error('Subscription must not access group data')}},
      turn:async ({schema,data,validate})=>{
        await validate()
        turns++
        if (emptySynthesis) return schema.parse({projects:[]})
        const input = data as {sourceId:string;text:string;sources?:{id:string;text:string}[];knownProjects?:{name:string}[]}
        const evidence = input.sources?.[0] ?? {id:input.sourceId,text:input.text}
        if (evidence.text.includes('跨年周报')) {
          if (laterResult==='limit') throw new ReportOutputLimit()
          if (laterResult==='failed') throw Error('Fixture synthesis unavailable')
          if (laterResult==='empty') return schema.parse({projects:[]})
        }
        const names = omitEdited ? ['海鸥项目'] : includeParent && evidence.text.includes('海鸥项目') ? ['灯塔项目','海鸥项目'] : ['灯塔项目']
        return schema.parse({projects:names.map(name=>({name,items:[
          {title:'同步',status:'progress',text:evidence.text,evidence:[{id:evidence.id,text:evidence.text}]},
        ]})),...(input.knownProjects && {maintenance:names.includes('灯塔项目') ? [{
          project:'灯塔项目',anchor:'灯塔项目',kind:'project',name:'灯塔项目',certainty:'confirmed',
          newProject:!input.knownProjects.some(project=>project.name==='灯塔项目'),fields:{progress:evidence.text},
          source:evidence.id,quotes:[evidence.text],
        }] : []})})
      },
    })
    let service = makeService()
    const begin = async (url: string, requestId: string) => {
      const result = await service.importReport(owner,'browser',{source:'feishu',url,subscribe:true},requestId)
      if ('id' in result) throw Error('Expected authorization')
      const location = new URL(result.location)
      expect(location.searchParams.get('scope')).toContain('offline_access')
      return location.searchParams.get('state')!.split('.')[1]!
    }
    const finish = (state: string) => service.finishDocumentImport(owner,'browser',state,'fixture-code',async()=>{})
    try {
      expect(await service.board(owner)).toMatchObject({ documentImport:true, weeklyReportSubscription:true })
      await expect(login.refreshBase('fixture-used-refresh')).rejects.toMatchObject({issue:'expired'})
      offlineAccess = false
      await expect(finish(await begin(doc(directory),'no-offline-access'))).rejects.toThrow('离线访问授权')
      expect((await service.board(owner)).delegations).toHaveLength(0)
      offlineAccess = true
      const first = await begin(wikiUrl(wiki),'first')
      const alias = await begin(doc(directory),'alias')
      const mismatch = await begin(doc(directory),'wrong-account')
      identity = other.actor
      await expect(finish(mismatch)).rejects.toThrow('account')
      identity = owner.actor
      const { id } = await finish(first)
      expect(await finish(alias)).toEqual({id})
      expect(await service.importReport(owner,'browser',{source:'feishu',url:doc(directory)+'?from=share',subscribe:true},'repeat')).toEqual({id})
      const key = KV.groupSummaries.config(id)
      const wait = async (status: 'synced' | 'failed', previous?: string, boardId = id) => {
        for (let attempt=0;attempt<160;attempt++) {
          const value = await service.report(owner,boardId)
          if (value.delegation.subscription?.status===status && value.delegation.subscription.checkedAt!==previous) return value
          await delay(25)
        }
        throw Error('Expected weekly report synchronization to settle')
      }
      service.start()
      const firstSync = await wait('synced')
      expect(await service.importReport(owner,'browser',{source:'feishu',url:doc(directory),subscribe:true},'direct-after-sync')).toEqual({id})
      expect(refreshes).toBe(1)
      expect(firstSync.delegation).toMatchObject({time:'15:00',day:1,imported:{title:'产品部周报'}})
      expect(firstSync.report?.sources[0]).toMatchObject({url:doc(latest),text:'灯塔项目：首稿'})
      expect(firstSync.delegation.weeklyProjects).toBe(true)
      const firstLedger = await service.weeklyProjects(owner,id)
      expect(firstLedger.projects).toMatchObject([{name:'灯塔项目',fields:{progress:'灯塔项目：首稿'}}])
      expect(rawReads.has(unrelated)).toBe(false)
      expect(firstSync.periods?.map(period=>period.date)).toEqual(['2026-11-23','2026-10-26','2026-06-01'])
      const oldest = await service.report(owner,id,undefined,firstSync.periods![2]!.id)
      expect(oldest.report?.sources).toHaveLength(33)
      expect((await service.board(owner)).delegations).toHaveLength(1)
      expect(JSON.stringify(await service.board(owner))).not.toContain('fixture-refresh')
      await expect(service.report(other,id)).rejects.toThrow('看板不存在')
      await expect(service.updateSubscription(other,id,{action:'refresh'},'foreign')).rejects.toThrow('看板不存在')

      // Make the independent credential renewal due well before the next report.
      const renewAt = await store.transaction(scope,async tx=>{
        const row = (await tx.get<{subscription:{renewAt:number;renewing?:boolean}}>('kv',key))!
        const job = (await tx.jobs.get(subscriptionJob,id))!
        expect(job.due).toBeLessThanOrEqual(row.value.subscription.renewAt+50)
        const at = await tx.now()-1
        await tx.put('kv',key,{...row.value,subscription:{...row.value.subscription,renewAt:at}},row.revision,row.index)
        await tx.jobs.enqueue(subscriptionJob,id,job.value)
        return at
      })
      for (let attempt=0;attempt<160;attempt++) {
        const current = await store.transaction(scope,tx=>tx.get<{subscription:{renewAt:number}}>('kv',key))
        if (current!.value.subscription.renewAt>renewAt) break
        await delay(25)
      }
      expect(refreshes).toBe(2)
      expect(turns).toBe(3)
      expect(await service.report(owner,id)).toEqual(firstSync)

      const updated = await service.updateSubscription(owner,id,{action:'schedule',revision:firstSync.delegation.revision,time:'16:30'},'schedule')
      expect(updated.nextRun.endsWith('T08:30:00.000Z')).toBe(true)
      const firstReport = firstSync.report!
      const projectId = firstReport.projects[0]!.id
      await service.editProgress(owner,id,{reportId:firstReport.id,projectId,revision:0,text:'人工补充'},'edit')
      await service.stop()
      // Bring the persisted schedule forward before closing the original process.
      const scheduled = await store.transaction(scope,async tx=>{
        const row = (await tx.get<object>('kv',key))!
        const job = (await tx.jobs.get(subscriptionJob,id))!
        const due = await tx.now()+200
        await tx.put('kv',key,{...row.value,nextRun:new Date(due).toISOString()},row.revision,row.index)
        await tx.jobs.enqueue(subscriptionJob,id,job.value,200)
        return await tx.jobs.get(subscriptionJob,id)
      })
      await store.close()
      drafts.set(latest,'修订')
      drafts.set(appended,'新一期')
      store = await f.open()
      expect(await store.transaction(scope,tx=>tx.jobs.get(subscriptionJob,id))).toEqual(scheduled)
      service = makeService()
      service.start()
      const auto = await wait('synced',firstSync.delegation.subscription!.checkedAt)
      expect(auto.periods?.map(p=>p.date)).toEqual(['2026-12-07','2026-11-23','2026-10-26','2026-06-01'])
      expect(auto.report?.sources[0]?.url).toBe(doc(appended))
      const revised = (await service.report(owner,id,undefined,firstReport.id)).report!
      expect(revised.projects[0]?.items[0]?.text).toBe('灯塔项目：修订')
      expect(revised.progressEdits?.[0]?.text).toBe('人工补充')
      const ledger = await service.weeklyProjects(owner,id)
      expect(ledger.projects).toMatchObject([{id:firstLedger.projects[0]!.id,fields:{progress:'灯塔项目：新一期'}}])
      expect((await service.weeklyProjectHistory(owner,id)).events).toEqual(expect.arrayContaining([
        expect.objectContaining({projectId:firstLedger.projects[0]!.id,action:'updated',source:expect.objectContaining({
          url:doc(appended),period:{start:'2026-12-07',end:'2026-12-11'},
        })}),
      ]))
      expect(turns).toBe(5)

      denied = latest
      await service.updateSubscription(owner,id,{action:'refresh'},'denied')
      const failed = await wait('failed',auto.delegation.subscription!.checkedAt)
      expect(failed.periods?.[1]).toMatchObject({status:'failed',urls:[doc(latest)],reportId:firstReport.id})
      expect(failed.delegation.lastFailure).toContain('未能读取')
      expect((await service.report(owner,id,undefined,firstReport.id)).report).toEqual(revised)
      expect(await service.weeklyProjects(owner,id)).toEqual(ledger)
      denied = directory
      await service.updateSubscription(owner,id,{action:'refresh'},'directory-denied')
      const directoryFailure = await wait('failed',failed.delegation.subscription!.checkedAt)
      expect(directoryFailure.periods).toEqual(failed.periods)
      denied = ''
      await service.updateSubscription(owner,id,{action:'refresh'},'retry')
      const retry = await wait('synced',directoryFailure.delegation.subscription!.checkedAt)
      expect(retry.periods?.[1]).toMatchObject({status:'synced',reportId:firstReport.id})
      expect(turns).toBe(5)

      drafts.set(later,'更晚一期')
      incompleteDirectory = true
      await service.updateSubscription(owner,id,{action:'refresh'},'incomplete-directory')
      const incomplete = await wait('failed',retry.delegation.subscription!.checkedAt)
      expect(incomplete.delegation.lastFailure).toContain('目录未能完整读取')
      expect(incomplete.periods).toEqual(retry.periods)
      expect(rawReads.has(later)).toBe(false)
      expect(turns).toBe(5)

      incompleteDirectory = false
      drafts.delete(later)
      incompleteReport = true
      drafts.set(latest,'项目表更新\n跟进人')
      await service.updateSubscription(owner,id,{action:'refresh'},'incomplete-member-table')
      const incompleteTable = await wait('failed',incomplete.delegation.subscription!.checkedAt)
      expect(incompleteTable.periods?.find(period=>period.reportId===firstReport.id)?.status).toBe('failed')
      expect((await service.report(owner,id,undefined,firstReport.id)).report).toEqual(revised)
      expect(turns).toBe(5)

      incompleteReport = false
      emptySynthesis = true
      drafts.set(latest,'无法整理的修改')
      await service.updateSubscription(owner,id,{action:'refresh'},'empty-synthesis')
      const empty = await wait('failed',incompleteTable.delegation.subscription!.checkedAt)
      expect(empty.delegation.lastFailure).toContain('已保留原报告和编辑')
      expect((await service.report(owner,id,undefined,firstReport.id)).report).toEqual(revised)
      expect(turns).toBe(6)

      emptySynthesis = false
      omitEdited = true
      latestDate = '2026-11-30 – 2026-12-04'
      drafts.set(latest,'有修改，海鸥项目完成验收')
      await service.updateSubscription(owner,id,{action:'refresh'},'missing-edited-project')
      const missingEdited = await wait('failed',empty.delegation.subscription!.checkedAt)
      expect(missingEdited.delegation.lastFailure).toContain('遗漏了有人工编辑的项目')
      expect(missingEdited.periods?.find(period=>period.reportId===firstReport.id)).toMatchObject({date:'2026-11-23',status:'failed'})
      expect(missingEdited.periods?.some(period=>period.date==='2026-11-30')).toBe(false)
      expect((await service.report(owner,id,undefined,firstReport.id)).report).toEqual(revised)

      omitEdited = false
      drafts.set(undated[0]!,'补读周报')
      await service.updateSubscription(owner,id,{action:'refresh'},'unreadable-undated')
      const unavailable = await wait('failed',missingEdited.delegation.subscription!.checkedAt)
      expect(unavailable.delegation.lastFailure).toContain('目录文档未能读取')
      expect(unavailable.periods?.map(period=>period.id)).toEqual(retry.periods?.map(period=>period.id))
      expect(unavailable.periods?.find(period=>period.reportId===firstReport.id)).toMatchObject({date:'2026-11-30',status:'synced'})
      const refreshed = (await service.report(owner,id,undefined,firstReport.id)).report
      expect(refreshed?.projects[0]?.items[0]?.text).toBe('灯塔项目：有修改，海鸥项目完成验收')
      expect(refreshed?.progressEdits?.[0]?.text).toBe('人工补充')

      drafts.set(undated[1]!,'补读周报')
      await service.updateSubscription(owner,id,{action:'refresh'},'two-unreadable-reports')
      const unavailableAgain = await wait('failed',unavailable.delegation.subscription!.checkedAt)
      expect(unavailableAgain.periods).toEqual(unavailable.periods)
      recovered = true
      await service.updateSubscription(owner,id,{action:'refresh'},'recovered-undated')
      const restored = await wait('synced',unavailableAgain.delegation.subscription!.checkedAt)
      expect(restored.periods).toHaveLength(retry.periods!.length+1)
      expect(restored.periods?.[0]).toMatchObject({date:'2026-12-21',status:'synced',urls:undated.map(doc)})
      expect(restored.report?.sources.map(source=>source.url)).toEqual(undated.map(doc))

      includeParent = true
      drafts.set(latest,'新进展，海鸥项目完成验收')
      await service.updateSubscription(owner,id,{action:'refresh'},'two-projects')
      const twoProjects = await wait('synced',restored.delegation.subscription!.checkedAt)
      const editable = (await service.report(owner,id,undefined,firstReport.id)).report!
      const parent = editable.projects.find(project=>project.name==='海鸥项目')!
      await service.editRow(owner,id,{reportId:firstReport.id,projectId,revision:1,fields:{
        name:'灯塔项目',responsible:'',progress:'人工补充',blocker:'',next:'',evidence:[editable.sources[0]!.id],evidenceNote:'',
        parentProjectId:parent.id,
      }},'parent-placement')

      drafts.set(latest,'项目材料有更新，海鸥项目仍已验收')
      await service.updateSubscription(owner,id,{action:'refresh'},'refresh-manual-placement')
      const placed = await wait('synced',twoProjects.delegation.subscription!.checkedAt)
      const placedReport = (await service.report(owner,id,undefined,firstReport.id)).report!
      expect(summaryProjectRows(placedReport)).toMatchObject([{root:{values:{name:'海鸥项目'}},children:[{
        entry:{id:projectId},values:{name:'灯塔项目',progress:'人工补充'},
      }]}])

      aliasLatest = true
      await service.updateSubscription(owner,id,{action:'refresh'},'wiki-alias-replaces-docx')
      const aliased = await wait('synced',placed.delegation.subscription!.checkedAt)
      const aliasedReport = (await service.report(owner,id,undefined,firstReport.id)).report!
      expect(aliasedReport.sources[0]).toMatchObject({id:placedReport.sources[0]!.id,url:wikiUrl(latestWiki)})
      expect(aliasedReport.progressEdits).toEqual(placedReport.progressEdits)

      await service.remove(owner,id,{revision:aliased.delegation.revision},'remove')
      expect((await service.board(owner)).delegations).toEqual([])
      expect(await store.transaction(scope,tx=>tx.jobs.get(subscriptionJob,id))).toBeUndefined()
      const {id:replacement} = await finish(await begin(doc(directory),'subscribe-again'))
      expect(replacement).not.toBe(id)
      const subscribed = await wait('synced',undefined,replacement)
      const period = subscribed.periods?.find(period=>period.date==='2026-11-30')!
      const replacementReport = (await service.report(owner,replacement,undefined,period.id)).report!
      expect(summaryProjectRows(replacementReport).map(row=>row.root.values.name)).toEqual(['灯塔项目','海鸥项目'])

      const june = subscribed.periods!.find(period=>period.date==='2026-06-01')!
      const originalJune = await service.report(owner,replacement,undefined,june.id)
      moveMember = true
      denied = shiftedMember
      await service.updateSubscription(owner,replacement,{action:'refresh'},'moved-member-unreadable')
      const moved = await wait('failed',subscribed.delegation.subscription!.checkedAt,replacement)
      expect(moved.periods?.find(period=>period.id===june.id)?.status).toBe('failed')
      expect(moved.periods?.find(period=>period.date==='2026-06-08')?.status).toBe('failed')
      expect((await service.report(owner,replacement,undefined,june.id)).report).toEqual(originalJune.report)

      denied = ''
      laterDate = '2026-12-28'
      drafts.set(later,'跨年周报，例行维护')
      laterResult = 'failed'
      await service.updateSubscription(owner,replacement,{action:'refresh'},'latest-period-failed')
      const failedLatest = await wait('failed',moved.delegation.subscription!.checkedAt,replacement)
      const badPeriod = failedLatest.periods![0]!
      const lastGood = subscribed.report!
      expect(badPeriod).toMatchObject({date:laterDate,status:'failed',reason:expect.stringContaining('无法整理')})
      expect(failedLatest.selectedPeriod).toBe(lastGood.id)
      expect(failedLatest.report?.id).toBe(lastGood.id)
      expect((await service.board(owner)).delegations[0]!.latest).toBe(lastGood.id)
      expect((await service.report(owner,replacement,undefined,badPeriod.id)).report?.sources[0]?.text).toContain('例行维护')

      laterResult = 'empty'
      await service.updateSubscription(owner,replacement,{action:'refresh'},'latest-period-empty-success')
      const emptyLatest = await wait('synced',failedLatest.delegation.subscription!.checkedAt,replacement)
      expect(emptyLatest.selectedPeriod).toBe(badPeriod.id)
      expect(emptyLatest.report?.id).toBe(badPeriod.id)
      expect(emptyLatest.report?.projects).toEqual([])
      expect(emptyLatest.report?.sources[0]?.text).toContain('例行维护')

      laterResult = 'failed'
      drafts.set(later,'跨年周报，例行维护补充')
      const actualTimeout = AbortSignal.timeout.bind(AbortSignal)
      const timeout = vi.spyOn(AbortSignal,'timeout').mockImplementation(ms=>ms===360_000
        ? AbortSignal.abort(new DOMException('Test deadline expired','TimeoutError')) : actualTimeout(ms))
      try {
        await service.updateSubscription(owner,replacement,{action:'refresh'},'latest-period-timeout')
        const retainedLatest = await wait('failed',emptyLatest.delegation.subscription!.checkedAt,replacement)
        const reason = '拾序整理超时（单次上限 360 秒）。请重试同步。'
        expect(retainedLatest.periods![0]).toMatchObject({id:badPeriod.id,status:'failed',reason})
        expect(retainedLatest.delegation.lastFailure).toBe(reason)
        expect(retainedLatest.selectedPeriod).toBe(badPeriod.id)
        expect(retainedLatest.report).toEqual(emptyLatest.report)
      } finally { timeout.mockRestore() }

      laterResult = 'limit'
      const before = (await service.report(owner,replacement)).delegation.subscription!.checkedAt
      await service.updateSubscription(owner,replacement,{action:'refresh'},'latest-period-truncated')
      const retained = await wait('failed',before,replacement)
      expect(retained.delegation.lastFailure).toContain('输出达到模型长度上限')
      expect(retained.delegation.subscription!.phase).toBeUndefined()
      expect(retained.periods![0]).toMatchObject({id:badPeriod.id,status:'failed',reason:retained.delegation.lastFailure})
      expect(retained.report).toEqual(emptyLatest.report)
    } finally {
      await service.stop()
      await store.close()
      await f.close()
    }
  }, 15_000)
})

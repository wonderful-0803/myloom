import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { Document, ExternalHyperlink, Packer, Paragraph, TextRun } from 'docx'
import { generateDocument } from '../../src/documents.ts'
import { FeishuLogin, ProductSessions } from '../../src/state/auth.ts'
import { ReportOutputLimit, reportBatches, reportExcerpt } from '../../src/state/report-batches.ts'
import { GroupSummaries } from '../../src/state/group-summaries.ts'
import { productHttp } from '../../src/state/http.ts'
import type { StateProduct } from '../../src/state/product.ts'
import { localReport, reportCoverage, reportDateRange, reportDocumentLink, selectReportLinks, tableReportFields } from '../../src/state/report-import.ts'
import { productFixture, testURL } from './fixtures/product.ts'

const text = '报告范围 11月16日–11月22日\n灯塔项目已验证导出；下一步复核权限。'
const owner = { actor:'ou_owner', tenantKey:'test-tenant' }, other = { ...owner,actor:'ou_second' }

it('rejects malformed local files and untrusted links without partial import', () => {
  expect(() => localReport('坏.docx',Buffer.from('不是文件').toString('base64'))).toThrow('DOCX')
  expect(() => localReport('坏.txt','x#a')).toThrow('文件无效')
  expect(() => localReport('大.txt',Buffer.from('周'.repeat(48001)).toString('base64'))).toThrow('超过 48000')
  expect(() => reportDocumentLink('https://feishu.cn.attacker.invalid/docx/Abcd123')).toThrow('飞书')
  expect(reportDocumentLink('https://tenant.feishu.cn/wiki/Weekly123?from=share').url).toBe('https://tenant.feishu.cn/wiki/Weekly123')
})

it('finds linked dates in Markdown headings and real Word hyperlink targets', async () => {
  const link = 'https://tenant.feishu.cn/wiki/WordWeek123'
  const word = await Packer.toBuffer(new Document({sections:[{children:[new Paragraph({children:[
    new ExternalHyperlink({link,children:[new TextRun('研发周报 2026-11-16')]}),
  ]})]}]}))
  const file = localReport('目录.docx',word.toString('base64'),true)
  expect(file.links).toEqual([{date:'2026-11-16',document:reportDocumentLink(link)}])
  expect(file.material.text).not.toContain(link)
  const markdown = ['## 2026-11-09','[成员周报](https://tenant.feishu.cn/docx/OldReport123)', '## 2026-11-16',
    '[成员周报]('+link+')','[外站](https://other.example/docx/External123)'].join('\n')
  const { links } = localReport('目录.md',Buffer.from(markdown).toString('base64'),true)
  expect(selectReportLinks(links).links).toEqual([reportDocumentLink(link)])
  expect(selectReportLinks(links,'2026-11-09').links.map(link=>link.token)).toEqual(['OldReport123'])
  expect(()=>selectReportLinks(links,'2026-01-01')).toThrow('没')
})

it('reads explicit weekly intervals from compact titles and labelled report headings', () => {
  expect(reportCoverage('研发组 20261116-20261120周报','')).toEqual({start:'2026-11-16',end:'2026-11-20'})
  expect(reportCoverage('研发进度','报告周期 2026-11-16 至 11月20日\n预计 2026-11-23 至 11月26日处理')).toEqual({start:'2026-11-16',end:'2026-11-20'})
  expect(reportDateRange('2026年12月28日–1月2日')).toEqual({start:'2026-12-28',end:'2027-01-02'})
  expect(reportDateRange('20261116-20261100周报')).toBeUndefined()
  expect(reportCoverage('进度','预计 2026-11-23 至 11月26日处理')).toBeUndefined()
})

for (const dialect of ['sqlite','postgres'] as const) (dialect==='postgres' && !testURL ? describe.skip : describe)(`private report imports: ${dialect}`, () => {
  it('accepts all formats, fences authorization and publishes one grounded board per request', async () => {
    const f = await productFixture(dialect,true), scope = {...f.scope,spaceId:'summaries'}
    const calls: string[] = [], grants: Record<string, string>[] = []
    let identity = owner.actor, ready = false
    const docs = new FeishuLogin({ appId:'cli_test', appSecret:async()=> 'fixture-secret', redirectUri:'https://loom.example/auth/callback', request:async (input, options) => {
      const url = new URL(String(input)); expect(url.origin).toBe('https://open.feishu.cn'); expect(options?.redirect).toBe('error')
      const path = url.pathname; calls.push(path)
      if (path.endsWith('/oauth/token')) { grants.push(JSON.parse(String(options?.body))); return Response.json({access_token:'fixture-user',expires_in:3600}) }
      expect(options?.headers).toEqual({authorization:'Bearer fixture-user'})
      if (path.endsWith('/user_info')) return Response.json({code:0,data:{open_id:identity,tenant_key:owner.tenantKey}})
      if (path.endsWith('/get_node')) {
        expect(url.searchParams.get('token')).toBe('Weekly123')
        return Response.json({code:0,data:{node:{obj_type:'docx',obj_token:'Report123'}}})
      }
      if (path.endsWith('/Report123')) return Response.json({code:0,data:{document:{title:'共享周报'}}})
      if (path.endsWith('/Report123/raw_content')) return Response.json({code:0,data:{content:text}})
      throw Error('Unexpected external call')
    } })
    const service = new GroupSummaries({store:f.store,scope,documents:docs,ready:()=>ready,
      directory:{ choices:async()=>[],resolve:async()=>{throw Error('Imported report must not read group data')} },
      turn:async({schema, data, validate, system})=>{
        await validate()
        const input = data as { sourceId:string; text:string; knownProjects?:unknown[] }
        expect(system).toContain('只使用给出的正文')
        expect(input.text).toContain('灯塔项目已验证导出')
        return schema.parse({ period:'11月16日–11月22日', projects:[{name:'灯塔项目',items:[
          {title:'导出验证', status:'progress', text:'已验证导出',next:'复核权限', evidence:[{id:input.sourceId,text:'灯塔项目已验证导出'}]},
          {title:'虚构引用', status:'progress', text:'无证据',next:'', evidence:[{id:input.sourceId,text:'不在输入的文字'}]},
        ]}], ...(input.knownProjects && {maintenance:[{project:'灯塔项目',anchor:'灯塔项目已验证导出',name:'灯塔项目',kind:'project',certainty:'confirmed',
          newProject:true,fields:{progress:'已验证导出'},source:input.sourceId,quotes:['灯塔项目已验证导出']}]}) })
      } })
    const sessions = new ProductSessions(f.store,f.scope,f.access,{authorizeUrl:state=>'https://login.example/?state='+state,
      exchange:async code=>({openId:code,tenantKey:owner.tenantKey,expiresIn:3600})})
    const http = createServer()
    await new Promise<void>(resolve=>http.listen(0,'127.0.0.1',resolve))
    const address = http.address(); if (!address || typeof address==='string') throw Error('Fixture server failed')
    const origin = 'http://127.0.0.1:'+address.port, api = '/orchestrator/api/loom/workbench/summaries'
    http.on('request',productHttp({product:{} as StateProduct,sessions,origin,development:true,assets:f.folder,summaries:service}))
    const login = async (actor: string) => {
      const session = await sessions.begin()
      const credentials=await sessions.callback(new URL(session.location).searchParams.get('state')!,session.browser,actor)
      return {cookie:'loom_session='+credentials.token,'x-loom-csrf':credentials.csrf,origin}
    }
    const upload = (name:string,bytes:Buffer) => ({source:'file',name,data:bytes.toString('base64'),cadence:'weekly'})
    const get = async (path: string, auth: Awaited<ReturnType<typeof login>>) => fetch(origin+path,{headers:auth,redirect:'manual'})
    const post = async (auth: Awaited<ReturnType<typeof login>>, input: unknown, id: string) => fetch(origin+api+'/import',{method:'POST',
      headers:{...auth,'content-type':'application/json','idempotency-key':id},body:JSON.stringify(input)})
    try {
      const user = await login(owner.actor), coworker = await login(other.actor), secondBrowser = await login(owner.actor)
      const raw = upload('研发周报.txt',Buffer.from(text)), response = await post(user,raw,'first-upload')
      expect(response.status).toBe(202)
      const {id} = await response.json() as {id:string}
      expect(await (await post(user,raw,'first-upload')).json()).toEqual({id})
      expect((await post(user,{...raw,name:'其它周报.txt'},'first-upload')).status).toBe(409)
      expect((await get(api+'/'+id,coworker)).status).toBe(403)
      expect((await post({...user, 'x-loom-csrf':'wrong'},raw,'forged-upload')).status).toBe(403)
      const word = await generateDocument('验收周报',text,{format:'docx',filename:'验收周报.docx'},AbortSignal.timeout(5000))
      for (const [i,input] of [upload('工程周报.markdown',Buffer.from('## 进展\n'+text)),upload('验收周报.docx',word.bytes)].entries())
        expect((await post(user,input,'file-upload-'+i)).status).toBe(202)
      const begin = async (url = 'https://tenant.feishu.cn/wiki/Weekly123') => {
        const res=await post(user,{source:'feishu',url},'authorize-feishu')
        expect(res.status).toBe(202)
        const target = new URL((await res.json() as {location:string}).location)
        return {target,callback:'/auth/callback?code=fixture&state='+encodeURIComponent(target.searchParams.get('state')!)}
      }
      const {target,callback} = await begin()
      expect(target.searchParams.get('scope')).toBe('docx:document:readonly wiki:wiki:readonly')
      for (const headers of [coworker,secondBrowser])
        expect((await get(callback,headers)).headers.get('location')).toContain('reportImportError=')
      expect(calls).toEqual([])
      const redirect = (await get(callback,user)).headers.get('location')!
      expect(redirect).toMatch(/^\/orchestrator\/loom\/\?reportImport=[a-f0-9-]+#board$/)
      expect(createHash('sha256').update(grants[0]!.code_verifier!).digest('base64url')).toBe(target.searchParams.get('code_challenge'))
      expect((await get(callback,user)).headers.get('location')).toContain('reportImportError=')
      expect(calls.filter(call=>call.endsWith('/raw_content'))).toHaveLength(1)
      const mismatch = await begin('https://tenant.feishu.cn/docx/Report123')
      identity = other.actor
      expect((await get(mismatch.callback,user)).headers.get('location')).toContain('reportImportError=')
      expect(calls.filter(call=>call.endsWith('/raw_content'))).toHaveLength(1)
      expect((await service.board(other)).delegations).toEqual([])
      expect((await service.runs(owner)).every(run=>run.imported && run.state==='queued')).toBe(true)
      ready=true; service.start()
      for (let i=0;i<120 && !(await service.runs(owner)).every(run=>run.state==='done');i++) await delay(50)
      const board = await service.board(owner)
      expect(board.delegations).toHaveLength(4)
      for (const item of board.delegations) {
        expect(item).toMatchObject({ enabled:false,groups:[],nextRun:'',imported:expect.any(Object) })
        const {report} = await service.report(owner,item.id)
        expect(report?.projects).toHaveLength(1)
        expect(report?.projects[0]?.items).toMatchObject([{text:'已验证导出',next:'复核权限'}])
        expect(report?.label).toBe('11月16日–11月22日')
        if (item.imported?.source==='feishu') expect(report?.sources[0]?.url).toBe('https://tenant.feishu.cn/wiki/Weekly123')
      }
      const ledgerPath = api+'/'+id+'/weekly-projects'
      const ledgerResponse = await get(ledgerPath,user)
      expect(ledgerResponse.status).toBe(200)
      const ledger = await ledgerResponse.json() as {revision:number;projects:{id:string}[]}
      expect(ledger.projects).toHaveLength(1)
      expect((await get(ledgerPath+'/history',coworker)).status).toBe(403)
      const updateLedger = (auth: typeof user) => fetch(origin+ledgerPath,{method:'PUT',
        headers:{...auth,'content-type':'application/json','idempotency-key':'weekly-project-edit'},
        body:JSON.stringify({ action:'edit', revision:ledger.revision, projectId:ledger.projects[0]!.id, fields:{owner:'人工确认负责人'} })})
      expect((await updateLedger(coworker)).status).toBe(403)
      expect((await updateLedger({...user,'x-loom-csrf':'wrong'})).status).toBe(403)
      expect((await updateLedger(user)).status).toBe(200)
      const history = await (await get(ledgerPath+'/history',user)).json()
      expect(history.events).toEqual(expect.arrayContaining([
        expect.objectContaining({action:'edited',projectId:ledger.projects[0]!.id,fields:expect.objectContaining({owner:'人工确认负责人'})}),
        expect.objectContaining({action:'updated',projectId:ledger.projects[0]!.id,source:expect.objectContaining({
          quotes:expect.arrayContaining(['灯塔项目已验证导出']),
        })}),
      ]))
      const imported = (await service.report(owner,id)).report!
      const row = {reportId:imported.id,projectId:imported.projects[0]!.id,revision:0,
        fields:{name:'灯塔改名',responsible:'小林',progress:'',blocker:'',next:'明早复核',evidence:[],evidenceNote:'补充记录'}}
      const edit = (auth: typeof user, input: unknown, key: string) => fetch(origin+api+'/'+id+'/row',{method:'PUT',
        headers:{...auth,'content-type':'application/json','idempotency-key':key},body:JSON.stringify(input)})
      expect((await edit(coworker,row,'denied-row-edit')).status).toBe(403)
      expect((await edit(user,{...row,fields:{...row.fields,evidence:['f'.repeat(64)]}},'forged-evidence')).status).toBe(403)
      const saved = await edit(user,row,'save-row-one')
      expect(saved.status).toBe(200)
      expect(await saved.json()).toMatchObject({revision:1,fields:row.fields})
      expect((await edit(user,row,'stale-row-edit')).status).toBe(409)
      const changed = (await service.report(owner,id)).report!
      expect(changed.progressEdits?.[0]?.fields).toEqual(row.fields)
      expect(changed.projects).toEqual(imported.projects)
      expect(changed.sources).toEqual(imported.sources)
      expect((await edit(user,{...row,revision:1,fields:null},'restore-row')).status).toBe(200)
      expect((await service.report(owner,id)).report?.progressEdits?.[0]?.fields).toBeUndefined()
      await service.remove(owner,id,{revision:1},'delete-import')
      await expect(service.report(owner,id,undefined,imported.id)).rejects.toThrow('看板不存在')
      expect((await service.runs(owner)).some(run=>run.delegationId===id)).toBe(false)
      const stored = await f.store.transaction(scope,tx=>tx.scan('kv',{limit:200,includeIndex:true}))
      expect(JSON.stringify(stored)).not.toContain(text)
      expect(JSON.stringify(stored)).not.toContain('fixture-user')
    } finally {
      await service.stop()
      await new Promise<void>(resolve=>http.close(()=>resolve()))
      await f.close()
    }
  }, 20_000)

  it('follows direct links from the selected week, preserves separate sources and validates owners', async () => {
    const f = await productFixture(dialect), scope = {...f.scope,spaceId:'linked-summaries'}
    const rootText = '组周报目录\n2026-11-09 https://tenant.feishu.cn/docx/OldDocument123\n2026-11-16 https://tenant.feishu.cn/docx/ExportDocument'
    const exportText = '灯塔项目负责人：小林。\n灯塔项目 / 报表导出由小陈负责，已完成验收。\nhttps://tenant.feishu.cn/docx/DoNotFollow'
    const progress = '灯塔项目 / 数据看板缺少样本，作者小胡，等待样本。'
    const secondProgress = '星桥项目已上线。'
    const dates = '20261101-20261201'
    const dashboardText = ['20261116-20261120周报','重点工作','跟进人','关键进展','项目周期','灯塔项目','@小顾',progress,dates,
      '星桥项目','@小潘',secondProgress].join('\n')
    const tableCells: unknown[] = ['重点工作','跟进人','关键进展','项目周期','灯塔项目',{mention_user:{user_id:'ou_fixture_a'}},progress,dates,
      '星桥项目',{mention_user:{user_id:'ou_fixture_b'}},secondProgress,'']
    const cellIds = tableCells.map((_,i)=>'cell'+i)
    const table = [{block_id:'table',table:{property:{column_size:4},cells:cellIds}},
      ...tableCells.flatMap((content,i)=>[
        {block_id:'cell'+i,children:['value'+i]},
        {block_id:'value'+i,text:{elements:[typeof content==='string' ? {text_run:{content}} : content]}},
      ])]
    const body: Record<string,string> = {IndexRoot123:rootText,ExportDocument:exportText,DashDocument:dashboardText,OldDocument123:text}
    const calls: string[] = []
    let throttled = false
    const docs = new FeishuLogin({appId:'cli_test',appSecret:async()=> 'fixture',redirectUri:'https://loom.example/auth/callback', request:async (input,options)=>{
      const url = new URL(String(input))
      expect(url.origin).toBe('https://open.feishu.cn')
      const path = url.pathname
      calls.push(path)
      const ok = (data: unknown) => Response.json({code:0,data})
      if (path.endsWith('/oauth/token')) return Response.json({access_token:'fixture-token',expires_in:3600})
      if (path.endsWith('/user_info')) return ok({open_id:owner.actor,tenant_key:owner.tenantKey})
      if (path.endsWith('/get_node')) {
        const key = url.searchParams.get('token')
        if (key==='DeniedDoc123') return new Response(null,{status:403})
        return ok({node:{obj_type:'docx',obj_token:key==='IndexNode123' ? 'IndexRoot123' : 'DashDocument'}})
      }
      if (path.endsWith('/blocks')) {
        if (path.includes('/DashDocument/')) return ok({items:table})
        expect(path).toContain('/IndexRoot123/')
        if (!url.searchParams.has('page_token')) return ok({ items:[{heading2:{elements:[{text_run:{content:'2026-11-16 研发周报'}}]}}],
          has_more:true,page_token:'page-two' })
        return ok({ items:[{link_preview:{url:'https://tenant.feishu.cn/docx/ExportDocument'}},{text:{elements:[
          {mention_doc:{title:'看板周报',url:encodeURIComponent('https://tenant.feishu.cn/wiki/DashNode123')}},
          {mention_doc:{title:'看板周报别名',obj_type:22,token:'DashDocument'}},
          {text_run:{content:'未授权周报',text_element_style:{link:{url:'https://tenant.feishu.cn/wiki/DeniedDoc123'}}}},
          {text_run:{content:'外站',text_element_style:{link:{url:'https://example.org/docx/OtherSource'}}}},
        ]}}] })
      }
      const id = path.split('/')[5]!
      if (!(id in body)) throw Error('Unexpected document fetch')
      expect(options?.headers).toEqual({authorization:'Bearer fixture-token'})
      if (id==='DashDocument' && path.endsWith('/raw_content') && !throttled) {
        throttled = true
        return Response.json({code:99991400},{status:400})
      }
      return path.endsWith('/raw_content') ? ok({content:body[id]}) : ok({document:{title:id}})
    }})
    const service = new GroupSummaries({store:f.store,scope,documents:docs,directory:{choices:async()=>[],resolve:async()=>{throw Error('Unexpected group access')}},
      turn:async({schema,data,validate})=>{
        await validate()
        const input = data as { periodStart:string; sources:{id:string;text:string}[]; projectFields?: {project:string;followUp:string}[] }
        if (input.periodStart==='2026-11-09') {
          const old=input.sources[1]!
          return schema.parse({projects:[{name:'灯塔项目',items:[{title:'导出',status:'progress',text:'已验证导出',next:'',evidence:[{id:old.id,text:'灯塔项目已验证导出'}]}]}]})
        }
        expect(input.periodStart).toBe('2026-11-16')
        expect(input.sources.map(source=>source.text)).toEqual([rootText,exportText,dashboardText])
        expect(input.projectFields).toMatchObject([{project:'灯塔项目',followUp:'小顾'},{project:'星桥项目',followUp:'小潘'}])
        const [,files,dash] = input.sources
        const proof = (id: string,text:string) => ({id,text})
        return schema.parse({projects:[{name:'灯塔项目',responsible:{name:'小林',evidence:proof(files!.id,'灯塔项目负责人：小林。')},items:[
          {title:'导出',status:'progress',subproject:'报表导出',text:'已验收',next:'',evidence:[proof(files!.id,'报表导出由小陈负责，已完成验收。')],
            responsible:{name:'小陈',evidence:proof(files!.id,'报表导出由小陈负责')}},
          {title:'看板',status:'blocked',subproject:'数据看板',text:'缺少样本',next:'等待样本',evidence:[proof(dash!.id,'数据看板缺少样本')],
            responsible:{name:'小胡',evidence:proof(dash!.id,'作者小胡，等待样本')}},
          {title:'串错依据',status:'progress',text:'不得出现',next:'',evidence:[proof(dash!.id,'报表导出由小陈负责')]},
        ]},{name:'星桥项目',items:[{title:'上线',status:'progress',text:'已上线',next:'',evidence:[proof(dash!.id,secondProgress)]}]}]})
      }})
    const read = async (input: object,key: string) => {
      const authorization = await service.importReport(owner,'browser',input,key)
      if (!('location' in authorization) || !authorization.location) throw Error('Expected user authorization')
      const state = new URL(authorization.location).searchParams.get('state')!.slice('summary-import.'.length)
      return service.finishDocumentImport(owner,'browser',state,'test-code',async()=>{})
    }
    try {
      service.start()
      const main = await read({source:'feishu',url:'https://tenant.feishu.cn/wiki/IndexNode123',followLinks:{}},'latest-linked')
      expect(calls.filter(call=>call.endsWith('/DashDocument'))).toHaveLength(1)
      expect(calls.filter(call=>call.endsWith('/DashDocument/raw_content'))).toHaveLength(2)
      expect(calls.some(call=>/OldDocument123|DoNotFollow|OtherSource/.test(call))).toBe(false)
      const local = await read({source:'file',name:'目录.txt',data:Buffer.from(rootText).toString('base64'),followLinks:{date:'2026-11-09'}},'older-local')
      for (let i=0;i<120 && !(await service.runs(owner)).every(run=>run.state==='done');i++) await delay(50)
      const newest = (await service.report(owner,main.id)).report!
      expect(newest.linkedReports).toEqual({read:2,date:'2026-11-16'})
      expect(newest.unavailableMaterials).toBe(1)
      expect(newest.period).toEqual({start:'2026-11-16',end:'2026-11-20'})
      expect(newest.sources[2]?.period).toEqual(newest.period)
      expect(newest.sources.map(source=>source.url)).toEqual([
        'https://tenant.feishu.cn/wiki/IndexNode123','https://tenant.feishu.cn/docx/ExportDocument','https://tenant.feishu.cn/wiki/DashNode123',
      ])
      expect(newest.projects[0]).toMatchObject({responsibility:{name:'小顾',evidence:{id:newest.sources[2]!.id}},
        period:{start:'2026-11-01',end:'2026-12-01'},items:[
        {subproject:'报表导出',responsible:'小陈',evidence:[expect.objectContaining({id:newest.sources[1]!.id}),expect.objectContaining({id:newest.sources[1]!.id})]},
        {subproject:'数据看板',evidence:[expect.objectContaining({id:newest.sources[2]!.id})]},
      ]})
      expect(newest.projects[0]!.items[1]!.responsible).toBeUndefined()
      expect(newest.projects[1]?.responsibility).toMatchObject({name:'小潘',evidence:{id:newest.sources[2]!.id}})
      const older = (await service.report(owner,local.id)).report!
      expect(older.linkedReports).toEqual({read:1,date:'2026-11-09'})
      expect(older.sources[1]?.url).toContain('/OldDocument123')
    } finally { await service.stop(); await f.close() }
  },20_000)

  it('uses explicit subproject relationships and remembers corrections for the same person and Feishu entry', async () => {
    const f = await productFixture(dialect), scope = {...f.scope,spaceId:'hierarchy'}
    const url = 'https://tenant.feishu.cn/docx/ProductFixture'
    const primary = '星环终端项目', child = '端侧语音', documented = '离线唤醒', wrong = '外放调试'
    const body = ['星环终端项目完成整机验收。','端侧语音的三期验证通过。','端侧语音负责人：小林。',
      '离线唤醒的样本仍缺。','外放调试属于星环终端二号。'].join('\n')
    const cells = ['母项目','子项目','跟进人',primary,documented,'小顾']
    const blocks = [{block_id:'table',table:{property:{column_size:3},cells:cells.map((_,i)=>'cell'+i)}},
      ...cells.flatMap((content,i)=>[{block_id:'cell'+i,children:['value'+i]},
        {block_id:'value'+i,text:{elements:[{text_run:{content}}]}}])]
    const fields = tableReportFields(blocks,cells.join('\n'))
    expect(fields).toMatchObject([{name:documented,parent:primary,responsible:{name:'小顾'}}])
    const received = new Map<string,unknown>()
    const open = () => new GroupSummaries({store:f.store,scope,
      documents:{
        documentAuthorization:state=>'https://login.example/?state='+state,
        readDocument:async(code,_verifier,target)=>{
          if (!('document' in target)) throw Error('Expected a Feishu document')
          return {title:code,text:body,url:target.document.url,source:'feishu',projectFields:fields}
        },
      },
      directory:{choices:async()=>[],resolve:async()=>{throw Error('Unexpected group access')}},
      turn:async({schema,data,validate})=>{
        await validate()
        const {sourceId:id,title,confirmedParents} = data as { sourceId:string; title:string; confirmedParents?:unknown }
        received.set(title,confirmedParents)
        const item = (title:string,text:string,quote:string,status='progress') =>
          ({title,text,status,next:'',evidence:[{id,text:quote}]})
        return schema.parse({projects:[
          {name:primary,items:[item('整机验收','整机验收完成','星环终端项目完成整机验收。')]},
          {name:child,responsible:{name:'小林',evidence:{id,text:'端侧语音负责人：小林。'}},
            items:[item('三期','三期验证通过','端侧语音的三期验证通过。')]},
          {name:documented,items:[item('样本','缺少样本','离线唤醒的样本仍缺。','blocked')]},
          {name:wrong,parent:{name:primary,evidence:{id,text:'外放调试属于星环终端二号。'}},
            items:[item(wrong,'安排已确认','外放调试属于星环终端二号。'),
              ...confirmedParents ? [{...item('重复的三期','三期验证通过','端侧语音的三期验证通过。'),subproject:child}] : []]},
        ]})
      },
    })
    let service = open()
    async function load(identity:typeof owner, key:string, entry=url) {
      const input = await service.importReport(identity,'fixture-browser',{source:'feishu',url:entry},key)
      if (!('location' in input) || !input.location) throw Error('Expected user authorization')
      const state = new URL(input.location).searchParams.get('state')!.slice('summary-import.'.length)
      const {id} = await service.finishDocumentImport(identity,'fixture-browser',state,key,async()=>{})
      let summary = await service.report(identity,id)
      for (let i=0;i<90 && !summary.report;i++) {
        await delay(30)
        summary = await service.report(identity,id)
      }
      expect(summary.report).toBeDefined()
      return summary.report!
    }
    try {
      service.start()
      const report = await load(owner,'first',url+'?from=share')
      const [parent,standalone] = report.projects
      expect(report.projects.map(project=>project.name)).toEqual([primary,child,wrong])
      expect(parent?.items).toContainEqual(expect.objectContaining({subproject:documented,responsible:'小顾',status:'blocked'}))
      const target = {reportId:report.id,projectId:standalone!.id,revision:0}
      const row = {name:child,responsible:'小林',progress:'三期验证通过',blocker:'',next:'',evidence:[report.sources[0]!.id],evidenceNote:''}
      const corrected = {...row,parentProjectId:parent!.id}
      await expect(service.editRow(other,report.delegationId,{...target,fields:corrected},'denied')).rejects.toThrow('看板不存在')
      await expect(service.editRow(owner,report.delegationId,{...target,fields:{...row,parentProjectId:standalone!.id}},'self')).rejects.toThrow('一级项目')
      await expect(service.editRow(owner,report.delegationId,{...target,fields:corrected},'place')).resolves.toMatchObject({fields:corrected,revision:1})
      await service.stop()
      service = open()
      service.start()
      const repeated = await load(owner,'repeat')
      expect(received.get('repeat')).toEqual([{child,parent:primary}])
      expect(repeated.projects.map(project=>project.name)).toEqual([primary,wrong])
      expect(repeated.projects.find(project=>project.name===wrong)?.items).toHaveLength(1)
      expect(repeated.projects[0]!.items.filter(item=>item.subproject===child)).toHaveLength(1)
      const nested = repeated.projects[0]!.items.find(item=>item.subproject===child)
      expect(nested).toMatchObject({text:'三期验证通过',responsible:'小林',evidence:[
        {id:repeated.sources[0]!.id,text:'端侧语音的三期验证通过。'},
        {id:repeated.sources[0]!.id,text:'端侧语音负责人：小林。'},
      ]})
      expect((await load(other,'other-person')).projects.map(project=>project.name)).toContain(child)
      expect((await load(owner,'other-entry','https://tenant.feishu.cn/docx/AnotherFixture')).projects.map(project=>project.name)).toContain(child)
      expect(received.get('other-person')).toBeUndefined()
      expect(received.get('other-entry')).toBeUndefined()
      await service.editRow(owner,report.delegationId,{...target,revision:1,fields:null},'restore')
      expect((await load(owner,'restored')).projects.map(project=>project.name)).toContain(child)
      expect(received.get('restored')).toBeUndefined()
    } finally { await service.stop(); await f.close() }
  },20_000)

  it('keeps a real 其他 table row and its follow-up person, but never creates a generic project from prose',async()=>{
    const f = await productFixture(dialect), scope = {...f.scope,spaceId:'table-row'}
    const service = new GroupSummaries({store:f.store,scope,
      documents:{
        documentAuthorization:state=>'https://login.example/?state='+state,
        readDocument:async code=>({title:code,text:'灯塔项目完成验收。\n其他\n@小顾\n【本周进展】\n已完成原型。',source:'feishu',
          projectFields:code==='table' ? [{name:'其他',responsible:{name:'小顾',text:'项目 其他 · 跟进人 小顾'}}] : []}),
      },
      directory:{choices:async()=>[],resolve:async()=>{throw Error('Unexpected group access')}},
      turn:async({schema,data})=>{
        const {sourceId:id} = data as {sourceId:string}
        return schema.parse({projects:[{name:'灯塔项目',items:[
          {title:'验收',status:'progress',text:'完成验收',evidence:[{id,text:'灯塔项目完成验收。'}]}]},
          {name:'其他',items:[{title:'原型',status:'progress',text:'完成原型',evidence:[{id,text:'【本周进展】已完成原型。'}]}]}]})
      }})
    try {
      service.start()
      for (const code of ['table','prose']) {
        const request = await service.importReport(owner,'browser',{source:'feishu',url:'https://tenant.feishu.cn/docx/OtherExample'},code)
        if (!('location' in request) || !request.location) throw Error('Expected authorization')
        const state = new URL(request.location).searchParams.get('state')!.slice('summary-import.'.length)
        const {id} = await service.finishDocumentImport(owner,'browser',state,code,async()=>{})
        await vi.waitFor(async()=>expect((await service.report(owner,id)).report).toBeDefined(),{timeout:3000})
        const {report} = await service.report(owner,id)
        if (code==='table') expect(report!.projects[1]).toMatchObject({name:'其他',responsibility:{name:'小顾'},
          items:[{evidence:[{text:'【本周进展】\n已完成原型。'}]}]})
        else expect(report!.projects.map(project=>project.name)).toEqual(['灯塔项目'])
      }
    } finally { await service.stop(); await f.close() }
  })

  it('recovers from a truncated response in smaller batches and publishes only once, with scoped evidence',async()=>{
    const f = await productFixture(dialect)
    const scope = {...f.scope,spaceId:'recover-import'}
    const one = '灯塔项目联调完成。'+'甲'.repeat(135)
    const two = '灯塔项目缺少测试账号。'+'乙'.repeat(135)
    const ids = new Set<string>(), pieces:string[] = []
    let unblock!:()=>void
    const pause = new Promise<void>(resolve=>{unblock=resolve})
    const service = new GroupSummaries({store:f.store,scope,
      directory:{choices:async()=>[],resolve:async()=>{throw Error('Unexpected group access')}},
      turn:async({requestId,schema,data})=>{
        ids.add(requestId)
        const {sourceId:id,text} = data as {sourceId:string;text:string}
        pieces.push(text)
        if (pieces.length===1) throw new ReportOutputLimit()
        if (pieces.length===3) await pause
        const quote = text.split('。')[0]!
        return schema.parse({projects:[{name:'灯塔项目',items:[
          {title:'联调',text:quote,status:'progress',evidence:[{id,text:quote}]},
          {title:'跨批引用',text:'错误归属',status:'progress',evidence:[{id,text:text.includes('联调')?'缺少测试账号':'联调完成'}]},
        ]}]})
      }})
    try {
      const request = await service.importReport(owner,'browser',{source:'file',name:'周报.txt',
        data:Buffer.from(one+'\n'+two).toString('base64')},'recover')
      if (!('id' in request)) throw Error('Expected direct import')
      service.start()
      await vi.waitFor(()=>expect(pieces).toHaveLength(3),{timeout:3000})
      expect((await service.runs(owner))[0]?.phase).toMatch(/超出模型长度限制.*2\/2 批/)
      expect((await service.report(owner,request.id)).report).toBeUndefined()
      expect((await service.runs(other))).toHaveLength(0)
      unblock()
      await vi.waitFor(async()=>expect((await service.runs(owner))[0]?.state).toBe('done'),{timeout:3000})
      const {report} = await service.report(owner,request.id)
      expect(ids.size).toBe(3)
      expect(pieces.slice(1).join('')).toBe(one+'\n'+two)
      expect(report!.projects).toHaveLength(1)
      const items = report!.projects[0]!.items
      expect(items.map(i=>i.text)).toEqual(['灯塔项目联调完成','灯塔项目缺少测试账号'])
      expect(items.every(i=>i.evidence[0]?.id===report!.sources[0]?.id)).toBe(true)
    } finally { unblock(); await service.stop(); await f.close() }
  })

  it('bounds output-limit recovery and reports the real reason without restarting the whole job',async()=>{
    const f = await productFixture(dialect), scope = {...f.scope,spaceId:'exhausted'}
    const calls:string[] = []
    const service = new GroupSummaries({store:f.store,scope,
      directory:{choices:async()=>[],resolve:async()=>{throw Error('Unexpected group access')}},
      turn:async({requestId})=>{calls.push(requestId); throw new ReportOutputLimit()}})
    try {
      const request = await service.importReport(owner,'browser',{source:'file',name:'周报.txt',
        data:Buffer.from('灯塔项目'.repeat(520)).toString('base64')},'exhausted')
      if (!('id' in request)) throw Error('Expected direct import')
      service.start()
      await vi.waitFor(async()=>expect((await service.runs(owner))[0]?.state).toBe('failed'),{timeout:3000})
      expect(new Set(calls).size).toBe(4)
      const value = await service.report(owner,request.id)
      expect(value.delegation.lastFailure).toContain('输出达到模型长度上限')
      expect(value.report).toBeUndefined()
    } finally {await service.stop(); await f.close()}
  })

  it('keeps a long import running and explains timeouts during retries and final failure', async () => {
    const f = await productFixture(dialect), scope = {...f.scope,spaceId:'import-timeout'}
    const deadlines: AbortController[] = []
    const timeout = vi.spyOn(AbortSignal,'timeout').mockImplementation(() => {
      const deadline = new AbortController()
      deadlines.push(deadline)
      return deadline.signal
    })
    const service = new GroupSummaries({ store:f.store,scope,
      directory:{ choices:async()=>[], resolve:async()=>{ throw Error('Unexpected group access') } },
      turn:async ({signal}) => new Promise<undefined>((_resolve,reject) => {
        signal.throwIfAborted()
        signal.addEventListener('abort',()=>reject(new Error('Model request was interrupted')), {once:true})
      }),
    })
    const kind = 'summary-import.run'
    const reason = '拾序整理超时（单次上限 360 秒）。'
    try {
      const request = await service.importReport(owner,'browser',
        {source:'file',cadence:'weekly',name:'超时验收.txt',data:Buffer.from(text).toString('base64')},'timeout')
      if (!('id' in request)) throw new Error('Expected a report import')
      const { id } = request
      service.start()
      const run = async () => (await service.runs(owner)).find(item=>item.delegationId===id)!
      for (const attempt of [1,2,3]) {
        await vi.waitFor(()=>expect(deadlines).toHaveLength(attempt),{timeout:3000})
        expect(timeout).toHaveBeenLastCalledWith(360_000)
        const active = await run()
        expect(active.state).toBe('running')
        const row = await f.store.transaction(scope,tx=>tx.get<{until:number}>('kv','summary/run/'+active.id))
        expect(row!.value.until).toBeGreaterThan(Date.parse(active.updatedAt)+360_000)
        deadlines[attempt-1]!.abort(new DOMException('Test deadline expired','TimeoutError'))
        if (attempt===3) break
        await vi.waitFor(async()=>{
          expect(await run()).toMatchObject({state:'queued',phase:reason+'稍后自动重试。'})
          expect(await f.store.transaction(scope,tx=>tx.jobs.hasClaims())).toBe(false)
        })
        await f.store.transaction(scope,async tx=>{
          const job = (await tx.jobs.get(kind,id))!
          expect(job.attempts).toBe(attempt)
          expect(job.due-await tx.now()).toBeGreaterThan(25_000)
          await tx.jobs.cancel(kind,id)
          await tx.jobs.restore(job)
          await tx.jobs.resume(kind,id,job.generation)
        })
      }
      await vi.waitFor(async()=>expect(await run()).toMatchObject({state:'failed',phase:reason+'请重新导入。'}))
      expect(await service.report(owner,id)).toMatchObject({delegation:{lastFailure:reason+'请重新导入。'}})
      expect((await service.report(owner,id)).report).toBeUndefined()
    } finally {
      await service.stop()
      timeout.mockRestore()
      await f.close()
    }
  })

  it('appends a private report to the selected board and retains both published periods', async () => {
    const f = await productFixture(dialect,true), scope = { ...f.scope, spaceId:'summary-append' }
    const service = new GroupSummaries({ store:f.store,scope,
      directory:{ choices:async()=>[], resolve:async()=>{ throw Error('Unexpected group access') } },
      turn:async({schema,data,validate})=>{
        await validate()
        const {sourceId,text} = data as { sourceId:string;text:string }
        return schema.parse({ projects:[{ name:'灯塔项目',items:[{title:'本周验收',status:'progress',text:text.trim(),next:'',
          evidence:[{id:sourceId,text:text.trim()}]}] }] })
      },
    })
    const file = (line: string, appendTo?: string) => ({ source:'file', cadence:'weekly', name:'验收周报.txt',
      data:Buffer.from(line).toString('base64'), ...(appendTo && {appendTo}) })
    const waitFor = async (board: string, content: string) => {
      for (let attempt=0;attempt<60;attempt++) {
        const value = await service.report(owner,board)
        if (value.report?.projects[0]?.items[0]?.text === content) return value
        await delay(25)
      }
      throw Error('Imported report was not published')
    }
    try {
      service.start()
      const start = file('灯塔项目完成联调。')
      const submitted = await service.importReport(owner,'browser',start,'first-import')
      if (!('id' in submitted)) throw Error('Expected a local report')
      const { id } = submitted
      const first = await waitFor(id,'灯塔项目完成联调。')
      const append = file('灯塔项目通过验收。',id)
      await expect(service.importReport(other,'other',append,'foreign-import')).rejects.toThrow('看板不存在')
      await expect(service.importReport(owner,'browser',{...append,cadence:'daily'},'wrong-cadence')).rejects.toThrow('同一报告类型')
      expect(await service.importReport(owner,'browser',append,'second-import')).toEqual({ id })
      const latest = await waitFor(id,'灯塔项目通过验收。')
      expect(latest.hasOlder).toBe(true)
      expect(latest.report?.id).not.toBe(first.report?.id)
      expect((await service.report(owner,id,latest.report?.start)).report?.id).toBe(first.report?.id)
      expect(await service.importReport(owner,'browser',append,'second-import')).toEqual({ id })
      expect((await service.board(owner)).delegations.map(board=>board.id)).toEqual([id])
      expect((await service.runs(owner)).filter(run=>run.state==='done')).toHaveLength(2)
      await service.remove(owner,id,{ revision:latest.delegation.revision },'remove-append')
      expect(await service.runs(owner)).toEqual([])
      await expect(service.report(owner,id)).rejects.toThrow('看板不存在')
    } finally { await service.stop(); await f.close() }
  })
})

it('groups long Feishu sources by project, excludes directory history, and retries just the failed batch',async()=>{
  const fields = Array.from({length:13},(_,i)=>({name:'业务'+(100+i)+'项目'}))
  const text = fields.map((f,i)=>i+1+'、'+f.name+'\n'+'结果'.repeat(75)).join('\n')
  const calls:string[]=[], phases:string[]=[]
  const batches = await reportBatches([{id:'index',title:'入口',text:'历史',projectFields:[]},
    {id:'doc',title:'周报',text,projectFields:fields}],true,async p=>{phases.push(p)},async(parts,split)=>{
      expect(split).toBe(true)
      expect(parts.map(p=>p.id)).toEqual(['doc'])
      calls.push(parts[0]!.text)
      if (calls.length===2) throw new ReportOutputLimit()
      return parts[0]!.text
    })
  expect(calls[0]).toBe(text.slice(0,text.indexOf('7、')))
  expect(calls.filter(t=>t===calls[0])).toHaveLength(1)
  expect(batches.join('')).toBe(text)
  expect(phases.at(-1)).toContain('超出模型长度限制')
  expect(phases.at(-1)).toContain(batches.length+'/'+batches.length)
})

it('keeps oversized lines intact across UTF-16 boundaries and never splits unrelated failures',async()=>{
  const text = '甲'+'🥝'.repeat(3400)
  const sources=[{id:'doc',title:'周报',text,projectFields:[]}]
  const chunks = await reportBatches(sources,false,async()=>{},async b=>b[0]!.text)
  expect(chunks.join('')).toBe(text)
  expect(chunks.every(chunk=>Buffer.from(chunk).toString()===chunk)).toBe(true)
  const call = vi.fn(async()=>{throw Error('max-tokens')})
  await expect(reportBatches(sources,false,async()=>{},call)).rejects.toThrow('max-tokens')
  expect(call).toHaveBeenCalledTimes(1)
})

it('keeps separate follow-up people on repeated project rows in their respective batches',async()=>{
  const fields = ['张三','李四'].map(name=>({name:'灯塔项目',responsible:{name,text:name}}))
  const text = '1、灯塔项目\n张三\n'+'甲'.repeat(1550)+'\n2、灯塔项目\n李四\n'+'乙'.repeat(1550)
  const result = await reportBatches([{id:'d',title:'周报',text,projectFields:fields}],false,async()=>{},
    async parts=>parts[0]!.projectFields.map(f=>f.responsible?.name))
  expect(result).toEqual([['张三'],['李四']])
})

it('recovers only unique verbatim table excerpts, without joining words or changing claims',()=>{
  const raw='【本周暂无进展】\n仍在等待。\n\n【项目跟进】\n已经联系合作方。\n等待对方确认。'
  expect(reportExcerpt(raw,'【项目跟进】已经联系合作方。等待对方确认。')).toBe('【项目跟进】\n已经联系合作方。\n等待对方确认。')
  expect(reportExcerpt(raw,'【项目跟进】已确认合作。')).toBeUndefined()
  expect(reportExcerpt(raw+raw,'【项目跟进】已经联系合作方。')).toBeUndefined()
  expect(reportExcerpt('预算 1\n200 元','预算 1200 元')).toBeUndefined()
  expect(reportExcerpt('A\nB 项目','AB 项目')).toBeUndefined()
})

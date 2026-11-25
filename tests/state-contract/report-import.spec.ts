import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { generateDocument } from '../../src/documents.ts'
import { FeishuLogin, ProductSessions } from '../../src/state/auth.ts'
import { GroupSummaries } from '../../src/state/group-summaries.ts'
import { productHttp } from '../../src/state/http.ts'
import type { StateProduct } from '../../src/state/product.ts'
import { localReport, reportDocumentLink } from '../../src/state/report-import.ts'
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
        const input = data as { sourceId:string; text:string }
        expect(system).toContain('只读取本次给定正文')
        expect(input.text).toContain('灯塔项目已验证导出')
        return schema.parse({ period:'11月16日–11月22日', projects:[{name:'灯塔项目',items:[
          {title:'导出验证', status:'progress', text:'已验证导出',next:'复核权限', evidence:[{id:input.sourceId,text:'灯塔项目已验证导出'}]},
          {title:'虚构引用', status:'progress', text:'无证据',next:'', evidence:[{id:input.sourceId,text:'不在输入的文字'}]},
        ]}] })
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
      const imported = (await service.report(owner,id)).report!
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
})

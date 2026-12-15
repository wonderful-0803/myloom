import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { CompanyGroups, PersonalInstallations, ProductAccess, ProductSessions, WorkbenchBotService, groupSettings, initializeCompany, productHttp,
  type PersonalOptions, type PortalIdentity, type CompanyServer, type FeishuWire } from '../../src/state/index.ts'
import { productFixture, testURL } from './fixtures/product.ts'
import { hash } from '../../src/state/hash.ts'
import { KV } from '../../src/kv.ts'
import { currentLoomRelease, loomReleases } from '../../src/app/loom-releases.ts'
import { guideRoundQuery } from '../../src/app/loom-guide.ts'

for (const dialect of ['sqlite', 'postgres'] as const) it.skipIf(dialect === 'postgres' && !testURL)(dialect + ' isolates employee OAuth, groups and HTTP sessions across retry and restart', async () => {
  const f = await productFixture(dialect, true), secrets = new Map<string,string>(), started: string[] = []
  const alice = { actor: 'ou_portalAlice', tenantKey: 'test-tenant', csrf: 'a', unionId: 'on_alice' }
  const bob = { actor: 'ou_portalBob', tenantKey: 'test-tenant', csrf: 'b', unionId: 'on_bob' }
  const secretValue = 'synthetic-employee-secret'
  const verifier = new WorkbenchBotService({ store: f.store, scope: f.scope, access: f.access, installationId: 'installed', secretRoot: f.folder,
    request: async (url, init) => ({ status: 200, json: async () => String(url).endsWith('/internal')
      ? { code: 0, tenant_access_token: JSON.parse(String(init?.body)).app_id }
      : { code: 0, bot: { open_id: 'ou_bot' + new Headers(init?.headers).get('authorization')!.slice(11), app_name: '测试机器人' } } }) })
  const deps: PersonalOptions = { store: f.store, scope: f.scope, portalAppId: f.installation.appId, verifier,
    secrets: { save: async value => { const ref = randomUUID(); secrets.set(ref,value); return ref }, read: async ref => secrets.get(ref)!,
      remove: async ref => { secrets.delete(ref) } },
    login: (appId,secret) => ({ authorizeUrl: state => 'https://accounts.feishu.cn/?state=' + state,
      exchange: async code => { expect(await secret()).toBe(secretValue); return { expiresIn: 300, tenantKey: code === 'external' ? 'other' : 'test-tenant',
        unionId: code === 'alice' ? alice.unionId : bob.unionId, openId: 'ou_' + appId.slice(4) + code } } }),
    wire: async bot => ({
      events: async function* () {},
      lark: async (args: string[]) => {
        if (args[2] === '/open-apis/im/v1/chats') return { items: [{ chat_id: 'oc_' + bot.installation.appId.slice(4), name: '测试群' }], has_more: false }
        if (args[1] === '+chat-members-list') return { has_more: false, users: args.includes('oc_stranger') ? [] : [{ member_id: bot.installation.operator }] }
        if (args[2] === '/open-apis/im/v1/messages') return {items:[],has_more:false}
        return { name: '测试群' }
      },
    } as FeishuWire),
    start: async (bot,wire) => {
      const { group, mode } = bot.first!, scope = { ...f.scope, spaceId: group.spaceId }, access = new ProductAccess(bot.installation.id)
      if (!await f.store.transaction(scope, tx => tx.get('settings','current'))) await initializeCompany(f.store, scope, bot.installation, groupSettings(group,bot.installation.operator,[{id:bot.installation.operator}],mode,f.settings))
      const primary = { scope, installationId: bot.installation.id, access, sourceHealth:'ready', gatewayHttpControl: () => undefined,
        product: { handle: async (actor: string) => ({ actor, spaceId: scope.spaceId }) } } as unknown as CompanyServer
      started.push(bot.installation.id)
      return CompanyGroups.open({ store:f.store, primary, wire, factory: async () => { throw Error('unexpected group') } })
    },
  }
  let service = new PersonalInstallations(deps)
  const begin = async (who: PortalIdentity, appId: string) => new URL((await service.begin(who,{appId,appSecret:secretValue})).location).searchParams.get('state')!
  const server = createServer()
  try {
    const legacyKey = hash([deps.portalAppId,alice.tenantKey,alice.actor])
    const previousKey = hash([deps.portalAppId,alice.tenantKey,alice.actor,'3'])
    const previousReceipt = KV.workbench.guideSeen(previousKey)
    await f.store.transaction(f.scope,async tx => {
      await tx.put('kv',KV.workbench.legacyGuideSeen('employee/'+hash([alice.tenantKey,alice.actor])),{seen:true},0)
      await tx.put('kv',previousReceipt,{seen:true},0)
    })
    expect(await service.status(alice)).toMatchObject({phase:'bot',guideSeen:false})
    const round = await service.guideStatus(alice)
    expect(round).toEqual({ guideKey:hash([deps.portalAppId,alice.tenantKey,alice.actor,'4']),guideSeen:false })
    await expect(service.dismissGuide(alice,legacyKey)).rejects.toThrow('使用指南已更新')
    await expect(service.dismissGuide(alice,previousKey)).rejects.toThrow('使用指南已更新')
    await expect(service.dismissGuide(bob,round.guideKey)).rejects.toThrow('使用指南已更新')
    expect(await service.status(bob)).toMatchObject({guideSeen:false})
    expect(await f.store.transaction(f.scope,tx => tx.get('kv',previousReceipt))).toMatchObject({ value:{seen:true} })
    const lastRelease = hash([deps.portalAppId,alice.tenantKey,alice.actor,loomReleases[1]!.version])
    await f.store.transaction(f.scope,tx=>tx.put('kv',KV.workbench.releaseSeen(lastRelease),{seen:true},0))
    const release = await service.releaseStatus(alice)
    expect(release).toMatchObject({version:currentLoomRelease.version,seen:false})
    await expect(service.releaseStatus(alice,lastRelease)).rejects.toThrow('版本公告已更新')
    await expect(service.releaseStatus(bob,release.receiptKey)).rejects.toThrow('版本公告已更新')
    await expect(begin(alice,'cli_test')).rejects.toThrow()
    let state = await begin(alice,'cli_A')
    await expect(service.confirm(bob,state,'bob')).rejects.toThrow()
    await expect(service.confirm({...alice,csrf:'another-browser'},state,'alice')).rejects.toThrow()
    await expect(service.confirm(alice,state,'bob')).rejects.toThrow()
    expect(secrets.size).toBe(0)
    state = await begin(alice,'cli_A')
    await service.confirm(alice,state,'alice')
    await expect(service.confirm(alice,state,'alice')).rejects.toThrow()
    await expect(begin(bob,'cli_A')).rejects.toThrow()
    await expect(service.directory(bob)).rejects.toThrow()
    await expect(service.confirm(bob,await begin(bob,'cli_B'),'external')).rejects.toThrow()
    await service.confirm(bob,await begin(bob,'cli_B'),'bob')
    expect((await service.chats(alice)).chats.map(x=>x.chatId)).toEqual(['oc_A'])
    await expect(service.activate(alice,{chatId:'oc_stranger',mode:'auto'})).rejects.toThrow()
    const first = {chatId:'oc_A',mode:'observe'}
    const [a,aRetry,b] = await Promise.all([service.activate(alice,first),service.activate(alice,first),service.activate(bob,{chatId:'oc_B',mode:'auto'})])
    expect(a).toEqual(aRetry); expect(b.spaceId).not.toBe(a.spaceId); expect(started).toHaveLength(2)
    service = new PersonalInstallations(deps)
    await service.restore(); expect(started).toHaveLength(4)
    const mine = await service.directory(alice)
    expect(mine.actor).toBe('ou_Aalice')
    await expect(mine.workspaces.resolve(mine.actor,b.spaceId)).rejects.toThrow()
    expect(await mine.workspaces.list(mine.actor)).toMatchObject({ groups:[{spaceId:a.spaceId,mode:'observe'}] })
    const rows = await f.store.transaction(f.scope,tx=>tx.scan('installation'))
    expect(JSON.stringify(rows)).not.toContain(secretValue)
    const sessions = new ProductSessions(f.store,f.scope,f.access,{authorizeUrl:x=>x,exchange:async()=>({openId:alice.actor,unionId:alice.unionId,tenantKey:alice.tenantKey,expiresIn:3600})})
      .withMembership(async actor=>{ await f.store.transaction(f.scope,tx=>f.access.user(tx,actor)) },{allowIdentity:true})
    const login = await sessions.begin(), logged = await sessions.callback(login.location,login.browser,'fixture')
    await writeFile(join(f.folder,'index.html'),'<html><head></head></html>')
    const handler = productHttp({sessions,employees:service,workbench:verifier,origin:'https://loom.example',assets:f.folder,
      product:{ handle: async()=>{ throw Error('Unexpected company fallback') } } as never})
    server.on('request',handler)
    await new Promise<void>(done=>server.listen(0,'127.0.0.1',done))
    const address = server.address() as {port:number}
    const read = (path: string, init: RequestInit = {}) => fetch('http://127.0.0.1:' + address.port + path,{...init,headers:{cookie:'__Host-loom_session=' + logged.token,...init.headers}})
    expect(await (await read('/orchestrator/loom/')).text()).toContain('loom-employee-setup')
    expect(await (await read('/orchestrator/api/loom?installation=mine')).json()).toEqual({actor:mine.actor,spaceId:a.spaceId})
    expect((await read('/orchestrator/api/loom?installation=mine&workspace=' + b.spaceId)).status).toBe(403)
    expect((await read('/orchestrator/api/loom')).status).toBe(403)
    expect((await read('/orchestrator/api/loom/workbench/personal/activate',{method:'POST'})).status).toBe(403)
    const guide = '/orchestrator/api/loom/workbench/personal/guide'
    expect(await (await read(guide)).json()).toEqual({guideKey:previousKey,guideSeen:true})
    expect(await (await read(guide+guideRoundQuery)).json()).toEqual(round)
    expect(await (await read('/orchestrator/api/loom/workbench/personal/status')).json()).toMatchObject({guideKey:previousKey,guideSeen:true})
    expect((await read(guide+'?workspace='+b.spaceId)).status).toBe(403)
    expect((await read(guide+guideRoundQuery+'&workspace='+b.spaceId)).status).toBe(403)
    const dismiss = (guideKey: string, query = guideRoundQuery) => read('/orchestrator/api/loom/workbench/personal/dismiss-guide'+query,{method:'POST',
      headers:{origin:'https://loom.example','x-loom-csrf':logged.csrf,'idempotency-key':'guide-receipt','content-type':'application/json'},
      body:JSON.stringify({ guideKey })})
    expect((await dismiss(legacyKey)).status).toBe(409)
    expect((await dismiss(previousKey)).status).toBe(409)
    expect((await dismiss(round.guideKey,'')).status).toBe(409)
    expect(await (await dismiss(previousKey,'')).json()).toEqual({guideKey:previousKey,guideSeen:true})
    expect(await (await read(guide+guideRoundQuery)).json()).toEqual(round)
    const receipts = await Promise.all([dismiss(round.guideKey),dismiss(round.guideKey)])
    for (const receipt of receipts) expect(await receipt.json()).toEqual({ ...round,guideSeen:true })
    expect(await new PersonalInstallations(deps).status(alice)).toMatchObject({guideSeen:true})
    expect(await service.status(bob)).toMatchObject({guideSeen:false})
    const releasePath = '/orchestrator/api/loom/workbench/personal/release'
    expect(await (await read(releasePath)).json()).toEqual(release)
    expect((await read(releasePath+'?workspace='+b.spaceId)).status).toBe(403)
    const acknowledge = (csrf: string) => read(releasePath,{method:'POST',
      headers:{origin:'https://loom.example','x-loom-csrf':csrf,'idempotency-key':'release-receipt','content-type':'application/json'},
      body:JSON.stringify({receiptKey:release.receiptKey})})
    expect((await acknowledge('invalid-csrf')).status).toBe(403)
    expect(await (await acknowledge(logged.csrf)).json()).toEqual({...release,seen:true})
    expect(await (await acknowledge(logged.csrf)).json()).toEqual({...release,seen:true})
    expect(await new PersonalInstallations(deps).releaseStatus(alice)).toEqual({...release,seen:true})
    expect(await service.releaseStatus(bob)).toMatchObject({seen:false})
    await sessions.revoke(logged.token)
    expect((await read('/orchestrator/api/loom?installation=mine')).status).toBe(401)
    expect((await read(guide+guideRoundQuery)).status).toBe(401)
    expect((await read(releasePath)).status).toBe(401)
  } finally { if (server.listening) await new Promise<void>(done=>server.close(()=>done())); await f.close() }
})

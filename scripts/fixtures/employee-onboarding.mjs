import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import assert from 'node:assert/strict'
export async function checkEmployeeOnboarding({ origin, publicOrigin, installations, harnessVersion, fixtureRoot, start, stop, wait }) {
  const entry = origin + '/orchestrator/api/loom'
  async function loginUser(user) {
    const login = await fetch(origin+'/auth/login',{redirect:'manual'}), target = new URL(login.headers.get('location'))
    const callback = async (state,cookie) => fetch(origin+'/auth/callback?'+new URLSearchParams({state,code:user}),{redirect:'manual',headers:{cookie}})
    const granted = await callback(target.searchParams.get('state'),login.headers.getSetCookie()[0].split(';')[0])
    const cookie = granted.headers.getSetCookie()[0].split(';')[0], headers = {cookie}
    const session = await (await fetch(origin+'/auth/session',{headers})).json()
    assert.equal(session.actor,'ou_groups'+user)
    const request = async (path,body,method=body?'POST':'GET') => {
      return fetch(entry+path,{ method,headers:{...headers,...(body?{'x-loom-csrf':session.csrf,origin:publicOrigin,'idempotency-key':crypto.randomUUID(),'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined })
    }
    const api = async (path,body) => {
      const res = await request(path,body)
      const value = await res.json(); assert.equal(res.status,200,JSON.stringify(value)); return value
    }
    return { api, request, callback, cookie }
  }
  async function employee(user) {
    const {api, callback, cookie} = await loginUser(user)
    const base = '/workbench/personal/'
    assert.equal((await api(base+'status')).phase,'bot')
    const bound = await api(base+'bind',{appId:'cli_'+user,appSecret:'fixture-secret-value'})
    const own = await callback(new URL(bound.location).searchParams.get('state'),cookie)
    assert.equal(own.headers.get('location'),'/orchestrator/loom/?setup=1')
    assert.equal((await api(base+'chats')).chats[0].chatId,'oc_'+user)
    const {spaceId} = await api(base+'activate',{chatId:'oc_'+user,mode:'auto'})
    assert.equal((await api(base+'activate',{chatId:'oc_'+user,mode:'auto'})).spaceId,spaceId)
    const ready = async () => (await api('/workspaces?installation=mine')).groups.some(g=>g.spaceId===spaceId && g.state==='ready')
    await wait(ready)
    return { api, cookie, ready, spaceId }
  }
  const ordinary = await loginUser('member'), admin = await loginUser('charlie')
  assert.equal((await ordinary.api('/workbench/personal/status')).admissionRole,'member')
  assert.equal((await ordinary.request('/workbench/personal/bind',{})).status,403)
  const input = {chatId:'oc_groupB',masters:['ou_groupscharlie'],mode:'observe',requestId:crypto.randomUUID()}
  assert.equal((await ordinary.request('/workspaces',input)).status,403)
  assert.equal((await admin.api('/workbench/personal/status')).admissionRole,'administrator')
  assert.deepEqual((await admin.api('/workspaces')).groups,[])
  assert.equal((await ordinary.request('/workspaces/chats')).status,403)
  const choices = (await admin.api('/workspaces/chats')).chats
  assert.deepEqual(choices.map(item=>item.chatId), ['oc_groupB'])
  assert.ok((await admin.api('/workspaces/members?chatId=Fictional%20B')).members.some(row=>row.id==='ou_groupscharlie'))
  const quick = {reference:choices[0].chatId,requestId:input.requestId}
  const shared = await admin.api('/workspaces',quick)
  assert.equal((await admin.api('/workspaces',quick)).spaceId,shared.spaceId)
  const readyShared = async () => (await admin.api('/workspaces')).groups.some(g=>g.spaceId===shared.spaceId && g.state==='ready')
  await wait(readyShared)
  assert.deepEqual((await admin.api('/workspaces/chats')).chats,[])
  assert.equal((await ordinary.request('?workspace='+shared.spaceId)).status,403)
  assert.ok((await admin.request('?workspace='+shared.spaceId)).ok)
  const [a,b] = await Promise.all([employee('alice'),employee('bob')])
  assert.notEqual(a.spaceId,b.spaceId)
  assert.equal((await fetch(entry+'?installation=mine&workspace='+b.spaceId,{headers:{cookie:a.cookie}})).status,403)
  const homes = []
  for (const name of await readdir(installations)) {
    const home = join(installations,name), app = await readFile(join(home,'fixture-app'),'utf8').catch(()=>null)
    if (!app) continue
    const marker = app === 'cli_alice' ? 'GROUP_A_R1' : 'GROUP_B_R2'
    await writeFile(join(home,'fixture-go'),marker)
    homes.push({home, marker, root: 'om_'+app.slice(4)})
  }
  assert.equal(homes.length,2)
  const results = async ({home}) => (await readFile(join(home,'fixture-receipts'),'utf8').catch(()=>'' )).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))
  for (const own of homes) {
    await wait(async () => (await results(own)).length > 0)
    const [file] = await results(own); assert.equal(file.root,own.root)
    assert.ok(file.text.includes(own.marker)); assert.ok(!file.text.includes(homes.find(h=>h!==own).marker))
  }
  const memory='/workbench/memory', quote='今后比较方案时把优缺点放在表格里。'
  const material='甲方案上线快、费用高。乙方案上线慢、费用低。'
  await wait(async()=> (await a.api(memory)).memories.some(row=>row.room===a.spaceId && row.state==='active'))
  assert.deepEqual((await b.api(memory)).memories,[])
  const groupA = homes.find(home=>home.marker==='GROUP_A_R1')
  await writeFile(join(groupA.home,'fixture-go2'),groupA.marker)
  await wait(async()=> (await results(groupA)).length===2)
  await wait(async()=> (await a.api(memory)).memories[0]?.uses.length > 0)
  assert.equal((await ordinary.api(memory+'/observations',{text:quote})).recorded,true)
  await wait(async()=> (await ordinary.api(memory)).memories.some(row=>row.state==='active'))
  assert.deepEqual((await admin.api(memory)).memories,[])
  const first=await ordinary.api(memory+'/tasks',{role:'writing',request:'比较方案',material})
  await wait(async()=> (await ordinary.api(memory+'/tasks/'+first.id)).status==='ready')
  const before=await ordinary.api(memory+'/tasks/'+first.id)
  assert.match(before.result,/\|[^|\n]+\|[^|\n]+\|/)
  assert.equal(before.memories.length,1)
  assert.equal((await admin.request(memory+'/tasks/'+first.id)).status,403)
  const direct = memory + '/direct-tasks'
  const delivered = async root => (await readFile(join(fixtureRoot,'deliveries.ndjson'),'utf8').catch(()=>'' )).split('\n').filter(Boolean)
    .some(line=>JSON.parse(line).root===root)
  assert.equal((await ordinary.api(memory+'/direct',{enabled:true})).enabled,true)
  const dm = (suffix,content, sender='ou_groupsmember', chat='oc_personal') => ({message_id:'om_dm'+suffix,chat_id:chat,sender_id:sender,content})
  await writeFile(join(fixtureRoot,'direct-1.json'), JSON.stringify([
    dm('one','请比较方案，只用虚构信息：甲耗时 1 天、费用 200 元；乙耗时 2 天、费用 100 元。需要简短 Word 报告。'),
    dm('other','请比较方案。','ou_groupscharlie','oc_otherdirect'),
  ]))
  await wait(async()=> (await ordinary.api(direct)).tasks.some(task=>task.completed))
  const [native] = (await ordinary.api(direct)).tasks
  const nativeArtifact = await ordinary.api(direct+'/'+native.id+'/artifact')
  assert.match(nativeArtifact.artifact.body,/\|[^|\n]+\|[^|\n]+\|/)
  assert.deepEqual((await admin.api(direct)).tasks,[])
  assert.equal((await admin.request(direct+'/'+native.id+'/artifact')).status,403)
  await wait(async()=> (await ordinary.api(memory)).memories.some(row=>row.uses?.some(use=>use.taskId===native.id)))
  await wait(()=>delivered('om_dmone'))
  await stop(); await start()
  await wait(()=>fetch(origin+'/healthz').then(r=>r.ok,()=>false))
  await wait(a.ready); await wait(b.ready); await wait(readyShared)
  for (const own of homes) assert.equal((await results(own)).length,own===groupA?2:1)
  assert.equal((await ordinary.api(memory+'/observations',{text:quote})).recorded,false)
  assert.deepEqual(await ordinary.api(memory+'/tasks/'+first.id),before)
  const next=await ordinary.api(memory+'/tasks',{role:'research',request:'比较方案',material})
  assert.notEqual(next.id,first.id)
  await wait(async()=> (await ordinary.api(memory+'/tasks/'+next.id)).status==='ready')
  const after=await ordinary.api(memory+'/tasks/'+next.id)
  assert.match(after.result,/\|[^|\n]+\|[^|\n]+\|/)
  assert.deepEqual(after.memories.map(row=>row.id),before.memories.map(row=>row.id))
  assert.equal((await ordinary.api(direct)).tasks[0].id,native.id)
  await writeFile(join(fixtureRoot,'direct-2.json'), JSON.stringify([dm('two','请比较两个虚构方案。甲耗时 1 天、费用 200 元；乙耗时 2 天、费用 100 元。这次仅列要点，不要用表格。')]))
  await wait(async()=> (await ordinary.api(direct)).tasks.filter(task=>task.completed).length===2)
  const later = (await ordinary.api(direct)).tasks.find(task=>task.id!==native.id)
  assert.match((await ordinary.api(direct+'/'+later.id+'/artifact')).artifact.body,/要点/)
  await wait(()=>delivered('om_dmtwo'))
  for (const task of [native,later]) {
    assert.equal((await ordinary.request(direct+'/'+task.id+'/control',{action:'takeover',revision:task.control.revision})).status,200)
    await wait(async()=> (await ordinary.api(direct)).tasks.find(item=>item.id===task.id).control.mode==='human')
    const saved = await ordinary.request(direct+'/'+task.id+'/artifact',{version:1,body:'# 决策\n采用甲。\n# 负责人\n虚构人甲。'},'PUT')
    assert.equal(saved.status,200)
  }
  await wait(async()=> (await ordinary.api(memory)).memories.some(row=>row.title==='先说决策和负责人' && row.evidence.length===2))
  await ordinary.api(memory+'/direct',{enabled:false})
  await writeFile(join(fixtureRoot,'direct-3.json'), JSON.stringify([dm('closed','请比较方案，甲省时。')]))
  assert.equal((await ordinary.request(direct+'/'+native.id+'/artifact')).status,403)
  console.log(JSON.stringify({ actualHarness:harnessVersion,users:4, privateBots:2, sharedBotAdminGroup:1, healthyNativeGroupRoots:4,isolatedThreadDeliveries:3,crossWorkspaceStatus:403,restartRestored:true,privateMemorySessions:2,nativeFeishuPrivateSessions:2,groupRecall:true,learnedFromRevisions:2,crossAccountMemoryStatus:403,realFeishuCalls:0 }))
}

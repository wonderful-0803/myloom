#!/usr/bin/env node
/** Simulated per-app CLI, including strict identity configuration over stdin. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
const args = process.argv.slice(2), home = process.env.HOME, conf = join(home,'fixture-app')
assert.equal(process.env.LARKSUITE_CLI_CONFIG_DIR,join(home,'cli'))
assert.equal(process.env.LOOM_GROUPS_TEST_DATABASE_URL,undefined)
if (args[1] === 'init') {
  assert.ok(args.includes('--app-secret-stdin'))
  let text = ''; for await (const chunk of process.stdin) text += chunk
  assert.equal(text.trim(),'fixture-secret-value')
  await writeFile(conf,args[args.indexOf('--app-id')+1])
} else {
  const app = await readFile(conf,'utf8'), user = app.slice(4), chat = 'oc_'+user
  const ok = data => console.log(JSON.stringify({ok:true,data}))
  if (args[0] === 'config') console.log('strict-mode: bot')
  else if (args[0] === 'auth') console.log(JSON.stringify({appId:app,identities:{bot:{status:'ready',verified:true}}}))
  else if (args.includes('/open-apis/bot/v3/info')) console.log(JSON.stringify({bot:{open_id:'ou_bot'+user}}))
  else if (args.includes('/open-apis/im/v1/messages')) ok({items:[],has_more:false})
  else if (args.includes('/open-apis/im/v1/chats')) ok({items:[{chat_id:chat,name:user}],has_more:false})
  else if (args.includes('/open-apis/im/v1/chats/'+chat)) ok({name:user})
  else if (args.includes('+chat-members-list')) ok({users:[{member_id:'ou_'+user+user}],has_more:false})
  else if (args.includes('+messages-reply')) {
    const root = args[args.indexOf('--message-id')+1]
    if (args.includes('--file')) {
      const path = args[args.indexOf('--file')+1]
      const bytes = await readFile(path)
      const text = bytes.subarray(0,2).toString() === 'PK'
        ? (await promisify(execFile)('unzip',['-p',path,'word/document.xml'])).stdout
        : bytes.toString('utf8')
      await appendFile(join(home,'fixture-receipts'),JSON.stringify({root,text})+'\n')
    }
    ok({message_id:'om_receipt'+user})
  }
  else if (args[0] === 'event') {
    console.error('[event] ready event_key=im.message.receive_v1')
    const stop = new AbortController()
    process.stdin.on('end',()=>stop.abort()); process.stdin.resume()
    for (const sig of ['SIGINT','SIGTERM']) process.once(sig,()=>stop.abort())
    while (!stop.signal.aborted) {
      for (const suffix of ['', '2']) {
        const go = await readFile(join(home,'fixture-go'+suffix),'utf8').catch(()=>null)
        if (go && await writeFile(join(home,'fixture-sent'+suffix),'1',{flag:'wx'}).then(()=>true,()=>false)) {
          console.log(JSON.stringify({message_id:'om_'+user+suffix,chat_id:chat,chat_type:'group',sender_id:'ou_'+user+user,sender_type:'user',
            create_time:String(Date.now()),mentions:[],content:'仅总结虚构记录 '+go+'，不读取其他资料，回复原线程。' +
              (user==='alice' && !suffix ? '今后这个项目的总结用清单。' : '')}))
        }
      }
      await delay(100,undefined,{signal:stop.signal}).catch(()=>{})
    }
  } else throw Error('Unexpected synthetic CLI operation')
}

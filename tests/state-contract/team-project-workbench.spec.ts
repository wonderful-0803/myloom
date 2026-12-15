import { execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request } from 'node:https'
import { readFile, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { teamProjectAgentPath, teamProjectAgentSetupPath, teamProjectsLanding, teamProjectsPath } from '../../src/app/team-project-types.ts'
import type { TeamProject, TeamProjectDetail, TeamProjectSnapshot, TeamProjectStaged } from '../../src/app/team-project-types.ts'
import { CompanyGroups, CompanyServer, GroupEventBroker, productHttp } from '../../src/state/index.ts'
import type { FeishuWire } from '../../src/state/feishu.ts'
import { feishuTriggerId } from '../../src/sources/feishu-trigger.ts'
import { productFixture, testURL } from './fixtures/product.ts'

const projectApi = '/orchestrator/api/loom' + teamProjectsPath
type Browser = { cookie: string; csrf: string }
const openssl = (() => {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true } catch { return false }
})()

for (const dialect of ['sqlite', 'postgres'] as const) describe.skipIf(!openssl || dialect === 'postgres' && !testURL)(`team project workbench on ${dialect}`, () => {
  it('gives ordinary members one project version from Feishu, the workbench and a local Agent', async () => {
    const f = await productFixture(dialect, true), life = new AbortController()
    const certPath = join(f.folder, 'test-cert.pem'), keyPath = join(f.folder, 'test-key.pem')
    const queue: unknown[] = [], streamed: unknown[] = [], sends: string[][] = []
    let wake: (() => void) | undefined
    let rosterComplete = true
    let rosterFailures = 0
    const members = new Set(['ou_owner', 'ou_alice', 'ou_bob'])
    const source: FeishuWire = {
      async *events(signal, ready) {
        ready?.()
        const abort = () => wake?.()
        signal.addEventListener('abort', abort, { once: true })
        try {
          while (!signal.aborted) {
            if (queue.length) {
              const event = queue.shift()
              yield event
              streamed.push(event)
            } else await new Promise<void>(resolve => { wake = resolve })
          }
        } finally { signal.removeEventListener('abort', abort) }
      },
      async lark<T>(args: string[]) {
        if (args[1] === '+chat-members-list' && args.includes('oc_test')) {
          if (rosterFailures > 0) { rosterFailures--; throw new Error('Fixture roster transport unavailable') }
          return { users: [...members].map(member_id => ({ member_id, name: member_id.slice(3) })), has_more: !rosterComplete } as T
        }
        if (args[1] === '+messages-send') {
          sends.push(args)
          if (sends.length === 2) throw new Error('Fixture lost the receipt after submission')
          return { message_id: 'om_synthetic_delivery' } as T
        }
        if (args[2] === '/open-apis/im/v1/messages') return { items: [], has_more: false } as T
        throw new Error('Unexpected fixture Feishu call')
      },
    }
    let browserHandler: ReturnType<typeof productHttp> | undefined
    let primary: CompanyServer | undefined, groups: CompanyGroups | undefined
    let running: Promise<void> | undefined, tls: ReturnType<typeof createServer> | undefined
    try {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath,
        '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'], { stdio: 'ignore' })
      const cert = await readFile(certPath)
      tls = createServer({ key: await readFile(keyPath), cert }, (req, res) => {
        // The production LAN gateway checks every write for the public Origin before forwarding it.
        if (req.method === 'POST' && req.headers.origin !== origin) {
          res.writeHead(403).end(); return
        }
        void browserHandler?.(req, res)
      }).listen(0, '127.0.0.1')
      await once(tls, 'listening')
      const origin = `https://127.0.0.1:${(tls.address() as AddressInfo).port}`
      await writeFile(join(f.folder, 'index.html'), '<html><head></head><body>Loom</body></html>')
      const broker = new GroupEventBroker(source, { ...f, appId: 'cli_test', botId: 'ou_bot' })
      primary = await CompanyServer.open({ ...f, installationId:'installed', wire:broker.subscribe('oc_test'), embedded:true,
        origin, port:0, cli:'fixture', assets:f.folder, blobRoot:join(f.folder,'objects'), scratch:join(f.folder,'compute'),
        login:{ authorizeUrl: state => 'https://login.example/?state=' + state,
          exchange: async code => ({ openId:code,tenantKey:'test-tenant',expiresIn:3600 }) },
        teamProjects:{ spaceId:f.scope.spaceId,since:f.installation.since,groupDelivery:true },
        backend: async () => ({ assess: async () => ({ kind:'ignore', reason:'fixture' }), work: async () => ({state:'done'}),
          stop: async () => ({state:'done'}), close: async () => {} }) })
      const current = primary
      groups = await CompanyGroups.open({ store:f.store,primary:current,wire:source,factory:async () => { throw Error('Unexpected workspace') } })
      const directory = groups
      browserHandler = productHttp({ product:current.product, sessions:current.sessions.withMembership(actor => directory.authorize(actor), { allowIdentity:true }),
        origin, assets:f.folder, workspaces:directory, teamProjects: () => directory.teamProjects() })
      await current.start()
      running = broker.run(life.signal)
      await expect.poll(() => current.sourceHealth).toBe('ready')

      const call = (path: string, browser?: Browser, method = 'GET', payload?: unknown, headers: Record<string,string> = {}) =>
        new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; text: string }>((finish, reject) => {
          const req = request(origin + path, { method, ca: cert, headers: {
            ...(browser ? { cookie:browser.cookie, 'x-loom-csrf':browser.csrf } : {}),
            ...(method === 'GET' ? {} : { origin, 'idempotency-key':randomUUID() }),
            ...(payload === undefined ? {} : { 'content-type':'application/json' }), ...headers,
          } }, res => {
            res.setEncoding('utf8')
            let text = ''
            res.on('data', data => { text += data })
            res.on('end', () => finish({ status:res.statusCode!, headers:res.headers, text }))
            res.on('error', reject)
          })
          req.on('error', reject)
          req.end(payload === undefined ? undefined : JSON.stringify(payload))
        })
      const get = async <T>(browser: Browser, path: string) => {
        const result = await call(path, browser)
        expect(result.status, result.text).toBe(200)
        return JSON.parse(result.text) as T
      }
      const login = async (actor: string): Promise<Browser> => {
        const begin = await call('/auth/login?team-projects=1')
        expect(begin.status).toBe(302)
        const state = new URL(begin.headers.location!).searchParams.get('state')!
        const confirmed = await call('/auth/callback?' + new URLSearchParams({ state, code:actor }), undefined, 'GET', undefined,
          { cookie:begin.headers['set-cookie']![0]!.split(';')[0]! })
        expect(confirmed.headers.location).toBe(teamProjectsLanding)
        const cookie = confirmed.headers['set-cookie']![0]!.split(';')[0]!
        const loginState = await get<{ csrf: string }>({ cookie, csrf:'' }, '/auth/session')
        return { cookie, csrf:loginState.csrf }
      }
      expect((await call(teamProjectsLanding, undefined, 'GET', undefined, { accept:'text/html' })).headers.location).toBe('/auth/login?team-projects=1')
      const owner = await login('ou_owner'), alice = await login('ou_alice'), bob = await login('ou_bob'), outside = await login('ou_outside')
      expect((await call(teamProjectsLanding, alice)).text).toContain('name="loom-team-projects"')
      expect((await call('/orchestrator/api/loom', alice)).status).toBe(403)
      expect((await call(projectApi, outside)).status).toBe(403)
      expect((await call(projectApi, alice, 'POST', { name:'未经授权' })).status).toBe(403)
      const created = await call(projectApi, owner, 'POST', { name:'星桥' })
      expect(created.status, created.text).toBe(200)
      const project = JSON.parse(created.text) as TeamProject, path = projectApi + '/' + project.id
      const advance = f.raw('project-progress', '@Friday 项目进展「星桥」：登录验收通过', { sender_id:'ou_alice',message_type:'text',
        message_app_link:'https://applink.feishu.cn/client/message/link/open?token=synthetic-progress' })
      const recovered = f.raw('project-progress', '项目进展「星桥」：登录验收通过', {
        sender_id:'ou_alice', message_type:'text', mentions:[], history:true,
      })
      queue.push(advance, advance, recovered); wake?.()
      await expect.poll(() => streamed.length).toBe(3)
      await expect.poll(async () => (await get<TeamProjectDetail>(bob, path)).project.version).toBe(1)
      expect((await get<TeamProjectDetail>(alice, path)).updates).toMatchObject([{ text:'登录验收通过',author:'alice',origin:{kind:'feishu',messageId:'om_project-progress'} }])
      expect(await f.store.transaction(f.scope, tx => tx.get('trigger', feishuTriggerId('om_project-progress')))).toBeUndefined()
      expect(await f.store.transaction(f.scope, tx => tx.scan('ticket'))).toEqual([])
      expect((await call(path + '/updates', bob, 'POST', {kind:'next',text:'安排验收'}, {origin:'https://third-party.invalid'})).status).toBe(403)
      const token = randomBytes(32).toString('hex'), setupCode = randomBytes(32).toString('hex')
      const setupHeaders = { authorization: 'Bearer ' + setupCode }
      expect((await call(path + '/access/setup', bob, 'POST', { code: setupCode }, { origin:'https://third-party.invalid' })).status).toBe(403)
      rosterFailures = 2
      const unavailable = await call(path + '/access/setup', bob, 'POST', { code: setupCode })
      expect(unavailable.status).toBe(503)
      expect(JSON.parse(unavailable.text).error).toContain('暂时无法核验飞书群成员')
      rosterFailures = 1
      expect((await call(path + '/access/setup', bob, 'POST', { code: setupCode })).status).toBe(200)
      expect((await call(teamProjectAgentPath, undefined, 'GET', undefined, setupHeaders)).status).toBe(403)
      const previewSetup = await call(teamProjectAgentSetupPath, undefined, 'GET', undefined, setupHeaders)
      expect(previewSetup.status).toBe(200)
      expect(JSON.parse(previewSetup.text)).toEqual({ id: project.id, name:'星桥', member:'bob' })
      expect((await call(teamProjectAgentSetupPath, undefined, 'POST', { token }, setupHeaders)).status).toBe(200)
      const artifact = process.env.LOOM_TEST_TEAM_PROJECT_MCP
      const script = artifact ? [resolve(artifact)] : ['--experimental-transform-types', resolve('src/sync/team-project-mcp.ts')]
      const child = spawn(process.execPath, script, { env:{ NODE_EXTRA_CA_CERTS:certPath,LOOM_TEAM_PROJECT_ORIGIN:origin,LOOM_TEAM_PROJECT_TOKEN:token } })
      const closed = once(child, 'close')
      const lines = createInterface({ input:child.stdout }), messages = lines[Symbol.asyncIterator]()
      let id = 0
      const rpc = async (method: string, params: unknown) => {
        const requestId = ++id
        child.stdin.write(JSON.stringify({ jsonrpc:'2.0',id:requestId,method,params }) + '\n')
        const line = await messages.next()
        expect(line.done).toBe(false)
        const response = JSON.parse(line.value!)
        expect(response.id).toBe(requestId)
        return response.result
      }
      const tool = (name: string, args: unknown = {}) => rpc('tools/call', { name, arguments: args })
      try {
        await rpc('initialize', { protocolVersion:'2025-11-25',clientInfo:{name:'integration',version:'1'},capabilities:{} })
        child.stdin.write(JSON.stringify({ jsonrpc:'2.0',method:'notifications/initialized' }) + '\n')
        const original = JSON.parse((await tool('loom_read_project')).content[0].text) as TeamProjectSnapshot
        expect(original.project.version).toBe(1)
        const result = {kind:'proposal',text:'建议压测复核后再发版'}
        const staged = JSON.parse((await tool('loom_stage_project_result', result)).content[0].text) as TeamProjectStaged
        expect(new URL(staged.reviewUrl).origin).toBe(origin)
        expect((await get<TeamProjectDetail>(alice, path)).drafts).toEqual([])
        const preview = await get<TeamProjectDetail>(bob, path)
        expect(preview.project.version).toBe(1)
        expect(preview.drafts[0]).toMatchObject({ id:staged.id, ...result })
        const publish = await call(path + '/drafts/' + staged.id + '/publish', bob, 'POST', { digest:preview.drafts[0]!.digest })
        expect(publish.status, publish.text).toBe(200)
        expect(JSON.parse(publish.text).version).toBe(2)
        const portal = await get<TeamProjectDetail>(alice, path)
        const agent = JSON.parse((await tool('loom_read_project')).content[0].text) as TeamProjectSnapshot
        expect(agent).toEqual({ project:portal.project, updates:portal.updates })
        expect(agent.updates).toContainEqual(expect.objectContaining({ ...result, author:'bob' }))
        const selected = { kind: 'progress', text: '## 进展\n  - 已完成第一轮' }
        const groupTool = 'loom_stage_group_result'
        expect(await tool(groupTool, { ...selected, chat_id: 'oc_other' })).toMatchObject({ isError:true })
        expect(await tool(groupTool, { ...selected, path: '/private/source.md' })).toMatchObject({ isError:true })
        const share = JSON.parse((await tool(groupTool, selected)).content[0].text) as TeamProjectStaged
        expect(share.id).not.toBe(staged.id)
        expect(JSON.parse((await tool(groupTool, selected)).content[0].text)).toEqual(share)
        expect(sends).toEqual([])
        const groupPreview = (await get<TeamProjectDetail>(bob, path)).drafts[0]!
        expect(groupPreview).toMatchObject({ id: share.id, ...selected,
          groupDestination: { group: 'Fictional group', bot: 'Fixture', reviewer: 'bob' } })
        expect((await get<TeamProjectDetail>(alice, path)).drafts).toEqual([])
        const draftPath = path + '/drafts/' + share.id
        const approve = draftPath + '/approve-group'
        const digest = { digest: groupPreview.digest }
        const wrongProject = JSON.parse((await call(projectApi, owner, 'POST', { name:'其他项目' })).text) as TeamProject
        expect((await call(approve, undefined, 'POST', digest, { authorization: 'Bearer ' + token })).status).toBe(403)
        expect((await call(approve, bob, 'POST', digest, { 'x-loom-csrf': 'invalid' })).status).toBe(403)
        expect((await call(approve, alice, 'POST', digest)).status).toBe(403)
        expect((await call(approve, outside, 'POST', digest)).status).toBe(403)
        expect((await call(approve.replace(path, projectApi + '/' + wrongProject.id), bob, 'POST', digest)).status).toBe(403)
        expect((await call(approve, bob, 'POST', { digest: '0'.repeat(64) })).status).toBe(409)
        expect((await call(approve, bob, 'POST', { ...digest, chatId: 'oc_other' })).status).toBe(400)
        expect((await call(draftPath + '/publish', bob, 'POST', digest)).status).toBe(403)
        expect(sends).toEqual([])
        const approvals = await Promise.all([call(approve, bob, 'POST', digest), call(approve, bob, 'POST', digest)])
        for (const response of approvals) expect(response.status, response.text).toBe(200)
        expect(JSON.parse(approvals[0]!.text)).toMatchObject({ id:JSON.parse(approvals[1]!.text).id, draftId:share.id, version:3 })
        await expect.poll(async () => (await get<TeamProjectDetail>(bob, path)).groupDeliveries?.[0]?.status, { timeout: 6000 }).toBe('sent')
        expect(sends).toEqual([['im', '+messages-send', '--chat-id', 'oc_test', '--msg-type', 'text',
          '--content', JSON.stringify({ text: selected.text }), '--idempotency-key', expect.stringMatching(/^[a-f0-9]{32}$/)]])
        expect((await get<TeamProjectDetail>(alice, path)).groupDeliveries).toBeUndefined()
        expect((await get<TeamProjectDetail>(alice, path)).updates[0]).toMatchObject({ ...selected, author:'bob', version:3 })
        const uncertain = JSON.parse((await tool(groupTool, { ...selected, text: '已发送但缺少回执。' })).content[0].text) as TeamProjectStaged
        const uncertainDigest = { digest: (await get<TeamProjectDetail>(bob, path)).drafts[0]!.digest }
        const uncertainPath = path + '/drafts/' + uncertain.id + '/approve-group'
        expect((await call(uncertainPath, bob, 'POST', uncertainDigest)).status).toBe(200)
        await expect.poll(async () => (await get<TeamProjectDetail>(bob, path)).groupDeliveries?.find(d => d.draftId === uncertain.id)?.status, { timeout: 6000 }).toBe('unknown')
        expect(JSON.parse((await call(uncertainPath, bob, 'POST', uncertainDigest)).text)).toMatchObject({ status:'unknown', version:4 })
        expect(sends).toHaveLength(2)
        expect(await f.store.transaction(f.scope, tx => tx.scan('ticket'))).toEqual([])
        members.delete('ou_bob')
        expect((await call(path, bob)).status).toBe(403)
        expect(await tool('loom_read_project')).toMatchObject({ isError:true })
      } finally {
        child.stdin.end()
        lines.close()
        expect(await closed).toEqual([0, null])
      }
      rosterComplete = false
      queue.push(f.raw('project-after-failure','@Friday 项目下一步「星桥」：整理交付说明',{sender_id:'ou_alice',message_type:'text'}),
        f.raw('normal-after-failure','普通群聊消息',{mentions:[]}))
      wake?.()
      await expect.poll(() => f.store.transaction(f.scope, async tx => !!await tx.get('trigger', feishuTriggerId('om_normal-after-failure')))).toBe(true)
      expect(current.sourceHealth).toBe('ready')
      rosterComplete = true
      await expect.poll(async () => (await get<TeamProjectDetail>(alice, path)).project.version, { timeout: 6000 }).toBe(5)
      expect((await get<TeamProjectDetail>(alice, path)).updates).toContainEqual(expect.objectContaining({ text:'整理交付说明',author:'alice' }))
    } finally {
      life.abort()
      if (groups) await groups.close()
      else await primary?.stop()
      await running
      if (tls?.listening) {
        const closed = once(tls, 'close')
        tls.close()
        await closed
      }
      await delay(0)
      await f.close()
    }
  }, 20_000)
})

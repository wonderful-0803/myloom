import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { feishuTrigger } from '../../src/sources/feishu-trigger.ts'
import { AccessDenied, AsyncTaskRuntime, DurableArtifacts, FeishuLogin, ProductSessions, StateProduct, productHttp } from '../../src/state/index.ts'
import type { SettingsRecord } from '../../src/state/access.ts'
import type { FeishuWire } from '../../src/state/feishu.ts'
import { SharedContext, topicAuthorizationPrefix } from '../../src/state/shared-context.ts'
import { productFixture, testURL } from './fixtures/product.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })

const origin = 'https://workbench.example'
type Actor = 'ou_owner' | 'ou_second'
const stateFrom = (location: string) => new URL(location).searchParams.get('state')!.slice(topicAuthorizationPrefix.length)
function rawMessage<T extends { content?: string }>(message: T) {
  const { content, ...meta } = message
  return { ...meta, body: { content: JSON.stringify({ text: content }) } }
}
async function fixture(dialect: 'sqlite' | 'postgres') {
  const f = await productFixture(dialect, true)
  cleanups.push(f.close)
  const runtime = new AsyncTaskRuntime({ ...f, actorId: 'ou_owner', authorize: f.access.authorize,
    assess: async () => ({ kind: 'ignore', reason: 'fixture' }), work: async () => ({ state: 'done' }), stop: async () => ({ state: 'done' }),
    delivery: { authorize: async () => {}, send: async () => { throw new Error('No sends in this fixture') } } })
  cleanups.push(() => runtime.stop())
  const rootEvent = f.raw('root', 'Fictional context root', { thread_id: 'omt_fixture' })
  const rootTrigger = feishuTrigger(rootEvent, 'ou_bot', 'cli_test')!
  rootTrigger.meta.loomSpace = f.scope.spaceId
  const identity = () => ({ id: randomUUID(), userId: 'ou_owner' })
  await runtime.app.receive(identity(), 'installed', 'om_root', rootTrigger)
  const decision = await runtime.app.decide(identity(), rootTrigger.id, { kind: 'accept', title: 'Synthetic task', scope: 'Fixture topic', reason: 'fixture' })
  expect(decision.ticketId).toBeDefined()
  const ticketId = decision.ticketId!
  const root = { message_id: 'om_root', chat_id: 'oc_test', content: rootTrigger.text, create_time: rootEvent.create_time,
    sender: { id: 'ou_owner', sender_type: 'user' }, msg_type: 'text', thread_id: 'omt_fixture',
    message_app_link: 'https://applink.feishu.cn/client/message/link/open?token=fictional-root' }
  const reply = { ...root, message_id: 'om_reply', root_id: 'om_root', content: 'Fictional context reply',
    create_time: String(Number(rootEvent.create_time) + 500),
    message_app_link: 'https://applink.feishu.cn/client/message/link/open?token=fictional-reply' }
  type FixtureMessage = Partial<typeof reply> & { message_id: string; deleted?: boolean; updated?: boolean; update_time?: string
    message_position?: string; thread_message_position?: string }
  const live = {
    roster: { users: [{ member_id: 'ou_owner' }, { member_id: 'ou_second' }], has_more: false },
    listed: [reply, root] as FixtureMessage[],
    messages: [root, reply] as FixtureMessage[],
    beforeBatch: undefined as (() => Promise<void>) | undefined,
    beforeExchange: undefined as (() => Promise<void>) | undefined,
    hiddenFrom: undefined as Actor | undefined,
    lookups: 0,
  }
  const wire: FeishuWire = { async *events() {}, async lark<T>(args: string[], signal: AbortSignal) {
    signal.throwIfAborted()
    live.lookups++
    if (args[1] === '+chat-members-list') {
      expect(args[args.indexOf('--chat-id') + 1]).toBe('oc_test')
      return live.roster as T
    }
    if (args[2] === '/open-apis/im/v1/messages/mget') {
      expect(JSON.parse(args[4]!)).toEqual({ message_ids: ['om_root'] })
      return { items: [rawMessage(root)] } as T
    }
    if (args[2] === '/open-apis/im/v1/messages') {
      expect(JSON.parse(args[4]!)).toEqual({ container_id_type: 'thread', container_id: 'omt_fixture', page_size: 20, sort_type: 'ByCreateTimeDesc' })
      return { items: live.listed.map(rawMessage), has_more: false } as T
    }
    throw new Error('Unexpected source operation')
  } }
  const keys = { ou_owner: generateKeyPairSync('ed25519'), ou_second: generateKeyPairSync('ed25519') }
  const pilot = { spaceId: f.scope.spaceId, appId: f.installation.appId, chatId: 'oc_test', generation: 1, enabled: true,
    clients: Object.entries(keys).map(([actor, key]) => ({ actor, publicKey: key.publicKey.export({ type: 'spki', format: 'pem' }).toString() })) }
  const consent = new FeishuLogin({ appId: pilot.appId, redirectUri: origin + '/auth/callback', appSecret: async () => 'fixture-app-secret',
    request: async (input, init) => {
      const url = new URL(String(input)), actor = new Headers(init?.headers).get('authorization')?.slice('Bearer fixture-'.length)
      expect(url.origin).toBe('https://open.feishu.cn')
      expect(init?.redirect).toBe('error')
      if (url.pathname === '/open-apis/authen/v2/oauth/token') {
        const request = JSON.parse(String(init?.body))
        expect(request).toMatchObject({ client_id: pilot.appId, grant_type: 'authorization_code',
          code_verifier: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), redirect_uri: origin + '/auth/callback' })
        await live.beforeExchange?.()
        return Response.json({ access_token: 'fixture-' + request.code, expires_in: 7200 })
      }
      if (url.pathname === '/open-apis/authen/v1/user_info')
        return Response.json({ code: 0, data: { open_id: actor, tenant_key: f.installation.tenantKey } })
      expect(url.pathname).toBe('/open-apis/im/v1/messages/mget')
      expect(actor).toMatch(/^ou_(owner|second)$/)
      const ids = url.searchParams.getAll('message_ids')
      expect(ids).toEqual(['om_root', 'om_reply'])
      await live.beforeBatch?.()
      const items = ids.flatMap(id => id === 'om_reply' && actor === live.hiddenFrom ? []
        : live.messages.filter(message => message.message_id === id).map(rawMessage))
      return Response.json({ code: 0, data: { items } })
    } })
  const options = { ...f, origin, pilot, wire, consent }
  const service = new SharedContext(options)
  await service.activate()
  const product = new StateProduct({ ...f, runtime, sharedContext: service, artifacts: new DurableArtifacts({ ...f,
    authorize: (tx, actor, id, action, version) => f.access.artifact(tx, actor, id, action, version) }) })
  const claim = (code: string, actor: Actor = 'ou_owner') =>
    ({ code, proof: sign(null, Buffer.from(JSON.stringify(['loom-shared-context-read-v1', origin, code])), keys[actor].privateKey).toString('base64url') })
  const browser = (actor = 'ou_owner') => ({ actor, tenantKey: f.installation.tenantKey, csrf: 'fixture-browser-token-' + actor })
  const grant = async (actor = 'ou_owner') => {
    const identity = browser(actor), approval = await service.begin(identity, ticketId)
    return service.finish(identity, stateFrom(approval.location), actor)
  }
  return { ...f, ticketId, service, product, options, live, root, reply, claim, grant, browser }
}

for (const dialect of ['sqlite', 'postgres'] as const) (dialect === 'postgres' && !testURL ? describe.skip : describe)(`Friday shared context on ${dialect}`, () => {
  it('releases the same authorized text and originals once per employee, using each employee’s separate signature', async () => {
    const f = await fixture(dialect)
    const one = await f.grant(), two = await f.grant('ou_second')
    expect(one.code).not.toBe(two.code)
    const lookups = f.live.lookups
    await expect(f.service.read(f.claim(one.code, 'ou_second'))).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.grant('ou_guest')).rejects.toBeInstanceOf(AccessDenied)
    expect(f.live.lookups).toBe(lookups)
    const view = { truncated: false, fragments: [
      { id: f.root.message_id, at: new Date(Number(f.root.create_time)).toISOString(), text: f.root.content, url: f.root.message_app_link },
      { id: f.reply.message_id, at: new Date(Number(f.reply.create_time)).toISOString(), text: f.reply.content, url: f.reply.message_app_link },
    ] }
    expect(await f.service.read(f.claim(one.code))).toEqual(view)
    expect(await f.service.read(f.claim(two.code, 'ou_second'))).toEqual(view)
    const reopened = new SharedContext(f.options)
    await reopened.activate()
    await expect(reopened.read(f.claim(one.code))).rejects.toBeInstanceOf(AccessDenied)
  })

  it('rejects old bindings, incomplete membership, edited or withdrawn sources, and messages outside the selected topic', async () => {
    const f = await fixture(dialect)
    const old = await f.grant(), current = await f.grant()
    await expect(f.service.read(f.claim(old.code))).rejects.toBeInstanceOf(AccessDenied)
    f.live.roster.has_more = true
    await expect(f.service.read(f.claim(current.code))).rejects.toBeInstanceOf(AccessDenied)
    f.live.roster.has_more = false
    f.live.roster.users = [{ member_id: 'ou_second' }]
    await expect(f.service.read(f.claim(current.code))).rejects.toBeInstanceOf(AccessDenied)
    f.live.roster.users.push({ member_id: 'ou_owner' })
    f.live.hiddenFrom = 'ou_owner'
    await expect(f.service.read(f.claim(current.code))).rejects.toBeInstanceOf(AccessDenied)
    f.live.hiddenFrom = undefined
    f.live.messages = [{ ...f.root, content: 'Edited root' }, f.reply]
    await expect(f.service.read(f.claim(current.code))).rejects.toBeInstanceOf(AccessDenied)
    f.live.messages = [f.root, { ...f.reply, deleted: true }]
    await expect(f.service.read(f.claim(current.code))).rejects.toBeInstanceOf(AccessDenied)
    f.live.messages = [f.root, { ...f.reply, root_id: 'om_other' }]
    await expect(f.service.read(f.claim(current.code))).rejects.toBeInstanceOf(AccessDenied)
    f.live.messages = [f.root, { ...f.reply, chat_id: 'oc_other' }]
    await expect(f.service.read(f.claim(current.code))).rejects.toBeInstanceOf(AccessDenied)
  })

  it('reads a retained source marked updated only when its original text and current version agree', async () => {
    const f = await fixture(dialect)
    const { code } = await f.grant(), claim = f.claim(code)
    const version = Number(f.root.create_time) + 16_632
    const root = { ...f.root, updated: true, update_time: String(version) }

    f.live.listed = [root, f.reply]
    f.live.messages = [{ ...root, update_time: String(version + 200) }, f.reply]
    await expect(f.service.read(claim)).rejects.toBeInstanceOf(AccessDenied)
    f.live.messages = [{ ...root, content: 'A different current source' }, f.reply]
    await expect(f.service.read(claim)).rejects.toBeInstanceOf(AccessDenied)

    const reply = { ...f.reply, updated: true }
    f.live.listed = [root, reply]
    f.live.messages = [root, reply]
    await expect(f.service.read(claim)).rejects.toBeInstanceOf(AccessDenied)

    f.live.listed = [root, f.reply]
    f.live.messages = [root, f.reply]
    expect((await f.service.read(claim)).fragments.map(fragment => fragment.text)).toEqual([f.root.content, f.reply.content])
    await expect(f.service.read(claim)).rejects.toBeInstanceOf(AccessDenied)
  })

  it('blocks an in-flight read when the employee revokes the grant or the group authorization changes', async () => {
    const f = await fixture(dialect)
    const one = await f.grant()
    f.live.beforeBatch = async () => { await f.service.revoke('ou_owner', f.ticketId) }
    await expect(f.service.read(f.claim(one.code))).rejects.toBeInstanceOf(AccessDenied)
    const two = await f.grant()
    f.live.beforeBatch = () => f.store.transaction(f.scope, async tx => {
      const row = (await tx.get<SettingsRecord>('settings', 'current'))!
      row.value.settings.sources.feishu!.enabled = false
      row.value.revision++
      await tx.put('settings', row.id, row.value, row.revision)
    })
    await expect(f.service.read(f.claim(two.code))).rejects.toBeInstanceOf(AccessDenied)
  })

  it('binds the one-use Feishu consent to the browser and employee, including while authorization is under way', async () => {
    const f = await fixture(dialect), identity = f.browser()
    const start = async () => stateFrom((await f.service.begin(identity, f.ticketId)).location)
    const state = await start()
    await expect(f.service.finish({ ...identity, csrf: 'different-session' }, state, 'ou_owner')).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.finish(identity, state, 'ou_second')).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.finish(identity, state, 'ou_owner')).rejects.toBeInstanceOf(AccessDenied)
    const other = await start()
    f.live.beforeExchange = async () => { await f.service.revoke('ou_owner', f.ticketId) }
    await expect(f.service.finish(identity, other, 'ou_owner')).rejects.toBeInstanceOf(AccessDenied)
  })

  it('checks group membership after source fetch and reconstructs native references when Feishu omits the AppLink', async () => {
    const f = await fixture(dialect), grant = await f.grant()
    f.live.beforeBatch = async () => { f.live.roster.users = [{ member_id: 'ou_second' }] }
    await expect(f.service.read(f.claim(grant.code))).rejects.toBeInstanceOf(AccessDenied)
    f.live.beforeBatch = undefined
    f.live.roster.users.push({ member_id: 'ou_owner' })
    const root = { ...f.root, message_app_link: undefined, message_position: '28', thread_message_position: '-1' }
    const reply = { ...f.reply, message_app_link: undefined, message_position: '-3', thread_message_position: '17' }
    f.live.listed = [root, reply]
    f.live.messages = [root, reply]
    const result = await f.service.read(f.claim(grant.code))
    expect(result.fragments[0]?.url).toBe('https://applink.feishu.cn/client/chat/open?openChatId=oc_test&position=28')
    expect(result.fragments[1]?.url).toBe('https://applink.feishu.cn/client/thread/open?openthreadid=omt_fixture&openchatid=oc_test&open_thread_id=omt_fixture&open_chat_id=oc_test&thread_position=17')
  })

  it('allows only one concurrent release and rejects expired grants and an old deployment generation', async () => {
    const f = await fixture(dialect)
    const one = await f.grant(), claim = f.claim(one.code)
    const replay = await Promise.allSettled([f.service.read(claim), f.service.read(claim)])
    expect(replay.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected'])
    const two = await f.grant()
    await f.store.transaction(f.scope, async tx => {
      const [row] = await tx.scan<{ until: number }>('grant', { active: true, limit: 20, includeIndex: true })
        .then(rows => rows.filter(item => item.id.startsWith('shared-context/grant/')))
      expect(row).toBeDefined()
      await tx.put('grant', row!.id, { ...row!.value, until: await tx.now() - 1 }, row!.revision, row!.index)
    })
    await expect(f.service.read(f.claim(two.code))).rejects.toBeInstanceOf(AccessDenied)
    const three = await f.grant()
    const other = new SharedContext({ ...f.options, pilot: { ...f.options.pilot, generation: 2, enabled: false } })
    f.live.beforeBatch = () => other.activate()
    await expect(f.service.read(f.claim(three.code))).rejects.toBeInstanceOf(AccessDenied)
    await expect(other.read(f.claim(three.code))).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.activate()).rejects.toThrow('new generation')
    await expect(f.grant()).rejects.toBeInstanceOf(AccessDenied)
  })

  it('uses the Workbench identity to issue and revoke and a signed HTTPS-origin bridge request to read', async () => {
    const f = await fixture(dialect)
    const sessions = new ProductSessions(f.store, f.scope, f.access, { authorizeUrl: state => `https://login.example/?state=${state}`,
      exchange: async () => ({ openId: 'ou_owner', tenantKey: 'test-tenant', expiresIn: 3600 }) })
    const start = await sessions.begin(), auth = await sessions.callback(new URL(start.location).searchParams.get('state')!, start.browser, 'fixture')
    const handler = productHttp({ product: f.product, sessions, origin, assets: f.folder })
    const server = createServer((req, res) => { void handler(req, res) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
    const local = `http://127.0.0.1:${(server.address() as { port: number }).port}/orchestrator/api/loom`
    const grantUrl = `${local}/tasks/${encodeURIComponent(f.ticketId)}/shared-context-grant`
    const browser = { cookie: `__Host-loom_session=${auth.token}`, origin, 'x-loom-csrf': auth.csrf,
      'idempotency-key': randomUUID(), 'content-type': 'application/json' }
    const read = (raw: unknown) => fetch(`${local}/shared-context/read`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(raw) })
    const denied = await fetch(grantUrl, { method: 'POST', headers: { ...browser, origin: 'https://wrong.example' }, body: '{}' })
    expect(denied.status).toBe(403)
    const issued = await fetch(grantUrl, { method: 'POST', headers: browser, body: '{}' })
    expect(issued.status).toBe(200)
    expect(issued.headers.get('cache-control')).toBe('no-store')
    const complete = async (response: Response) => {
      const { location } = await response.json() as { location: string }
      const oauth = new URL(location)
      expect(oauth.searchParams.get('scope')).toBe('im:message:readonly im:message.group_msg:get_as_user')
      expect(oauth.searchParams.get('code_challenge_method')).toBe('S256')
      const callback = new URL('/auth/callback', local)
      callback.searchParams.set('state', oauth.searchParams.get('state')!)
      callback.searchParams.set('code', 'ou_owner')
      const accepted = await fetch(callback, { headers: { cookie: browser.cookie } })
      expect(accepted.status).toBe(200)
      expect(accepted.headers.get('cache-control')).toBe('no-store')
      expect(accepted.headers.get('referrer-policy')).toBe('no-referrer')
      const result = await accepted.text()
      expect(result).not.toContain('fixture-ou_owner')
      const code = result.match(/href="http:\/\/127\.0\.0\.1:40765\/open#([A-Za-z0-9_-]{43})"/)?.[1]
      expect(code).toBeDefined()
      expect(result).toContain(`value="${code}"`)
      expect((await fetch(callback, { headers: { cookie: browser.cookie } })).status).toBe(403)
      return code!
    }
    const one = await complete(issued)
    const result = await read(f.claim(one))
    expect(result.status).toBe(200)
    expect(await result.json()).toMatchObject({ fragments: [{ text: f.root.content }, { text: f.reply.content }] })
    expect((await read(f.claim(one))).status).toBe(403)
    const next = await fetch(grantUrl, { method: 'POST', headers: { ...browser, 'idempotency-key': randomUUID() }, body: '{}' })
    const two = await complete(next)
    expect((await fetch(grantUrl, { method: 'DELETE', headers: browser, body: '{}' })).status).toBe(200)
    expect((await read(f.claim(two))).status).toBe(403)
  })
})

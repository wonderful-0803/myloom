import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { describe, expect, it } from 'vitest'
import type { LoomSummary } from '../../src/app/loom-types.ts'
import { AccessDenied } from '../../src/state/access.ts'
import { FeishuLogin, ProductSessions } from '../../src/state/auth.ts'
import { baseExportScopes, feishuBaseResource, type BaseCells, type BaseRecord, type FeishuBasePort } from '../../src/state/feishu-base.ts'
import type { GroupSummaries } from '../../src/state/group-summaries.ts'
import { hash } from '../../src/state/hash.ts'
import { productHttp } from '../../src/state/http.ts'
import type { StateProduct } from '../../src/state/product.ts'
import { SummaryBaseSync } from '../../src/state/summary-base.ts'
import { productFixture, testURL } from './fixtures/product.ts'

const owner = { tenantKey: 'test-tenant', actor: 'ou_owner' }, other = { ...owner, actor: 'ou_second' }
const template = 'https://company.feishu.cn/base/basTemplate01', copied = 'https://company.feishu.cn/base/basReportCopy01'
const baseToken = 'test-user-grant-do-not-persist-in-clear', refreshToken = 'test-refresh-do-not-persist-in-clear'
const project = hash('parent'), child = hash('child'), source = hash('source')
const reports = (board: string, week: number): LoomSummary => {
  const start = `2026-11-${week}T00:00:00.000Z`, end = `2026-11-${week + 1}T00:00:00.000Z`
  return { id: hash([board, week]), delegationId: board, cadence: 'weekly', groups: [], start, end, createdAt: end, label: start.slice(0, 10),
    period: { start: start.slice(0, 10), end: end.slice(0, 10) }, unassigned: [],
    sources: [{ id: source, group: '测试群', at: start, text: 'private raw source text', url: 'https://company.feishu.cn/docx/privateDocument01' }],
    projects: [
      { id: project, name: '灯塔项目', group: '测试群', status: 'progress', items: [
        { title: '上线', text: '已完成联调。补充说明不需要同步。', status: 'progress', next: '启动验收', evidence: [{ id: source, text: 'private raw source text' }] },
      ] },
      { id: child, name: '导出优化', group: '测试群', status: 'blocked', items: [
        { title: '权限', text: '等待权限开通', status: 'blocked', next: '核对测试账号', evidence: [{ id: source, text: 'private raw source text' }] },
      ] },
    ] }
}

function fakeBase() {
  const remote = new Map<string, BaseRecord[]>(), pending: BaseRecord[] = []
  const writes: string[] = [], exports: { name: string; url: string; table: string }[] = []
  const actions = { uncertain: false, unknownCopy: false, unknownExport: false }
  let serial = 0
  const table = (id: string) => {
    if (!remote.has(id)) remote.set(id, [])
    return remote.get(id)!
  }
  const port: FeishuBasePort = {
    async copy(token, resource) {
      expect(token).toMatch(/^test-user-grant/)
      expect(resource.url).toBe(template)
      writes.push('copy'); if (actions.unknownCopy) throw Error('connection cut')
      return feishuBaseResource(copied)
    },
    async createExport(token, name) {
      expect(token).toBe(baseToken)
      const serial = exports.length + 1
      const url = `https://company.feishu.cn/base/basExport${serial}`
      exports.push({ name, url, table: `tblExport${serial}` })
      if (actions.unknownExport) throw new Error('lost create receipt')
      return feishuBaseResource(url)
    },
    async inspectExport(_token, target) {
      return { id: exports.find(entry => entry.url === target.url)!.table, fields: {} }
    },
    async inspect(token) {
      expect(token).toMatch(/^test-user-grant/)
      return { settings: { id: 'settings', fields: {} }, projects: { id: 'projects', fields: {} } }
    },
    async list(_token, _target, targetTable, filter) {
      const records = table(targetTable.id)
      return structuredClone(filter ? records.filter(record => record.cells[filter[0]] === filter[1]) : records)
    },
    async create(_token, _target, targetTable, cells) {
      expect(cells.length).toBeLessThanOrEqual(200)
      const created = cells.map(data => ({ id: 'rec_' + ++serial, cells: structuredClone(data) }))
      writes.push('create:' + targetTable.id)
      if (targetTable.id !== 'settings' && actions.uncertain) { pending.push(...created); throw Error('result lost before readback') }
      table(targetTable.id).push(...created)
    },
    async update(_token, _target, targetTable, changes: Record<string, BaseCells>) {
      writes.push('update:' + targetTable.id)
      for (const [id, columns] of Object.entries(changes)) Object.assign(table(targetTable.id).find(row => row.id === id)!.cells, columns)
    },
  }
  return { table, port, actions, pending, writes, exports }
}

for (const dialect of ['sqlite','postgres'] as const) (dialect === 'postgres' && !testURL ? describe.skip : describe)(`Feishu Base publication (${dialect})`, () => {
  it('fences OAuth, keeps the same project rows across restart, and advances only the newest period', async () => {
    const f = await productFixture(dialect), scope = { ...f.scope, spaceId:'summary-test' }, board = randomUUID(), secondBoard = randomUUID()
    const first = reports(board, 16), next = reports(board, 23), denied = reports(board, 26), stranger = reports(secondBoard, 16)
    const resources = [first, next, denied, stranger], remote = fakeBase()
    let providerActor = owner.actor, granted = true, refreshes = 0, expiresIn = 3600, challenge = '', scopes = ''
    const login = new FeishuLogin({ appId: 'cli_test', redirectUri: 'https://loom.example/auth/callback', appSecret: async () => 'synthetic-secret',
      request: async (input, init) => {
        const url = new URL(String(input))
        expect(url.origin).toBe('https://open.feishu.cn')
        if (url.pathname === '/open-apis/authen/v2/oauth/token') {
          expect(init?.headers).toEqual({ 'content-type': 'application/json' })
          const form = JSON.parse(String(init?.body))
          if (form.grant_type === 'refresh_token') {
            expect(form.refresh_token).toBe(refreshToken); refreshes++
            return Response.json({ code: 0, access_token: baseToken + '-rotated', expires_in: 7200, refresh_token: refreshToken + '-rotated', refresh_token_expires_in: 7200 })
          }
          expect(createHash('sha256').update(form.code_verifier).digest('base64url')).toBe(challenge)
          return Response.json({ code: 0, access_token: baseToken, expires_in: expiresIn, scope: scopes, refresh_token: refreshToken, refresh_token_expires_in: 7200 })
        }
        expect(url.pathname).toBe('/open-apis/authen/v1/user_info')
        expect(init?.headers).toEqual({ authorization: 'Bearer ' + baseToken })
        return Response.json({ code: 0, data: { open_id: providerActor, tenant_key: owner.tenantKey } })
      } })
    const settings = { scope, cli: remote.port, login, template, key: 'de'.repeat(32), origin: 'https://loom.example',
      async ownsBoard(_: unknown, identity: typeof owner, id: string) {
        if (identity.actor !== (id === board ? owner.actor : id === secondBoard ? other.actor : undefined)) throw new AccessDenied('summary owner mismatch')
      },
      async readReport(identity: typeof owner, id: string, selected: string) {
        await settings.ownsBoard(undefined, identity, id)
        if (!granted && selected === denied.id) throw new AccessDenied('report rights revoked')
        return { report: structuredClone(resources.find(value => value.delegationId === id && value.id === selected)) }
      } }
    let service = new SummaryBaseSync({ ...settings, store: f.store }), reopened: Awaited<ReturnType<typeof f.open>> | undefined
    const prompt = async (body: object) => {
      const result = await service.request(owner, 'browser', board, body, randomUUID())
      const url = new URL(result.location!)
      challenge = url.searchParams.get('code_challenge')!
      scopes = url.searchParams.get('scope')!
      return url
    }
    const finish = (url: URL, browser = 'browser') => service.finish(owner, browser, url.searchParams.get('state')!.slice('summary-base.'.length), 'one-use', async () => {})
    const expected = () => remote.table('projects').filter(row => row.cells['Loom 报告 ID'] === first.id)
    try {
      const unsigned = await prompt({ action:'copy', reportId:first.id, automatic:false })
      expect(unsigned.searchParams.get('scope')).toContain('base:app:copy')
      expect(unsigned.searchParams.get('scope')).not.toContain('offline_access')
      await expect(finish(unsigned, 'different browser')).rejects.toBeInstanceOf(AccessDenied)
      providerActor = other.actor
      await expect(finish(unsigned)).rejects.toBeInstanceOf(AccessDenied)
      await expect(finish(unsigned)).rejects.toBeInstanceOf(AccessDenied)
      expect(remote.writes).toEqual([])
      providerActor = owner.actor
      const valid = await prompt({ action:'copy', reportId:first.id, automatic:false })
      remote.actions.uncertain = true
      await finish(valid); await service.idle()
      expect(await service.status(owner, board, first.id)).toMatchObject({ state:'review', url:copied })
      expect(remote.table('settings')[0]!.cells['当前报告']).toBeUndefined()
      expect(remote.writes).toEqual(['copy', 'create:settings', 'create:projects'])
      const retry = () => service.request(owner, 'browser', board, { action:'publish', reportId:first.id }, randomUUID())
      await service.stop(); reopened = await f.open(); service = new SummaryBaseSync({ ...settings, store:reopened })
      await retry(); await service.idle()
      expect(await service.status(owner, board, first.id)).toMatchObject({ state:'review' })
      expect(remote.writes.filter(value => value === 'create:projects')).toHaveLength(1)
      remote.table('projects').push(...remote.pending); remote.actions.uncertain = false
      await retry(); await service.idle()
      expect(await service.status(owner, board, first.id)).toMatchObject({ state:'done' })
      expect(remote.table('settings')[0]!.cells['当前报告']).toBe(first.id)
      expect(expected()).toHaveLength(2)
      expect(expected()[0]!.cells['依据']).toContain('https://loom.example/orchestrator/loom/?baseBoard=')
      expect(JSON.stringify(expected())).not.toMatch(/private raw source text|privateDocument01/)
      const moved = expected().find(row => row.cells['项目 / 子项目'] === '导出优化')!
      moved.cells['人工批注'] = '保留原列'
      first.progressEdits = [{ projectId:child, at:first.end, revision:1, text:'', fields:{ name:'报表导出', responsible:'测试成员',
        progress:'', blocker:'等待测试账号', next:'确认权限', evidence:[source], evidenceNote:'', parentProjectId:project } }]
      await retry(); await service.idle()
      expect(expected().find(row => row.id === moved.id)!.cells).toMatchObject({ '项目 / 子项目':'报表导出', 所属母项目:'灯塔项目', 层级:['子项目'], 负责人:'测试成员', 人工批注:'保留原列' })
      expect(expected().find(row => row.id !== moved.id)!.cells['有卡点']).toBe(true)
      expect(remote.writes.filter(value => value === 'create:projects')).toHaveLength(1)
      await expect(service.status(other, board, first.id)).rejects.toBeInstanceOf(AccessDenied)
      await expect(service.request(other, 'other-browser', secondBoard, { action:'bind', url:copied, reportId:stranger.id, automatic:false }, randomUUID())).rejects.toThrow('另一个看板')
      expiresIn = 1
      const auto = await prompt({ action:'automatic', reportId:first.id, enabled:true })
      expect(auto.searchParams.get('scope')).toContain('offline_access')
      await finish(auto)
      await reopened.transaction(scope, tx => service.enqueueAutomatic(tx, owner, board, next.id))
      await service.idle()
      expect(refreshes).toBe(1)
      expect(remote.table('settings')[0]!.cells['当前报告']).toBe(next.id)
      await retry(); await service.idle()
      expect(remote.table('settings')[0]!.cells['当前报告']).toBe(next.id)
      granted = false
      await reopened.transaction(scope, tx => service.enqueueAutomatic(tx, owner, board, denied.id))
      await service.idle()
      expect(await service.status(owner, board, denied.id)).toMatchObject({ state:'failed', message:'当前报告或来源授权已失效。' })
      expect(remote.table('projects').some(row => row.cells['Loom 报告 ID'] === denied.id)).toBe(false)
      const state = await reopened.transaction(scope, tx => tx.scan('kv', { limit:100 }))
      expect(JSON.stringify(state)).not.toContain(baseToken)
      expect(JSON.stringify(state)).not.toContain(refreshToken)
      await service.request(owner, 'browser', board, { action:'disconnect' }, randomUUID())
      expect(await service.status(owner, board, first.id)).toMatchObject({ state:'unbound', automatic:false })
      expect(remote.table('projects')).toHaveLength(4)
    } finally { await service.stop(); await reopened?.close(); await f.close() }
  })

  it('creates an independent snapshot of the selected report and reconciles a lost write after restart', async () => {
    const f = await productFixture(dialect)
    const board = randomUUID(), first = reports(board, 16), later = reports(board, 23), remote = fakeBase()
    const scope = { ...f.scope, spaceId: 'summary-export-test' }
    const login = new FeishuLogin({
      appId: 'cli_test', redirectUri: 'https://loom.example/auth/callback', appSecret: async () => 'synthetic-secret',
      request: async input => new URL(String(input)).pathname === '/open-apis/authen/v2/oauth/token'
        ? Response.json({ code: 0, access_token: baseToken, expires_in: 3600, scope: baseExportScopes.join(' ') })
        : Response.json({ code: 0, data: { open_id: owner.actor, tenant_key: owner.tenantKey } }),
    })
    const settings = {
      scope, cli: remote.port, login, key: 'de'.repeat(32), origin: 'https://loom.example',
      async ownsBoard(_: unknown, identity: typeof owner, id: string) {
        if (identity.actor !== owner.actor || id !== board) throw new AccessDenied('summary owner mismatch')
      },
      async readReport(identity: typeof owner, id: string, selected: string) {
        await settings.ownsBoard(undefined, identity, id)
        return { report: structuredClone([first, later].find(report => report.id === selected)) }
      },
    }
    let service = new SummaryBaseSync({ ...settings, store: f.store })
    let reopened: Awaited<ReturnType<typeof f.open>> | undefined
    const request = (id: string, requestId = randomUUID()) => service.request(owner, 'browser', board, { action: 'export', reportId: id }, requestId)
    const authorize = (url: string, browser = 'browser') => service.finish(owner, browser,
      new URL(url).searchParams.get('state')!.slice('summary-base.'.length), 'one-use', async () => {})
    const snapshot = () => service.exportStatus(owner, board, first.id)
    try {
      first.progressEdits = [{ projectId: child, at: first.end, revision: 1, text: '',
        fields: { name: '报表导出', responsible: '测试成员', progress: '', blocker: '等待测试账号',
          next: '确认权限', evidence: [source], evidenceNote: '', parentProjectId: project } }]
      const requestId = randomUUID(), pending = await request(first.id, requestId)
      expect(await request(first.id, requestId)).toEqual(pending)
      const scopes = new URL(pending.location!).searchParams.get('scope')!.split(' ')
      expect(scopes).toContain('base:app:create')
      expect(scopes).not.toContain('offline_access')
      await expect(authorize(pending.location!, 'another-browser')).rejects.toBeInstanceOf(AccessDenied)
      expect(remote.exports).toHaveLength(0)

      remote.actions.uncertain = true
      await authorize(pending.location!)
      await service.idle()
      expect(await snapshot()).toMatchObject({ state: 'review', canRetry: true })
      await expect(authorize(pending.location!)).rejects.toBeInstanceOf(AccessDenied)
      expect(remote.exports).toHaveLength(1)
      const exported = remote.exports[0]!
      expect(exported.name).toContain('20261116')

      await service.stop()
      reopened = await f.open()
      service = new SummaryBaseSync({ ...settings, store: reopened })
      await authorize((await request(first.id)).location!)
      await service.idle()
      expect(await snapshot()).toMatchObject({ state: 'review', canRetry: true })
      expect(remote.writes).toEqual(['create:' + exported.table])

      remote.table(exported.table).push(...remote.pending)
      remote.actions.uncertain = false
      await authorize((await request(first.id)).location!)
      await service.idle()
      expect(await snapshot()).toMatchObject({ state: 'done', url: exported.url + '?table=' + exported.table })
      expect((await request(first.id)).location).toBeUndefined()
      expect(await service.status(owner, board, first.id)).toMatchObject({ state: 'unbound', automatic: false })
      expect(remote.exports).toHaveLength(1)
      const rows = remote.table(exported.table).map(record => record.cells)
      expect(rows.map(row => row['项目 / 子项目'])).toEqual(['灯塔项目', '报表导出'])
      expect(rows[1]).toMatchObject({ '所属母项目': '灯塔项目', '层级': ['子项目'], '负责人': '测试成员',
        '当前卡点': '等待测试账号', '报告周期': '20261116–20261117', '依据': expect.stringContaining('baseReport=' + first.id) })
      expect(JSON.stringify(rows)).not.toMatch(/private raw source text|privateDocument01|发布设置/)
      await expect(service.exportStatus(other, board, first.id)).rejects.toBeInstanceOf(AccessDenied)

      remote.actions.unknownExport = true
      await authorize((await request(later.id)).location!)
      await service.idle()
      expect(await service.exportStatus(owner, board, later.id)).toMatchObject({ state: 'review', canRetry: false })
      await expect(request(later.id)).rejects.toThrow('飞书尚未确认建表结果')
      expect(remote.exports).toHaveLength(2)
      const state = await reopened.transaction(scope, tx => tx.scan('kv', { limit: 100 }))
      expect(JSON.stringify(state)).not.toContain(baseToken)
    } finally { await service.stop(); await reopened?.close(); await f.close() }
  })

  it('returns an actionable authorization failure to the selected report and only exports after a new valid grant', async () => {
    const f = await productFixture(dialect), board = randomUUID(), report = reports(board, 16), remote = fakeBase()
    const login = new FeishuLogin({ appId: 'cli_test', redirectUri: 'https://loom.example/auth/callback', appSecret: async () => 'synthetic-secret',
      request: async (input, init) => {
        if (new URL(String(input)).pathname.endsWith('/user_info'))
          return Response.json({ code: 0, data: { open_id: owner.actor, tenant_key: owner.tenantKey } })
        const { code } = JSON.parse(String(init?.body))
        if (code === 'app-denied') return Response.json({ code: 20010, error_description: 'private provider details' }, { status: 400 })
        return Response.json({ code: 0, access_token: baseToken, expires_in: 3600,
          scope: (code === 'partial-grant' ? baseExportScopes.filter(scope => scope !== 'base:app:create') : baseExportScopes).join(' ') })
      } })
    const service = new SummaryBaseSync({ store: f.store, scope: { ...f.scope, spaceId: 'summary-auth-test' },
      login, cli: remote.port, key: 'de'.repeat(32), origin: 'https://loom.example',
      async ownsBoard(_, identity) { if (identity.actor !== owner.actor) throw new AccessDenied() },
      async readReport(_, id, selected) { return { report: id === board && selected === report.id ? report : undefined } } })
    const sessions = new ProductSessions(f.store, f.scope, f.access, { authorizeUrl: state => 'https://login.example/?state=' + state,
      exchange: async () => ({ openId: owner.actor, tenantKey: owner.tenantKey, expiresIn: 3600 }) })
    const http = createServer()
    try {
      await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
      const address = http.address()
      if (!address || typeof address === 'string') throw new Error('Fixture server failed')
      const origin = 'http://127.0.0.1:' + address.port
      http.on('request', productHttp({ product: {} as StateProduct, sessions, origin, development: true, assets: f.folder,
        summaries: { base: service } as GroupSummaries }))
      const signIn = async () => {
        const pending = await sessions.begin()
        return sessions.callback(new URL(pending.location).searchParams.get('state')!, pending.browser, 'login')
      }
      const portal = await signIn(), otherBrowser = await signIn()
      const start = async () => {
        const result = await service.request(owner, portal.csrf, board, { action: 'export', reportId: report.id }, randomUUID())
        return new URL(result.location!).searchParams.get('state')!
      }
      const callback = async (state: string, provider: Record<string, string>, user = portal) => {
        const response = await fetch(origin + '/auth/callback?' + new URLSearchParams({ state, ...provider }), {
          headers: { cookie: 'loom_session=' + user.token }, redirect: 'manual',
        })
        expect(response.status).toBe(302)
        const location = response.headers.get('location')!
        expect(location).not.toContain('private')
        return Object.fromEntries(new URL(location, origin).searchParams)
      }
      const original = { baseBoard: board, baseReport: report.id, baseAction: 'export' }
      const pending = await start()
      expect(await callback(pending, { code: 'valid' }, otherBrowser)).toEqual({ baseIssue: 'expired' })
      expect(await callback(pending, { code: 'partial-grant' })).toEqual({ ...original, baseIssue: 'scope', baseScopes: 'base:app:create' })
      expect(await callback(pending, { code: 'valid' })).toEqual({ baseIssue: 'expired' })
      expect(await callback(await start(), { error: 'access_denied', error_description: 'private detail' })).toEqual({ ...original, baseIssue: 'cancelled' })
      expect(await callback(await start(), { code: 'app-denied' })).toEqual({ ...original, baseIssue: 'app-access' })
      expect(remote.exports).toHaveLength(0)
      expect(await callback(await start(), { code: 'valid' })).toEqual({ baseBoard: board, baseReport: report.id })
      await service.idle()
      expect(await service.exportStatus(owner, board, report.id)).toMatchObject({ state: 'done' })
      expect(remote.exports).toHaveLength(1)
    } finally {
      await service.stop()
      await new Promise<void>(resolve => http.close(() => resolve()))
      await f.close()
    }
  })
})

it('accepts only a canonical Feishu Base resource link', () => {
  expect(feishuBaseResource(copied + '?table=foo#bar')).toEqual({ token: 'basReportCopy01', url: copied })
  for (const url of ['https://feishu.cn.invalid/base/basReportCopy01', 'https://x.feishu.cn@elsewhere.invalid/base/basReportCopy01', 'https://x.feishu.cn/wiki/basReportCopy01', 'https://x.feishu.cn:444/base/basReportCopy01'])
    expect(() => feishuBaseResource(url)).toThrow('飞书多维表格')
})

import type { IncomingMessage, ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import type { WeeklyProjectHistory, WeeklyWorkStatus } from '../../src/app/weekly-project-types.ts'
import { KV } from '../../src/kv.ts'
import { ProductSessions } from '../../src/state/auth.ts'
import { GroupSummaries } from '../../src/state/group-summaries.ts'
import { productHttp } from '../../src/state/http.ts'
import type { StateProduct } from '../../src/state/product.ts'
import { productFixture, testURL } from './fixtures/product.ts'

const owner = { actor: 'ou_weekly', tenantKey: 'test-tenant' }
const other = { ...owner, actor: 'ou_other' }
const project = '陆音 Luin'
const release = '中国区 App Store 上架'
const app = 'App 备案'
const icp = '官网 ICP 备案'
const social = 'X 和小红书日常运营'
const initial = '官网 ICP 备案正在管局审核，通过后进行 App 备案，随后上架中国区 App Store。'
const operations = '持续运营 X 和小红书，每天发布一篇。'
const milestone = '关键节点：审核材料校验已通过。'
const topic = '还在讨论是否增加推广渠道。'
const orphan = '待跟进外部反馈。'
const accepted = '官网 ICP 备案已经通过。负责人：周小谷；协作：林小雨；目标完成时间：12月19日。'
const historical = '官网 ICP 备案尚未启动。'

const dialects = testURL ? ['sqlite', 'postgres'] as const : ['sqlite'] as const
for (const dialect of dialects) describe(`weekly projects (${dialect})`, () => {
  it('finds a project event from page two of all history on the first filtered page', async () => {
    const f = await productFixture(dialect, true)
    const service = new GroupSummaries({ store: f.store, scope: f.scope, ready: () => false,
      directory: { choices: async () => [], resolve: async () => { throw new Error('No workspaces in this fixture') } },
      turn: async () => { throw new Error('No model calls in this fixture') },
    })
    try {
      const identity = { ...owner, actor: f.installation.operator }
      const imported = await service.importReport(identity, 'browser', { source: 'file', cadence: 'weekly',
        name: '产品周报.txt', data: Buffer.from('项目进展已核对。').toString('base64') }, 'import-history-fixture')
      if (!('id' in imported)) throw new Error('Expected file import')
      const board = imported.id
      const selected = 'a'.repeat(64), unrelated = 'b'.repeat(64), empty = 'c'.repeat(64)
      const events = Array.from({ length: 61 }, (_, i): WeeklyProjectHistory => ({
        id: i.toString(16).padStart(64, '0'), at: new Date(Date.UTC(2026, 11, 10, 12, 0, -i)).toISOString(),
        action: 'edited', projectId: i < 30 ? unrelated : selected, project: i < 30 ? '灯塔' : '陆音旧名',
        name: `进展 ${i}`, fields: {},
      }))
      await f.store.transaction(f.scope, async tx => {
        await tx.put('kv', KV.weeklyProjects.board(board), { aliases: {}, pending: [], projects: [
          { id: selected, name: '陆音', fields: {}, confirmed: [], items: [] },
          { id: unrelated, name: '灯塔', fields: {}, confirmed: [], items: [] },
          { id: empty, name: '远航', fields: {}, confirmed: [], items: [] },
        ] }, 0)
        for (const event of events) await tx.put('kv', KV.weeklyProjects.history(board, event.id), event, 0,
          { relation: 'weekly-project-events/' + board, at: event.at })
      })

      const origin = 'https://loom.example'
      const sessions = new ProductSessions(f.store, f.scope, f.access, {
        authorizeUrl: state => origin + '/login?state=' + state,
        exchange: async actor => ({ openId: actor, tenantKey: identity.tenantKey, expiresIn: 3600 }),
      })
      const login = async (actor: string) => {
        const pending = await sessions.begin()
        return (await sessions.callback(new URL(pending.location).searchParams.get('state')!, pending.browser, actor)).token
      }
      const handler = productHttp({ product: {} as StateProduct, sessions, origin, assets: f.folder, summaries: service })
      const token = await login(identity.actor), coworker = await login('ou_second')
      const get = async (query = '', session = token) => {
        const url = '/orchestrator/api/loom/workbench/summaries/' + board + '/weekly-projects/history' + query
        let status = 0, body = ''
        await handler({ url, method: 'GET', headers: { cookie: '__Host-loom_session=' + session } } as IncomingMessage,
          { setHeader() {}, writeHead(code: number) { status = code }, end(value: string) { body = value } } as unknown as ServerResponse)
        return { status, body: JSON.parse(body) }
      }

      const allBefore = events[29]!.id, filteredBefore = events[59]!.id
      expect(await get()).toEqual({ status: 200, body: { events: events.slice(0, 30), before: allBefore } })
      expect(await get('?before=' + allBefore)).toEqual({ status: 200, body: { events: events.slice(30, 60), before: filteredBefore } })
      const filter = '?projectId=' + selected
      expect(await get(filter)).toEqual({ status: 200, body: { events: events.slice(30, 60), before: filteredBefore } })
      expect(await get(filter + '&before=' + filteredBefore)).toEqual({ status: 200, body: { events: events.slice(60) } })
      expect(await get('?projectId=' + empty)).toEqual({ status: 200, body: { events: [] } })
      expect((await get(filter + '&before=' + allBefore)).status).toBe(409)
      expect((await get(filter + '&projectId=' + empty)).status).toBe(403)
      expect((await get(filter, coworker)).status).toBe(403)
    } finally {
      await service.stop()
      await f.close()
    }
  })

  it('updates original project and work IDs, records dependencies and evidence, and fences manual edits and backfills', async () => {
    const f = await productFixture(dialect, true)
    const service = new GroupSummaries({ store: f.store, scope: f.scope,
      directory: { choices: async () => [], resolve: async () => { throw new Error('No workspaces in this fixture') } },
      turn: async ({ schema, data, validate }) => {
        await validate()
        const { sourceId, text, knownProjects } = data as { sourceId: string; text: string; knownProjects?: { name: string }[] }
        const first = text.includes(initial), newer = text.includes(accepted)
        if (!first) expect(knownProjects).toEqual([expect.objectContaining({ name: project })])
        const displayName = newer ? '陆音' : project
        const projectFact = { project: displayName, anchor: '陆音 Luin 项目', name: displayName, source: sourceId, certainty: 'confirmed' }
        const quote = first ? initial : newer ? accepted : historical
        const item = (name: string, status: WeeklyWorkStatus, mention: string, quote: string, dependencies?: string[]) => ({
          ...projectFact, kind: 'task', name, status, mention, fields: {}, newItem: first, quotes: [quote], dependencies,
        })
        return schema.parse({
          projects: [{ name: project, items: [{ title: '备案进展', status: 'progress', text: quote, evidence: [{ id: sourceId, text: quote }] }] }],
          ...(knownProjects && { maintenance: [
            item(icp, first ? 'in_progress' : newer ? 'completed' : 'planned', icp, quote),
            { ...projectFact, kind: 'project', newProject: first, quotes: [quote], fields: {
              progress: quote,
              ...(first && { next: '完成 App 备案，推进中国区 App Store 上架。', owner: '误填负责人', target: '12月31日' }),
              ...(newer && { owner: '周小谷', participants: ['林小雨', '未出现的人'], target: '12月19日' }),
            } },
            ...(first ? [
              item(release, 'planned', '上架中国区 App Store', initial, [app]),
              item(app, 'planned', app, initial, [icp]),
              item(social, 'ongoing', '持续运营 X 和小红书', operations),
              { ...item('审核材料校验', 'completed', '审核材料校验', milestone), kind: 'milestone' },
              { ...item('增加推广渠道', 'planned', '增加推广渠道', topic), certainty: 'discussion' },
              { ...item('跟进外部反馈', 'planned', '待跟进外部反馈', orphan), project: '', anchor: null, certainty: 'unassigned' },
              { ...item('猜测任务', 'planned', '猜测任务', '原文没有这条内容。') },
            ] : []),
          ] }),
        })
      },
    })
    const importWeek = async (period: string, text: string, requestId: string, appendTo?: string) => {
      const input = { source: 'file', cadence: 'weekly', name: '产品周报 ' + period + '.txt',
        data: Buffer.from('陆音 Luin 项目\n' + text).toString('base64'), ...(appendTo && { appendTo }) }
      const count = (await service.runs(owner)).filter(run => run.state === 'done').length
      const submission = await service.importReport(owner, 'browser', input, requestId)
      if (!('id' in submission)) throw new Error('Expected file import')
      for (let i = 0; i < 100; i++) {
        const runs = await service.runs(owner)
        if (runs.filter(run => run.state === 'done').length > count) return { id: submission.id, input }
        if (runs.some(run => run.state === 'failed')) throw new Error('Import failed')
        await delay(25)
      }
      throw new Error('Import did not finish')
    }
    try {
      service.start()
      const first = await importWeek('2026-12-07 至 2026-12-11', [initial, operations, milestone, topic, orphan].join('\n'), 'import-first')
      expect((await service.board(owner)).delegations.find(board => board.id === first.id)?.weeklyProjects).toBe(true)
      const board = await service.weeklyProjects(owner, first.id)
      expect(board.projects).toHaveLength(1)
      const record = board.projects[0]!
      const work = Object.fromEntries(record.items.map(item => [item.name, item]))
      expect(record.fields).toEqual({ progress: initial, next: '完成 App 备案，推进中国区 App Store 上架。' })
      expect(record.items.filter(item => item.kind === 'task')).toHaveLength(4)
      expect(record.items.filter(item => item.kind === 'milestone')).toHaveLength(1)
      expect(work[icp]).toMatchObject({ status: 'in_progress', dependsOn: [] })
      expect(work[app]).toMatchObject({ status: 'planned', dependsOn: [work[icp]!.id] })
      expect(work[release]).toMatchObject({ status: 'planned', dependsOn: [work[app]!.id] })
      expect(work[social]).toMatchObject({ status: 'ongoing' })
      expect(work['审核材料校验']).toMatchObject({ kind: 'milestone', status: 'completed' })
      expect(board.pending.map(entry => entry.reason).sort()).toEqual(['discussion', 'unassigned'])
      await expect(service.weeklyProjects(other, first.id)).rejects.toThrow('看板不存在')
      await expect(service.weeklyProjectHistory(other, first.id)).rejects.toThrow('看板不存在')
      await expect(service.editWeeklyProject(other, first.id, {}, 'unauthorized')).rejects.toThrow('看板不存在')

      const edit = { action: 'edit', revision: board.revision, projectId: record.id, fields: { owner: '人工负责人' } }
      const edited = await service.editWeeklyProject(owner, first.id, edit, 'owner-edit')
      expect(await service.editWeeklyProject(owner, first.id, edit, 'owner-edit')).toEqual(edited)
      await expect(service.editWeeklyProject(owner, first.id, edit, 'stale-edit')).rejects.toThrow('项目已经更新')
      await importWeek('2026-12-14 至 2026-12-18', accepted, 'import-next', first.id)
      const next = await service.weeklyProjects(owner, first.id)
      expect(next.projects).toHaveLength(1)
      expect(next.projects[0]).toMatchObject({ id: record.id, fields: { owner: '人工负责人', progress: accepted, participants: ['林小雨'], target: '12月19日' } })
      expect(next.projects[0]!.items.map(item => item.id)).toEqual(record.items.map(item => item.id))
      expect(next.projects[0]!.items.find(item => item.name === icp)?.status).toBe('completed')
      expect(next.projects[0]!.items.find(item => item.name === app)?.status).toBe('ready')
      expect(next.projects[0]!.items.find(item => item.name === release)?.status).toBe('planned')
      const history = (await service.weeklyProjectHistory(owner, first.id)).events
      expect(history).toEqual(expect.arrayContaining([
        expect.objectContaining({ itemId: work[icp]!.id, status: 'completed', action: 'updated', source: expect.objectContaining({
          period: { start: '2026-12-14', end: '2026-12-18' }, quotes: expect.arrayContaining([accepted]) }) }),
        expect.objectContaining({ itemId: work[app]!.id, status: 'ready', action: 'updated' }),
      ]))

      const old = await importWeek('2026-11-23 至 2026-11-27', historical, 'import-history', first.id)
      const afterHistory = await service.weeklyProjects(owner, first.id)
      expect(afterHistory.projects).toEqual(next.projects)
      const archive = await service.weeklyProjectHistory(owner, first.id)
      expect(archive.events).toContainEqual(expect.objectContaining({ itemId: work[icp]!.id, action: 'historical', status: 'planned' }))
      expect(await service.importReport(owner, 'browser', old.input, 'import-history')).toEqual({ id: first.id })
      await importWeek('2026-11-23 至 2026-11-27', historical, 'same-file-new-request', first.id)
      expect((await service.weeklyProjectHistory(owner, first.id)).events).toEqual(archive.events)

      const ready = await service.weeklyProjects(owner, first.id)
      const pending = ready.pending.find(entry => entry.reason === 'unassigned')!
      const confirmed = await service.editWeeklyProject(owner, first.id, { action: 'confirm', revision: ready.revision,
        candidate: pending.id, projectId: record.id, fields: { owner: '确认跟进人' } }, 'confirm-orphan')
      expect(confirmed.pending.map(entry => entry.reason)).toEqual(['discussion'])
      expect(confirmed.projects[0]!.items.at(-1)).toMatchObject({ name: '跟进外部反馈', fields: { owner: '确认跟进人' } })
      const { delegation } = await service.report(owner, first.id)
      await service.remove(owner, first.id, { revision: delegation.revision }, 'remove-weekly')
      await expect(service.weeklyProjectHistory(owner, first.id)).rejects.toThrow('看板不存在')
    } finally {
      await service.stop()
      await f.close()
    }
  })
})

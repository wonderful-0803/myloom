import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ZodError } from 'zod'
import { teamProjectsLanding } from '../../src/app/team-project-types.ts'
import { feishuTrigger } from '../../src/sources/feishu-trigger.ts'
import { AccessDenied, type Installation, type SettingsRecord } from '../../src/state/access.ts'
import { DurableConsumer, type JobContext } from '../../src/state/consumer.ts'
import type { FeishuWire } from '../../src/state/feishu.ts'
import { LeaseLost, StateConflict } from '../../src/state/ports.ts'
import { TeamProjects, teamProjectDeliveryJob, teamProjectFeishuJob } from '../../src/state/team-projects.ts'
import { productFixture, testURL } from './fixtures/product.ts'

const owner = { actor: 'ou_owner', tenantKey: 'test-tenant' }
const first = { actor: 'ou_editor1', tenantKey: 'test-tenant' }
const second = { actor: 'ou_editor2', tenantKey: 'test-tenant' }
const progress = { kind: 'progress', text: '第一批样品已到。' }
const decision = { kind: 'decision', text: '周四检查样品。' }
const token = () => randomBytes(32).toString('hex')
const cleanup: (() => Promise<unknown>)[] = []

afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

async function fixture(dialect: 'sqlite' | 'postgres', groupDelivery = false) {
  const f = await productFixture(dialect, true)
  cleanup.push(f.close)
  const members = new Set([owner.actor, first.actor, second.actor])
  const names = new Map([[first.actor, '小林']])
  let partial = false, malformed = false
  let rosterReads = 0
  const sends: string[][] = []
  let finishSend: Promise<unknown> | undefined
  let wait: { entered(): void; release: Promise<void> } | undefined
  const wire: FeishuWire = {
    async *events() {},
    async lark<T>(args: string[]) {
      if (args[1] === '+messages-send') {
        sends.push(args)
        return await (finishSend ?? Promise.resolve({ message_id: 'om_synthetic' })) as T
      }
      rosterReads++
      expect(args).toEqual(['im', '+chat-members-list', '--chat-id', 'oc_test', '--member-types', 'user', '--page-all', '--page-limit', '0'])
      const result = malformed ? { users: 'unavailable' } : {
        users: [...members].map(member_id => ({ member_id, name: names.get(member_id) })), has_more: partial,
      }
      if (wait) {
        const pending = wait
        wait = undefined
        pending.entered()
        await pending.release
      }
      return result as T
    },
  }
  const profile = { spaceId: f.scope.spaceId, since: f.installation.since, groupDelivery }
  const bot = { appId: f.installation.appId, botId: f.installation.botId }
  const service = new TeamProjects({ ...f, wire, profile, bot })
  await service.activate()
  const create = (name = '春潮计划') => service.create(owner, { name }, randomUUID())
  return { ...f, service, wire, profile, bot, create, members, sends,
    blockSend: (result: Promise<unknown>) => { finishSend = result },
    rosterReads: () => rosterReads,
    sourceLease: async () => (await f.store.transaction(f.scope, tx => tx.leases.acquire('source/installed', randomUUID(), 30_000)))!,
    fromFeishu: (id: string, extra: Record<string, unknown> = {}) => {
      const trigger = feishuTrigger(f.raw(id, '明确发布项目更新', { sender_id: first.actor, ...extra }), f.installation.botId, f.installation.appId)!
      trigger.meta.loomSpace = f.scope.spaceId
      return trigger
    },
    roster: (mode: 'complete' | 'partial' | 'malformed') => { partial = mode === 'partial'; malformed = mode === 'malformed' },
    holdRoster: () => {
      const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
      wait = { entered: entered.resolve, release: release.promise }
      return { entered: entered.promise, release: release.resolve }
    },
  }
}

function feishuConsumer(f: Pick<Awaited<ReturnType<typeof fixture>>, 'store' | 'scope' | 'service'>) {
  const consumer = new DurableConsumer({ store: f.store, scope: f.scope, pollMs: 20, lanes: [{
    kinds: [teamProjectFeishuJob], concurrency: 1, pool: { name: teamProjectFeishuJob, limit: 1 },
    handle: context => f.service.runFeishu(context),
  }] })
  cleanup.push(() => consumer.stop())
  return consumer
}

async function claimDelivery(f: Pick<Awaited<ReturnType<typeof fixture>>, 'store' | 'scope'>, ttl = 30_000): Promise<JobContext> {
  const claim = await f.store.transaction(f.scope, tx => tx.jobs.claim(randomUUID(), ttl, [teamProjectDeliveryJob]))
  if (!claim) throw new Error('Group delivery is not ready to claim')
  return { claim, signal: new AbortController().signal, assertCurrent: async () => {
    if (!await f.store.transaction(f.scope, tx => tx.jobs.renew(claim, ttl))) throw new Error('Group delivery claim was lost')
  } }
}

for (const dialect of ['sqlite', 'postgres'] as const) (dialect === 'postgres' && !testURL ? describe.skip : describe)(`team projects on ${dialect}`, () => {
  it('gives two ordinary group members one durable version without giving them task access', async () => {
    const f = await fixture(dialect), request = randomUUID()
    await expect(f.store.transaction(f.scope, tx => f.access.user(tx, first.actor))).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.store.transaction(f.scope, tx => f.access.user(tx, second.actor))).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.create(first, { name: '春潮计划' }, request)).rejects.toBeInstanceOf(AccessDenied)
    const project = await f.service.create(owner, { name: '春潮计划' }, request)
    await expect(f.service.create(owner, { name: '春潮计划' }, request)).resolves.toEqual(project)
    await expect(f.service.create(owner, { name: '春潮计划' }, randomUUID())).rejects.toBeInstanceOf(StateConflict)
    const [a, b, replay] = await Promise.all([
      f.service.publish(first, project.id, progress, request + '-update'),
      f.service.publish(second, project.id, decision, request + '-update'),
      f.service.publish(first, project.id, progress, request + '-update'),
    ])
    expect(replay).toEqual(a)
    expect([a.version, b.version].sort()).toEqual([1, 2])
    await expect(f.service.publish(first, project.id, decision, request + '-update')).rejects.toBeInstanceOf(StateConflict)
    expect(await f.service.catalog(first)).toMatchObject({ canCreate: false, projects: [{ ...project, version: 2, updatedAt: expect.any(String) }] })
    expect(await f.service.catalog(owner)).toMatchObject({ canCreate: true })
    const visible = await f.service.snapshot(first, project.id)
    await expect(f.service.snapshot(second, project.id)).resolves.toEqual(visible)
    expect(visible.updates).toEqual(expect.arrayContaining([
      expect.objectContaining({ ...a, ...progress, author: '小林', origin: { kind: 'workbench' } }),
      expect.objectContaining({ ...b, ...decision, author: second.actor }),
    ]))
    await expect(f.service.detail(first, project.id)).resolves.toMatchObject({ editable: [a.id] })
    await expect(f.service.snapshot({ ...second, tenantKey: 'another-tenant' }, project.id)).rejects.toBeInstanceOf(AccessDenied)
    const reopened = await f.open()
    cleanup.push(() => reopened.close())
    const restarted = new TeamProjects({ ...f, store: reopened })
    await restarted.activate()
    await expect(restarted.snapshot(second, project.id)).resolves.toEqual(visible)
    await expect(restarted.publish(first, project.id, progress, request + '-update')).resolves.toEqual(a)
  })

  it('checks connection revocation again after the delivery roster read and rejects stale approvals', async () => {
    const f = await fixture(dialect, true), { id } = await f.create(), credential = token()
    await f.service.grant(first, id, { token: credential })
    const stage = (text: string) => f.service.stageAgent(credential, { kind: 'progress', text, requestId: randomUUID() }, true)
    await expect(stage('!')).rejects.toBeInstanceOf(ZodError)
    await expect(stage('<at user_id="all">全体</at>')).rejects.toBeInstanceOf(ZodError)
    const firstShare = await stage('由群成员审阅的成果')
    const secondShare = await stage('尚未批准的成果')
    const pending = (await f.service.detail(first, id)).drafts
    const digest = (draftId: string) => ({ digest: pending.find(draft => draft.id === draftId)!.digest })
    const result = await f.service.approveGroupDraft(first, id, firstShare.id, digest(firstShare.id), randomUUID())
    expect(result.status).toBe('queued')
    const { entered, release } = f.holdRoster()
    const job = await claimDelivery(f)
    const work = f.service.runGroupDelivery(job)
    try {
      await entered
      await f.service.revoke(first, id)
    } finally {
      release()
    }
    await expect(work).resolves.toEqual({ state: 'done' })
    expect(f.sends).toEqual([])
    const detail = await f.service.detail(first, id)
    expect(detail.drafts).toEqual([])
    expect(detail.groupDeliveries).toMatchObject([{ draftId: firstShare.id, status: 'cancelled' }])
    await expect(f.service.approveGroupDraft(first, id, secondShare.id, digest(secondShare.id), randomUUID())).rejects.toBeInstanceOf(AccessDenied)
  })

  it('cancels the queued group send if the approved project revision is corrected', async () => {
    const f = await fixture(dialect, true), project = await f.create(), credential = token()
    await f.service.grant(first, project.id, { token: credential })
    const draft = await f.service.stageAgent(credential, { ...progress, requestId: randomUUID() }, true)
    const { digest } = (await f.service.detail(first, project.id)).drafts[0]!
    const approved = await f.service.approveGroupDraft(first, project.id, draft.id, { digest }, randomUUID())
    const corrected = await f.service.correct(first, project.id, approved.id, { ...decision, expectedVersion: approved.version }, randomUUID())
    await expect(f.service.runGroupDelivery(await claimDelivery(f))).resolves.toEqual({ state: 'done' })
    const detail = await f.service.detail(first, project.id)
    expect(detail.updates).toMatchObject([{ ...corrected, ...decision }])
    expect(detail.groupDeliveries).toMatchObject([{ status: 'cancelled', version: approved.version }])
    expect(f.sends).toEqual([])
  })

  it('never resubmits when a delivery worker loses its claim after committing the attempt', async () => {
    const f = await fixture(dialect, true), project = await f.create(), credential = token()
    await f.service.grant(first, project.id, { token: credential })
    const draft = await f.service.stageAgent(credential, { ...progress, requestId: randomUUID() }, true)
    const { digest } = (await f.service.detail(first, project.id)).drafts[0]!
    await f.service.approveGroupDraft(first, project.id, draft.id, { digest }, randomUUID())

    const pending = Promise.withResolvers<unknown>()
    f.blockSend(pending.promise)
    const firstClaim = await claimDelivery(f, 500)
    const working = f.service.runGroupDelivery(firstClaim)
    try {
      await expect.poll(() => f.sends.length).toBe(1)
      expect((await f.service.detail(first, project.id)).groupDeliveries).toMatchObject([{ status: 'sending' }])
      const nextStore = await f.open()
      cleanup.push(() => nextStore.close())
      const restarted = new TeamProjects({ ...f, store: nextStore })
      const recovery = { ...f, store: nextStore }
      await expect.poll(async () => {
        const job = await claimDelivery(recovery, 500).catch(() => undefined)
        if (!job) return
        return restarted.runGroupDelivery(job)
      }).toEqual({ state: 'done' })
      expect((await restarted.detail(first, project.id)).groupDeliveries).toMatchObject([{ status: 'unknown' }])
      expect(f.sends).toHaveLength(1)
    } finally {
      pending.resolve(undefined)
      await working
    }
  })

  it('redeems a setup code once without changing the current grant before approval', async () => {
    const f = await fixture(dialect), project = await f.create(), other = await f.create('隔离项目')
    const old = token(), code = token(), next = token(), cancelled = token(), unused = token()
    await f.service.grant(first, project.id, { token: old })
    const pending = await f.service.prepareAgentSetup(first, project.id, { code })
    await expect(f.service.prepareAgentSetup(first, project.id, { code })).resolves.toEqual(pending)
    await expect(f.service.prepareAgentSetup(second, other.id, { code })).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.readAgent(old)).resolves.toMatchObject({ project })
    await expect(f.service.readAgent(code)).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.previewAgentSetup(code)).resolves.toEqual({ id: project.id, name: project.name, member: '小林' })
    await expect(f.service.redeemAgentSetup(code, { token: code })).rejects.toBeInstanceOf(AccessDenied)
    f.members.delete(first.actor)
    await expect(f.service.redeemAgentSetup(code, { token: next })).rejects.toBeInstanceOf(AccessDenied)
    f.members.add(first.actor)
    const granted = await f.service.redeemAgentSetup(code, { token: next })
    await expect(f.service.redeemAgentSetup(code, { token: next })).resolves.toEqual(granted)
    await expect(f.service.redeemAgentSetup(code, { token: token() })).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.previewAgentSetup(code)).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.readAgent(old)).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.readAgent(next)).resolves.toMatchObject({ project })
    await f.service.prepareAgentSetup(first, project.id, { code: cancelled })
    await f.service.prepareAgentSetup(first, other.id, { code: unused })
    await f.service.revoke(first, project.id)
    await f.service.revoke(first, other.id)
    await expect(f.service.redeemAgentSetup(code, { token: next })).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.redeemAgentSetup(cancelled, { token: token() })).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.previewAgentSetup(unused)).rejects.toBeInstanceOf(AccessDenied)
    const records = JSON.stringify(await f.store.transaction(f.scope, tx => tx.scan('grant')))
    for (const secret of [code, next, cancelled, unused]) expect(records).not.toContain(secret)
  })

  it('rejects stale or unauthorized edits and preserves the original author’s control after a correction', async () => {
    const f = await fixture(dialect), { id } = await f.create(), update = await f.service.publish(first, id, progress, randomUUID())
    const fix = { ...decision, expectedVersion: update.version }, request = randomUUID()
    await expect(f.service.correct(second, id, update.id, fix, randomUUID())).rejects.toBeInstanceOf(AccessDenied)
    const results = await Promise.allSettled([
      f.service.correct(owner, id, update.id, fix, request),
      f.service.correct(first, id, update.id, fix, randomUUID()),
    ])
    const accepted = results.find(result => result.status === 'fulfilled')
    const rejected = results.find(result => result.status === 'rejected')
    expect(accepted?.status).toBe('fulfilled')
    expect(rejected?.reason).toBeInstanceOf(StateConflict)
    if (!accepted) throw new Error('Expected one saved correction')
    const correction = accepted.value
    expect(correction.version).toBe(2)
    const current = await f.service.detail(first, id)
    expect(current.updates).toEqual([expect.objectContaining({ ...correction, ...decision, supersedes: update.id })])
    expect(current.editable).toEqual([correction.id])
    if (results[0]!.status === 'fulfilled') await expect(f.service.correct(owner, id, update.id, fix, request)).resolves.toEqual(correction)
    await expect(f.service.withdraw(first, id, correction.id, { expectedVersion: 1 }, randomUUID())).rejects.toBeInstanceOf(StateConflict)
    const retraction = await f.service.withdraw(first, id, correction.id, { expectedVersion: 2 }, request + '-withdraw')
    expect(retraction.version).toBe(3)
    await expect(f.service.withdraw(first, id, correction.id, { expectedVersion: 2 }, request + '-withdraw')).resolves.toEqual(retraction)
    await expect(f.service.snapshot(second, id)).resolves.toMatchObject({ project: { version: 3 }, updates: [] })
  })

  it('stages a private, digest-bound draft and publishes it only once', async () => {
    const f = await fixture(dialect), { id } = await f.create(), secret = token()
    const another = await f.create('北岸计划')
    const until = Date.now() + 60_000
    const browserSession = { ...first, until }
    await expect(f.service.grant({ ...first, until: Date.now() - 1000 }, id, { token: secret })).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.grant(first, id, { token: secret.toUpperCase() })).rejects.toBeInstanceOf(ZodError)
    const granted = await f.service.grant(browserSession, id, { token: secret })
    expect(granted.expiresAt).toBe(new Date(until).toISOString())
    const grants = await f.store.transaction(f.scope, tx => tx.scan('grant'))
    expect(JSON.stringify(grants)).not.toContain(secret)
    await expect(f.service.grant(browserSession, id, { token: secret })).resolves.toEqual(granted)
    await expect(f.service.grant(second, id, { token: secret })).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.grant(first, another.id, { token: secret })).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.readAgent(secret)).resolves.toMatchObject({ project: { id, version: 0 }, updates: [] })

    const input = { ...decision, requestId: randomUUID() }
    await expect(f.service.stageAgent(secret, input, true)).rejects.toBeInstanceOf(AccessDenied)
    const staged = await f.service.stageAgent(secret, input)
    expect(staged.reviewUrl).toBe(teamProjectsLanding + '#' + id)
    await expect(f.service.stageAgent(secret, input)).resolves.toEqual(staged)
    await expect(f.service.stageAgent(secret, { ...input, text: '内容发生变化。' })).rejects.toBeInstanceOf(StateConflict)
    const preview = await f.service.detail(first, id), draft = preview.drafts[0]!
    expect(draft).toMatchObject({ ...decision, id: staged.id, digest: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(preview.project.version).toBe(0)
    expect(preview.updates).toEqual([])
    await expect(f.service.detail(second, id)).resolves.toMatchObject({ drafts: [], updates: [] })
    await expect(f.service.detail(owner, id)).resolves.toMatchObject({ drafts: [] })
    await expect(f.service.readAgent(secret)).resolves.not.toHaveProperty('drafts')
    await expect(f.service.publishDraft(owner, id, draft.id, draft, randomUUID())).rejects.toBeInstanceOf(ZodError)
    await expect(f.service.publishDraft(second, id, draft.id, { digest: draft.digest }, randomUUID())).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.publishDraft(first, id, draft.id, { digest: token() }, randomUUID())).rejects.toBeInstanceOf(StateConflict)
    const [published, replay] = await Promise.all([
      f.service.publishDraft(first, id, draft.id, { digest: draft.digest }, randomUUID()),
      f.service.publishDraft(first, id, draft.id, { digest: draft.digest }, randomUUID()),
    ])
    expect(replay).toEqual(published)
    const otherView = await f.service.detail(second, id)
    expect(otherView.project.version).toBe(1)
    expect(otherView.updates).toEqual([expect.objectContaining({ ...published, ...decision, author: '小林', origin: { kind: 'agent', draftId: draft.id } })])
    await expect(f.service.detail(first, id)).resolves.toMatchObject({ drafts: [] })
  })

  it('rechecks member identity, rotation, revocation and expiration on the Agent path', async () => {
    const f = await fixture(dialect), { id } = await f.create(), oldToken = token(), newToken = token()
    await f.service.grant(first, id, { token: oldToken })
    f.members.delete(first.actor)
    await expect(f.service.readAgent(oldToken)).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.detail(first, id)).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.grant(first, id, { token: newToken })).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.publish(first, id, progress, randomUUID())).rejects.toBeInstanceOf(AccessDenied)
    f.members.add(first.actor)
    await f.service.grant(first, id, { token: newToken })
    await expect(f.service.readAgent(oldToken)).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.grant(first, id, { token: oldToken })).rejects.toBeInstanceOf(AccessDenied)

    const held = f.holdRoster()
    const stage = f.service.stageAgent(newToken, { ...progress, requestId: randomUUID() })
    const rejected = expect(stage).rejects.toBeInstanceOf(AccessDenied)
    await held.entered
    await expect(f.service.revoke(first, id)).resolves.toEqual({ revoked: true })
    held.release()
    await rejected
    await expect(f.service.readAgent(newToken)).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.grant(first, id, { token: newToken })).rejects.toBeInstanceOf(AccessDenied)
    await expect(f.service.detail(first, id)).resolves.toMatchObject({ drafts: [] })

    const short = token(), until = Date.now() + 1500
    await f.service.grant({ ...first, until }, id, { token: short })
    await delay(Math.max(0, until - Date.now()) + 10)
    await expect(f.service.readAgent(short)).rejects.toBeInstanceOf(AccessDenied)
  })

  it('fences an in-flight operation when settings or the activation generation changes', async () => {
    const f = await fixture(dialect), { id } = await f.create(), secret = token()
    await f.service.grant(first, id, { token: secret })
    const { id: draftId } = await f.service.stageAgent(secret, { ...progress, requestId: randomUUID() })
    const digest = (await f.service.detail(first, id)).drafts[0]!.digest
    const held = f.holdRoster()
    const publishing = expect(f.service.publish(first, id, decision, randomUUID())).rejects.toBeInstanceOf(AccessDenied)
    await held.entered
    await f.store.transaction(f.scope, async tx => {
      const row = (await tx.get<SettingsRecord>('settings', 'current'))!
      await tx.put('settings', 'current', { ...row.value, revision: row.value.revision + 1 }, row.revision)
    })
    held.release()
    await publishing
    await expect(f.service.snapshot(second, id)).resolves.toMatchObject({ project: { version: 0 }, updates: [] })

    const heldGeneration = f.holdRoster()
    const agent = expect(f.service.readAgent(secret)).rejects.toBeInstanceOf(AccessDenied)
    await heldGeneration.entered
    const newer = new TeamProjects({ ...f, profile: { ...f.profile, since: new Date().toISOString() } })
    await newer.activate()
    heldGeneration.release()
    await agent
    await expect(f.service.catalog(owner)).rejects.toBeInstanceOf(AccessDenied)
    await expect(newer.readAgent(secret)).rejects.toBeInstanceOf(AccessDenied)
    await expect(newer.detail(first, id)).resolves.toMatchObject({ project: { version: 0 }, drafts: [] })
    await expect(newer.publishDraft(first, id, draftId, { digest }, randomUUID())).rejects.toBeInstanceOf(AccessDenied)
    const currentToken = token()
    await newer.grant(first, id, { token: currentToken })
    await expect(f.service.activate()).resolves.toBeUndefined()
    await expect(f.service.readAgent(secret)).rejects.toBeInstanceOf(AccessDenied)
    await expect(newer.readAgent(currentToken)).resolves.toMatchObject({ project: { id, version: 0 } })
  })

  it('preserves published projects across a paused-source restart and invalidates old grants and queued commands', async () => {
    const f = await fixture(dialect), { id, name } = await f.create(), secret = token()
    const published = await f.service.publish(first, id, progress, randomUUID())
    await f.service.grant(first, id, { token: secret })
    const lease = await f.sourceLease(), command = f.fromFeishu('beforePause')
    await expect(f.service.stageFeishu(command, name, decision, lease)).resolves.toBe('stored')
    await f.store.transaction(f.scope, async tx => {
      const row = (await tx.get<SettingsRecord>('settings', 'current'))!
      row.value.settings.sources.feishu!.enabled = false
      row.value.settings.paused = true
      await tx.put('settings', 'current', row.value, row.revision)
    })
    const reopened = await f.open()
    cleanup.push(() => reopened.close())
    const restarted = new TeamProjects({ ...f, store: reopened })
    await expect(restarted.activate()).resolves.toBeUndefined()
    await expect(restarted.catalog(first)).rejects.toBeInstanceOf(AccessDenied)
    await expect(restarted.readAgent(secret)).rejects.toBeInstanceOf(AccessDenied)
    await expect(restarted.publish(second, id, progress, randomUUID())).rejects.toBeInstanceOf(AccessDenied)
    const resumedAt = await reopened.transaction(f.scope, async tx => {
      const row = (await tx.get<SettingsRecord>('settings', 'current'))!
      const installation = (await tx.get<Installation>('installation', f.installation.id))!
      const resumedAt = await tx.now()
      await tx.put('installation', installation.id, { ...installation.value, since: new Date(resumedAt).toISOString() }, installation.revision)
      row.value.settings.sources.feishu!.enabled = true
      await tx.put('settings', 'current', row.value, row.revision)
      return resumedAt
    })
    const consumer = feishuConsumer({ ...f, store: reopened, service: restarted })
    await consumer.idle()
    await expect(reopened.transaction(f.scope, tx => tx.jobs.list())).resolves.toEqual([])
    await expect(restarted.readAgent(secret)).rejects.toBeInstanceOf(AccessDenied)
    await expect(restarted.snapshot(second, id)).resolves.toMatchObject({
      project: { id, version: 1 }, updates: [{ ...published, ...progress }],
    })
    const newToken = token()
    await restarted.grant(first, id, { token: newToken })
    await expect(restarted.readAgent(newToken)).resolves.toMatchObject({ project: { id, version: 1 } })
    const newCommand = f.fromFeishu('newGeneration', { create_time: String(resumedAt) })
    await expect(restarted.stageFeishu(newCommand, name, decision, lease)).resolves.toBe('stored')
    await consumer.idle()
    await expect(restarted.snapshot(second, id)).resolves.toMatchObject({ project: { version: 2 } })
  })

  it('accepts the original Feishu sender under the source lease and retains safe provenance', async () => {
    const f = await fixture(dialect), project = await f.create()
    const lease = await f.sourceLease(), { fromFeishu } = f
    const trigger = fromFeishu('progress', { message_app_link: 'https://applink.feishu.cn/client/chat/open?position=1' })
    await expect(f.service.stageFeishu(trigger, project.name, progress, lease)).resolves.toBe('stored')
    const replay = { ...trigger }
    delete replay.url
    await expect(f.service.stageFeishu(replay, project.name, progress, lease)).resolves.toBe('duplicate')
    await expect(f.service.stageFeishu(fromFeishu('progress', { sender_id: second.actor }), project.name, decision, lease)).resolves.toBe('filtered')
    const unsafe = fromFeishu('unsafe', { message_app_link: 'https://applink.feishu.cn.evil.invalid/client/chat/open' })
    await expect(f.service.stageFeishu(unsafe, project.name, decision, lease)).resolves.toBe('stored')
    await expect(f.service.stageFeishu(fromFeishu('wrongChat', { chat_id: 'oc_elsewhere' }), project.name, progress, lease)).resolves.toBe('filtered')
    await expect(f.service.stageFeishu(fromFeishu('private', { chat_type: 'p2p' }), project.name, progress, lease)).resolves.toBe('filtered')
    await expect(f.service.stageFeishu(fromFeishu('older', { create_time: '1000' }), project.name, progress, lease)).resolves.toBe('filtered')
    await expect(f.service.stageFeishu(fromFeishu('unknownProject'), '另一项目', progress, lease)).resolves.toBe('filtered')
    await expect(f.service.stageFeishu(fromFeishu('outsider', { sender_id: 'ou_outsider' }), project.name, progress, lease)).resolves.toBe('stored')
    await f.store.transaction(f.scope, async tx => { await tx.jobs.enqueue(teamProjectFeishuJob, 'f'.repeat(64), progress) })
    await feishuConsumer(f).idle()
    for (const mode of ['partial', 'malformed'] as const) {
      f.roster(mode)
      await expect(f.service.catalog(first)).rejects.toThrow(/飞书群成员/)
    }
    f.roster('complete')
    expect((await f.service.snapshot(second, project.id)).updates).toEqual([
      expect.objectContaining({ ...decision, version: 2, author: '小林', origin: { kind: 'feishu', messageId: 'om_unsafe' } }),
      expect.objectContaining({ ...progress, version: 1, author: '小林', origin: { kind: 'feishu', messageId: 'om_progress', url: trigger.url } }),
    ])
    await f.store.transaction(f.scope, tx => tx.leases.release(lease))
    await expect(f.service.stageFeishu(fromFeishu('staleLease'), project.name, progress, lease)).rejects.toBeInstanceOf(LeaseLost)
  })

  it('keeps the first representation across rounded history replay and retries an incomplete roster after restart', async () => {
    const f = await fixture(dialect), project = await f.create(), lease = await f.sourceLease()
    const secondBoundary = Math.ceil(Date.parse(f.profile.since) / 1000) * 1000
    const live = f.fromFeishu('rounded', { create_time: String(secondBoundary + 789), content: '项目进展「春潮计划」：第一批样品已到。' })
    const history = f.fromFeishu('rounded', { create_time: String(secondBoundary), history: true, content: '项目决策「春潮计划」：周四检查样品。' })
    f.roster('partial')
    const reads = f.rosterReads()
    await expect(f.service.stageFeishu(live, project.name, progress, lease)).resolves.toBe('stored')
    await expect(f.service.stageFeishu(history, project.name, decision, lease)).resolves.toBe('duplicate')
    expect(f.rosterReads()).toBe(reads)
    const initial = feishuConsumer(f)
    await initial.idle()
    expect(f.rosterReads()).toBe(reads + 1)
    await initial.stop()

    const reopened = await f.open()
    cleanup.push(() => reopened.close())
    const restarted = new TeamProjects({ ...f, store: reopened })
    await restarted.activate()
    f.roster('complete')
    await expect(restarted.snapshot(first, project.id)).resolves.toMatchObject({ project: { version: 0 }, updates: [] })
    const retry = feishuConsumer({ ...f, store: reopened, service: restarted })
    retry.start()
    await vi.waitFor(async () => {
      await expect(restarted.snapshot(second, project.id)).resolves.toMatchObject({
        project: { version: 1 }, updates: [{ ...progress, version: 1, author: '小林', origin: { kind: 'feishu', messageId: 'om_rounded' } }],
      })
    }, { timeout: 4000 })
    await expect(restarted.stageFeishu(history, project.name, decision, lease)).resolves.toBe('duplicate')
    await retry.idle()
    await expect(restarted.snapshot(first, project.id)).resolves.toMatchObject({ project: { version: 1 } })
  })

  it('rechecks a Feishu command when settings change during the roster read', async () => {
    const f = await fixture(dialect), project = await f.create(), lease = await f.sourceLease()
    await expect(f.service.stageFeishu(f.fromFeishu('settingsChanged'), project.name, progress, lease)).resolves.toBe('stored')
    const held = f.holdRoster(), consumer = feishuConsumer(f), processing = consumer.idle()
    await held.entered
    try {
      await f.store.transaction(f.scope, async tx => {
        const row = (await tx.get<SettingsRecord>('settings', 'current'))!
        await tx.put('settings', 'current', { ...row.value, revision: row.value.revision + 1 }, row.revision)
      })
    } finally { held.release() }
    await processing
    await expect(f.service.snapshot(first, project.id)).resolves.toMatchObject({ project: { version: 0 }, updates: [] })
    consumer.start()
    await vi.waitFor(async () => {
      await expect(f.service.snapshot(first, project.id)).resolves.toMatchObject({ project: { version: 1 }, updates: [progress] })
    }, { timeout: 4000 })
  })

  it('returns the latest 100 active revisions in version order and retains earlier entries', async () => {
    const f = await fixture(dialect), { id } = await f.create()
    const firstUpdate = await f.service.publish(first, id, progress, randomUUID())
    let latest = firstUpdate
    for (let i = 1; i < 101; i++) latest = await f.service.publish(second, id, decision, randomUUID())
    const before = await f.service.snapshot(first, id)
    expect(before.updates).toHaveLength(100)
    expect(before.updates[0]!.version).toBe(101)
    expect(before.updates.at(-1)!.version).toBe(2)
    await f.service.withdraw(second, id, latest.id, { expectedVersion: 101 }, randomUUID())
    const after = await f.service.snapshot(second, id)
    expect(after.project.version).toBe(102)
    expect(after.updates).toHaveLength(100)
    expect(after.updates.at(-1)!.id).toBe(firstUpdate.id)
  })
})

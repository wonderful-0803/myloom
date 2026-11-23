import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import { access, installation, replaySettings, replayTrigger } from '../../scripts/fixtures/context-replay.ts'
import { CONTEXT_OPPORTUNITY_REPLAY_CASES } from '../../src/context-opportunity.ts'
import { recordContextOpportunity, type ReplayOpportunity } from '../../src/state/context-opportunity.ts'
import { initializeCompany } from '../../src/state/server.ts'
import { SqliteStateStore } from '../../src/state/sqlite.ts'
import type { SettingsRecord } from '../../src/state/access.ts'
import type { Settings } from '../../src/policy.ts'

const clean: (() => Promise<void>)[] = []
afterEach(async () => { for (const fn of clean.splice(0).reverse()) await fn() })
const jev = CONTEXT_OPPORTUNITY_REPLAY_CASES[0]!.events.map(message => replayTrigger(message))
const question = jev[3]!
async function fixture(settings = replaySettings('observe')) {
  const folder = await mkdtemp(join(tmpdir(), 'loom-opportunity-'))
  clean.push(() => rm(folder, { recursive: true, force: true }))
  const open = async () => {
    const db = await SqliteStateStore.open(join(folder, 'state.sqlite'))
    clean.push(() => db.close())
    return db
  }
  let store = await open()
  const scope = { tenantId: 'offline', spaceId: randomUUID() }
  await initializeCompany(store, scope, installation, settings)
  return {
    scope, get store() { return store },
    async reopen() { await store.close(); store = await open() },
    record: (trigger: typeof question) => store.transaction(scope, tx => recordContextOpportunity(tx, access, trigger)),
    tasks: () => store.transaction(scope, tx => tx.scan<ReplayOpportunity>('source-state', { relation: 'replay.opportunities' })),
    update: (edit: (settings: Settings) => void) => store.transaction(scope, async tx => {
      const row = (await tx.get<SettingsRecord>('settings', 'current'))!
      edit(row.value.settings)
      await tx.put('settings', 'current', { ...row.value, revision: row.revision + 1 }, row.revision)
    }),
  }
}

it('recovers the discussion mid-replay, persists the original observe decision and applies mode changes only to fresh events', async () => {
  const f = await fixture()
  for (const m of jev.slice(0, 3)) await f.record(m)
  await f.reopen()
  const observed = await f.record(question)
  expect(observed).toMatchObject({ action: 'created', reason: 'would_accept', disposition: 'observed' })
  expect((await f.tasks())[0]?.value.sourceMessageIds).toEqual(jev.slice(0, 4).map(m => m.id))
  await f.update(s => { s.eval.mode = 'auto' })
  await f.reopen()
  expect((await f.record(question)).action).toBe('duplicate')
  expect((await f.tasks())[0]?.value.disposition).toBe('observed')
  expect(await f.record({ ...question, id: 'fresh' })).toMatchObject({ action: 'reused', disposition: 'eligible', opportunityId: observed.opportunityId })
  await f.update(s => { s.eval.mode = 'observe' })
  expect(await f.record({ ...question, id: 'fresh-again' })).toMatchObject({ action: 'reused', disposition: 'observed', opportunityId: observed.opportunityId })
  await f.store.transaction(f.scope, async tx => {
    const rows = await tx.scan<{ disposition?: string }>('audit', { relation: 'replay.decisions' })
    expect(rows.filter(row => row.value.disposition === 'observed')).toHaveLength(2)
    expect(rows.filter(row => row.value.disposition === 'eligible')).toHaveLength(1)
    for (const family of ['ticket', 'execution', 'outbox', 'native-session'] as const) expect(await tx.scan(family)).toEqual([])
    expect(await tx.jobs.list()).toEqual([])
  })
})

it('serializes duplicate events, rejects changed content, and rolls back the decision, opportunity and window together', async () => {
  const f = await fixture(replaySettings('auto'))
  await expect(f.store.transaction(f.scope, async tx => {
    await recordContextOpportunity(tx, access, question)
    throw Error('interrupted')
  })).rejects.toThrow('interrupted')
  expect(await f.tasks()).toEqual([])
  const outcomes = await Promise.all([f.record(question), f.record(question)])
  expect(outcomes.map(item => item.action).sort()).toEqual(['created', 'duplicate'])
  await expect(f.record({ ...question, text: 'changed' })).rejects.toThrow('changed content')
  expect(await f.tasks()).toHaveLength(1)
  expect((await f.record({ ...question, id: 'answer', text: '答案是需要比较两种结构。' })).disposition).toBe('handled')
  expect((await f.tasks())[0]?.value.disposition).toBe('handled')
})

it('reads persisted source, pause, sender and rule controls before considering an opportunity', async () => {
  const f = await fixture(replaySettings('off'))
  expect((await f.record(question)).action).toBe('ignored')
  await f.update(s => { s.eval.mode = 'auto'; s.paused = true })
  expect((await f.record({ ...question, id: 'paused' })).reason).toBe('paused')
  await f.update(s => { s.paused = false; s.policy.rules[0]!.enabled = false })
  expect((await f.record({ ...question, id: 'disabled' })).reason).toBe('no_matching_rule')
  await f.update(s => { s.policy.rules[0]!.enabled = true })
  expect((await f.record(question)).action).toBe('duplicate')
  expect((await f.record({ ...question, actor: { source: 'feishu', id: 'ou_stranger' } })).reason).toBe('outside_scope')
  expect((await f.record({ ...question, meta: { ...question.meta, chatId: 'oc_unknown' } })).reason).toBe('outside_scope')
  expect(await f.tasks()).toEqual([])
  const other = { ...f.scope, tenantId: 'separate-tenant' }
  await initializeCompany(f.store, other, installation, replaySettings('auto'))
  expect((await f.store.transaction(other, tx => recordContextOpportunity(tx, access, question))).disposition).toBe('eligible')
  expect(await f.tasks()).toEqual([])
})

it('applies an explicit standing research rule only to matching senders, events and chats', async () => {
  const s = replaySettings('observe')
  s.policy.rules[0]!.delegation = { owner: 'ou_bob', chatIds: ['oc_a'], keywords: ['jev'], mode: 'auto',
    since: installation.since, updatedAt: installation.since, createdAt: installation.since, requestId: randomUUID(), initialHash: 'f'.repeat(32) }
  const f = await fixture(s)
  expect((await f.record(question)).disposition).toBe('eligible')
  expect((await f.record({ ...question, id: 'wrong-owner', actor: { source: 'feishu', id: 'ou_alice' } })).reason).toBe('no_matching_rule')
  expect((await f.record({ ...question, id: 'wrong-scope', meta: { ...question.meta, chatId: 'oc_b' } })).reason).toBe('no_matching_rule')
  expect((await f.record({ ...question, id: 'wrong-keyword', text: 'SQL 的原理是什么？' })).reason).toBe('no_matching_rule')
  expect(await f.tasks()).toHaveLength(1)
})

it('drops context from a revoked sender and keeps distinct topic threads separate', async () => {
  const f = await fixture(replaySettings('auto'))
  await f.record(jev[0]!)
  await f.update(s => { s.policy.sources.feishu!.allowed = [{ id: 'ou_bob' }] })
  const fresh = await f.record(question)
  const repeatInTopic = await f.record({ ...question, id: 'topic-question', meta: { ...question.meta, rootId: 'om_other' } })
  expect(repeatInTopic.opportunityId).not.toBe(fresh.opportunityId)
  const tasks = await f.tasks()
  expect(tasks).toHaveLength(2)
  expect(tasks.every(row => row.value.sourceMessageIds.length === 1)).toBe(true)
  expect((await f.record(jev[0]!)).reason).toBe('outside_scope')
})

it('reuses the same named question when a new event arrives after its source window has rotated', async () => {
  const f = await fixture()
  for (const m of jev.slice(0, 3)) await f.record(m)
  const first = await f.record(question)
  for (let i = 0; i < 32; i++) {
    await f.record({ ...question, id: 'chatter-' + i, text: '收到。' })
  }
  const repeat = await f.record({ ...question, id: 'new-message' })
  expect(repeat).toMatchObject({ action: 'reused', opportunityId: first.opportunityId })
  expect(await f.tasks()).toHaveLength(1)
})

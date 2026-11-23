#!/usr/bin/env node
/** Fixed synthetic replay. PostgreSQL phases are driven by the private-cluster launcher. */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONTEXT_OPPORTUNITY_REPLAY_CASES as cases, runOfflineReplay } from '../src/context-opportunity.ts'
import { recordContextOpportunity } from '../src/state/context-opportunity.ts'
import { hash } from '../src/state/hash.ts'
import { StateProduct } from '../src/state/product.ts'
import { initializeCompany } from '../src/state/server.ts'
import { SqliteStateStore } from '../src/state/sqlite.ts'
import { access, installation, replaySettings, replayTrigger } from './fixtures/context-replay.ts'

const inputs = cases.flatMap(scenario => scenario.events).map(message => replayTrigger(message))
const modes = ['off', 'observe', 'auto']
const scope = spaceId => ({ tenantId: 'offline', spaceId })
const record = (store, space, trigger) => store.transaction(space, tx => recordContextOpportunity(tx, access, trigger))

// Include contents, IDs and revisions, so replacing a candidate without changing the count also fails.
function inspect(store, space, policyJobKeys = []) {
  return store.transaction(space, async tx => {
    const candidates = await tx.scan('source-state', { relation: 'replay.opportunities' })
    const receipts = await tx.scan('audit', { relation: 'replay.decisions' })
    const changes = await tx.changes(0, 1000)
    assert.ok(changes.length < 1000)
    for (const family of ['ticket', 'decision', 'execution', 'native-session', 'outbox'])
      assert.deepEqual(await tx.scan(family, { includeDeleted: true }), [], family)
    const jobs = await tx.jobs.list()
    assert.deepEqual(jobs.map(j => [j.kind, j.key, j.generation, j.attempts]), policyJobKeys.map(key => ['policy.changed', key, 1, 0]))
    assert.equal(await tx.jobs.hasClaims(), false)
    const settings = await tx.scan('settings')
    const windowsAndCandidates = await tx.scan('source-state', { includeIndex: true })
    return { candidates, receipts, changes: changes.length,
      fingerprint: hash({ settings, windowsAndCandidates, audit: await tx.scan('audit'), changes, jobs }) }
  })
}

async function seedMode(store, mode) {
  const space = scope(mode)
  await initializeCompany(store, space, installation, replaySettings(mode))
  const outcomes = []
  for (const trigger of inputs) outcomes.push(await record(store, space, trigger))
  const { candidates, receipts, changes, fingerprint } = await inspect(store, space)
  const created = outcomes.filter(item => item.action === 'created').length
  const count = disposition => candidates.filter(row => row.value.disposition === disposition).length
  assert.equal(created, mode === 'off' ? 0 : 6)
  assert.equal(candidates.length, created)
  assert.equal(receipts.length, 14)
  assert.equal(count('eligible'), mode === 'auto' ? 5 : 0)
  assert.equal(count('observed'), mode === 'observe' ? 5 : 0)
  assert.equal(count('handled'), mode === 'off' ? 0 : 1)
  return { mode, created, decisions: receipts.length, observed: count('observed'), eligible: count('eligible'),
    handled: count('handled'), changes, fingerprint }
}

async function replayMode(store, { mode, fingerprint, ...counts }) {
  const space = scope(mode)
  assert.equal((await inspect(store, space)).fingerprint, fingerprint)
  for (const trigger of inputs) assert.equal((await record(store, space, trigger)).action, 'duplicate')
  assert.equal((await inspect(store, space)).fingerprint, fingerprint)
  return { mode, ...counts, duplicatesAfterRestart: inputs.length, jobs: 0, tickets: 0, outbox: 0 }
}

const switching = scope('mode-switch')
const jevMessages = cases[0].events.slice(0, 4)
const jev = jevMessages.map(message => replayTrigger(message))
const question = jev.at(-1)
const fresh = replayTrigger({ ...jevMessages.at(-1), id: 'jev-fresh-auto', at: '2026-11-19T09:04:00.000Z' })
const last = replayTrigger({ ...jevMessages.at(-1), id: 'jev-fresh-observe', at: '2026-11-19T09:05:00.000Z' })

async function setMode(store, mode, revision) {
  // This product route needs only the store and scoped access. No runtime or consumer is constructed.
  const product = new StateProduct({ store, scope: switching, access })
  const result = await product.handle(installation.operator, 'PATCH', ['mode'], {}, { mode, revision }, 'switch-' + revision)
  assert.equal(result.revision, revision + 1)
}

async function checkSwitch(store, keys, id, disposition, revision) {
  const state = await inspect(store, switching, keys)
  assert.deepEqual(state.candidates.map(r => [r.value.id, r.value.disposition, r.revision]), [[id, disposition, revision]])
  return state
}

async function postgresPhase(store, folder, phase) {
  const checkpoint = join(folder, 'checkpoint.json')
  if (phase === 'seed') {
    const modesBefore = []
    const baseline = await SqliteStateStore.open(':memory:')
    try {
      for (const mode of modes) {
        modesBefore.push(await seedMode(store, mode))
        await seedMode(baseline, mode)
        const actual = await inspect(store, scope(mode)), expected = await inspect(baseline, scope(mode))
        assert.deepEqual(actual.candidates, expected.candidates, mode + ' candidates differ between stores')
        assert.deepEqual(actual.receipts, expected.receipts, mode + ' receipts differ between stores')
      }
    } finally { await baseline.close() }
    await initializeCompany(store, switching, installation, replaySettings('observe'))
    for (const trigger of jev.slice(0, -1)) assert.equal((await record(store, switching, trigger)).action, 'ignored')
    const first = await record(store, switching, question)
    assert.equal(first.action, 'created')
    assert.equal(first.disposition, 'observed')
    assert.ok(first.opportunityId)
    await setMode(store, 'auto', 1)
    const state = await checkSwitch(store, ['2'], first.opportunityId, 'observed', 1)
    await writeFile(checkpoint, JSON.stringify({ modesBefore, id: first.opportunityId, original: state.receipts, before: state.fingerprint }), { flag: 'wx' })
    return { sqliteParity: modes }
  }
  const saved = JSON.parse(await readFile(checkpoint, 'utf8'))
  if (phase === 'resume') {
    const durable = []
    for (const before of saved.modesBefore) durable.push(await replayMode(store, before))
    assert.equal((await checkSwitch(store, ['2'], saved.id, 'observed', 1)).fingerprint, saved.before)
    assert.equal((await record(store, switching, question)).action, 'duplicate')
    assert.equal((await inspect(store, switching, ['2'])).fingerprint, saved.before)
    const race = await Promise.all([record(store, switching, fresh), record(store, switching, fresh)])
    assert.deepEqual(race.map(r => r.action).sort(), ['duplicate', 'reused'])
    const reused = race.find(r => r.action === 'reused')
    assert.deepEqual([reused.opportunityId, reused.disposition], [saved.id, 'eligible'])
    await setMode(store, 'observe', 2)
    const state = await checkSwitch(store, ['2', '3'], saved.id, 'eligible', 2)
    await writeFile(join(folder, 'after-switch.json'), JSON.stringify({ fingerprint: state.fingerprint }), { flag: 'wx' })
    return { durable, concurrentDeliveries: race.map(r => r.action).sort() }
  }
  assert.equal(phase, 'verify')
  const afterSwitch = JSON.parse(await readFile(join(folder, 'after-switch.json'), 'utf8'))
  for (const trigger of [...jev, fresh]) assert.equal((await record(store, switching, trigger)).action, 'duplicate')
  assert.equal((await checkSwitch(store, ['2', '3'], saved.id, 'eligible', 2)).fingerprint, afterSwitch.fingerprint)
  const result = await record(store, switching, last)
  assert.deepEqual([result.action, result.opportunityId, result.disposition], ['reused', saved.id, 'observed'])
  const final = await checkSwitch(store, ['2', '3'], saved.id, 'observed', 3)
  assert.equal(final.receipts.length, 6)
  assert.deepEqual(final.receipts.filter(r => saved.original.some(old => old.id === r.id)), saved.original)
  const decisions = final.receipts.filter(r => r.value.opportunityId).map(r => r.value).sort((a, b) => a.settingsRevision - b.settingsRevision)
  assert.deepEqual(decisions.map(d => [d.settingsRevision, d.mode, d.disposition, d.action]), [
    [1, 'observe', 'observed', 'created'], [2, 'auto', 'eligible', 'reused'], [3, 'observe', 'observed', 'reused'],
  ])
  return { opportunityId: saved.id, candidateCount: final.candidates.length, dispositions: decisions.map(d => d.disposition),
    policyNotifications: 2, taskJobs: 0, tickets: 0, executions: 0, outbox: 0, nativeSessions: 0 }
}

if (process.argv.length > 2) {
  const [phase, folder] = process.argv.slice(2)
  assert.ok(['seed', 'resume', 'verify'].includes(phase) && /^\/tmp\/loom-context-pg-[a-zA-Z0-9]{6}$/.test(folder))
  const { PostgresStateStore } = await import('../src/state/postgres.ts')
  const store = await PostgresStateStore.open({ host: folder, port: 5432, user: 'loom_replay', database: 'loom_context_replay', ssl: false })
  try {
    const result = await postgresPhase(store, folder, phase)
    console.log(JSON.stringify({ phase, replayPid: process.pid, ...result }))
  } finally { await store.close() }
} else {
  const folder = await mkdtemp(join(tmpdir(), 'loom-context-replay-'))
  const path = join(folder, 'replay.sqlite')
  try {
    const durable = []
    for (const mode of modes) {
      let store = await SqliteStateStore.open(path)
      let before
      try { before = await seedMode(store, mode) } finally { await store.close() }
      store = await SqliteStateStore.open(path)
      try { durable.push(await replayMode(store, before)) } finally { await store.close() }
    }
    console.log(JSON.stringify({ memory: runOfflineReplay(cases).metrics, durable }, null, 2))
  } finally { await rm(folder, { recursive: true, force: true }) }
}

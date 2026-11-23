import { createServer } from 'node:http'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { CompanyCapacity, MemoryPrivacyJournal, PersonalMemory, ProductSessions, productHttp } from '../../src/state/index.ts'
import type { MemoryOrigin, MemorySource, PersonalMemoryOptions } from '../../src/state/personal-memory.ts'
import { hash } from '../../src/state/hash.ts'
import { validateDocx } from '../../src/state/docx.ts'
import { productFixture, testURL } from './fixtures/product.ts'

const alice = { actor: 'ou_owner', tenantKey: 'test-tenant' }
const bob = { actor: 'ou_second', tenantKey: 'test-tenant' }
const habit = '今后比较方案时，把优缺点放在一张表里。'
const proposal = (quote = habit, basis = 'explicit', guidance = '把方案优缺点放在一张表里') => [{
  key: 'comparison-format', title: '方案比较用表格', scope: 'all', match: '方案比较 优缺点', guidance, quote, basis,
}]

for (const dialect of ['sqlite', 'postgres'] as const) {
  it.skipIf(dialect === 'postgres' && !testURL)(dialect + ' persists authenticated habits across fresh sessions, applies corrections and forgets on replay', async () => {
    const f = await productFixture(dialect, true)
    const calls: { sessionId: string; habits: string[] }[] = []
    let busy = true
    let proposals = JSON.stringify(proposal())
    const capacity = new CompanyCapacity()
    const options: PersonalMemoryOptions = { store: f.store, portal: f.scope, ...f.installation, capacity, pollMs: 20,
      foreground: async () => busy, complete: async request => {
        if (!request.sessionId) return proposals
        const input = JSON.parse(request.text)
        calls.push({ sessionId: request.sessionId, habits: input.habits })
        return input.request.includes('用要点') || !input.habits.length ? '甲、乙方案的主要差异。' : '|方案|优点|缺点|\n|---|---|---|\n|甲|快|贵|'
      } }
    let memory = new PersonalMemory(options)
    const finish = (identity: typeof alice, id: string) => vi.waitFor(async () => {
      const result = await memory.result(identity, id)
      expect(result.status).toBe('ready')
      return result
    }, { timeout: 5_000 })
    try {
      await memory.observe(alice, { text: habit })
      await memory.start()
      await vi.waitFor(async () => {
        const [job] = await f.store.transaction(memory.scope, tx => tx.jobs.list())
        expect(job?.attempts).toBe(1)
      })
      expect((await memory.snapshot(alice)).memories).toEqual([])
      await memory.stop()
      busy = false
      const reopened = await f.open()
      try {
        memory = new PersonalMemory({ ...options, store: reopened })
        memory.start()
        await vi.waitFor(async () => expect((await memory.snapshot(alice)).memories).toHaveLength(1), { timeout: 5_000 })
        let first = (await memory.snapshot(alice)).memories[0]!
        expect(first).toMatchObject({ state: 'active', evidence: [{ quote: habit }] })
        expect((await memory.snapshot(bob)).memories).toEqual([])
        await expect(memory.change(bob, first.id, { revision: first.revision, action: 'disable' })).rejects.toThrow()
        await expect(memory.snapshot({ ...alice, tenantKey: 'other' })).rejects.toThrow()
        const a = await memory.submit(alice, { role: 'research', request: '比较甲乙两个方案' }, 'task-alpha')
        expect(await memory.submit(alice, { role: 'research', request: '比较甲乙两个方案' }, 'task-alpha')).toEqual(a)
        const b = await memory.submit(alice, { role: 'writing', request: '比较方案。这次用要点。' }, 'task-beta')
        const other = await memory.submit(bob, { role: 'writing', request: '比较两个方案' }, 'task-alpha')
        expect((await finish(alice, a.id)).result).toContain('|')
        expect((await finish(alice, b.id)).result).not.toContain('|')
        expect((await finish(bob, other.id)).memories).toEqual([])
        expect(new Set(calls.map(call => call.sessionId)).size).toBe(3)
        expect(calls.find(call => call.sessionId === a.id)?.habits).toEqual(['把方案优缺点放在一张表里'])
        await expect(memory.result(bob, a.id)).rejects.toThrow()
        validateDocx((await memory.document(alice, a.id)).bytes)

        first = (await memory.snapshot(alice)).memories[0]!
        await memory.change(alice, first.id, { revision: first.revision, action: 'edit', habit: { title: first.title, guidance: '用两条简短要点', scope: 'all', match: '比较' } })
        const corrected = (await memory.snapshot(alice)).memories[0]!
        expect(corrected).toMatchObject({ guidance: '用两条简短要点', basis: 'edited' })
        await memory.change(alice, corrected.id, { revision: corrected.revision, action: 'disable' })
        const disabled = (await memory.snapshot(alice)).memories[0]!
        expect(disabled.state).toBe('disabled')
        const disabledRun = await memory.submit(alice, { role: 'data', request: '比较两批数据' }, 'task-no-memory')
        expect((await finish(alice, disabledRun.id)).memories).toEqual([])
        busy = true
        const queued = '今后比较任意选项，都用对照表。'
        proposals = JSON.stringify([{ ...proposal(queued)[0], key: 'another-key' }])
        await memory.observe(alice, { text: queued })
        await memory.change(alice, disabled.id, { revision: disabled.revision, action: 'forget' })
        expect((await memory.observe(alice, { text: habit })).recorded).toBe(false)
        busy = false
        await vi.waitFor(async () => expect((await reopened.transaction(memory.scope, tx => tx.jobs.list())).filter(job => !job.key.startsWith('review/'))).toEqual([]), { timeout: 5_000 })
        expect((await memory.snapshot(alice)).memories).toEqual([])
        expect((await memory.result(alice, a.id)).memories).toEqual([{ id: first.id, revision: expect.any(Number) }])
        expect(await f.store.transaction(f.scope, tx => tx.scan('personal-memory'))).toEqual([])
      } finally { await memory.stop(); await reopened.close() }
    } finally { await memory.stop(); await f.close() }
  }, 20_000)
}

it('does not learn task materials or invented quotes, and yields Dreaming when foreground work arrives', async () => {
  const f = await productFixture('sqlite', true), capacity = new CompanyCapacity()
  const observed = '我比较方案时想把优缺点放在一张表里。'
  const started = Promise.withResolvers<void>()
  const cancelled = Promise.withResolvers<void>()
  let blockedFirst = true
  const candidates: string[] = []
  const memory = new PersonalMemory({ store: f.store, portal: f.scope, ...f.installation, capacity, foreground: async () => false, pollMs: 20,
    complete: async request => {
      if (request.sessionId) return '简短结果'
      const { text } = JSON.parse(request.text) as { text: string }
      candidates.push(text)
      if (blockedFirst) {
        blockedFirst = false; started.resolve()
        await new Promise((_, reject) => request.signal.addEventListener('abort', () => {
          cancelled.resolve(); reject(request.signal.reason)
        }, { once: true }))
      }
      return JSON.stringify(proposal(text === observed ? observed : habit, text === observed ? 'observed' : 'explicit'))
    } })
  try {
    memory.start()
    await memory.observe(alice, { text: '这一次生成汇总。' })
    await started.promise
    const first = await memory.submit(alice, { role: 'writing', request: observed, material: '引用的附件：' + habit }, 'first-observed-run')
    await cancelled.promise
    await vi.waitFor(async () => expect((await memory.result(alice, first.id)).status).toBe('ready'))
    await memory.observe(alice, { text: observed, taskId: first.id })
    expect((await memory.snapshot(alice)).memories).toEqual([])
    const second = await memory.submit(alice, { role: 'research', request: observed }, 'second-observed-run')
    await vi.waitFor(async () => {
      expect((await memory.result(alice, second.id)).status).toBe('ready')
      expect((await memory.snapshot(alice)).memories[0]).toMatchObject({ basis: 'observed', evidence: [{ quote: observed }, { quote: observed }] })
    }, { timeout: 5_000 })
    expect(candidates.every(text => !text.includes('附件'))).toBe(true)
    expect((await memory.snapshot(alice)).memories).toHaveLength(1)
  } finally { await memory.stop(); await f.close() }
}, 12_000)

it('serves private memory with a signed portal cookie and CSRF regardless of group membership', async () => {
  const f = await productFixture('sqlite', true), server = createServer()
  const memory = new PersonalMemory({ store: f.store, portal: f.scope, ...f.installation, capacity: new CompanyCapacity(),
    foreground: async () => false, complete: async () => '[]' })
  try {
    const sessions = new ProductSessions(f.store, f.scope, f.access, { authorizeUrl: value => value,
      exchange: async () => ({ ...alice, openId: 'ou_visitor', expiresIn: 300 }) }).withMembership(async () => {
      throw Error('A private portal request must not select a group')
    }, { allowIdentity: true })
    const login = await sessions.begin(), signed = await sessions.callback(login.location, login.browser, 'fixture')
    server.on('request', productHttp({ sessions, assets: f.folder, origin: 'https://loom.example', product: {} as never, memory }))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const root = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/orchestrator/api/loom/workbench/memory'
    const cookie = '__Host-loom_session=' + signed.token
    expect((await fetch(root)).status).toBe(401)
    expect(await (await fetch(root, { headers: { cookie } })).json()).toEqual({ memories: [], tasks: [], direct: false })
    expect((await fetch(root + '?workspace=oc_foreign', { headers: { cookie } })).status).toBe(403)
    const input = JSON.stringify({ text: habit })
    const headers = { cookie, origin: 'https://loom.example', 'x-loom-csrf': signed.csrf, 'idempotency-key': 'observation-1' }
    expect((await fetch(root + '/observations', { method: 'POST', body: input, headers: { cookie } })).status).toBe(403)
    expect((await fetch(root + '/observations', { method: 'POST', body: input, headers })).status).toBe(200)
    await sessions.revoke(signed.token)
    expect((await fetch(root, { headers: { cookie } })).status).toBe(401)
  } finally { await memory.stop(); await new Promise<void>(done => server.close(() => done())); await f.close() }
})

it('recalls alternate phrasing, isolates projects and rechecks changed source authority even with a prior receipt', async () => {
  const f = await productFixture('sqlite', true)
  const sources = new Map<string, MemorySource>()
  const meeting = '今后会议纪要先写决策。', room = f.scope.spaceId
  const memory = new PersonalMemory({ store: f.store, portal: f.scope, ...f.installation, capacity: new CompanyCapacity(),
    pollMs: 20, foreground: async () => false, source: async ref => sources.get(ref.id),
    task: async (identity, spaceId, id) => identity.actor === alice.actor && spaceId === room && id === 'next' ? '同群的新纪要' : undefined,
    complete: async request => {
      const payload = JSON.parse(request.text)
      if (payload.candidates) return JSON.stringify(payload.request.includes('会议记录') ? [payload.candidates[0].id] : [])
      return JSON.stringify(payload.text === meeting ? [{ key: 'decision-order', title: '纪要先写决策', scope: 'meeting',
        guidance: '把决策放在纪要最前面', quote: meeting, match: '会议纪要', basis: 'explicit' }] : [])
    } })
  const ref: MemoryOrigin = { spaceId: room, taskId: 'first', kind: 'message', id: 'm', fingerprint: hash(meeting) }
  try {
    sources.set(ref.id, { identity: alice, room, text: meeting, at: new Date().toISOString(), label: '项目一', taskTitle: '原纪要任务' })
    memory.start(); await memory.recordWork(ref); await memory.recordWork(ref)
    const notes = await vi.waitFor(async () => { const data = (await memory.snapshot(alice)).memories; expect(data).toHaveLength(1); return data })
    expect(notes[0]?.evidence).toMatchObject([{ title: '原纪要任务', taskId: 'first' }])
    const signal = new AbortController().signal
    const same = await memory.recall(alice, 'meeting', '整理会议记录', room, signal)
    expect(same).toMatchObject([{ guidance: '把决策放在纪要最前面' }])
    for (const other of [undefined, 'different-project']) expect(await memory.recall(alice, 'meeting', '会议纪要', other, signal)).toEqual([])
    expect(await memory.recall(alice, 'data', '会议纪要', room, signal)).toEqual([])
    expect(await memory.recall(bob, 'meeting', '会议纪要', room, signal)).toEqual([])
    await memory.cited(alice, same, { id: 'next', label: '项目一', spaceId: room, requestId: 'turn' })
    expect((await memory.snapshot(alice)).memories[0]?.uses).toMatchObject([{ title: '同群的新纪要' }])
    sources.delete(ref.id)
    expect(await memory.current(alice, same, room)).toEqual([])
    expect((await memory.snapshot(alice)).memories).toEqual([])
  } finally { await memory.stop(); await f.close() }
})

it('keeps a forgotten preference suppressed when state replays from a pre-erasure copy', async () => {
  const f = await productFixture('sqlite', true)
  const privacy = await MemoryPrivacyJournal.open(join(f.folder, 'erasure'))
  const memory = new PersonalMemory({ store: f.store, portal: f.scope, ...f.installation, privacy, capacity: new CompanyCapacity(),
    pollMs: 20, foreground: async () => false, complete: async () => JSON.stringify(proposal()) })
  try {
    memory.start(); await memory.observe(alice, { text: habit })
    const note = await vi.waitFor(async () => { const notes = (await memory.snapshot(alice)).memories; expect(notes).toHaveLength(1); return notes[0]! })
    const key = 'note/' + note.id
    const before = await f.store.transaction(memory.scope, tx => tx.get('personal-memory', key))
    await memory.change(alice, note.id, { action: 'forget', revision: note.revision })
    await f.store.transaction(memory.scope, async tx => {
      const erased = (await tx.get('personal-memory', key))!
      await tx.put('personal-memory', key, before!.value, erased.revision, { active: true,
        relation: 'personal-note/' + hash([alice.tenantKey, alice.actor]) })
    })
    expect((await memory.snapshot(alice)).memories).toEqual([])
    expect(await memory.recall(alice, 'writing', '比较方案', undefined, new AbortController().signal)).toEqual([])
  } finally { await memory.stop(); await f.close() }
})

it('consolidates equivalent evidence in idle maintenance and retires explicitly replaced habits', async () => {
  const f = await productFixture('sqlite', true)
  const wordings = ['今后比较时用表格。', '默认把这类方案做成对照表。', '以后比较方案要改用要点。']
  const memory = new PersonalMemory({ store: f.store, portal: f.scope, ...f.installation, capacity: new CompanyCapacity(),
    pollMs: 20, foreground: async () => false, complete: async request => {
      const input = JSON.parse(request.text)
      if (Array.isArray(input)) {
        const ids = input.map(({ title, id }: { title: string; id: string }) => [title, id] as const)
        const byTitle = new Map(ids)
        if (byTitle.has('版本三')) return JSON.stringify([{ keep: byTitle.get('版本三'), merge: [], retire: [byTitle.get('版本一')] }])
        return JSON.stringify([
          { keep: byTitle.get('版本一'), merge: [byTitle.get('版本二')], retire: [] },
        ])
      }
      const index = wordings.indexOf(input.text)
      return JSON.stringify(index < 0 ? [] : [{ ...proposal(input.text)[0]!, key: 'format-' + index,
        title: ['版本一', '版本二', '版本三'][index], match: '比较', guidance: index === 2 ? '使用要点' : '使用方案对照表' }])
    } })
  try {
    memory.start()
    for (const text of wordings.slice(0, 2)) await memory.observe(alice, { text })
    const notes = await vi.waitFor(async () => { const data = (await memory.snapshot(alice)).memories; expect(data).toHaveLength(2); return data })
    const old = notes.find(row => row.title === '版本一')!
    const revise = async () => f.store.transaction(memory.scope, async tx => {
      const review = (await tx.jobs.list()).find(job => job.key.startsWith('review/'))!
      await tx.jobs.enqueue(review.kind, review.key, {})
    })
    await revise()
    await vi.waitFor(async () => {
      const data = (await memory.snapshot(alice)).memories
      expect(data).toHaveLength(1)
      expect(data[0]).toMatchObject({ id: old.id, evidence: wordings.slice(0, 2).map(quote => ({ quote })) })
    })
    await memory.observe(alice, { text: wordings[2] })
    await vi.waitFor(async () => expect((await memory.snapshot(alice)).memories).toHaveLength(2))
    await revise()
    await vi.waitFor(async () => {
      expect((await memory.snapshot(alice)).memories.find(row => row.id === old.id)?.state).toBe('disabled')
      const recalled = await memory.recall(alice, 'research', '比较两个方案', undefined, new AbortController().signal)
      expect(recalled.map(item => item.guidance)).toEqual(['使用要点'])
    })
  } finally { await memory.stop(); await f.close() }
})

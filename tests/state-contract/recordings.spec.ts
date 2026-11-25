import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AsyncTaskRuntime, DurableArtifacts, DurableAssistant, DurableFeishuSource, DurableMeetings, DurableResults, StateProduct } from '../../src/state/index.ts'
import { NativeOfficeBackend } from '../../src/state/native.ts'
import { validateDocx } from '../../src/state/docx.ts'
import type { FeishuWire, ExternalRecording, SettingsRecord } from '../../src/state/index.ts'
import { nativeFixture } from './fixtures/native.ts'
import { productFixture, testURL } from './fixtures/product.ts'
const closes: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close() })
for (const dialect of ['sqlite', 'postgres'] as const) (dialect === 'postgres' && !testURL ? describe.skip : describe)(`external recordings: ${dialect}`, () => {
  async function fixture(worker?: Parameters<typeof nativeFixture>[0]) {
    const f = await productFixture(dialect, true); closes.push(f.close)
    let meeting!: DurableMeetings, product!: StateProduct, downloads = 0, calls = 0, sourceValid = true
    const replies: string[] = [], files: { target: unknown; filename: string; bytes: Buffer }[] = []
    const bot = { cli: 'fixture', appId: 'cli_test', botId: 'ou_bot', name: 'Fixture', brand: 'feishu' as const }
    const senders: Record<string, string> = { om_audio: 'ou_ordinary', om_owner_file: 'ou_owner', om_member_file: 'ou_ordinary' }
    const wire: FeishuWire = { async *events() {}, lark: async args => {
      if (args.includes('/open-apis/im/v1/messages/mget')) {
        const [id] = JSON.parse(args[args.indexOf('--params') + 1]!).message_ids as [string]
        return { items: [{ message_id: id, chat_id: 'oc_test', msg_type: id === 'om_audio' ? 'audio' : 'file', deleted: !sourceValid,
          sender: { id: senders[id], sender_type: 'user' }, body: { content: JSON.stringify({ file_key: 'file_recording', file_name: '虚构录音.m4a' }) } }] } as any
      }
      replies.push(args[args.indexOf('--markdown') + 1]!); return { message_id: `om_ask${replies.length}` } as any
    }, file: async (target, filename, bytes) => { files.push({ target, filename, bytes: Buffer.from(bytes) }); return `om_doc${files.length}` },
    download: async (_id, _key, directory) => { downloads++; const path = join(directory, 'fixture.audio'); await writeFile(path, 'Synthetic audio bytes only'); return path } }
    const artifacts = new DurableArtifacts({ store: f.store, scope: f.scope, blobs: f.blobs, requireWorkerBindings: true, authorize: (...args) => f.access.artifact(...args), checkSource: (actor, subject) => meeting.checkSource(actor, subject), evidence: (...args) => meeting.evidence(...args) })
    const assistant = new DurableAssistant({ ...f, artifacts, wire, botName: 'Fixture', product: () => product })
    const results = new DurableResults({ ...f, artifacts, wire }), host = worker && nativeFixture(worker)
    let backend: NativeOfficeBackend | undefined
    closes.push(async () => backend?.close())
    const runtime = new AsyncTaskRuntime({ store: f.store, scope: f.scope, actorId: 'ou_owner', authorize: f.access.authorize, deciding: (...args) => meeting.deciding(...args), decided: (...args) => meeting.decided(...args),
      requireWorkerBindings: true, reported: results.reported,
      assess: async () => { throw new Error('Bare recording must not start general Router') },
      work: async (...args) => backend ? backend.work(...args) : { state: 'hold', reason: 'Manual recording test adapter' },
      stop: async (...args) => backend ? backend.stop(...args) : { state: 'done' },
      delivery: { authorize: async () => {}, send: async () => 'om_ack' }, lanes: [
        { kinds: ['product.result'], concurrency: 1, pool: { name: 'result-delivery', limit: 1 }, handle: job => results.deliver(job) },
        { kinds: ['meeting.discover', 'meeting.start'], concurrency: 1, pool: { name: 'meeting', limit: 1 }, handle: job => job.claim.kind === 'meeting.start' ? meeting.start(job) : meeting.discover(job) },
        { kinds: ['product.assistant'], concurrency: 1, pool: { name: 'assistant', limit: 1 }, handle: job => assistant.deliver(job) }] }); closes.push(() => runtime.stop())
    meeting = new DurableMeetings({ ...f, wire, blobs: f.blobs, assistant, scratch: join(f.folder, 'scratch'), runtime: () => runtime,
      asr: { ready: () => true, transcribe: async (_file, _signal, progress, checkpoint) => { calls++; await checkpoint({ stage: 'polling', model: 'fixture', taskId: 'fixture-task-id', startedAt: new Date().toISOString() }); progress(10); return { engine: 'fixture', duration: 10, segments: [{ start: 0, end: 10, text: '决定周五验收原型。' }] } } } })
    f.access.taskGuard = (tx, actor, ticket) => meeting.authorize(tx, actor, ticket)
    if (host) backend = new NativeOfficeBackend({ ...f, artifacts, app: runtime.app, context: host.context, scratch: join(f.folder, 'compute'), meetings: meeting })
    product = new StateProduct({ ...f, workerTeam: true, artifacts, runtime, meetings: meeting, results })
    const source = new DurableFeishuSource({ ...f, runtime, bot, wire, recording: (trigger, lease) => meeting.receive(trigger, lease), command: (trigger, lease) => meeting.receive(trigger, lease) })
    const lease = (await f.store.transaction(f.scope, tx => tx.leases.acquire('source/installed', 'fixture', 60_000)))!
    const setMode = (mode: 'auto' | 'observe' | 'off') => f.store.transaction(f.scope, async tx => {
      const row = (await tx.get<SettingsRecord>('settings', 'current'))!
      row.value.settings.eval.mode = mode
      await tx.put('settings', row.id, row.value, row.revision)
    })
    const records = () => f.store.transaction(f.scope, tx => tx.scan<ExternalRecording>('kv', { relation: 'meetings.record' }))
    const audio = f.raw('audio', '[Audio: file_recording]', { sender_id: 'ou_ordinary', msg_type: 'audio', mentions: [] })
    return { ...f, artifacts, runtime, source, lease, meeting, product, records, setMode, audio, replies, files, host, counts: () => ({ downloads, calls }), revoke: () => { sourceValid = false } }
  }
  it('starts once from a non-authorized sender’s audio without a delegation and records audio provenance', async () => {
    const f = await fixture()
    expect(await f.source.ingest(f.audio, f.lease)).toBe('stored'); await f.runtime.idle()
    expect(f.replies).toEqual([])
    expect(await f.source.ingest(f.audio, f.lease)).toBe('duplicate'); await f.runtime.idle()
    expect((await f.product.snapshot('ou_owner')).tasks).toHaveLength(1)
    const record = (await f.records())[0]!.value, ticket = (await f.product.snapshot('ou_owner')).tasks[0]!
    expect(record).toMatchObject({ status: 'started', automatic: { actor: 'ou_owner', mode: 'auto' }, trigger: { actor: { id: 'ou_ordinary' } }, ticketId: ticket.id })
    expect(record).not.toHaveProperty('confirmedBy')
    await expect(f.product.snapshot('ou_ordinary')).rejects.toThrow('not authorized')
    await expect(f.meeting.assertReady('ou_owner', ticket.id, AbortSignal.timeout(1000))).rejects.toThrow('请先完成')
    await f.meeting.transcribe('ou_owner', ticket.id, 0, AbortSignal.timeout(3000))
    expect(f.counts()).toEqual({ downloads: 1, calls: 1 })
    expect((await f.records())[0]!.value).toMatchObject({ status: 'ready', transcriptBlob: { sha256: expect.any(String) }, vendor: { taskId: 'fixture-task-id' } })
    expect((await f.records())[0]!.value).not.toHaveProperty('transcript')
    await expect(f.meeting.assertReady('ou_owner', ticket.id, AbortSignal.timeout(1000))).rejects.toThrow('分页读完')
    let offset: number | null = 0, body = ''
    while (offset !== null) { const page = await f.meeting.transcript('ou_owner', ticket.id, offset, 30, AbortSignal.timeout(1000)); body += page.text; offset = page.next_offset }
    expect(body).toContain('决定周五验收原型')
    await f.meeting.assertReady('ou_owner', ticket.id, AbortSignal.timeout(1000))
    expect(await f.store.transaction(f.scope, tx => f.meeting.evidence(tx, 'ou_owner', ticket.id))).toMatchObject({ authorizedBy: 'ou_owner', sourceSender: 'ou_ordinary', sourceMessageId: 'om_audio', audioHash: expect.stringMatching(/^[a-f0-9]{64}$/) })
    f.revoke(); await expect(f.meeting.transcript('ou_owner', ticket.id, 0, 30, AbortSignal.timeout(1000))).rejects.toThrow('unavailable')
  })
  it('applies the same Word minutes standard to owner and ordinary-member file uploads without a model format option', async () => {
    const body = ['# 原型验收会议纪要', '## 讨论重点', '- 讨论原型验收计划。[S1 00:00]',
      '## 明确决定', '- 周五验收原型。[S1 00:00]', '## 待办、负责人、截止时间',
      '| 事项 | 负责人 | 截止时间 | 录音依据 |\n| --- | --- | --- | --- |\n| 验收原型 | 待确认 | 周五 | [S1 00:00] |',
      '## 待确认项', '- 验收人员待确认。'].join('\n\n')
    const f = await fixture(async (agent, invoke) => {
      const envelope = JSON.parse(agent.session.snapshotEvents().find((event: any) => event.type === 'user/message').data.content[0].text)
      const { ticket } = await invoke('orchestrator_read', { resource: `ticket/${envelope.ticket_id}` })
      expect(ticket.mandate.actor.id).toBe('ou_owner')
      const asr = await invoke('orchestrator_transcribe_recording', {})
      let offset: number | null = 0
      while (offset !== null) offset = (await invoke('orchestrator_read', { resource: asr.resource, offset, limit: 70 })).next_offset
      await expect(invoke('orchestrator_report', { state: 'ready', summary: '验收原型。[S1 00:00]' })).rejects.toThrow('二级标题')
      await expect(invoke('orchestrator_report', { state: 'ready', summary: body.replace(/^\|.+$/gm, '周五验收原型。') })).rejects.toThrow('录音时间依据')
      await invoke('orchestrator_report', { state: 'ready', summary: body })
    })
    for (const [id, sender] of [['owner_file', 'ou_owner'], ['member_file', 'ou_ordinary']] as const) {
      const raw = f.raw(id, '[File: 虚构录音.m4a]', { sender_id: sender, msg_type: 'file', mentions: [] })
      expect(await f.source.ingest(raw, f.lease)).toBe('stored')
      await f.runtime.idle()
      expect(await f.source.ingest(raw, f.lease)).toBe('duplicate')
      const { value: record } = (await f.records()).find(row => row.value.trigger.meta.messageId === 'om_' + id)!
      const { manifest, bytes } = await f.artifacts.read('ou_owner', record.ticketId!, 1, true)
      expect(manifest).toMatchObject({ filename: '会议纪要-虚构录音.docx', recording: { sourceSender: sender, authorizedBy: 'ou_owner' } })
      const delivery = f.files.find(file => (file.target as { messageId: string }).messageId === 'om_' + id)!
      expect(delivery).toMatchObject({ filename: manifest.filename, target: { messageId: 'om_' + id, threaded: true } })
      validateDocx(delivery.bytes)
      expect(delivery.bytes.equals(bytes)).toBe(true)
      expect((await f.product.artifact('ou_owner', record.ticketId!)).body).toBe(body)
    }
    expect(f.files).toHaveLength(2)
    expect(f.host?.failures).toEqual([])
    expect((await f.product.snapshot('ou_owner')).tasks).toEqual(Array.from({ length: 2 }, () => expect.objectContaining({ completed: true, specialist: { id: 'meeting', label: '转录与会议纪要', assigned: true } })))
    await expect(f.product.snapshot('ou_ordinary')).rejects.toThrow('not authorized')
  }, 20_000)
  it('observes new recordings without downloading them, and mode changes do not replay observed audio', async () => {
    const f = await fixture(); await f.setMode('observe')
    await f.source.ingest(f.audio, f.lease); await f.runtime.idle()
    expect((await f.records())[0]!.value.status).toBe('observed'); expect(f.replies).toEqual([]); expect(f.counts()).toEqual({ downloads: 0, calls: 0 })
    expect((await f.product.snapshot('ou_owner')).tasks).toEqual([])
    await f.setMode('auto')
    expect(await f.source.ingest(f.audio, f.lease)).toBe('duplicate')
    await f.runtime.idle()
    expect((await f.records())[0]!.value.status).toBe('observed')
    expect((await f.product.snapshot('ou_owner')).tasks).toEqual([])
  })
  it('stops recording execution after switching to observe and keeps the task visible to authorized members', async () => {
    const f = await fixture()
    await f.source.ingest(f.audio, f.lease); await f.runtime.idle()
    const ticket = (await f.product.snapshot('ou_owner')).tasks[0]!
    await f.setMode('observe')
    await expect(f.meeting.transcribe('ou_owner', ticket.id, 0, AbortSignal.timeout(3000))).rejects.toThrow('authorization changed')
    expect(f.counts()).toEqual({ downloads: 0, calls: 0 })
    expect((await f.product.snapshot('ou_owner')).tasks[0]?.id).toBe(ticket.id)
    expect(f.replies).toEqual([])
  })
})

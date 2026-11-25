/** Synthetic group, real DSH and the normal CompanyServer intake, task, and delivery paths. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { provideCmdline } from '@deepseek-ai/dsh-cmdline'
import { CompanyCapacity, CompanyServer, PostgresStateStore, initializeCompany } from './lib/state.js'
import { NativeOfficeBackend } from './lib/company.js'
const pressure = process.argv[2] === 'pressure'
const pressureProfile = process.env.LOOM_WORKSPACE_TEST_PRESSURE === '1'

const [phase, tenantId, spaceId, folder] = process.argv.slice(2)
const other = phase === 'other'
const scope = { tenantId, spaceId }, chatId = other ? 'oc_workspaceb' : 'oc_workspacea'
const database = process.env.LOOM_WORKSPACE_TEST_DB, provider = 'test-wire', model = process.env.LOOM_WORKSPACE_TEST_MODEL
const { since, oldTime, freshTime } = JSON.parse(await readFile(join(folder, 'times.json'), 'utf8'))
const settings = {
  sources: { github: { enabled: false }, feishu: { enabled: true, config: { ownerOnly: true, chats: [{ chatId, listen: 'all' }] } } },
  policy: { rules: [{ id: 'summary', name: 'Synthetic summary', enabled: true, instruction: 'Prepare the short fictional Quartz report.' }],
    sources: { feishu: { allowed: [{ id: 'ou_workspaceowner' }], workspace: { mode: 'group', chatId, operator: 'ou_workspaceowner', name: 'Synthetic test group', masters: [{ id: 'ou_workspaceowner', name: 'Owner' }, { id: 'ou_workspaceviewer', name: 'Viewer' }], since, spaceId } } } },
  eval: { mode: 'auto', model: { provider, model } }, executor: { model: { provider, model } },
}
if (phase === 'seed' || other || pressure) {
  const seed = await PostgresStateStore.open({ connectionString: database })
  try {
    await initializeCompany(seed, scope, { id: 'test-installation', appId: 'cli_workspace', botId: 'ou_workspacebot', tenantKey: 'synthetic',
      operator: 'ou_workspaceowner', name: 'Synthetic Friday', enabled: true, since }, settings)
  } finally { await seed.close() }
}
const digest = text => createHash('sha256').update(JSON.stringify(text)).digest('hex')
const worker = 'dsh-superagent-worker', router = 'dsh-superagent-router'
const path = name => new URL(`./node_modules/@deepseek-ai/${name}/lib/index.js`, import.meta.url).pathname
const local = name => new URL(name, import.meta.url).pathname
const file = join(folder, `profile-${spaceId}.json`), contract = join(folder, `contract-${spaceId}.json`)
const expected = { harnessVersion: '0.2.1-rc.5', profileRevision: digest('workspace-memory-offline'),
  presets: { [worker]: digest('[]\n'), [router]: digest('[]\n') }, models: [{ provider, model }] }
await writeFile(contract, JSON.stringify(expected), { mode: 0o600 })
await writeFile(file, JSON.stringify([
  { name: local('./lib/dsh-state.js'), config: { ...scope, databaseUrlEnv: 'LOOM_WORKSPACE_TEST_DB' } },
  ...['dsh-session', 'dsh-agent', 'dsh-session-projection', 'dsh-storage'].map(name => ({ name: path(name) })),
  { name: path('dsh-agent-preset-registry'), config: { default: worker } }, { name: local('./presets.mjs') },
  { name: local('./lib/dsh-metadata.js'), config: { contractFile: contract, units: ['workspace'] } },
  { name: path('dsh-storage-domain'), config: { backend: 'loom-sql' } },
  ...['dsh-workspace', 'dsh-system-prompt', 'dsh-llm', 'dsh-token-meter'].map(name => ({ name: path(name) })),
  { name: path('dsh-llm-pi-ai'), config: { providers: { [provider]: { api: 'openai-completions', baseURL: process.env.LOOM_WORKSPACE_TEST_WIRE, apiKeyEnv: 'LOOM_WORKSPACE_TEST_KEY',
    models: [{ id: model, input: ['text'], maxTokens: 4096, contextWindow: pressureProfile ? 131072 : 32768 }] } } } },
  { name: path('dsh-agent-default-model'), config: { provider, model } },
  { name: local('./deny-shell.mjs') },
  { name: path('dsh-user-approval'), config: { policy: 'never' } },
  { name: path('dsh-permission-presets'), config: { presets: { 'read-only': { sandbox: 'read-only', approval: 'never' }, 'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' } } } },
  { name: path('dsh-tools'), config: { mode: 'native', maxParallelSubCalls: 1 } },
  { name: path('dsh-agent-loop'), config: { agents: [], maxParallelToolCalls: 1 } },
  { name: local('./compaction.mjs'), config: pressureProfile ? {} : { auto: false, retainTokens: 128, headroomTokens: 4096, maxTokens: 4096 } },
]), { mode: 0o600 })

const stateText = 'Quartz 后续所有对照报告的固定分桶编号是紫杉-731。'
const detail = Array.from({ length: 36 }, (_, index) => `虚构走查样本 Q${index + 1}，实验 A 采样数 ${44 + index}，实验 B 采样数 ${101 - index}，运行耗时 ${432 + 13 * index} 毫秒。`).join('\n')
const old = { message_id: 'om_workspace_seed', chat_id: chatId, chat_type: 'group', sender_id: 'ou_workspaceowner', sender_type: 'user',
  content: stateText + ' 请生成一份虚构项目记录。\n' + detail, create_time: oldTime, mentions: [{ id: 'ou_workspacebot' }] }
const fresh = { ...old, message_id: 'om_workspace_fresh', content: '请为 Quartz 写一份简短的对照报告，沿用此前确认过的分桶编号。没有可引用的编号就注明未找到。', create_time: freshTime }
const pressureMessages = [{ ...old, content: stateText }, ...Array.from({ length: 46 }, (_, index) => ({
  ...old, message_id: 'om_workspace_pressure_' + index,
  create_time: String(Number(oldTime) + (index + 1) * 230_000),
  content: 'Quartz 走查进展。\n' + Array.from({ length: 72 }, (_, item) =>
    `样本 ${index + 1}-${item + 1} 核对完成。本次记录为测试数据，观测组 A 的采样数为 ${index + item + 16}，观测组 B 的采样数为 ${410 + index - item}。`).join('\n'),
}))]
async function reportText(file) {
  if (!/\.docx$/i.test(file.filename)) return file.bytes.toString('utf8')
  const zip = await createRequire(import.meta.resolve('docx'))('jszip').loadAsync(file.bytes)
  return (await zip.file('word/document.xml').async('string')).replace(/<[^>]+>/g, '')
}
let server, error, ctx
const root = await boot('loom-workspace-memory-fixture', file, [], host => {
  provideCmdline(host, { args: ['--no-open', '--host', '127.0.0.1', '--port', '0'], exit: () => { throw Error('Unexpected fixture exit') } })
})
try {
  await root.inject(['agents', 'sessionPersistence', 'workspaceRegistry', 'permissionPresets', 'tools', 'systemPrompt', 'llm', 'agentPresets', 'agentDefaultModel', 'sessionProjections', 'compaction'], child => { ctx = child })
  assert.ok(ctx, 'The actual DSH services must be active')
  const native = ctx.sessionPersistence, { store } = native.authority
  const assets = join(folder, 'assets'); await mkdir(assets, { recursive: true }); await writeFile(join(assets, 'index.html'), '<!doctype html><title>Isolated fixture</title>')
  const lines = [], files = []
  let releaseCorrection
  const corrected = new Promise(resolve => { releaseCorrection = resolve })
  const wire = { verify: async () => {}, lark: async args => {
    if (args.includes('/open-apis/im/v1/messages')) return { items: [], has_more: false }
    lines.push(args[0]); return { message_id: 'om_sent_' + lines.length }
  }, file: async (_target, filename, bytes) => { files.push({ filename, bytes: Buffer.from(bytes) }); return 'om_file_' + files.length },
  async *events(signal, ready) {
    ready?.()
    if (phase === 'corrected') await Promise.race([corrected, delay(70_000, undefined, { signal })])
    const batch = pressure ? pressureMessages : phase === 'seed' ? [old] : other ? [fresh] : phase === 'replay' ? [old, old]
      : phase === 'delete' ? [] : phase === 'after-delete' ? [pressureMessages[0], { ...fresh, message_id: 'om_workspace_after_delete' }] : [fresh, fresh]
    let processed = 0
    for (const message of batch) {
      yield message
      if (pressure) {
        processed++
        while (!signal.aborted && !error && await store.transaction(scope, async tx => (await tx.scan('decision', { limit: 100 })).length) < processed) await delay(25)
        await delay(40)
      }
    }
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  } }
  const capacity = new CompanyCapacity(1, 1)
  server = await CompanyServer.open({ store, scope, installationId: 'test-installation', blobRoot: join(folder, 'blobs', spaceId),
    scratch: join(folder, 'scratch', spaceId), assets, origin: 'http://127.0.0.1:3085', port: 0, cli: 'never-invoked', wire, development: true,
    login: { authorizeUrl: state => 'https://synthetic.invalid/?state=' + state, exchange: async code => ({
      openId: code === 'viewer' ? 'ou_workspaceviewer' : settings.policy.sources.feishu.workspace.operator, tenantKey: 'synthetic', expiresIn: 3600 }) },
    workspaceMemory: { capacity },
    personalCompletion: async input => {
      let out = ''
      const messages = [{ role: 'user', content: [{ type: 'text', text: input.text }] }]
      for await (const chunk of ctx.llm.stream({ provider, model, system: input.system, messages, maxTokens: input.maxTokens, signal: input.signal }))
        if (chunk.type === 'block-end' && chunk.block.type === 'text') out += chunk.block.text
      return out
    },
    backend: async services => {
      const backend = new NativeOfficeBackend({ ...services, context: ctx, nativeState: native })
      for (const name of ['assess', 'work']) {
        const original = backend[name].bind(backend)
        backend[name] = async (...args) => { try { return await original(...args) } catch (e) { error = e; throw e } }
      }
      return capacity.wrap(backend)
    } })
  const { port } = await server.start()
  async function auth(code) {
    const start = await server.sessions.begin()
    return server.sessions.callback(new URL(start.location).searchParams.get('state'), start.browser, code)
  }
  function http(session, path = '', body, requestId = 'fixture-manage', accepted = 200) {
    return fetch(`http://127.0.0.1:${port}/orchestrator/api/loom/workspace-memory${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-orchestrator-request': '1', ...(session ? { cookie: 'loom_session=' + session.token } : {}),
        ...(body ? { origin: 'http://127.0.0.1:3085', 'x-loom-csrf': session.csrf, 'idempotency-key': 'fixture-' + requestId, 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }).then(async response => { assert.equal(response.status, accepted); return response.json() })
  }
  const eventually = async (label, predicate) => {
    for (let i = 0; i < 800; i++) { if (error) throw error; const result = await predicate(); if (result) return result; await delay(100) }
    throw Error('Fixture state not reached: ' + label)
  }
  const tickets = () => store.transaction(scope, tx => tx.scan('ticket'))
  const notes = () => store.transaction(scope, tx => tx.scan('workspace-memory', { relation: 'workspace-memory.notes' }))
  const receipts = () => store.transaction(scope, tx => tx.scan('workspace-memory', { relation: 'workspace-memory.checkpoints' }))
  const compactSession = async sessionId => {
    const lease = await store.transaction(scope, tx => tx.leases.acquire(sessionId, 'workspace-fixture-compact-' + process.pid, 30000))
    assert.ok(lease)
    try {
      await native.useLease(lease, async binding => {
        const restore = await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider, model },
          setup: async agentCtx => { agentCtx.provide('loomWorkspaceCompaction', true) } })
        try {
          const compact = await ctx.get('compaction').compactNow(restore.agent, AbortSignal.timeout(70_000))
          assert.ok(compact?.shadowedSeqs.length > 0)
          await binding.flush()
        } finally { await restore.dispose() }
      })
    } finally { await store.transaction(scope, tx => tx.leases.release(lease)) }
  }
  if (phase === 'corrected') {
    await http(undefined, '', undefined, undefined, 401)
    const owner = await auth('owner'), viewer = await auth('viewer')
    const { entries: [entry] } = await http(viewer)
    assert.match(entry.text, /紫杉-731/)
    const endpoint = '/' + encodeURIComponent(entry.id)
    const detail = await http(viewer, endpoint)
    assert.ok(detail.sources[0].quote.includes('紫杉-731'))
    const body = { action: 'correct', revision: entry.revision, text: 'Quartz 后续对照报告的分桶编号统一改为松柏-942。' }
    await http(viewer, endpoint, body, 'viewer-cannot-edit', 403)
    await http(owner, endpoint, body, 'correct')
    await http(owner, endpoint, body, 'correct')
    await http(owner, endpoint, body, 'stale-correct', 409)
    const current = await http(owner, endpoint)
    assert.equal(current.revision, entry.revision + 1)
    assert.ok(current.correctedAt)
    assert.match(current.text, /松柏-942/)
    releaseCorrection()
  }
  if (pressure) {
    await eventually('all pressure messages evaluated', async () => await store.transaction(scope, async tx => (await tx.scan('decision', { limit: 100 })).length) === pressureMessages.length)
    await eventually('pressure Dreaming', async () => (await receipts()).some(row => row.value.status === 'done' && row.value.keys.length))
    await server.runtime.idle()
    const session = (await store.transaction(scope, tx => tx.scan('native-session'))).find(row => row.id.startsWith('loom-router-'))
    const handle = await native.open(session.id, 'read')
    try {
      const { events } = await handle.read()
      const starts = events.filter(event => event.type === 'compaction/start')
      const summaries = events.filter(event => event.type === 'compaction/summary')
      assert.ok(starts.length && summaries.length)
      assert.ok(starts.every(event => Number.isInteger(event.data.turn)), 'Real pressure compaction must occur inside an AgentLoop turn')
      assert.ok(events.some(event => event.type === 'compaction/end' && !event.data.error))
      assert.match((await notes())[0].value.text, /紫杉-731/)
      assert.equal((await notes()).length, 1)
      assert.equal((await tickets()).length, 0)
      assert.equal(files.length, 0)
      console.log(JSON.stringify({ phase, messages: pressureMessages.length, simulatedMinutes: 46 * 230 / 60, declaredContext: 131072,
        firstCompactionTurn: starts[0].data.turn, summaries: summaries.length, firstShadowedTokens: summaries[0].data.shadowedTokenCount,
        notes: 1, receipts: (await receipts()).length, actualDsh: '0.2.1-rc.5' }))
    } finally { await handle.close() }
  } else if (phase === 'delete') {
    const owner = await auth('owner')
    const { entries: [entry] } = await http(owner)
    assert.match(entry.text, /松柏-942/)
    const endpoint = '/' + encodeURIComponent(entry.id)
    const command = { action: 'delete', revision: entry.revision }
    await http(owner, endpoint, command, 'delete')
    await http(owner, endpoint, command, 'delete')
    await http(owner, endpoint, undefined, undefined, 403)
    assert.deepEqual((await http(owner)).entries, [])
    assert.equal((await notes()).length, 0)
    const versions = await store.transaction(scope, tx => tx.scan('workspace-memory', { relation: entry.id }))
    assert.equal(versions.length, 0, 'Deleted memory versions must be inaccessible')
    console.log(JSON.stringify({ phase, notes: 0, removedVersions: true, idempotentDelete: true, actualDsh: '0.2.1-rc.5' }))
  } else if (phase === 'replay') {
    const previous = JSON.parse(await readFile(join(folder, 'seed-result.json'), 'utf8'))
    await eventually('replayed intake', () => server.sourceHealth === 'ready')
    const session = await store.transaction(scope, tx => tx.scan('native-session'))
    await compactSession(session.find(row => row.id.startsWith('loom-router-')).id)
    assert.equal((await tickets()).length, 1)
    assert.equal((await notes()).length, 1)
    assert.equal((await notes())[0].revision, previous.revision)
    assert.equal((await receipts()).length, 2)
    assert.equal(files.length, 0)
    console.log(JSON.stringify({ phase, tickets: 1, notes: 1, receipts: 2, delivery: 0, process: process.pid, actualDsh: '0.2.1-rc.5' }))
  } else {
    const row = await eventually('task dispatch', async () => (await tickets()).find(value => !value.value.ended))
    await eventually('report delivery and worker release', async () => files.length === 1 && (await tickets()).find(value => value.id === row.id)?.value.ended && !ctx.agents.get(`worker-${row.id}`))
    const sessionId = `worker-${row.id}`
    assert.ok(await native.stat(sessionId))
    if (phase === 'seed') {
      const handle = await native.open(sessionId, 'read')
      try {
        const events = await handle.read()
        assert.ok(events.events.some(event => event.type === 'tool/result'), 'Seed must contain original source reads')
      } finally { await handle.close() }
      // A real on-demand compression of the completed Session without any user/model turn or tool calls.
      await compactSession(sessionId)
      const checked = await eventually('Dreaming', async () => (await receipts()).find(row => row.value.status === 'done' && row.value.keys.length))
      const saved = await notes()
      assert.equal(saved.length, 1, 'Expected the one persistent constraint: ' + JSON.stringify(saved.map(row => row.value.text)))
      assert.match(saved[0].value.text, /紫杉-731/)
      await writeFile(join(folder, 'seed-result.json'), JSON.stringify({ sessionId, checkpointId: checked.id, revision: saved[0].revision }))
    } else if (phase === 'fresh') {
      const previous = JSON.parse(await readFile(join(folder, 'seed-result.json'), 'utf8'))
      assert.notEqual(sessionId, previous.sessionId)
      assert.equal((await tickets()).length, 2, 'Replayed intake must not create duplicate work')
      assert.equal((await notes()).length, 1)
      assert.equal((await notes())[0].revision, previous.revision)
      const existing = await receipts()
      assert.equal(existing.length, 2)
      assert.ok(existing.some(row => row.id === previous.checkpointId))
      assert.match(await reportText(files[0]), /紫杉-731/)
      const manifest = await server.artifacts.manifest(settings.policy.sources.feishu.workspace.operator, row.id)
      assert.ok(manifest.sources.length >= 2, 'The report pins its recalled original evidence')
      const uses = await store.transaction(scope, tx => tx.scan('audit', { relation: 'workspace-memory.uses' }))
      assert.ok(uses.some(row => row.value.sessionId === sessionId))
      assert.ok(uses.some(row => row.value.sessionId.startsWith('loom-router-')))
    } else if (phase === 'corrected') {
      const report = await reportText(files[0])
      assert.match(report, /松柏-942/)
      assert.doesNotMatch(report, /紫杉-731/)
      const roots = await store.transaction(scope, tx => tx.scan('native-session'))
      assert.ok(roots.some(row => /^loom-router-[0-9a-f]+-1$/.test(row.id)), 'Correction must use a new Router transcript')
    } else {
      assert.equal((await notes()).length, 0)
      assert.doesNotMatch(await reportText(files[0]), /紫杉-731|松柏-942/)
      if (other) assert.equal((await store.transaction(scope, tx => tx.scan('audit', { relation: 'workspace-memory.uses' }))).length, 0)
    }
    console.log(JSON.stringify({ phase, tickets: (await tickets()).length, notes: (await notes()).length, receipts: (await receipts()).length,
      delivery: files.length, process: process.pid, expectedStateUsed: phase === 'fresh' || phase === 'corrected', actualDsh: '0.2.1-rc.5' }))
  }
} finally { await server?.stop(); await root.fiber.dispose() }

#!/usr/bin/env node
/** Self-contained synthetic workspace test. Only an isolated database and a loopback model wire. */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { appendFile, copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import pgPackage from 'pg'

const { values } = parseArgs({ options: { 'harness-root': { type: 'string' }, live: { type: 'boolean', default: false }, pressure: { type: 'boolean', default: false } } })
if (values.pressure && values.live) throw Error('Pressure replay uses the loopback model to measure the actual Harness without provider variation')
const harness = values['harness-root']
if (!harness || !isAbsolute(harness)) throw Error('Pass the absolute installed rc.5 --harness-root')
const installed = JSON.parse(await readFile(join(harness, 'package.json'), 'utf8'))
assert.equal(installed.name, '@deepseek-ai/dsh')
assert.equal(installed.version, '0.2.1-rc.5')
const root = new URL('../', import.meta.url).pathname
const folder = await mkdtemp(join(tmpdir(), 'loom-workspace-acceptance-'))
const data = join(folder, 'pg'), log = join(folder, 'pg.log')
const bindir = process.env.PG_BINDIR ?? execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim()
const pg = (name, args) => execFileSync(join(bindir, name), args, { encoding: 'utf8' }).trim()
const model = values.live ? process.env.LOOM_CONTEXT_MODEL ?? 'deepseek-v4.1-flash-1017' : 'synthetic'
let apiKey
if (values.live) {
  apiKey = process.env.LOOM_CONTEXT_MODEL_KEY ?? process.env.DASHSCOPE_API_KEY
  if (!apiKey) {
    const credential = await readFile(process.env.LOOM_CONTEXT_CREDENTIALS_FILE ?? join(homedir(), '.local/share/superagent/dsh/.credentials.yaml'), 'utf8')
    const match = credential.match(/^\s*DASHSCOPE_API_KEY:\s*(?:['"]([^'"]+)['"]|([^\s#]+))/m)
    apiKey = match?.[1] ?? match?.[2]
  }
  if (!apiKey) throw Error('Live verification requires an explicit model credential')
}
let phase, calls = 0, compactions = 0, live = 0, seenRecall, origin, assessments = 0
const parse = value => { try { return JSON.parse(value) } catch { return undefined } }
const plain = value => typeof value === 'string' ? value : (value ?? []).map(block => block.text ?? '').join('\n')
const sink = createServer(async (req, res) => {
  try {
    let raw = ''; for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw), messages = body.messages.map(message => ({ ...message, text: plain(message.content) }))
    const numbered = ++calls
    function output(text, tool, args) {
      const id = 'work-memory-' + numbered
      const frame = (delta, finish_reason = null) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(frame({ role: 'assistant' }))
      if (tool) res.write(frame({ tool_calls: [{ index: 0, id: 'call_' + numbered, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] }))
      else res.write(frame({ content: text }))
      res.end(frame({}, tool ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n')
    }
    async function relay() {
      live++
      const upstream = await fetch((process.env.LOOM_CONTEXT_MODEL_URL ?? 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/$/, '') + '/chat/completions',
        { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey }, body: raw, signal: AbortSignal.timeout(60_000) })
      assert.ok(upstream.ok, 'Live model returned HTTP ' + upstream.status)
      res.writeHead(upstream.status, { 'content-type': 'text/event-stream' })
      for await (const chunk of upstream.body) res.write(chunk)
      res.end()
    }
    if (messages.at(-1)?.text.includes('<loom-workspace-states>')) {
      compactions++
      if (phase === 'pressure') {
        const proof = messages.map(message => parse(message.text)?.candidate?.triggers).filter(Boolean).flat()
          .find(source => source.meta.messageId === 'om_workspace_seed')
        const notes = proof ? [{ topic: 'Quartz', subject: '分桶编号', kind: 'constraint', status: 'active', text: 'Quartz 对照报告统一使用分桶编号紫杉-731。',
          evidence: [{ id: proof.id, quote: '后续所有对照报告的固定分桶编号是紫杉-731' }] }] : []
        output('Historical Quartz status updates have been reviewed.\n<loom-workspace-states>' + JSON.stringify(notes) + '</loom-workspace-states>'); return
      }
      assert.ok(origin, 'Compaction must see the actual source read')
      assert.ok(messages.some(message => message.text.includes('紫杉-731') && message.text.includes(origin.id)))
      if (values.live && phase === 'seed') { await relay(); return }
      const candidate = { topic: 'Quartz', subject: '分桶编号', kind: 'constraint', status: 'active', text: 'Quartz 对照报告统一使用分桶编号紫杉-731。',
        evidence: [{ id: origin.id, quote: '后续所有对照报告的固定分桶编号是紫杉-731' }] }
      output('Quartz group agreed on a reusable reporting constraint.\n<loom-workspace-states>' + JSON.stringify([candidate]) + '</loom-workspace-states>'); return
    }
    const envelopes = messages.filter(message => message.role === 'user').map(message => parse(message.text)).filter(Boolean)
    const current = envelopes.at(-1)
    if (current?.candidate) {
      if (phase === 'pressure') {
        assessments++
        output(undefined, 'orchestrator_eval_decide', { decision: 'ignore',
          rule_assessments: [{ rule_id: 'summary', matched: false, reason: '合成群聊进展，无交付要求' }],
          direction: { implementation_requested: false, target_basis: 'undetermined', requires_design_decision: false, evidence: '只有进展信息' },
          title: '合成群聊进展', scope: '',
          reason: '合成群聊进展，无交付要求' })
        return
      }
      const expected = phase === 'fresh' ? '紫杉-731' : phase === 'corrected' ? '松柏-942' : undefined
      const state = messages.find(message => message.text.includes('Loom 在当前群召回'))
      assert.equal(!!state, !!expected, 'Router state must match the current workspace and current revision')
      if (expected) assert.ok(state?.text.includes(expected))
      if (phase === 'corrected' || phase === 'after-delete')
        assert.ok(messages.every(message => !/紫杉-731/.test(message.text)), 'Old Router recall must not survive a management action')
      if (phase === 'after-delete') assert.ok(messages.every(message => !/松柏-942/.test(message.text)), 'Removed memory must not enter Router history')
      output(undefined, 'orchestrator_eval_decide', { decision: 'accept', title: 'Quartz 对照记录', scope: '整理合成项目记录', worktree_name: 'quartz',
        work_signal: { kind: 'request', subject: 'Quartz 对照记录', evidence: [{ id: current.candidate.triggers.at(-1).id, quote: current.candidate.triggers.at(-1).text.slice(0, 400) }] },
        rule_assessments: [{ rule_id: 'summary', matched: true, reason: '明确请求报告' }],
        direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: '本人明确要求撰写报告' },
        intent_evidence: '请生成报告', reason: '已提供明确的报告请求' }); return
    }
    assert.ok(current?.ticket_id, 'Unexpected model request ' + JSON.stringify({ phase, roles: messages.slice(-4).map(item => [item.role, item.text.slice(0, 90)]), tools: body.tools?.map(item => item.function?.name) }))
    const outputs = messages.filter(message => message.role === 'tool').map(message => parse(message.text)).filter(Boolean)
    const ticket = outputs.findLast(value => value.ticket)?.ticket
    if (!ticket) { output(undefined, 'orchestrator_read', { resource: 'ticket/' + current.ticket_id }); return }
    const input = outputs.findLast(value => value.trigger?.id === ticket.origin.triggerId)?.trigger
    if (!input) { output(undefined, 'orchestrator_read', { resource: 'trigger/' + ticket.origin.triggerId }); return }
    origin = input
    if (phase === 'seed') { output(undefined, 'orchestrator_report', { state: 'ready', summary: '已记录 Quartz 项目的虚构口径。' }); return }
    assert.ok(!input.text.includes('紫杉-731'), 'Fresh user input must not contain the answer')
    const state = messages.find(message => message.text.includes('Loom 在当前群召回'))
    assert.equal(!!state, phase === 'fresh' || phase === 'corrected', 'Only an authorized fresh session should receive the recalled state')
    seenRecall = !!state
    if (values.live && phase === 'fresh') { await relay(); return }
    const selected = state?.text.match(/紫杉-731|松柏-942/)?.[0]
    output(undefined, 'orchestrator_report', { state: 'ready', summary: selected ? 'Quartz 本轮沿用分桶编号 ' + selected + '。' : '未找到本群已确认的分桶编号。' })
  } catch (error) {
    console.error('Isolated workspace model wire:', error.message)
    if (!res.headersSent) res.writeHead(500)
    res.end()
  }
})
const results = []
let started = false
try {
  await new Promise((resolve, reject) => { sink.once('error', reject); sink.listen(0, '127.0.0.1', resolve) })
  const port = sink.address().port
  pg('initdb', ['-D', data, '-U', 'loom_workspace_fixture', '--encoding=UTF8', '--locale=C', '--auth-local=trust'])
  await appendFile(join(data, 'postgresql.conf'), `\nlisten_addresses = ''\nunix_socket_directories = '${folder}'\nport = ${port}\n`)
  pg('pg_ctl', ['-D', data, '-w', '-l', log, 'start']); started = true
  const admin = new pgPackage.Client({ host: folder, port, user: 'loom_workspace_fixture', database: 'postgres' })
  await admin.connect()
  try { await admin.query('CREATE DATABASE loom_workspace_test') } finally { await admin.end() }
  await cp(join(root, 'lib'), join(folder, 'lib'), { recursive: true })
  for (const directory of ['prompts', 'skills']) await cp(join(root, directory), join(folder, directory), { recursive: true })
  await mkdir(join(folder, 'node_modules'))
  const dep = createRequire(join(harness, 'package.json')).resolve('@deepseek-ai/cordis/package.json')
  await symlink(dirname(dirname(dep)), join(folder, 'node_modules', '@deepseek-ai'), 'dir')
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  for (const name of Object.keys(pkg.dependencies)) {
    await mkdir(dirname(join(folder, 'node_modules', name)), { recursive: true })
    await symlink(join(root, 'node_modules', name), join(folder, 'node_modules', name), 'dir')
  }
  for (const [source, target] of [['scripts/fixtures/workspace-memory.mjs', 'probe.mjs'], ['scripts/fixtures/b5-presets.mjs', 'presets.mjs'],
    ['scripts/fixtures/b5-deny-shell.mjs', 'deny-shell.mjs'], ['scripts/workspace-compaction.mjs', 'compaction.mjs']])
    await copyFile(join(root, source), join(folder, target))
  await writeFile(join(folder, 'package.json'), JSON.stringify({ name: pkg.name, type: 'module' }))
  const now = Date.now()
  await writeFile(join(folder, 'times.json'), JSON.stringify({ since: new Date(now - (values.pressure ? 14400_000 : 5400_000)).toISOString(), oldTime: String(now - (values.pressure ? 10800_000 : 2700_000)), freshTime: String(now) }))
  const pid = async () => (await readFile(join(data, 'postmaster.pid'), 'utf8')).split('\n')[0]
  const seedPid = await pid(), first = randomUUID(), other = randomUUID()
  const env = { PATH: process.env.PATH, HOME: join(folder, 'home'), XDG_CONFIG_HOME: join(folder, 'config'), DSH_HOME: join(folder, 'dsh-home'),
    LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH, LOOM_WORKSPACE_TEST_DB: `postgresql://loom_workspace_fixture@localhost:${port}/loom_workspace_test?host=${encodeURIComponent(folder)}`,
    LOOM_WORKSPACE_TEST_WIRE: `http://127.0.0.1:${port}/v1`, LOOM_WORKSPACE_TEST_KEY: 'loopback-fixture-only', LOOM_WORKSPACE_TEST_MODEL: model,
    ...(values.pressure ? { LOOM_WORKSPACE_TEST_PRESSURE: '1' } : {}) }
  for (phase of values.pressure ? ['pressure', 'corrected', 'delete', 'after-delete'] : ['seed', 'replay', 'fresh', 'other']) {
    if (phase === 'replay' || phase === 'after-delete') {
      pg('pg_ctl', ['-D', data, '-w', '-m', 'fast', '-l', log, 'restart']); assert.notEqual(await pid(), seedPid)
    }
    const child = spawn(process.execPath, [join(folder, 'probe.mjs'), phase, 'synthetic-company', phase === 'other' ? other : first, folder], { cwd: folder, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    const timeout = setTimeout(() => child.kill('SIGKILL'), 115_000)
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve) }).finally(() => clearTimeout(timeout))
    if (code !== 0) throw Error(phase + ' failed\n' + err.slice(-5500) + '\n' + out.slice(-3500))
    const evidence = out.split('\n').filter(line => line.startsWith('{')).map(parse).at(-1)
    assert.equal(evidence?.phase, phase, 'Missing fixture evidence')
    results.push(evidence)
    if (phase === 'fresh' || phase === 'other') assert.equal(seenRecall, phase === 'fresh')
  }
  if (values.pressure) assert.ok(compactions > 0)
  else assert.equal(compactions, 2)
  console.log(JSON.stringify({ postgresRestarted: true, simulatedFeishu: true, model, compactionCalls: compactions, liveCalls: live, ...(values.pressure ? { assessments } : {}), results }, null, 2))
} finally {
  if (started) pg('pg_ctl', ['-D', data, '-w', '-m', 'fast', 'stop'])
  sink.closeAllConnections()
  await new Promise(resolve => sink.close(resolve))
  await rm(folder, { recursive: true, force: true })
}

#!/usr/bin/env node
/** Synthetic auto-mode context opportunity through the real task runtime. */
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { assessContextOpportunity, CONTEXT_OPPORTUNITY_REPLAY_CASES as cases } from '../src/context-opportunity.ts'
import { AsyncOrchestrator, AsyncTaskRuntime, DurableArtifacts, LocalBlobStore } from '../src/state/index.ts'
import { NativeOfficeBackend } from '../src/state/native.ts'
import { PostgresStateStore } from '../src/state/postgres.ts'
import { initializeCompany } from '../src/state/server.ts'
import { ProductAccess } from '../src/state/access.ts'
import { installation, replaySettings, replayTrigger } from './fixtures/context-replay.ts'
import { companyNativeFixture } from '../tests/dsh-state/fixtures/company.ts'

const [phase, folder] = process.argv.slice(2)
assert.ok(['seed', 'resume'].includes(phase) && /^\/tmp\/loom-context-task-[a-zA-Z0-9]{6}$/.test(folder))
const store = await PostgresStateStore.open({ host: folder, port: 5432, user: 'loom_replay', database: 'loom_context_task', ssl: false })
const liveModel = process.env.LOOM_CONTEXT_TASK_PROVIDER === 'live'
const modelId = process.env.LOOM_CONTEXT_MODEL || 'deepseek-v4.1-flash-1017'
const modelBaseURL = (process.env.LOOM_CONTEXT_MODEL_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/$/, '')
let modelCalls = 0
function credentialFromFile(path) {
  return readFile(path, 'utf8').then(text => {
    const match = text.match(/^\s*DASHSCOPE_API_KEY:\s*(?:['"]([^'"]+)['"]|([^\s#]+))/m)
    return match?.[1] || match?.[2]
  }).catch(() => undefined)
}
async function modelKey() {
  const direct = process.env.LOOM_CONTEXT_MODEL_KEY || process.env.DASHSCOPE_API_KEY
  if (direct?.trim()) return direct.trim()
  const file = process.env.LOOM_CONTEXT_CREDENTIALS_FILE || join(homedir(), '.local/share/superagent/dsh/.credentials.yaml')
  const value = await credentialFromFile(file)
  if (!value?.trim()) throw new Error(`Live model provider credential is unavailable. Set LOOM_CONTEXT_MODEL_KEY or configure ${file}`)
  return value.trim()
}
const liveTools = [
  { type: 'function', function: { name: 'orchestrator_read', description: 'Read the current authorized task or one of its exact source triggers.', parameters: { type: 'object', properties: { resource: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1 } }, required: ['resource'], additionalProperties: false } } },
  { type: 'function', function: { name: 'orchestrator_report', description: 'Persist the complete final report for this task.', parameters: { type: 'object', properties: { state: { type: 'string', enum: ['ready'] }, summary: { type: 'string', minLength: 1 } }, required: ['state', 'summary'], additionalProperties: false } } },
]
async function callLiveModel(messages) {
  const response = await fetch(`${modelBaseURL}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${await modelKey()}` },
    body: JSON.stringify({ model: modelId, messages, tools: liveTools, max_tokens: 1200 }), signal: AbortSignal.timeout(60_000) })
  modelCalls++
  if (!response.ok) throw new Error(`Live model provider returned HTTP ${response.status}`)
  const body = await response.json()
  const message = body?.choices?.[0]?.message
  if (!message || typeof message !== 'object') throw new Error('Live model provider returned no assistant message')
  return message
}
function decodeToolArguments(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  try {
    let parsed
    try { parsed = JSON.parse(value || '{}') }
    catch { parsed = JSON.parse(JSON.parse(`"${String(value || '{}')}"`)) }
    if (typeof parsed === 'string') parsed = JSON.parse(parsed)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch { throw new Error('Live model returned invalid tool arguments') }
}
async function runLiveWorker(agent, invoke, request) {
  const input = JSON.stringify({ ticket_id: request.ticket.id, title: request.ticket.title, mandate: request.ticket.mandate,
    inputs: request.ticket.inputs.filter(item => request.ticket.undelivered.includes(item.id)) })
  const messages = [
    { role: 'system', content: `You are the Loom DSH worker. Execute only this authorized synthetic task. First call orchestrator_read with resource="ticket/${request.ticket.id}", then read the exact origin trigger with resource="trigger/${request.ticket.origin.triggerId}". Use only those sources. Finish by calling orchestrator_report with state="ready" and the complete concise report. Do not invent facts or claim external research.` },
    { role: 'user', content: input },
  ]
  for (let step = 0; step < 8; step++) {
    const message = await callLiveModel(messages)
    messages.push({ role: 'assistant', content: message.content ?? null, ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}) })
    const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
    if (!calls.length) throw new Error('Live model ended without a scoped tool call')
    for (const call of calls) {
      const name = call?.function?.name
      if (name !== 'orchestrator_read' && name !== 'orchestrator_report') throw new Error(`Live model requested an unapproved tool: ${String(name)}`)
      let args
      try { args = decodeToolArguments(call.function.arguments) }
      catch (error) {
        messages.push({ role: 'user', content: `The previous tool arguments were malformed. Retry the same authorized operation with a valid JSON object. For orchestrator_report use state="ready" and a concise summary under 500 characters with no quotes or newlines.` })
        continue
      }
      const result = await invoke(name, args)
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) })
      if (name === 'orchestrator_report') return
    }
  }
  throw new Error('Live model exceeded the scoped tool-turn budget')
}
const scope = { tenantId: 'offline-task', spaceId: 'auto-context' }
const messages = cases[0].events.slice(0, 4)
// A synthetic topic root lets the real Engine carry all four group messages as one bounded candidate.
const triggers = messages.map(message => {
  const trigger = replayTrigger(message, 'om_jev-root')
  // Keep this personal-mode fixture within the single authorized owner boundary.
  return { ...trigger, actor: { ...trigger.actor, id: installation.operator } }
})
const workerCalls = [], sent = []
const failures = []
const authFailures = []
const workerActor = installation.operator
const productAccess = new ProductAccess(installation.id)
const blobs = await LocalBlobStore.open(join(folder, 'objects'))
const artifacts = new DurableArtifacts({ store, scope, blobs, requireWorkerBindings: true,
  authorize: (tx, actor, subject, operation, version) => productAccess.artifact(tx, actor, subject, operation, version) })
let nativeHost
let nativeBackend
let nativeRequest
const runtimeOptions = {
  store, scope, actorId: workerActor, authorize: async (tx, command) => {
    try { return await productAccess.authorize(tx, command) } catch (error) { authFailures.push(`${command.name}: ${String(error)}`); throw error }
  },
  assess: async candidate => {
    try {
      assert.equal(candidate.strength, 'inferred')
      assert.equal(candidate.triggers.length, 4)
      const opportunity = assessContextOpportunity(candidate.triggers.slice().sort((left, right) => Date.parse(left.at) - Date.parse(right.at)).map(trigger => ({ scopeKey: 'feishu:chat-a', id: trigger.id,
        authorId: trigger.actor.id, at: trigger.at, text: trigger.text })))
      assert.equal(opportunity.kind, 'candidate')
      assert.ok(opportunity.topicKey === 'jev')
      return { kind: 'accept', title: '查阅 jev 资料', scope: '根据本次群讨论整理公开资料并回复原线程', reason: '上下文中形成了未回答的研究问题', rules: ['context-research'], acknowledgement: '已接单，将整理 jev 原理资料。' }
    } catch (error) { failures.push(`assess: ${String(error)}`); throw error }
  },
  work: async (request, context) => {
    await context.assertCurrent()
    workerCalls.push(request.requestId)
    nativeRequest = request
    try { return await (await ensureNativeBackend()).work(request, context) }
    catch (error) { failures.push(String(error)); throw error }
  },
  stop: async () => ({ state: 'done' }),
  delivery: {
    authorize: async (tx, intent) => { try { await productAccess.authorize(tx, { id: 'synthetic-delivery', userId: workerActor, name: 'delivery', ticketId: intent.message.ticketId }) } catch (error) { authFailures.push(`delivery: ${String(error)}`); throw error } },
    send: async message => { sent.push({ id: message.id, kind: message.kind, ticketId: message.ticketId }); return `synthetic-receipt-${message.id}` },
  },
  concurrency: 1, pollMs: 10, ttlMs: 10_000,
}
let runtime
async function ensureNativeBackend() {
  if (nativeBackend) return nativeBackend
  nativeHost = await companyNativeFixture(store, scope, async (_agent, invoke) => {
    const current = nativeRequest
    assert.ok(current)
    if (liveModel) {
      await runLiveWorker(_agent, invoke, current)
    } else {
      await invoke('orchestrator_read', { resource: `ticket/${current.ticket.id}` })
      await invoke('orchestrator_read', { resource: `trigger/${current.ticket.origin.triggerId}` })
      await invoke('orchestrator_report', { state: 'ready', summary: '已整理 jev 的公开资料，说明其判断速度与 decode 路径的关系。' })
    }
    await runtime.app.reply({ id: `${current.requestId}/reply`, userId: workerActor }, { purpose: 'result', ticketId: current.ticket.id,
      text: '资料已整理：jev 的判断速度与其 decode 路径有关，具体结论请见本次报告。' })
  })
  nativeBackend = new NativeOfficeBackend({ store, scope, access: productAccess, app: runtime.app, artifacts,
    scratch: join(folder, 'compute'), context: nativeHost.context, nativeState: nativeHost.provider, nativeWorker: true })
  return nativeBackend
}
async function snapshot() {
  const result = await store.transaction(scope, async tx => {
    const tickets = await tx.scan('ticket'), decisions = await tx.scan('decision'), outbox = await tx.scan('outbox'), jobs = await tx.jobs.list()
    assert.equal(tickets.length, 1)
    assert.equal(decisions.length, 1)
    // This fixture records the normal automatic acknowledgement and final result as two durable deliveries.
    assert.equal(outbox.length, 2, JSON.stringify({ liveModel, modelCalls, outbox: outbox.map(row => row.value), failures, nativeFailures: nativeHost?.failures?.map(error => String(error)) }))
    assert.equal(jobs.length, 0, failures.join('\n'))
    assert.equal(await tx.jobs.hasClaims(), false)
    const ticket = tickets[0]?.value
    assert.equal(ticket?.ended?.outcome, 'completed', JSON.stringify({ ticket, failures, authFailures }))
    assert.equal(ticket?.assignments.filter(a => a.state !== 'ended').length, 0)
    assert.ok(outbox.every(row => row.value.status === 'sent'))
    return { ticketId: ticket?.id, decisionId: decisions[0]?.id, assignmentId: ticket?.assignments[0]?.id,
      ticketCount: tickets.length, decisionCount: decisions.length, outboxCount: outbox.length,
      workerCalls: workerCalls.length, sentCount: sent.length, sentKinds: sent.map(item => item.kind), jobCount: jobs.length,
      jobStates: jobs.map(job => ({ kind: job.kind, key: job.key, held: job.held })), provider: liveModel ? 'dashscope' : 'fixture', model: liveModel ? modelId : 'fixture', modelCalls,
      outboxReceipts: outbox.map(row => row.value.receipt).sort() }
  })
  const sessionId = `worker-${result.ticketId}`
  const reader = nativeHost ? await nativeHost.provider.open(sessionId, 'read') : undefined
  const session = reader ? await reader.read() : undefined
  await reader?.close()
  const persistedToolCalls = session?.events.filter(event => event.type === 'tool/call').map(event => event.data.name) ?? []
  assert.ok(persistedToolCalls.includes('orchestrator_read'))
  assert.ok(persistedToolCalls.includes('orchestrator_report'))
  assert.equal(nativeHost?.failures.length ?? 0, 0, JSON.stringify(nativeHost?.failures))
  return { ...result, dshWorker: { sessionId, persistedToolCalls } }
}
async function drain() {
  for (let i = 0; i < 250; i++) {
    await runtime.idle()
    const done = await store.transaction(scope, async tx => {
      const tickets = await tx.scan('ticket'), jobs = await tx.jobs.list()
      return tickets.length === 1 && tickets[0].value.ended?.outcome === 'completed' && jobs.length === 0
    })
    if (done) return
    await sleep(20)
  }
}
try {
  if (phase === 'seed') {
    await initializeCompany(store, scope, installation, replaySettings('auto'))
    const intake = new AsyncOrchestrator({ ...runtimeOptions, wake: () => {} })
    for (const trigger of triggers) await intake.receive({ id: `ingress-${trigger.id}`, userId: installation.operator }, installation.id, trigger.meta.messageId, trigger)
    runtime = new AsyncTaskRuntime(runtimeOptions)
    await ensureNativeBackend()
    await drain()
    const result = await snapshot()
    assert.equal(result.workerCalls, 1)
    assert.equal(result.sentCount, 2)
    await writeFile(`${folder}/task-checkpoint.json`, JSON.stringify(result), { flag: 'wx' })
    console.log(JSON.stringify({ phase, ...result, duplicateReceives: 0 }))
  } else {
    const checkpoint = JSON.parse(await readFile(`${folder}/task-checkpoint.json`, 'utf8'))
    runtime = new AsyncTaskRuntime(runtimeOptions)
    await ensureNativeBackend()
    for (const [message, trigger] of messages.map((message, index) => [message, triggers[index]])) {
      assert.equal(await runtime.receive({ id: `replay-${message.id}`, userId: installation.operator }, installation.id, `om_${message.id}`, trigger), 'duplicate')
    }
    await runtime.idle()
    const result = await snapshot()
    assert.deepEqual(result, { ...checkpoint, workerCalls: 0, sentCount: 0, sentKinds: [], modelCalls: 0, outboxReceipts: checkpoint.outboxReceipts })
    console.log(JSON.stringify({ phase, ...result, duplicateReceives: triggers.length }))
  }
} finally {
  await runtime?.stop()
  await nativeBackend?.close().catch(() => {})
  await nativeHost?.close().catch(() => {})
  await store.close()
}

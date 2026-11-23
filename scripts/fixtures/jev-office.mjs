/** Experiment-only admission and checks, loaded by the real rc.3 host. Uses the canonical JEV fixture. */
import assert from 'node:assert/strict'
import { CONTEXT_OPPORTUNITY_REPLAY_CASES } from '../../src/context-opportunity.ts'
import { recordContextOpportunity, replayResearchRule } from '../../src/state/context-opportunity.ts'
import { feishuTrigger } from '../../src/sources/feishu-trigger.ts'

const messages = CONTEXT_OPPORTUNITY_REPLAY_CASES.find(group => group.name === 'jev-open-question-and-message-replay').events.slice(0, 4)
export const questionMessageId = 'om_' + messages.at(-1).id
export const since = new Date(Date.parse(messages[0].at) - 1000).toISOString()
export const rule = { ...replayResearchRule, instruction: '在此群的 auto 模式中，当同一话题出现有上下文、具体可查证、仍未回答的技术问题时，主人已委托助手主动产出一份问题简报。仅据原始讨论整理观点、待核实问题及应查证的资料，引用原始消息编号。可通过 group-context 获取本讨论的原文，消息编号可用于正文引用。简报限 400 字；待查证问题和资料方向即为交付内容。普通闲聊或已解答问题跳过。' }

function sourceBatch(spaceId) {
  return messages.map(message => {
    const trigger = feishuTrigger({ message_id: 'om_' + message.id, sender_id: { alice: 'ou_b5', bob: 'ou_bob' }[message.authorId],
      root_id: 'om_' + messages[0].id, chat_id: 'oc_b5', chat_type: 'group', sender_type: 'user', content: message.text, create_time: message.at }, 'ou_bot', 'cli_b5')
    trigger.meta.loomSpace = spaceId
    return trigger
  })
}

export async function replay(server, intake, phase) {
  const { store, scope, access } = server
  const triggers = sourceBatch(scope.spaceId), actions = [], admissions = []
  const transaction = work => store.transaction(scope, work)
  for (const trigger of triggers) {
    const result = await transaction(async tx => {
      await access.source(tx, trigger.actor.id, trigger)
      return recordContextOpportunity(tx, access, trigger, rule.instruction)
    })
    actions.push(result.action)
  }
  assert.deepEqual(actions, phase === 'seed' ? ['ignored', 'ignored', 'ignored', 'created'] : Array(4).fill('duplicate'))
  const [candidate] = await transaction(async tx => {
    const rows = await tx.scan('source-state', { relation: 'replay.opportunities' })
    assert.equal(rows.length, 1)
    assert.equal((await tx.scan('audit', { relation: 'replay.decisions' })).length, 4)
    return rows.map(row => row.value)
  })
  assert.equal(candidate.disposition, 'eligible')
  assert.equal(candidate.ruleId, rule.id)
  assert.deepEqual(candidate.sourceMessageIds, triggers.map(t => t.id))
  // Release precisely the sources of the committed candidate through the normal idempotent intake.
  const sources = new Map(triggers.map(trigger => [trigger.id, trigger]))
  for (const id of candidate.sourceMessageIds) {
    const trigger = sources.get(id)
    admissions.push(await intake.receive({ id: phase + '/' + id, userId: trigger.actor.id }, server.installationId, trigger.meta.messageId, trigger))
  }
  assert.deepEqual(admissions, Array(4).fill(phase === 'seed' ? 'stored' : 'duplicate'))
  return { actions, admissions, candidateId: candidate.id }
}

export function verifyReport(body) {
  assert.match(body, /jev/i)
  assert.match(body, /decode|解码/i)
  assert.match(body, /核实|核验|查证|验证|确认|unverified|verify/i)
}

export async function checkpoint(server, native, ticketId) {
  const { scope, store } = server
  const sources = sourceBatch(scope.spaceId)
  const expectedIds = sources.map(trigger => trigger.id).sort()
  const state = await store.transaction(scope, async tx => {
    const tickets = await tx.scan('ticket'), decisions = await tx.scan('decision')
    assert.equal(tickets.length, 1)
    assert.equal(decisions.length, 1)
    const ticket = tickets[0].value, decision = decisions[0].value
    assert.equal(ticket.id, ticketId)
    assert.equal(decision.ticketId, ticketId)
    assert.equal(decision.kind, 'accept')
    assert.equal(decision.strength, 'inferred')
    assert.deepEqual(decision.triggerIds.slice().sort(), expectedIds)
    assert.deepEqual(ticket.mandate.basis.rules, [rule.id])
    assert.equal(ticket.ended?.outcome, 'completed')
    assert.equal(ticket.origin.triggerId, sources.at(-1).id)
    const receipts = await tx.scan('kv', { relation: 'results.receipt' })
    assert.equal(receipts.length, 1)
    const receipt = receipts[0].value
    assert.equal(receipt.ticketId, ticketId)
    assert.equal(receipt.status, 'sent')
    assert.deepEqual(receipt.target, { messageId: sources.at(-1).meta.messageId, threaded: true })
    const versions = await tx.scan('artifact-version')
    const agentReports = versions.filter(row => row.value.author === 'agent')
    assert.equal(agentReports.length, 1)
    assert.equal((await tx.scan('source-event')).length, 4)
    assert.equal((await tx.scan('trigger')).length, 4)
    // A takeover can fence the interrupted launch. A held job may only belong to that obsolete assignment.
    const pending = await tx.jobs.list()
    const obsolete = ticket.assignments.slice(0, -1).filter(a => a.state === 'ended').map(a => a.id)
    for (const job of pending) {
      assert.ok(job.held && job.kind === 'domain.launch' && job.value.ticketId === ticketId && obsolete.includes(job.key),
        'Unresolved job on the completed task: ' + JSON.stringify(job))
    }
    assert.equal(await tx.jobs.hasClaims(), false)
    const outbox = await tx.scan('outbox')
    assert.ok(outbox.every(row => row.value.status === 'sent'))
    const agentReport = agentReports[0].value
    assert.deepEqual(agentReport.sources.map(source => source.triggerId).sort(), expectedIds)
    assert.equal(agentReport.body.sha256, receipt.hash)
    return { ticketId, heldObsoleteLaunches: pending.map(job => job.key), decisionId: decision.id, assignmentIds: ticket.assignments.map(a => a.id),
      reportHash: receipt.hash, versionIds: versions.map(row => row.id), fileReceipt: receipt.messageId,
      outbox: outbox.map(row => [row.id, row.value.receipt]) }
  })
  const sessions = await native.list()
  assert.equal(sessions.length, 2)
  const eventCounts = {}
  for (const session of sessions) {
    const id = session.header.id
    const reader = await native.open(id, 'read')
    try {
      const { events } = await reader.read()
      const name = id === 'worker-' + ticketId ? 'orchestrator_report' : 'orchestrator_eval_decide'
      const calls = events.filter(e => e.type === 'tool/call' && e.data.name === name)
      assert.ok(calls.some(call => events.some(e => e.type === 'tool/result' && e.data.message.toolCallId === call.data.callId && !e.data.message.isError)))
      eventCounts[id] = events.length
    } finally { await reader.close() }
  }
  return { ...state, eventCounts }
}

export async function assertDeliverable(server, ticketId) {
  await server.store.transaction(server.scope, async tx => {
    const ticket = (await tx.get('ticket', ticketId)).value
    const report = ticket.assignments.at(-1)?.report
    if (report && ['failed', 'waiting', 'blocked', 'dropped'].includes(report.state)) {
      const rows = await tx.scan('native-event', { limit: 500 })
      const events = rows.filter(row => row.value.sessionId === 'worker-' + ticketId).map(row => JSON.parse(row.value.eventJSON))
      const trace = events.flatMap(({ type, data }) => {
        if (type === 'tool/call') return [data.name]
        if (type === 'tool/result' && data.message.isError) return [data.message.content?.[0]?.text?.slice(0, 300)]
        if (type === 'turn/end') return [data.reason.kind]
        return []
      })
      throw new Error('JEV worker reported ' + JSON.stringify({ report, trace }))
    }
    const held = (await tx.jobs.list()).find(job => job.held && !(job.kind === 'domain.launch'
      && ticket.assignments.slice(0, -1).some(a => a.id === job.key && a.state === 'ended')))
    if (held) throw new Error('JEV job held: ' + JSON.stringify(held))
  })
}

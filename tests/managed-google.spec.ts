import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { antigravityKeyringRules } from '../src/sync/antigravity-keyring.ts'
import { googleAgentResult, loadManagedGoogle } from '../src/sync/managed-google.ts'

const stream = (...events: unknown[]) => Readable.from([Buffer.from(events.map(value => JSON.stringify(value) + '\n').join(''))])

describe('personal Google CLI result boundary', () => {
  const init = { event: 'init', init: { cwd: '/work', permission_mode: 'strict' } }
  const final = { event: 'result', result: { status: 'SUCCESS', num_turns: 1, response: '项目已通过验收。' } }

  it('reads only a finished Antigravity text turn', async () => {
    await expect(googleAgentResult('antigravity', stream(init,
      { event: 'step_update', step_update: { step_type: 'error_message' } },
      { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '草稿' } }, final,
      { event: 'step_update', step_update: { step_type: 'checkpoint' } },
    ))).resolves.toBe('项目已通过验收。')
    await expect(googleAgentResult('antigravity', stream(init,
      { event: 'step_update', step_update: { step_type: 'tool', tool_name: 'read_file' } }, final,
    ))).rejects.toThrow()
    await expect(googleAgentResult('antigravity', stream({ ...init, init: { ...init.init, permission_mode: 'always-proceed' } }, final))).rejects.toThrow()
    await expect(googleAgentResult('antigravity', stream(init, final, final))).rejects.toThrow()
  })

  it('reads only Gemini assistant deltas followed by successful completion', async () => {
    const events = [{ type: 'init' }, { type: 'message', role: 'user', content: '源材料' },
      { type: 'message', role: 'assistant', content: '登录', delta: true },
      { type: 'message', role: 'assistant', content: '已通过。', delta: true }]
    const success = { type: 'result', status: 'success' }
    await expect(googleAgentResult('gemini', stream(...events, success))).resolves.toBe('登录已通过。')
    await expect(googleAgentResult('gemini', stream(...events, { type: 'tool_use' }, success))).rejects.toThrow()
    await expect(googleAgentResult('gemini', stream(...events))).rejects.toThrow()
    await expect(googleAgentResult('gemini', stream(...events, { type: 'result', status: 'error' }))).rejects.toThrow()
  })

  it('grants access to the matched keyring item only', () => {
    const path = '/org/freedesktop/secrets/collection/login/12'
    const rules = antigravityKeyringRules(path)
    expect(rules.filter(rule => /GetSecret/.test(rule))).toEqual([
      '--call=org.freedesktop.secrets=org.freedesktop.Secret.Item.GetSecret@' + path,
    ])
    expect(rules.some(rule => /SetSecret|Prompt|Delete|CreateItem/.test(rule))).toBe(false)
    expect(() => antigravityKeyringRules(path + '/*')).toThrow()
  })
})

it.runIf(process.env.LOOM_TEST_MANAGED_ANTIGRAVITY === '1')('runs a real Antigravity CLI turn with only the scoped local login', async () => {
  const runner = await loadManagedGoogle('antigravity')
  const result = await runner.run('Reply with the single word ready.', AbortSignal.timeout(45_000))
  expect(result.trim()).toMatch(/^ready[.!]?$/i)
}, 55_000)

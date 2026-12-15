import { once } from 'node:events'
import { mkdtemp, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { loadManagedCodex, selectLocalCodexModel } from '../src/sync/managed-codex.ts'

const model = 'loom-synthetic'
const prompt = 'Write the synthetic Loom draft.'
const draft = '# Synthetic Loom draft\n\n受管轮次\n'
const dedicatedKey = 'synthetic-dedicated-secret'

async function managedAppServer() {
  const parents = new Map<number, number>()
  for (const task of await readdir('/proc', { withFileTypes: true })) {
    if (!task.isDirectory() || !/^\d+$/.test(task.name)) continue
    const status = await readFile(`/proc/${task.name}/status`, 'utf8').catch(() => '')
    const parent = status.match(/^PPid:\s+(\d+)/m)
    if (parent) parents.set(Number(task.name), Number(parent[1]))
  }
  const descendants = (pid: number): number[] => {
    const family = [...parents].filter(([, parent]) => parent === pid).map(([child]) => child)
    return family.flatMap(child => [child, ...descendants(child)])
  }
  const children = descendants(process.pid)
  for (const pid of children) {
    const command = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')
    if (command.startsWith('/usr/bin/codex\0app-server\0')) {
      const parent = parents.get(pid)!
      return { pid, parent, supervisor: parents.get(parent)! }
    }
  }
  throw new Error('The real Codex App Server was not in the worker process tree')
}

it('prefers an available CLI model and falls back to the account default for an unsupported model', () => {
  const catalog = { data: [
    { model: 'account-default', isDefault: true, defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] },
    { model: 'configured-model', isDefault: false, defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }, { reasoningEffort: 'ultra' }] },
  ] }
  expect(selectLocalCodexModel({ model: 'configured-model', model_reasoning_effort: 'high' }, catalog))
    .toEqual({ model: 'configured-model', effort: 'high' })
  expect(selectLocalCodexModel({ model: 'configured-model', model_reasoning_effort: 'max' }, catalog))
    .toEqual({ model: 'configured-model', effort: 'medium' })
  expect(selectLocalCodexModel({ model: 'configured-model', model_reasoning_effort: 'ultra' }, catalog))
    .toEqual({ model: 'configured-model', effort: 'medium' })
  expect(selectLocalCodexModel({ model: 'unavailable-model', model_reasoning_effort: 'max' }, catalog))
    .toEqual({ model: 'account-default', effort: 'medium' })
})

it.skipIf(process.env.LOOM_TEST_MANAGED_CODEX !== '1')('runs one real sandboxed text turn and stops the namespace and relay on cancellation', async () => {
  const privateDir = await mkdtemp('/tmp/loom-codex-test-')
  const path = join(privateDir, 'profile.json')
  const secretPath = join(privateDir, 'personal-file')
  await writeFile(secretPath, 'synthetic-personal-file-secret', { mode: 0o600 })
  vi.stubEnv('OPENAI_API_KEY', 'synthetic-ambient-secret')
  vi.stubEnv('LOOM_TEST_PERSONAL_PATH', secretPath)
  const requestBodies: unknown[] = []
  const authHeaders: (string | undefined)[] = []
  const routes: (string | undefined)[] = []
  const fixtureErrors: unknown[] = []
  let holdReady: () => void
  let holdClosed: () => void
  const ready = new Promise<void>(resolve => { holdReady = resolve })
  const aborted = new Promise<void>(resolve => { holdClosed = resolve })
  const fixture = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      requestBodies.push(body)
      authHeaders.push(request.headers.authorization)
      routes.push(request.url)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const event = (type: string, fields: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`)
      const start = { id: 'resp_synthetic', object: 'response', status: 'in_progress', output: [] }
      const message = {
        id: 'msg_synthetic', type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: draft, annotations: [] }],
      }
      event('response.created', { response: start })
      if (body.input[0].content[0].text === 'hold') {
        response.once('close', holdClosed)
        holdReady()
        return
      }
      if (body.input[0].content[0].text === 'tool') {
        event('response.output_item.added', { output_index: 0, item: { id: 'call_synthetic', type: 'function_call', name: 'request_user_input' } })
        response.end()
        return
      }
      event('response.output_item.added', { output_index: 0, item: { ...message, status: 'in_progress', content: [] } })
      event('response.output_text.delta', { item_id: message.id, output_index: 0, content_index: 0, delta: draft })
      event('response.output_item.done', { output_index: 0, item: message })
      event('response.completed', {
        response: { ...start, status: 'completed', output: [message], usage: {
          input_tokens: 1, output_tokens: 1, total_tokens: 2,
          input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 },
        } },
      })
      response.end()
    })().catch(error => { fixtureErrors.push(error); response.destroy() })
  })
  const cancel = new AbortController()
  try {
    fixture.listen(0, '127.0.0.1')
    await once(fixture, 'listening')
    const responsesUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/test/responses`
    await writeFile(path, JSON.stringify({ model, responsesUrl, apiKey: dedicatedKey }), { mode: 0o600 })
    await expect(loadManagedCodex(path)).rejects.toThrow()
    const codex = await loadManagedCodex(path, { allowLoopbackHttp: true })
    expect(await codex.run(prompt, AbortSignal.timeout(10_000))).toBe(draft)
    await expect(codex.run('tool', AbortSignal.timeout(10_000))).rejects.toThrow('本机 Codex 受管轮次未完成')
    const execution = codex.run('hold', cancel.signal).catch(error => error)
    await Promise.race([ready, execution.then(error => { throw error })])
    const { pid, parent, supervisor } = await managedAppServer()
    expect(await readlink(`/proc/${pid}/ns/net`)).not.toBe(await readlink('/proc/self/ns/net'))
    expect(await readlink(`/proc/${pid}/ns/pid`)).not.toBe(await readlink('/proc/self/ns/pid'))
    const interfaces = await readFile(`/proc/${pid}/net/dev`, 'utf8')
    expect(interfaces.split('\n').slice(2).filter(Boolean).map(line => line.split(':')[0]?.trim())).toEqual(['lo'])
    const environ = await readFile(`/proc/${pid}/environ`, 'utf8')
    expect(environ.split('\0').filter(Boolean).sort()).toEqual(['CODEX_HOME=/state/codex', 'HOME=/state', 'PATH=/usr/bin', 'PWD=/work', 'TMPDIR=/tmp'])
    expect(await readdir(`/proc/${pid}/root/work`)).toEqual([])
    await expect(writeFile(`/proc/${pid}/root/work/escape`, 'synthetic probe')).rejects.toMatchObject({ code: 'EROFS' })
    await expect(readFile(`/proc/${pid}/root${secretPath}`)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(`/proc/${pid}/root/usr/bin/bash`)).rejects.toMatchObject({ code: 'ENOENT' })
    cancel.abort()
    expect(await execution).toMatchObject({ name: 'AbortError' })
    await aborted
    for (const exited of [pid, parent, supervisor]) {
      await expect(readFile(`/proc/${exited}/status`)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    expect(requestBodies).toEqual([prompt, 'tool', 'hold'].map(text => ({
      model, stream: true, store: false, tools: [], tool_choice: 'none', max_output_tokens: 4096,
      input: [{ role: 'user', content: [{ type: 'input_text', text }] }],
    })))
    expect(routes).toEqual(Array(3).fill('/test/responses'))
    expect(authHeaders).toEqual(Array(3).fill(`Bearer ${dedicatedKey}`))
    expect(fixtureErrors).toEqual([])
  } finally {
    cancel.abort()
    vi.unstubAllEnvs()
    fixture.closeAllConnections()
    await new Promise<void>(resolve => fixture.close(() => resolve()))
    await rm(privateDir, { recursive: true, force: true })
  }
}, 30_000)

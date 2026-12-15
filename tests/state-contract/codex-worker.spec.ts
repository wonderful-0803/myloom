import { execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { request as upstream } from 'node:http'
import type { IncomingHttpHeaders, Server } from 'node:http'
import { createServer, request } from 'node:https'
import type { AddressInfo } from 'node:net'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { describe, expect, it } from 'vitest'
import {
  codexWorkerDevicePath, codexWorkerOffer, codexWorkerPath, codexWorkerSetupPath,
  type CodexWorkerRequest, type CodexWorkerSettings,
} from '../../src/app/codex-worker-types.ts'
import type { LoomArtifact, LoomSnapshot } from '../../src/app/loom-types.ts'
import { feishuTriggerId } from '../../src/sources/feishu-trigger.ts'
import { CompanyServer, type FeishuWire } from '../../src/state/index.ts'
import { validateDocx } from '../../src/state/docx.ts'
import { NativeOfficeBackend } from '../../src/state/native.ts'
import { codexWorkerConnector, runCodexWorkerOnce } from '../../src/sync/codex-worker.ts'
import { DesktopAgentSetupError } from '../../src/sync/desktop-agent-errors.ts'
import { localProcessIdentity } from '../../src/sync/local-agent-sandbox.ts'
import { loadManagedCodex } from '../../src/sync/managed-codex.ts'
import { googleAgentResult } from '../../src/sync/managed-google.ts'
import { companyNativeFixture } from '../dsh-state/fixtures/company.ts'
import { productFixture, testURL } from './fixtures/product.ts'

const base = '/orchestrator/api/loom'
const settingsPath = base + codexWorkerPath
const answer = '建议先用断网环境核对导出文件，再安排下一轮验收。'
const document = '# 夏至项目纪要\n\n先核对离线导出。'
const crashMarker = '受管进程重启复验'
const useManaged = process.env.LOOM_TEST_MANAGED_CODEX === '1'
const openssl = (() => {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true } catch { return false }
})()
const close = (server: Server) => new Promise<void>(resolve => {
  server.close(() => resolve())
  server.closeAllConnections()
})

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}

async function syntheticCodex(folder: string, prompts: string[], tls: { key: Buffer; cert: string }) {
  const output = JSON.stringify({ kind: 'ready', markdown: document, format: 'docx' })
  if (!useManaged) return { profile: undefined, run: async (prompt: string) => { prompts.push(prompt); return output }, close: async () => {} }
  const provider = createServer(tls, async (req, response) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      expect(req.url).toBe('/synthetic/responses')
      expect(req.headers.authorization).toBe('Bearer synthetic-local-model')
      expect(body).toMatchObject({ model: 'loom-synthetic', tools: [], tool_choice: 'none', store: false })
      prompts.push(body.input[0].content[0].text)
      const message = { id: 'msg_synthetic', type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: output, annotations: [] }] }
      const start = { id: 'resp_synthetic', object: 'response', status: 'in_progress', output: [] }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const event = (type: string, fields: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`)
      event('response.created', { response: start })
      if (prompts.at(-1)?.includes(crashMarker)) return
      event('response.output_item.added', { output_index: 0, item: { ...message, status: 'in_progress', content: [] } })
      event('response.output_text.delta', { item_id: message.id, output_index: 0, content_index: 0, delta: output })
      event('response.output_item.done', { output_index: 0, item: message })
      event('response.completed', { response: { ...start, status: 'completed', output: [message],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } })
      response.end()
    } catch (error) { response.destroy(error as Error) }
  })
  try {
    const port = await listen(provider), profile = join(folder, 'codex-profile.json')
    await writeFile(profile, JSON.stringify({ model: 'loom-synthetic', apiKey: 'synthetic-local-model',
      responsesUrl: `https://127.0.0.1:${port}/synthetic/responses` }), { mode: 0o600 })
    return { profile, ...await loadManagedCodex(profile, { allowLoopbackHttp: true }), close: () => close(provider) }
  } catch (error) {
    await close(provider)
    throw error
  }
}

function eventWire() {
  const queue: { event: unknown; done: () => void }[] = []
  let wake: (() => void) | undefined
  const replies: string[][] = []
  const files: { target: { messageId?: string; userId?: string; threaded: boolean }; filename: string; bytes: Buffer }[] = []
  const wire: FeishuWire = {
    async *events(signal, ready) {
      ready?.()
      const abort = () => wake?.()
      signal.addEventListener('abort', abort, { once: true })
      try {
        while (!signal.aborted) {
          const next = queue.shift()
          if (!next) { await new Promise<void>(resolve => { wake = resolve }); continue }
          yield next.event
          next.done()
        }
      } finally { signal.removeEventListener('abort', abort) }
    },
    async lark<T>(args: string[]) {
      if (args[1] === '+chat-members-list' && args.includes('oc_test')) {
        return { users: [
          { member_id: 'ou_owner', name: 'Owner' },
          { member_id: 'ou_second', name: 'Second' },
          { member_id: 'ou_member', name: 'Member' },
        ], has_more: false } as T
      }
      if (args.includes('/open-apis/im/v1/messages')) return { items: [], has_more: false } as T
      if (args[1] === '+messages-reply') {
        replies.push(args)
        return { message_id: `om_reply_${replies.length}` } as T
      }
      throw new Error('Unexpected synthetic Feishu request: ' + args.join(' '))
    },
    async file(target, filename, bytes) {
      files.push({ target, filename, bytes: Buffer.from(bytes) })
      return `om_file_${files.length}`
    },
  }
  const emit = async (...events: unknown[]) => {
    const processed = events.map(event => new Promise<void>(done => queue.push({ event, done })))
    wake?.()
    await Promise.all(processed)
  }
  return { wire, emit, replies, files }
}

for (const dialect of ['sqlite', 'postgres'] as const) describe.skipIf(!openssl || dialect === 'postgres' && !testURL)(`Codex Worker via CompanyServer on ${dialect}`, () => {
  it('pairs one device, routes an opted-in group through native Codex and preserves the original Feishu topic', async () => {
    const f = await productFixture(dialect, true)
    const { wire, emit, replies, files } = eventWire()
    const root = f.raw('codex-root', '夏至项目已完成启动测试，离线导出待核对。', { sender_id: 'ou_member', mentions: [] })
    const outside = f.raw('codex-outside', '只在别的群保留的资料', { chat_id: 'oc_other', sender_id: 'ou_member' })
    const dsh = f.raw('codex-dsh-default', '@Friday 请复述合成测试状态。', { sender_id: 'ou_second' })
    const mention = f.raw('codex-mention', '@Friday 请根据上文给出验收安排。', {
      root_id: root.message_id, parent_id: root.message_id, sender_id: 'ou_second',
    })
    const update = f.raw('codex-auto', '秋分项目已完成启动测试。我们决定先核对离线导出，然后复验附件。', {
      sender_id: 'ou_member', mentions: [], thread_id: 'omt_codex_auto',
    })
    const held = f.raw('codex-takeover', '@Friday 请提炼一份后续复验清单。', { sender_id: 'ou_second' })
    const crashed = f.raw('codex-crash', '@Friday 请整理' + crashMarker + '清单。')
    const titles = new Map([
      [dsh.message_id, '服务端默认任务'], [mention.message_id, '群成员验收安排'],
      [update.message_id, '秋分项目更新'], [held.message_id, '人工接管清单'], [crashed.message_id, '重启复验清单'],
    ])
    const nativeStarts: string[] = [], strengths: string[] = [], prompts: string[] = []
    const previousCAs = getCACertificates('default')
    let device = randomBytes(32).toString('hex')
    const wrongDevice = randomBytes(32).toString('hex'), lifetime = new AbortController()
    const resources: (() => Promise<unknown>)[] = []
    let service: CompanyServer | undefined, upstreamPort = 0, store = f.store
    try {
      const certPath = join(f.folder, 'tls.pem'), keyPath = join(f.folder, 'tls-key.pem')
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath,
        '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'], { stdio: 'ignore' })
      const tlsOptions = { key: await readFile(keyPath), cert: await readFile(certPath, 'utf8') }
      setDefaultCACertificates([...previousCAs, tlsOptions.cert])
      const tls = createServer(tlsOptions, (req, res) => {
        const forward = upstream({ host: '127.0.0.1', port: upstreamPort, path: req.url, method: req.method, headers: req.headers }, reply => {
          res.writeHead(reply.statusCode!, reply.headers)
          reply.pipe(res)
        })
        forward.on('error', () => res.writeHead(502).end())
        req.pipe(forward)
      })
      resources.push(() => close(tls))
      const origin = `https://127.0.0.1:${await listen(tls)}`
      await writeFile(join(f.folder, 'index.html'), '<html><body>fixture</body></html>')
      const start = async () => {
        const native = await companyNativeFixture(store, f.scope, async (agent, invoke) => {
          const input = JSON.parse(agent.session.snapshotEvents().findLast((event: { type: string }) => event.type === 'user/message').data.content[0].text)
          if (input.candidate) {
            const trigger = input.candidate.triggers[0], text = trigger.text as string
            const title = titles.get(trigger.meta.messageId)
            const auto = trigger.meta.messageId === update.message_id
            strengths.push(`${trigger.meta.messageId}:${input.candidate.strength}`)
            await invoke('orchestrator_eval_decide', {
              decision: !title ? 'ignore' : trigger.meta.messageId === dsh.message_id ? 'reply' : 'accept',
              title: title ?? '合成讨论', scope: text, intent_evidence: text, reason: 'Synthetic assessment',
              rule_assessments: input.rules.map((rule: { id: string }) => ({ rule_id: rule.id, matched: auto && rule.id === 'office-brief', reason: 'Synthetic assessment' })),
              ...(input.candidate.strength === 'inferred' && { direction: {
                implementation_requested: auto, target_basis: 'specified', requires_design_decision: false, evidence: text,
              } }),
              ...(auto && { work_signal: { kind: 'question-or-update', subject: title, evidence: [{ id: trigger.id, quote: text }] } }),
            })
            return
          }
          const { ticket } = await invoke('orchestrator_read', { resource: `ticket/${input.ticket_id}` })
          nativeStarts.push(ticket.title)
          expect(ticket.title).toBe(titles.get(dsh.message_id))
          await invoke('orchestrator_report', { state: 'ready', summary: '默认 DSH 回复。' })
        })
        resources.push(native.close)
        const current = await CompanyServer.open({ ...f, store, installationId: 'installed', wire,
          origin, port: 0, cli: 'synthetic-fixture', assets: f.folder, blobRoot: join(f.folder, 'objects'), scratch: join(f.folder, 'compute'),
          login: { authorizeUrl: state => 'https://login.example/?state=' + state,
            exchange: async code => ({ openId: code, tenantKey: f.installation.tenantKey, expiresIn: 3600 }) },
          teamProjects: { spaceId: f.scope.spaceId, since: f.installation.since, groupDelivery: true },
          backend: async services => new NativeOfficeBackend({ ...services, context: native.context, nativeState: native.provider }),
        })
        service = current
        resources.push(() => current.stop())
        upstreamPort = (await current.start()).port
        await expect.poll(() => current.sourceHealth).toBe('ready')
        return native
      }
      const initialNative = await start()
      const call = (path: string, headers: Record<string, string> = {}, input?: unknown, method = input === undefined ? 'GET' : 'POST') =>
        new Promise<{ status: number; headers: IncomingHttpHeaders; text: string }>((resolve, reject) => {
          const outgoing = request(origin + path, { method,
            headers: { ...(input === undefined ? {} : { origin, 'idempotency-key': randomUUID(), 'content-type': 'application/json' }), ...headers },
            signal: AbortSignal.timeout(10_000),
          }, response => {
            response.setEncoding('utf8')
            let text = ''
            response.on('data', data => { text += data })
            response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, text }))
            response.on('error', reject)
          })
          outgoing.on('error', reject)
          outgoing.end(input === undefined ? undefined : JSON.stringify(input))
        })
      const ok = async <T>(action: ReturnType<typeof call>): Promise<T> => {
        const reply = await action
        expect(reply.status, reply.text).toBe(200)
        return JSON.parse(reply.text) as T
      }
      const login = async (actor: string) => {
        const begin = await call('/auth/login?team-projects=1')
        expect(begin.status).toBe(302)
        const state = new URL(begin.headers.location!).searchParams.get('state')!
        const callback = await call('/auth/callback?' + new URLSearchParams({ state, code: actor }), {
          cookie: begin.headers['set-cookie']![0]!.split(';')[0]!,
        })
        expect(callback.status).toBe(302)
        const cookie = callback.headers['set-cookie']![0]!.split(';')[0]!
        const { csrf } = await ok<{ csrf: string }>(call('/auth/session', { cookie }))
        return { cookie, 'x-loom-csrf': csrf }
      }
      const auth = (secret: string) => ({ authorization: 'Bearer ' + secret })
      const command = (input: CodexWorkerRequest, token = device, headers = {}) =>
        call(codexWorkerDevicePath, { ...auth(token), ...headers }, input)
      const owner = await login('ou_owner'), second = await login('ou_second')
      const snapshot = () => ok<LoomSnapshot>(call(base, owner))
      const task = async (id: string) => (await snapshot()).tasks.find(item => item.title === titles.get(id))
      const settings = () => ok<CodexWorkerSettings>(call(settingsPath, owner))
      expect((await snapshot()).workspace?.codexWorkerAvailable).toBe(true)
      expect((await ok<LoomSnapshot>(call(base, second))).workspace).toMatchObject({ codexWorkerAvailable: true, codexWorkerCanManage: false })
      const initial = await settings()
      expect(initial).toEqual({ group: 'Fictional group', enabled: false, revision: 0 })
      expect((await call(settingsPath + '/setup', second, {})).status).toBe(403)
      expect((await call(settingsPath + '/setup', { ...owner, origin: 'https://third-party.invalid' }, {})).status).toBe(403)
      expect((await call(settingsPath, owner, { action: 'enable', revision: initial.revision })).status).toBe(409)
      await emit(dsh)
      await expect.poll(() => task(dsh.message_id), { timeout: 8000 }).toMatchObject({ completed: true })
      await expect.poll(() => replies).toContainEqual(['im', '+messages-reply', '--message-id', dsh.message_id, '--text',
        '默认 DSH 回复。', '--reply-in-thread', '--idempotency-key', expect.any(String)])
      expect(nativeStarts).toEqual([titles.get(dsh.message_id)])

      const { code } = await ok<{ code: string }>(call(settingsPath + '/setup', owner, {}))
      expect(await ok(call(codexWorkerSetupPath, auth(code)))).toEqual({ group: 'Fictional group', member: 'Owner' })
      const runner = await syntheticCodex(f.folder, prompts, tlsOptions)
      resources.push(runner.close)
      const name = runner.profile ? hostname().slice(0, 80) || 'Linux' : 'Synthetic Linux'
      const dataDir = join(f.folder, 'connector')
      expect((await call(codexWorkerSetupPath, { ...auth(code), origin: 'https://third-party.invalid' }, { token: device, name })).status).toBe(403)
      const broken = new DesktopAgentSetupError('desktop-isolation-failed')
      const desktop = codexWorkerConnector({ origin: new URL(origin), ca: tlsOptions.cert, dataDir, local: {
        process: { milliseconds: async () => 0, identity: localProcessIdentity },
        files: { ensureDirectory: async () => { throw new Error('A failed local check created a device record.') }, read: path => readFile(path), encode: text => text },
        async confirm(group, member, useLogin, agent) {
          expect({ group, member, useLogin, agent }).toEqual({ group: 'Fictional group', member: 'Owner', useLogin: true, agent: 'codex' })
          return true
        },
        load: async () => runner,
        verify: async () => { throw broken },
      } }, lifetime.signal)
      await expect(desktop.connect(code)).rejects.toBe(broken)
      expect(await settings()).toEqual(initial)
      if (runner.profile) {
        const connector = codexWorkerConnector({ origin: new URL(origin), dataDir, profile: runner.profile }, lifetime.signal)
        expect(await connector.connect(code, async (group, member) => {
          expect([group, member]).toEqual(['Fictional group', 'Owner'])
          return true
        })).toBe(true)
        const connections = await readdir(dataDir)
        expect(connections).toEqual([expect.stringMatching(/^codex-worker-[a-f0-9]{64}\.json$/)])
        device = JSON.parse(await readFile(join(dataDir, connections[0]!), 'utf8')).token
      }
      const pairing = { token: device, name }
      const paired = await ok(call(codexWorkerSetupPath, auth(code), pairing))
      expect(await ok(call(codexWorkerSetupPath, auth(code), pairing))).toEqual(paired)
      expect((await call(codexWorkerSetupPath, auth(code), { ...pairing, token: wrongDevice })).status).toBe(403)
      const offline = await settings()
      expect(offline).toMatchObject({ enabled: false, device: { status: 'offline', name: pairing.name } })
      expect(await ok(call(settingsPath, owner, { action: 'enable', revision: offline.revision }))).toMatchObject({ enabled: true })
      expect((await command({ action: 'poll' }, wrongDevice)).status).toBe(403)
      expect((await command({ action: 'poll' }, device, { origin: 'https://third-party.invalid' })).status).toBe(403)

      await emit(outside, root, mention, mention)
      await expect.poll(() => task(mention.message_id), { timeout: 8000 }).toMatchObject({
        completed: false, executionState: 'queued', specialist: { id: 'codex-worker' },
      })
      expect((await settings()).device?.status).toBe('offline')
      expect(nativeStarts).toEqual([titles.get(dsh.message_id)])
      await expect.poll(() => replies).toHaveLength(3)
      for (const messageId of [dsh.message_id, mention.message_id]) {
        const accepted = (await task(messageId))!
        const query = new URLSearchParams({ workspace: f.scope.spaceId, task: accepted.id })
        expect(replies).toContainEqual(['im', '+messages-reply', '--message-id', messageId, '--markdown',
          `已接单。 [打开任务](${origin}/orchestrator/loom/?${query}#tasks)`, '--reply-in-thread', '--idempotency-key', expect.any(String)])
      }
      expect(initialNative.failures).toEqual([])

      await service!.stop()
      store = await f.open()
      resources.push(() => store.close())
      const reopenedNative = await start()
      expect(await task(mention.message_id)).toMatchObject({ executionState: 'queued' })
      await emit(mention)
      const pollOffer = async () => {
        let offered: unknown
        await expect.poll(async () => {
          offered = (await ok<{ offer?: unknown }>(command({ action: 'poll' }))).offer
          return offered
        }, { timeout: 8000 }).toBeDefined()
        return codexWorkerOffer.parse(offered)
      }
      const lostOffer = await pollOffer()
      expect((await task(mention.message_id))?.control.pending).toBe(0)
      await store.transaction(f.scope, async tx => {
        const expired = (await tx.get<{ progress: { until: number } }>('execution', 'codex-worker/work/' + lostOffer.id))!
        expired.value.progress.until = await tx.now() - 1
        await tx.put('execution', expired.id, expired.value, expired.revision, expired.index)
      })
      const offer = await pollOffer()
      expect(offer.id).toBe(lostOffer.id)
      expect(offer.attempt).not.toBe(lostOffer.attempt)
      expect((await command({ action: 'start', id: lostOffer.id, attempt: lostOffer.attempt })).status).toBe(403)
      expect(offer.prompt).toContain(mention.content)
      expect(offer.prompt).toContain(root.content)
      expect(offer.prompt).not.toContain(outside.content)
      expect((await settings()).device?.status).toBe('online')
      expect(await ok(command({ action: 'poll' }))).toEqual({})
      const claim = { id: offer.id, attempt: offer.attempt }
      const finish = { action: 'finish', ...claim, result: { kind: 'ready', format: 'text', markdown: answer } } as const
      expect((await command(finish, wrongDevice)).status).toBe(403)
      expect((await command(finish)).status).toBe(409)
      expect((await task(mention.message_id))?.control.pending).toBe(0)
      expect(await ok(command({ action: 'start', ...claim }))).toMatchObject({ validForMs: expect.any(Number) })
      expect((await command({ action: 'start', ...claim })).status).toBe(409)
      expect(await ok(command({ action: 'renew', ...claim }))).toMatchObject({ validForMs: expect.any(Number) })
      expect(await ok(command(finish))).toEqual({ accepted: true })
      expect(await ok(command(finish))).toEqual({ accepted: true })
      expect((await command({ ...finish, result: { ...finish.result, markdown: '重复提交不同结果。' } })).status).toBe(409)
      await expect.poll(async () => (await snapshot()).resultDeliveries.filter(value => value.status === 'sent').length, { timeout: 8000 }).toBe(2)
      const manual = (await task(mention.message_id))!
      expect(manual.completed).toBe(true)
      const artifact = await ok<{ artifact: LoomArtifact; versions: unknown[] }>(call(base + '/artifacts/' + manual.id, owner))
      expect(artifact.artifact.body).toBe(answer)
      expect(artifact.artifact.sources.map(source => source.triggerId).sort())
        .toEqual([feishuTriggerId(mention.message_id), feishuTriggerId(root.message_id)].sort())
      expect(artifact.versions).toHaveLength(1)
      expect(replies).toContainEqual(['im', '+messages-reply', '--message-id', root.message_id, '--text',
        answer, '--reply-in-thread', '--idempotency-key', expect.any(String)])

      await emit(update)
      await expect.poll(() => task(update.message_id), { timeout: 8000 }).toMatchObject({
        completed: false, executionState: 'queued', specialist: { id: 'codex-worker' },
      })
      await expect.poll(() => runCodexWorkerOnce(new URL(origin), device, runner, AbortSignal.timeout(10_000)), { timeout: 12_000 }).toBe(true)
      await expect.poll(() => files.length, { timeout: 8000 }).toBe(1)
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toContain(update.content)
      expect(strengths).toContain(`${mention.message_id}:explicit`)
      expect(strengths).toContain(`${update.message_id}:inferred`)
      expect(strengths.some(value => value.startsWith(`${outside.message_id}:`))).toBe(false)
      expect(files[0]).toMatchObject({ target: { messageId: update.message_id, threaded: true }, filename: expect.stringMatching(/\.docx$/) })
      validateDocx(files[0]!.bytes)
      await expect.poll(() => task(update.message_id)).toMatchObject({ completed: true })
      expect((await ok<{ artifact: LoomArtifact }>(call(base + '/artifacts/' + (await task(update.message_id))!.id, owner))).artifact.body).toBe(document)
      expect(nativeStarts).toEqual([titles.get(dsh.message_id)])

      await emit(held)
      const running = await pollOffer()
      await ok(command({ action: 'start', id: running.id, attempt: running.attempt }))
      const pending = (await task(held.message_id))!
      expect(pending).toMatchObject({ executionState: 'running', control: { mode: 'agent', pending: 1 } })
      const takeoverPath = base + '/tasks/' + pending.id + '/control'
      await ok(call(takeoverPath, owner, { action: 'takeover', revision: pending.control.revision }))
      const stop = { action: 'stopped', id: running.id, attempt: running.attempt } as const
      expect((await task(held.message_id))!.control).toMatchObject({ mode: 'taking_over', pending: 1 })
      expect((await command({ ...stop, action: 'renew' })).status).toBe(409)
      expect((await command({ ...stop, action: 'finish', result: finish.result })).status).toBe(409)
      expect((await command(stop, wrongDevice)).status).toBe(403)
      expect(await ok(command(stop))).toEqual({ accepted: true })
      expect(await ok(command(stop))).toEqual({ accepted: true })
      await expect.poll(async () => (await task(held.message_id))!.control, { timeout: 8000 }).toMatchObject({ mode: 'human', pending: 0 })
      const edited = '手工核对后，先验收导出，再讨论批量导入。'
      const reportPath = base + '/artifacts/' + pending.id
      await ok(call(reportPath, owner, { version: 0, body: edited }, 'PUT'))
      await ok(call(takeoverPath, owner, { action: 'return', revision: (await task(held.message_id))!.control.revision }))
      await expect.poll(() => task(held.message_id), { timeout: 8000 }).toMatchObject({ status: 'blocked', control: { mode: 'agent', pending: 0 } })
      expect(await ok(command({ action: 'poll' }))).toEqual({})
      expect((await ok<{ artifact: LoomArtifact }>(call(reportPath, owner))).artifact.body).toBe(edited)

      if (runner.profile) {
        const profile = runner.profile
        const workerModule = new URL('../../src/sync/codex-worker.ts', import.meta.url)
        const runConnector = () => {
          const child = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e',
            `import { codexWorkerConnector } from ${JSON.stringify(workerModule.href)}
const [origin, dataDir, profile] = process.argv.slice(1)
const lifetime = new AbortController()
process.on('SIGTERM', () => lifetime.abort())
await codexWorkerConnector({ origin: new URL(origin), dataDir, profile }, lifetime.signal).serve()`, origin, dataDir, profile], {
            stdio: 'ignore', env: { PATH: '/usr/bin:/bin', NODE_EXTRA_CA_CERTS: certPath },
          })
          const exited = once(child, 'exit')
          resources.push(async () => { child.kill('SIGTERM'); await exited })
          return { child, exited }
        }
        const first = runConnector()
        await emit(crashed)
        await expect.poll(() => prompts.filter(prompt => prompt.includes(crashMarker)).length, { timeout: 12_000 }).toBe(1)
        const receipt = JSON.parse(await readFile(join(dataDir, 'codex-worker-receipt.json'), 'utf8')).request
        expect(receipt).toMatchObject({ action: 'launching', namespace: { pid: expect.any(Number), startTicks: expect.any(String) } })
        first.child.kill('SIGKILL')
        expect((await first.exited)[1]).toBe('SIGKILL')
        await expect.poll(() => localProcessIdentity(receipt.namespace.pid), { timeout: 8000 }).toBeUndefined()
        const active = (await task(crashed.message_id))!
        const controlPath = base + '/tasks/' + active.id + '/control'
        await ok(call(controlPath, owner, { action: 'takeover', revision: active.control.revision }))
        const second = runConnector()
        await expect.poll(async () => (await task(crashed.message_id))!.control, { timeout: 8000 }).toMatchObject({ mode: 'human', pending: 0 })
        second.child.kill('SIGTERM')
        await second.exited
        expect(prompts.filter(prompt => prompt.includes(crashMarker))).toHaveLength(1)
      }
      expect(reopenedNative.failures).toEqual([])

      await service!.stop()
      const finalNative = await start()
      await emit(dsh, mention, update, held)
      expect(await ok(command(finish))).toEqual({ accepted: true })
      expect(await ok(command({ action: 'poll' }))).toEqual({})
      const final = await snapshot()
      expect(final.tasks).toHaveLength(runner.profile ? 5 : 4)
      expect(final.tasks.find(item => item.id === pending.id)?.control).toMatchObject({ mode: 'agent', pending: 0 })
      expect(final.artifacts.filter(item => item.version === 1)).toHaveLength(4)
      await expect.poll(() => replies).toHaveLength(runner.profile ? 6 : 5)
      expect(replies.filter(reply => reply.includes('--text'))).toHaveLength(2)
      expect(files).toHaveLength(1)
      const current = await settings()
      expect(await ok(call(settingsPath, owner, { action: 'revoke', revision: current.revision }))).toMatchObject({ enabled: false })
      expect((await command({ action: 'poll' })).status).toBe(403)
      const replacement = await ok<{ code: string }>(call(settingsPath + '/setup', owner, {}))
      await ok(call(codexWorkerSetupPath, auth(replacement.code), { token: wrongDevice, name: 'Replacement Linux' }))
      expect(await ok(command({ action: 'poll' }, wrongDevice))).toEqual({})
      expect((await command(finish, wrongDevice)).status).toBe(403)
      expect((await command(stop, wrongDevice)).status).toBe(403)
      expect((await call(settingsPath + '/setup', owner, { agent: 'unknown' })).status).toBe(400)

      let previousDevice = wrongDevice
      for (const [agent, label] of [['antigravity', 'Antigravity'], ['gemini', 'Gemini']] as const) {
        const setup = await ok<{ code: string; agent: string }>(call(settingsPath + '/setup', owner, { agent }))
        expect(setup.agent).toBe(agent)
        expect(await ok(call(codexWorkerSetupPath, auth(setup.code)))).toMatchObject({ agent, member: 'Owner' })
        const pairedDevice = randomBytes(32).toString('hex')
        const input = { token: pairedDevice, name: label + ' Linux' }
        expect((await call(codexWorkerSetupPath, auth(setup.code), input)).status).toBe(403)
        expect((await call(codexWorkerSetupPath, auth(setup.code), { ...input, agent: agent === 'gemini' ? 'antigravity' : 'gemini' })).status).toBe(403)
        expect(await ok(command({ action: 'poll' }, previousDevice))).toEqual({})
        await ok(call(codexWorkerSetupPath, auth(setup.code), { ...input, agent }))
        expect((await command({ action: 'poll' }, previousDevice)).status).toBe(403)
        const selected = await settings()
        expect(selected).toMatchObject({ enabled: false, device: { agent, name: input.name } })
        await ok(call(settingsPath, owner, { action: 'enable', revision: selected.revision }))
        const event = f.raw('personal-' + agent, '@Friday 请用一句话写清楚此次复验的目的。')
        const title = label + ' 复验说明'
        titles.set(event.message_id, title)
        await emit(event, event)
        const specialist = { id: agent + '-worker', label: '本机 ' + label }
        await expect.poll(() => task(event.message_id), { timeout: 8000 }).toMatchObject({ specialist, completed: false, executionState: 'queued' })
        expect((await snapshot()).workerTeam).toContainEqual(specialist)
        const output = JSON.stringify({ kind: 'ready', markdown: answer, format: 'text' })
        const stream = agent === 'antigravity' ? [
          { event: 'init', init: { cwd: '/work', permission_mode: 'strict' } },
          { event: 'result', result: { status: 'SUCCESS', num_turns: 1, response: output } },
        ] : [
          { type: 'init' }, { type: 'message', role: 'assistant', content: output }, { type: 'result', status: 'success' },
        ]
        const completed = { async run(prompt: string) {
          expect(prompt).toContain(event.content)
          expect(prompt).not.toContain(outside.content)
          return googleAgentResult(agent, Readable.from([Buffer.from(stream.map(item => JSON.stringify(item)).join('\n') + '\n')]))
        } }
        const connector = () => runCodexWorkerOnce(new URL(origin), pairedDevice, completed, lifetime.signal, undefined, agent)
        await expect.poll(connector, { timeout: 8000 }).toBe(true)
        await expect.poll(() => task(event.message_id), { timeout: 8000 }).toMatchObject({ completed: true, specialist })
        const settled = (await task(event.message_id))!
        const query = new URLSearchParams({ workspace: f.scope.spaceId, task: settled.id })
        const threadReplies = () => replies.filter(reply => reply[3] === event.message_id)
        await expect.poll(threadReplies, { timeout: 8000 }).toHaveLength(2)
        expect(threadReplies()).toEqual(expect.arrayContaining([
          ['im', '+messages-reply', '--message-id', event.message_id, '--markdown',
            `已接单。 [打开任务](${origin}/orchestrator/loom/?${query}#tasks)`, '--reply-in-thread', '--idempotency-key', expect.any(String)],
          ['im', '+messages-reply', '--message-id', event.message_id, '--text',
            answer, '--reply-in-thread', '--idempotency-key', expect.any(String)],
        ]))
        expect((await connector())).toBe(false)
        previousDevice = pairedDevice
      }
      expect(finalNative.failures).toEqual([])
    } finally {
      lifetime.abort()
      setDefaultCACertificates(previousCAs)
      for (const dispose of resources.reverse()) await dispose()
      await f.close()
    }
  }, 60_000)
})

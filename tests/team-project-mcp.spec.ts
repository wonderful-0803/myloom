import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { build } from 'tsdown'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TeamProjectSnapshot } from '../src/app/team-project-types.ts'
import buildConfig from '../tsdown.config.ts'

const opensslAvailable = (() => {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true } catch { return false }
})()
const readTool = 'loom_read_project'
const stageTool = 'loom_stage_project_result'
const token = 'a1'.repeat(32)
const projectId = '5e3fab16-6c0e-4d36-b93c-2935946db98b'
const draftId = '05313571-1fb8-421e-acac-8c14124aa19f'
const reviewPath = `/orchestrator/loom/?team-projects=1#${projectId}`
const apiPath = '/orchestrator/api/loom/team-project-agent'
const draft = { kind: 'progress', text: '已验证合成项目数据' }
const at = '2026-12-08T12:34:00.000Z'
const snapshot: TeamProjectSnapshot = {
  project: { id: projectId, name: '合成项目', version: 1, updatedAt: at },
  updates: [{
    id: 'update-1', version: 1, at, author: 'member-1', kind: 'decision', text: '已确认里程碑',
    origin: { kind: 'feishu', messageId: 'om_test', url: 'https://example.test/message/om_test' },
  }],
}

type Call = (method: string, params?: unknown) => Promise<unknown>
const readProject = (call: Call) => call('tools/call', { name: readTool })
const stageResult = (call: Call, args: unknown = draft) => call('tools/call', { name: stageTool, arguments: args })

describe.skipIf(!opensslAvailable)('team project MCP over compiled stdio and HTTPS', () => {
  let directory: string
  let cert: string
  let script: string
  let server: ReturnType<typeof createServer>
  let origin: string
  let receive: (request: IncomingMessage, response: ServerResponse) => void

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'loom-team-project-mcp-'))
    const repo = fileURLToPath(new URL('../', import.meta.url))
    const builtScript = process.env.LOOM_TEST_TEAM_PROJECT_MCP
    script = join(directory, 'team-project-mcp.mjs')
    if (builtScript) {
      await copyFile(resolve(builtScript), script)
    } else {
      const bridge = buildConfig.find(entry => entry.name === 'team-project-mcp')
      if (!bridge) throw new Error('Missing team-project-mcp build entry')
      await build({ ...bridge, config: false, cwd: repo, outDir: directory, logLevel: 'silent' })
    }
    cert = join(directory, 'ca.pem')
    const key = join(directory, 'key.pem')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
      '-subj', '/CN=loom-test', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'], { stdio: 'ignore' })
    server = createServer({ key: await readFile(key), cert: await readFile(cert) }, (request, response) => receive(request, response))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    if (server?.listening) {
      const closed = once(server, 'close')
      server.close()
      await closed
    }
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  async function withClient<T>(use: (call: Call) => Promise<T>, env: NodeJS.ProcessEnv = {}) {
    const child = spawn(process.execPath, [script], { env: {
      LOOM_TEAM_PROJECT_ORIGIN: origin, LOOM_TEAM_PROJECT_TOKEN: token, NODE_EXTRA_CA_CERTS: cert, ...env,
    } })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    const closed = once(child, 'close')
    const lines = createInterface({ input: child.stdout })
    const messages = lines[Symbol.asyncIterator]()
    let id = 0
    const call: Call = async (method, params) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
      const line = await messages.next()
      if (line.done) throw new Error('MCP exited without a response')
      const response = JSON.parse(line.value)
      expect(response.id).toBe(id)
      expect(line.value).not.toContain(token)
      return response.result
    }
    try {
      expect(await call('initialize', {
        protocolVersion: '2025-11-25', clientInfo: { name: 'loom-test', version: '0.1.0' }, capabilities: {},
      })).toMatchObject({ serverInfo: { name: 'loom-team-project' } })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
      return await use(call)
    } finally {
      child.stdin.end()
      lines.close()
      expect(await closed).toEqual([0, null])
      expect(stderr).not.toContain(token)
    }
  }

  function json(response: ServerResponse, status: number, value: unknown) {
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
  }

  function assertResult(result: unknown, expected: unknown) {
    expect(result).toEqual({ content: [{ type: 'text', text: expect.any(String) }] })
    expect(JSON.parse((result as { content: [{ text: string }] }).content[0].text)).toEqual(expected)
  }

  it('reads the current version and stages only the selected result with a stable retry ID', async () => {
    const reads: Array<{ authorization?: string; path?: string }> = []
    const posts: Array<{ authorization?: string; path?: string; contentType?: string; body: unknown }> = []
    receive = (request, response) => {
      const authorization = request.headers.authorization
      if (request.method === 'GET') {
        reads.push({ authorization, path: request.url })
        json(response, 200, { ...snapshot, drafts: [{ id: 'private-draft', text: 'another draft' }] })
      } else if (request.method === 'POST') {
        if (request.headers.origin !== origin) {
          json(response, 403, { error: 'LAN gateway requires the public origin on writes' })
          return
        }
        let body = ''
        request.setEncoding('utf8').on('data', chunk => { body += chunk })
        request.on('end', () => {
          posts.push({ authorization, path: request.url, contentType: request.headers['content-type'], body: JSON.parse(body) })
          json(response, 201, { id: draftId, reviewUrl: reviewPath, privateText: draft.text })
        })
      } else {
        response.writeHead(405).end()
      }
    }
    await withClient(async call => {
      const list = await call('tools/list') as { tools: Array<{ name: string }> }
      expect(list.tools.map(tool => tool.name)).toEqual([readTool, stageTool, 'loom_stage_group_result'])
      expect(list.tools).toMatchObject([
        { inputSchema: { properties: {}, additionalProperties: false } },
        { inputSchema: { required: ['kind', 'text'], additionalProperties: false } },
        { inputSchema: { required: ['kind', 'text'], additionalProperties: false } },
      ])
      const invalidRead = await call('tools/call', { name: readTool, arguments: { sensitiveField: 'sensitiveValue' } })
      const invalidWrite = await stageResult(call, { ...draft, projectId } as typeof draft)
      const overlong = await stageResult(call, { ...draft, text: '多'.repeat(2001) })
      for (const result of [invalidRead, invalidWrite, overlong]) {
        expect(result).toMatchObject({ isError: true })
        expect(JSON.stringify(result)).not.toMatch(/sensitiveField|sensitiveValue|another draft/)
      }
      expect(reads).toEqual([])
      expect(posts).toEqual([])
      assertResult(await readProject(call), snapshot)
      assertResult(await stageResult(call, { ...draft, text: ` ${draft.text}\n` }), { id: draftId, reviewUrl: origin + reviewPath })
      assertResult(await readProject(call), snapshot)
    })
    await withClient(async call => {
      assertResult(await stageResult(call), { id: draftId, reviewUrl: origin + reviewPath })
      await stageResult(call, { ...draft, text: '另一项选中的成果' })
      await stageResult(call, { ...draft, request_id: draftId })
    })
    expect(reads).toEqual(Array(2).fill({ authorization: `Bearer ${token}`, path: apiPath }))
    expect(posts).toHaveLength(4)
    expect(posts[0]).toEqual({
      authorization: `Bearer ${token}`, path: `${apiPath}/drafts`, contentType: 'application/json',
      body: { ...draft, requestId: expect.stringMatching(/^[0-9a-f]{64}$/) },
    })
    expect(posts[1]).toEqual(posts[0])
    expect(posts[2]?.body).toEqual({
      ...draft, text: '另一项选中的成果', requestId: expect.not.stringContaining((posts[0]?.body as { requestId: string }).requestId),
    })
    expect(posts[3]?.body).toEqual({ ...draft, requestId: draftId })
  })

  it('stages only selected group text and exposes no tool to approve or send it', async () => {
    const posts: unknown[] = []
    receive = async (request, response) => {
      expect(request.url).toBe(apiPath + '/group-drafts')
      expect(request.method).toBe('POST')
      expect(request.headers.authorization).toBe('Bearer ' + token)
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      posts.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      json(response, 200, { id: draftId, reviewUrl: reviewPath })
    }
    await withClient(async call => {
      const tools = await call('tools/list') as { tools: { name: string }[] }
      expect(tools.tools.map(tool => tool.name).sort()).toEqual(['loom_read_project', 'loom_stage_group_result', 'loom_stage_project_result'])
      const stage = (args: unknown) => call('tools/call', { name: 'loom_stage_group_result', arguments: args })
      for (const field of ['path', 'chat_id', 'recipient', 'confirm', 'projectId']) {
        expect(await stage({ ...draft, [field]: 'untrusted' })).toMatchObject({ isError: true })
      }
      expect(await stage({ ...draft, text: 'x'.repeat(2001) })).toMatchObject({ isError: true })
      const selected = { ...draft, text: '  # 选中的产物\r\n- **首轮通过**', request_id: draftId }
      assertResult(await stage(selected), { id: draftId, reviewUrl: origin + reviewPath })
      expect(posts).toEqual([{ kind: selected.kind, text: selected.text, requestId: draftId }])
    })
  })

  it.skipIf(process.platform === 'win32')('reads the installed private credentials file and refuses a public one', async () => {
    const path = join(directory, 'credentials.json')
    await writeFile(path, JSON.stringify({ origin, token }), { mode: 0o600 })
    let requests = 0
    receive = (request, response) => {
      requests++
      expect(request.headers.authorization).toBe('Bearer ' + token)
      json(response, 200, snapshot)
    }
    const env = { LOOM_TEAM_PROJECT_CREDENTIALS: path, LOOM_TEAM_PROJECT_TOKEN: undefined }
    await withClient(async call => assertResult(await readProject(call), snapshot), env)
    await chmod(path, 0o644)
    await withClient(async call => expect(await readProject(call)).toMatchObject({ isError: true }), env)
    expect(requests).toBe(1)
  })

  it('requires a trusted TLS certificate and rejects origins that include a path or credentials', async () => {
    let requests = 0
    receive = (_request, response) => { requests++; json(response, 200, snapshot) }
    for (const env of [
      { LOOM_TEAM_PROJECT_ORIGIN: origin.replace('https:', 'http:') },
      { LOOM_TEAM_PROJECT_ORIGIN: origin.replace('https://', 'https://user:password@') },
      { LOOM_TEAM_PROJECT_ORIGIN: origin + '/other' },
      { LOOM_TEAM_PROJECT_ORIGIN: origin + '?query' },
      { LOOM_TEAM_PROJECT_TOKEN: token.toUpperCase() },
      { NODE_EXTRA_CA_CERTS: undefined, NODE_TLS_REJECT_UNAUTHORIZED: '0' },
    ]) {
      expect(await withClient(readProject, env)).toMatchObject({ isError: true })
    }
    expect(requests).toBe(0)
  })

  it('rejects redirects, expired authorization and off-project review responses without reflecting service text', async () => {
    const paths: Array<string | undefined> = []
    receive = (request, response) => {
      paths.push(request.url)
      if (paths.length === 1) response.writeHead(307, { location: origin + '/redirect-target' }).end('sensitive text')
      else if (paths.length === 2) json(response, 401, { error: `sensitive text ${token}` })
      else if (paths.length === 3) json(response, 403, { error: 'sensitive text' })
      else if (paths.length === 4) json(response, 200, { ...snapshot, project: { ...snapshot.project, name: token } })
      else if (paths.length === 5) json(response, 201, { id: draftId, reviewUrl: 'https://elsewhere.example' + reviewPath })
      else json(response, 201, { id: draftId, reviewUrl: `/admin#${projectId}` })
    }
    await withClient(async call => {
      const results = [await readProject(call), await readProject(call), await stageResult(call),
        await readProject(call), await stageResult(call), await stageResult(call)]
      for (const result of results) {
        expect(result).toMatchObject({ isError: true })
        expect(JSON.stringify(result)).not.toMatch(/sensitive text|redirect-target|elsewhere|admin/)
      }
    })
    expect(paths).toEqual([apiPath, apiPath, `${apiPath}/drafts`, apiPath, `${apiPath}/drafts`, `${apiPath}/drafts`])
  })
})

import { execFileSync, spawn } from 'node:child_process'
import { generateKeyPairSync, verify } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { request, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTopicPreviewServer } from '../src/sync/shared-context-browser.ts'
import { CodexLoginRequired } from '../src/sync/managed-codex.ts'

const opensslAvailable = (() => {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true } catch { return false }
})()
const script = fileURLToPath(new URL('../src/sync/shared-context-mcp.ts', import.meta.url))
const code = Buffer.alloc(32, 42).toString('base64url')
type Call = (method: string, params?: unknown) => Promise<unknown>

const toolName = 'loom_read_shared_context'
const expected = {
  fragments: [{ id: 'om_test', at: '2026-12-04T00:00:00.000Z', text: '合成话题资料', url: 'https://example.test/messages/om_test' }],
  truncated: false,
}

it('accepts a scoped browser handoff on loopback and returns only its status', async () => {
  const opened: string[] = []
  const listener = createTopicPreviewServer(async code => { opened.push(code) })
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`
  const post = (headers: Record<string, string>, value: unknown = { code }) => fetch(origin + '/open', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(value),
  })
  try {
    const page = await fetch(origin + '/open#' + code)
    expect(page.status).toBe(200)
    expect(page.headers.get('cache-control')).toBe('no-store')
    expect(await page.text()).not.toContain(code)
    expect(opened).toEqual([])
    expect((await post({ origin: 'https://outside.example' })).status).toBe(403)
    const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
      request(origin + '/open', { headers: { host: 'outside.example' } }, response => {
        response.resume()
        resolve(response.statusCode)
      }).on('error', reject).end()
    })
    expect(wrongHost).toBe(403)
    expect((await post({ origin }, { code, url: 'https://outside.example' })).status).toBe(400)
    expect(opened).toEqual([])
    const response = await post({ origin })
    expect(response.status).toBe(204)
    expect(await response.text()).toBe('')
    expect(opened).toEqual([code])
  } finally {
    await new Promise<void>(resolve => listener.close(() => resolve()))
  }
})

it('only accepts project setup from the loopback page and reports a cancelled native confirmation', async () => {
  const codes: string[] = []
  const listener = createTopicPreviewServer(undefined, async value => { codes.push(value); return false })
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`
  const setupCode = Buffer.alloc(32, 50).toString('hex')
  const route = origin + '/connect-project'
  const post = (source: string, body: unknown) => fetch(route, {
    method: 'POST', headers: { origin: source, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  try {
    const page = await fetch(route + '#' + setupCode)
    const html = await page.text()
    expect(html).toContain('请在本机确认连接')
    expect(html).not.toContain(setupCode)
    expect((await fetch(origin + '/open')).status).toBe(404)
    expect((await post('https://outside.example', { code: setupCode })).status).toBe(403)
    expect((await post(origin, { code })).status).toBe(400)
    expect((await post(origin, { code: setupCode, command: 'unexpected' })).status).toBe(400)
    expect(codes).toEqual([])
    expect((await post(origin, { code: setupCode })).status).toBe(422)
    expect(codes).toEqual([setupCode])
  } finally {
    await new Promise<void>(resolve => listener.close(() => resolve()))
  }
})

it('guides an unlogged Codex Worker back to local CLI sign-in', async () => {
  const listener = createTopicPreviewServer(undefined, undefined, async () => { throw new CodexLoginRequired() })
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`
  const route = origin + '/connect-worker'
  try {
    const page = await fetch(route)
    const html = await page.text()
    expect(html).toContain('请先在这台电脑上登录 Codex CLI')
    expect(html).toContain('返回偏好设置')
    const response = await fetch(route, {
      method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ code: Buffer.alloc(32, 42).toString('hex') }),
    })
    expect(response.status).toBe(503)
    expect(response.headers.get('x-loom-connection-error')).toBe('worker-login-required')
  } finally {
    await new Promise<void>(resolve => listener.close(() => resolve()))
  }
})

describe.skipIf(process.platform === 'win32' || !opensslAvailable)('managed topic MCP over stdio and HTTPS', () => {
  let directory: string
  let cert: string
  let config: string
  let privateKey: string
  let server: ReturnType<typeof createServer>
  let origin: string
  let receive: (request: IncomingMessage, response: ServerResponse) => void
  const { publicKey, privateKey: signingKey } = generateKeyPairSync('ed25519')

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'loom-shared-context-'))
    const tlsKey = join(directory, 'tls.pem')
    cert = join(directory, 'ca.pem')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', tlsKey, '-out', cert,
      '-subj', '/CN=loom-test', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'], { stdio: 'ignore' })
    server = createServer({ key: await readFile(tlsKey), cert: await readFile(cert) }, (request, response) => receive(request, response))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
    config = join(directory, 'config.json')
    privateKey = join(directory, 'bridge.pem')
    await writeFile(privateKey, signingKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
    await writeFile(config, JSON.stringify({ origin, privateKeyFile: privateKey }), { mode: 0o600 })
  })

  afterAll(async () => {
    if (server?.listening) {
      const closed = once(server, 'close')
      server.close()
      await closed
    }
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  async function withClient<T>(
    use: (call: Call) => Promise<T>,
    settings: { configFile?: string; trustTestCertificate?: boolean } = {},
  ): Promise<T> {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script], {
      env: {
        LOOM_SHARED_CONTEXT_BRIDGE: settings.configFile ?? config,
        LOOM_SHARED_CONTEXT_CODE: code,
        ...(settings.trustTestCertificate === false ? { NODE_TLS_REJECT_UNAUTHORIZED: '0' } : { NODE_EXTRA_CA_CERTS: cert }),
      },
    })
    child.stderr.resume()
    const exited = once(child, 'close')
    const lines = createInterface({ input: child.stdout })
    const messages = lines[Symbol.asyncIterator]()
    let id = 0
    async function call(method: string, params?: unknown) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
      const line = await messages.next()
      if (line.done) throw new Error('MCP exited without a response')
      const response = JSON.parse(line.value)
      expect(response.id).toBe(id)
      return response.result
    }
    try {
      expect(await call('initialize', {
        protocolVersion: '2025-11-25', clientInfo: { name: 'loom-test', version: '0.1.0' }, capabilities: {},
      })).toMatchObject({ serverInfo: { name: 'loom-shared-context' } })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
      return await use(call)
    } finally {
      child.stdin.end()
      lines.close()
      await exited
    }
  }

  it('signs the read request with the configured Origin, rejects tool arguments and returns source data only once', async () => {
    const requests: Array<{ method?: string; url?: string; body: { code: string; proof: string } }> = []
    receive = (request, response) => {
      if (request.headers.origin !== origin) { response.writeHead(403).end(); return }
      let body = ''
      request.setEncoding('utf8')
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        requests.push({ method: request.method, url: request.url, body: JSON.parse(body) })
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(expected))
      })
    }
    await withClient(async call => {
      const list = await call('tools/list')
      expect(list).toMatchObject({ tools: [{ name: toolName, inputSchema: { properties: {}, additionalProperties: false } }] })
      const supplied = await call('tools/call', { name: toolName, arguments: { secretFieldName: 'secretValue' } })
      expect(supplied).toMatchObject({ isError: true })
      expect(JSON.stringify(supplied)).not.toMatch(/secretFieldName|secretValue/)
      expect(requests).toHaveLength(0)

      const read = await call('tools/call', { name: toolName, arguments: {} })
      expect(read).toEqual({ content: [{ type: 'text', text: JSON.stringify(expected) }] })
      expect(await call('tools/call', { name: toolName })).toMatchObject({ isError: true })
    })
    expect(requests).toHaveLength(1)
    const [request] = requests
    expect(request).toMatchObject({ method: 'POST', url: '/orchestrator/api/loom/shared-context/read', body: { code } })
    expect(Object.keys(request!.body).sort()).toEqual(['code', 'proof'])
    expect(verify(null, Buffer.from(JSON.stringify(['loom-shared-context-read-v1', origin, code])),
      publicKey, Buffer.from(request!.body.proof, 'base64url'))).toBe(true)
  })

  it('refuses readable-by-others keys, symlinked configs and an untrusted TLS certificate', async () => {
    let requests = 0
    receive = (_request, response) => { requests++; response.end() }
    const read = (call: Call) => call('tools/call', { name: toolName })
    await chmod(privateKey, 0o644)
    try { expect(await withClient(read)).toMatchObject({ isError: true }) }
    finally { await chmod(privateKey, 0o600) }
    const link = join(directory, 'config-link')
    await symlink(config, link)
    expect(await withClient(read, { configFile: link })).toMatchObject({ isError: true })
    expect(await withClient(read, { trustTestCertificate: false })).toMatchObject({ isError: true })
    expect(requests).toBe(0)
  })

  it('refuses redirects and oversized source data without including service text', async () => {
    let requests = 0
    receive = (_request, response) => {
      requests++
      if (requests === 1) response.writeHead(307, { location: origin + '/elsewhere' }).end('private response')
      else if (requests === 2) response.end('private response'.repeat(10_000))
      else response.end(JSON.stringify({ ...expected, fragments: [{ ...expected.fragments[0], text: '测'.repeat(6000) }] }))
    }
    await withClient(async call => {
      for (let i = 0; i < 3; i++) {
        const result = await call('tools/call', { name: toolName })
        expect(result).toMatchObject({ isError: true })
        expect(JSON.stringify(result)).not.toMatch(/private response|测/)
      }
    })
    expect(requests).toBe(3)
  })
})

import { execFile, spawn } from 'node:child_process'
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, Server } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { z } from 'zod'
import { localAgentBridge, localAgentProxy, localAgentSandbox, nativeTransport, readAgentLines, type LocalProcessIdentity } from './local-agent-sandbox.ts'
import { readPrivateFile } from './shared-context-client.ts'

const terminalVersion = 'codex-cli 0.157.0'
export const managedDesktopCodexVersion = 'codex-cli 0.173.0-alpha.4.1'
const desktopCodex = '/usr/lib/chatgpt/resources/codex'
const exec = promisify(execFile)
const maxTextBytes = 64 * 1024
const maxWireBytes = 2 * 1024 * 1024
const runtimeMs = 10 * 60 * 1000
const coder = new TextDecoder('utf-8', { fatal: true })
const unavailable = '本机 Codex 受管轮次未完成。请核对本机的隔离环境和模型配置。'
const modelName = z.string().regex(/^[a-zA-Z0-9._:/-]{1,128}$/)
const reasoningEffort = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const profileSchema = z.strictObject({
  model: modelName,
  responsesUrl: z.string().max(2048),
  apiKey: z.string().min(1).max(1024).regex(/^[!-~]+$/).optional(),
})
type Profile = { model: string; endpoint: URL; apiKey?: string }
type LocalLogin = { authFile: string; model: string; effort?: string }
type Runtime = { executable: string; version: string }

/** A device setup failure that the loopback page can resolve with local sign-in. */
export class CodexLoginRequired extends Error {
  constructor() { super('请先在这台电脑上登录 Codex CLI，再回到工作台重新连接。') }
}

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error(unavailable)
}

function decodeRecord(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text)
  requireValid(value && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}

async function collect(stream: Readable, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    requireValid(size <= limit)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

const codexNamespaceEntrypoint = `
${localAgentBridge}
const {spawn, spawnSync} = require('node:child_process')
const codex = '/usr/bin/codex'
const version = spawnSync(codex, ['--version'], {encoding: 'utf8', timeout: 5000})
if (version.status !== 0 || version.stdout.trim() !== process.argv[2]) process.exit(1)
if (process.argv[1] === 'probe') process.exit(0)
listen(() => {
  const app = spawn(codex, ['app-server', '--listen', 'stdio://', '--strict-config'], {stdio: 'inherit'})
  app.on('error', () => process.exit(1))
  app.on('exit', code => process.exit(code ?? 1))
})
`

function modelConfig(profile: Profile | undefined, login?: LocalLogin) {
  const model = profile?.model ?? login?.model
  return `${model ? `model = ${JSON.stringify(model)}\n` : ''}
${login?.effort ? `model_reasoning_effort = ${JSON.stringify(login.effort)}\n` : ''}
model_provider = "${login ? 'openai' : 'loom'}"
${login ? 'cli_auth_credentials_store = "file"\nforced_login_method = "chatgpt"\n' : ''}
approval_policy = "never"
sandbox_mode = "read-only"
web_search = "disabled"
check_for_update_on_startup = false

[analytics]
enabled = false

[features]
shell_tool = false
shell_snapshot = false
goals = false
image_generation = false
multi_agent = false
apps = false
plugins = false
browser_use = false
unified_exec = false
code_mode_host = false
skill_search = false
skip_host_skill_discovery = true
view_image = false

${profile ? `
[model_providers.loom]
name = "Loom text"
base_url = "${localAgentProxy}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
` : ''}`
}

/** Temporary settings for the desktop runner, without inheriting local tools or plugins. */
export function desktopCodexConfig(login: LocalLogin) {
  return modelConfig(undefined, login)
}

async function desktopCodexAvailable() {
  try {
    const info = await stat(desktopCodex)
    if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022) !== 0 || await realpath(desktopCodex) !== desktopCodex) return false
    const { stdout } = await exec(desktopCodex, ['--version'], { timeout: 5000, maxBuffer: 4096, cwd: '/tmp' })
    return stdout.trim() === managedDesktopCodexVersion
  } catch {
    return false
  }
}

async function sandboxRuntime(useLocalLogin: boolean): Promise<Runtime> {
  requireValid(process.platform === 'linux' && process.arch === 'x64')
  const bundled = useLocalLogin && await desktopCodexAvailable()
  const installed = bundled ? desktopCodex : await realpath('/usr/bin/codex')
  const npmShim = '/usr/lib/node_modules/@openai/codex/bin/codex.js'
  const codex = installed === npmShim
    ? '/usr/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex'
    : installed
  requireValid(codex.startsWith('/usr/') && await realpath(codex) === codex)
  return { executable: codex, version: bundled ? managedDesktopCodexVersion : terminalVersion }
}

function sandbox<T>(
  runtime: Runtime, scratch: string, signal: AbortSignal, login: LocalLogin | undefined,
  execute?: (input: NodeJS.WritableStream, output: Readable) => Promise<T>,
  beforeStart?: (process: LocalProcessIdentity) => Promise<void>,
) {
  return localAgentSandbox({
    scratch,
    program: ['/usr/bin/node', '--eval', codexNamespaceEntrypoint, execute ? 'turn' : 'probe', runtime.version],
    mounts: [
      '--ro-bind', runtime.executable, '/usr/bin/codex',
      '--dir', '/state/codex', '--ro-bind', join(scratch, 'config.toml'), '/state/codex/config.toml',
      ...(login ? [
        '--ro-bind', login.authFile, '/state/codex/auth.json',
        '--ro-bind', '/etc/ssl/certs/ca-certificates.crt', '/etc/ssl/certs/ca-certificates.crt',
      ] : []),
    ],
    env: { CODEX_HOME: '/state/codex', ...(login && { HTTPS_PROXY: localAgentProxy }) },
  }, signal, execute, beforeStart)
}

const itemSchema = z.object({ type: z.enum(['userMessage', 'agentMessage', 'reasoning']), text: z.string().optional() })
const turnSchema = z.object({ id: z.uuid(), status: z.string() })

async function openAppServer(input: NodeJS.WritableStream, output: Readable) {
  const messages = readAgentLines(output)
  const resultSchema = z.strictObject({ id: z.number(), result: z.record(z.string(), z.unknown()), jsonrpc: z.string().optional() })
  let sequence = 0
  async function receive() {
    const message = await messages.next()
    requireValid(!message.done)
    const value = decodeRecord(message.value)
    requireValid(!(typeof value.method === 'string' && 'id' in value))
    if (value.method === 'item/completed' || value.method === 'item/started') {
      z.object({ item: itemSchema }).parse(value.params)
    }
    return value
  }
  function send(message: object) {
    input.write(`${JSON.stringify(message)}\n`)
  }
  async function call(method: string, params: object) {
    const id = ++sequence
    send({ id, method, params })
    for (;;) {
      const message = await receive()
      if (typeof message.method === 'string') continue
      const result = resultSchema.parse(message)
      requireValid(result.id === id)
      return result.result
    }
  }
  await call('initialize', {
    clientInfo: { name: 'loom_managed_worker', version: '1' },
    capabilities: { experimentalApi: false },
  })
  send({ method: 'initialized' })
  return { call, receive }
}

/** Keep a configured model and effort when the local account lists them. */
export function selectLocalCodexModel(config: unknown, catalog: unknown) {
  const selected = z.object({
    model: modelName.nullish(),
    model_provider: z.literal('openai').nullish(),
    model_reasoning_effort: z.string().nullish(),
    chatgpt_base_url: z.string().regex(/^https:\/\/chatgpt\.com\/backend-api\/?$/).nullish(),
  }).parse(config)
  const { data } = z.object({ data: z.array(z.object({
    model: modelName,
    isDefault: z.boolean(),
    defaultReasoningEffort: reasoningEffort,
    supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })),
  })).min(1) }).parse(catalog)
  const preferred = data.find(entry => entry.model === selected.model)
  const model = preferred ?? data.find(entry => entry.isDefault) ?? data[0]!
  const configuredEffort = reasoningEffort.safeParse(selected.model_reasoning_effort).data
  const effort = preferred && configuredEffort && model.supportedReasoningEfforts.some(entry => entry.reasoningEffort === configuredEffort)
    ? configuredEffort : model.defaultReasoningEffort
  return { model: model.model, effort }
}

export async function readLocalCodexLogin(executable: string, signal: AbortSignal, options?: {
  authFile: string
  readAuth: (file: string) => Promise<Buffer>
  cwd: string
}): Promise<LocalLogin> {
  const authFile = options?.authFile ?? resolve(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'auth.json')
  const checkFile = async () => {
    const bytes = await (options ? options.readAuth(authFile) : readPrivateFile(authFile, 64 * 1024))
      .catch(() => { throw new CodexLoginRequired() })
    bytes.fill(0)
  }
  await checkFile()
  const child = spawn(executable, ['app-server', '--listen', 'stdio://',
    '-c', 'features.plugins=false', '-c', 'features.apps=false', '-c', 'analytics.enabled=false',
  ], { cwd: options?.cwd ?? '/tmp', stdio: ['pipe', 'pipe', 'ignore'], signal, killSignal: 'SIGKILL', windowsHide: true })
  const closed = new Promise<void>(done => child.once('close', () => done()))
  child.on('error', () => {})
  child.stdin.on('error', () => {})
  try {
    // Only the native CLI checks its account and refreshes credentials. This process receives no task text.
    const { call } = await openAppServer(child.stdin, child.stdout)
    const { account } = await call('account/read', { refreshToken: false })
    if (!z.object({ type: z.literal('chatgpt') }).safeParse(account).success) throw new CodexLoginRequired()
    const { config } = await call('config/read', { includeLayers: false })
    const selected = selectLocalCodexModel(config, await call('model/list', { includeHidden: false, limit: 100 }))
    await checkFile()
    return { authFile, ...selected }
  } finally {
    child.kill('SIGKILL')
    await closed
  }
}

export async function managedCodexConversation(prompt: string, input: NodeJS.WritableStream, output: Readable, cwd = '/work') {
  requireValid(prompt.trim() && Buffer.byteLength(prompt) <= maxTextBytes)
  const { call, receive } = await openAppServer(input, output)
  const { thread } = await call('thread/start', { cwd, ephemeral: true })
  const { id: threadId } = z.object({ id: z.uuid(), cwd: z.string().refine(path => process.platform === 'win32'
    ? path.toLowerCase() === cwd.toLowerCase() : path === cwd), ephemeral: z.literal(true) }).parse(thread)
  const started = await call('turn/start', { threadId, input: [{ type: 'text', text: prompt, text_elements: [] }] })
  const turn = turnSchema.parse(started.turn)
  requireValid(turn.status === 'inProgress')
  let final: string | undefined
  for (;;) {
    const message = await receive()
    requireValid(typeof message.method === 'string')
    if (message.method === 'item/completed') {
      const item = z.object({ threadId: z.literal(threadId), turnId: z.literal(turn.id), item: itemSchema }).parse(message.params).item
      if (item.type === 'agentMessage') {
        requireValid(final === undefined && item.text?.trim() && Buffer.byteLength(item.text) <= maxTextBytes)
        final = item.text
      }
    }
    if (message.method === 'turn/completed') {
      const done = z.object({ threadId: z.literal(threadId), turn: turnSchema }).parse(message.params).turn
      requireValid(done.id === turn.id && done.status === 'completed' && final !== undefined)
      return final
    }
  }
}

const responseEvents = new Set([
  'response.created', 'response.queued', 'response.in_progress', 'response.completed',
  'response.output_item.added', 'response.output_item.done', 'response.output_text.delta', 'response.output_text.done',
  'response.content_part.added', 'response.content_part.done', 'response.output_text.annotation.added',
  'response.reasoning_summary_part.added', 'response.reasoning_summary_part.done',
  'response.reasoning_summary_text.delta', 'response.reasoning_summary_text.done',
  'response.reasoning_text.delta', 'response.reasoning_text.done',
])
const textItem = z.object({ type: z.enum(['message', 'reasoning']) })

function validateResponse(body: Buffer) {
  let completed = false
  for (const event of coder.decode(body).split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    if (!data || data === '[DONE]') continue
    const message = decodeRecord(data)
    requireValid(!completed && typeof message.type === 'string' && responseEvents.has(message.type))
    if (message.type.startsWith('response.output_item.')) textItem.parse(message.item)
    if (message.response !== undefined) {
      const response = z.object({ status: z.string(), output: z.array(textItem) }).parse(message.response)
      if (message.type === 'response.completed') {
        requireValid(response.status === 'completed')
        completed = true
      }
    }
  }
  requireValid(completed)
}

async function relay(profile: Profile, prompt: string, signal: AbortSignal, request: IncomingMessage) {
  requireValid(request.method === 'POST' && request.url === '/v1/responses' &&
    request.headers['content-type']?.split(';')[0] === 'application/json' && !request.headers['content-encoding'])
  const incoming = decodeRecord(coder.decode(await collect(request, maxWireBytes)))
  requireValid(incoming.model === profile.model && incoming.stream === true && Array.isArray(incoming.input))
  z.array(z.object({ type: z.literal('function'), name: z.literal('request_user_input') })).optional().parse(incoming.tools)
  const user = z.object({ role: z.literal('user'), content: z.array(z.object({ type: z.literal('input_text'), text: z.string() })) })
    .parse(incoming.input.at(-1))
  requireValid(user.content.length === 1 && user.content[0]?.text === prompt)
  const body = JSON.stringify({
    model: profile.model, stream: true, store: false, tools: [], tool_choice: 'none', max_output_tokens: 4096,
    input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }],
  })
  signal.throwIfAborted()
  const send = profile.endpoint.protocol === 'https:' ? httpsRequest : httpRequest
  const upstream = await new Promise<IncomingMessage>((resolve, reject) => {
    const call = send(profile.endpoint, {
      method: 'POST', agent: false, signal, rejectUnauthorized: true,
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(body), accept: 'text/event-stream',
        ...(profile.apiKey ? { authorization: `Bearer ${profile.apiKey}` } : {}),
      },
    }, resolve)
    call.once('error', reject)
    call.end(body)
  })
  try {
    requireValid(upstream.statusCode === 200 && upstream.headers['content-type']?.split(';')[0] === 'text/event-stream' &&
      !upstream.headers['content-encoding'])
    const response = await collect(upstream, maxWireBytes)
    validateResponse(response)
    signal.throwIfAborted()
    return response
  } finally {
    upstream.destroy()
  }
}

async function withScratch<T>(config: string, run: (scratch: string) => Promise<T>) {
  const scratch = await mkdtemp('/tmp/loom-codex-')
  try {
    await writeFile(join(scratch, 'config.toml'), config, { mode: 0o600, flag: 'wx' })
    return await run(scratch)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

function profileTransport(profile: Profile, prompt: string, signal: AbortSignal): Server {
  let sent = false
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 15_000, headersTimeout: 5000 }, (request, response) => {
    if (sent || signal.aborted) {
      response.writeHead(403).end()
      return
    }
    sent = true
    void relay(profile, prompt, signal, request).then(
      body => response.writeHead(200, { 'content-type': 'text/event-stream', 'content-length': body.length }).end(body),
      () => response.writeHead(502).end(),
    )
  })
  server.maxConnections = 2
  return server
}

async function readProfile(path: string, test?: { allowLoopbackHttp: true }): Promise<Profile> {
  const bytes = await readPrivateFile(path)
  let parsed: z.output<typeof profileSchema>
  try { parsed = profileSchema.parse(JSON.parse(coder.decode(bytes))) } finally { bytes.fill(0) }
  const endpoint = new URL(parsed.responsesUrl)
  requireValid((endpoint.protocol === 'https:' || (test?.allowLoopbackHttp && endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1')) &&
    !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash && endpoint.pathname.endsWith('/responses'))
  return { model: parsed.model, endpoint, apiKey: parsed.apiKey }
}

export async function loadManagedCodex(path?: string, test?: { allowLoopbackHttp: true }) {
  try {
    const profile = path ? await readProfile(path, test) : undefined
    const runtime = await sandboxRuntime(!profile)
    const login = profile ? undefined : await readLocalCodexLogin(runtime.executable, AbortSignal.timeout(15_000))
    await withScratch(modelConfig(profile, login), scratch => sandbox(runtime, scratch, AbortSignal.timeout(15_000), login))
    return {
      async run(prompt: string, signal: AbortSignal, beforeStart?: (process: LocalProcessIdentity) => Promise<void>): Promise<string> {
        requireValid(prompt.trim() && Buffer.byteLength(prompt) <= maxTextBytes)
        const finished = new AbortController()
        const active = AbortSignal.any([signal, AbortSignal.timeout(runtimeMs)])
        const relaySignal = AbortSignal.any([active, finished.signal])
        try {
          active.throwIfAborted()
          const currentLogin = profile ? undefined
            : await readLocalCodexLogin(runtime.executable, AbortSignal.any([active, AbortSignal.timeout(15_000)]))
          const draft = await withScratch(modelConfig(profile, currentLogin), async scratch => {
            const server = profile ? profileTransport(profile, prompt, relaySignal) : nativeTransport(['chatgpt.com'], relaySignal)
            try {
              await new Promise<void>((resolve, reject) => {
                server.on('error', reject)
                server.listen(join(scratch, 'provider.sock'), resolve)
              })
              const draft = await sandbox(runtime, scratch, active, currentLogin,
                (input, output) => managedCodexConversation(prompt, input, output), beforeStart)
              active.throwIfAborted()
              requireValid(draft !== undefined)
              return draft
            } finally {
              finished.abort()
              const closed = new Promise<void>(resolve => server.close(() => resolve()))
              server.closeAllConnections()
              await closed
            }
          })
          active.throwIfAborted()
          return draft
        } catch {
          active.throwIfAborted()
          throw new Error(unavailable)
        }
      },
    }
  } catch (error) {
    if (error instanceof CodexLoginRequired) throw error
    throw new Error(unavailable)
  }
}

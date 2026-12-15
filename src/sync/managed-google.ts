import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { Readable } from 'node:stream'
import { parseEnv } from 'node:util'
import { z } from 'zod'
import { personalAgentNames, type PersonalAgent } from '../personal-agent.ts'
import { antigravityKeyring, withAntigravityKeyring } from './antigravity-keyring.ts'
import { localAgentBridge, localAgentProxy, localAgentSandbox, nativeTransport, readAgentLines,
  type LocalAgentRunner } from './local-agent-sandbox.ts'
import { readPrivateFile } from './shared-context-client.ts'

type GoogleAgent = Exclude<PersonalAgent, 'codex'>
type SetupIssue = 'cli-missing' | 'cli-unsupported' | 'login-required' | 'connection-failed'

const version = { antigravity: '1.5.27', gemini: '0.73.0' } as const
const bin = { antigravity: 'agy', gemini: 'gemini' } as const
const maxTextBytes = 64 * 1024
const authHosts = ['oauth2.googleapis.com', 'www.googleapis.com']
const providerHosts: Record<GoogleAgent, string[]> = {
  antigravity: [...authHosts, 'cloudcode-pa.googleapis.com', 'daily-cloudcode-pa.googleapis.com'],
  gemini: [...authHosts, 'cloudcode-pa.googleapis.com', 'generativelanguage.googleapis.com'],
}

export const googleAgentSetupMessage = (agent: GoogleAgent, issue: SetupIssue) => {
  const name = personalAgentNames[agent]
  return {
    'cli-missing': `请先在这台电脑安装 ${name} CLI（${bin[agent]}），再回到偏好设置连接。`,
    'cli-unsupported': `当前连接器支持 ${name} CLI ${version[agent]}。请核对本机的 CLI 版本和隔离环境。`,
    'login-required': agent === 'antigravity' ? '请在本机打开 agy 登录 Antigravity，并确认系统钥匙串已解锁。'
      : '请在本机登录具有 Gemini CLI 使用权限的 Google 账号，再回到偏好设置连接。',
    'connection-failed': `${name} CLI 未通过连接检查。请先在本机命令行运行一次简单对话，确认账号和网络可用，然后重试。`,
  }[issue]
}

/** Local setup error with a safe browser message and no provider response details. */
export class GoogleAgentSetupError extends Error {
  constructor(readonly agent: GoogleAgent, readonly issue: SetupIssue) {
    super(googleAgentSetupMessage(agent, issue))
  }
}

async function trustedExecutable(agent: GoogleAgent) {
  const home = homedir()
  const dirs = [join(home, '.local/bin'), '/usr/local/bin', '/usr/bin',
    ...(process.env.PATH ?? '').split(':').filter(path => isAbsolute(path))]
  for (const dir of new Set(dirs)) {
    const executable = await realpath(join(dir, bin[agent])).catch(() => undefined)
    if (!executable) continue
    // A CLI may be installed in a user-owned npm prefix. It still runs only inside the sandbox.
    if (!(executable.startsWith('/usr/') || executable.startsWith(home + '/'))) continue
    const info = await stat(executable)
    if (!info.isFile() || (info.uid !== 0 && info.uid !== process.geteuid?.()) || (info.mode & 0o022) !== 0) continue
    if (agent === 'antigravity') return { command: ['/opt/agy'], mounts: ['--ro-bind', executable, '/opt/agy'] }
    if (!executable.endsWith('/node_modules/@google/gemini-cli/bundle/gemini.js')) continue
    const module = dirname(dirname(executable))
    return {
      command: ['/usr/bin/node', '--use-env-proxy', '/opt/gemini-cli/bundle/gemini.js'],
      mounts: ['--ro-bind', module, '/opt/gemini-cli'],
    }
  }
  throw new GoogleAgentSetupError(agent, 'cli-missing')
}

const googleNamespaceEntrypoint = `
${localAgentBridge}
const {spawn, spawnSync} = require('node:child_process')
const {existsSync, readFileSync} = require('node:fs')
const {parseEnv} = require('node:util')
const [expected, executable, launcher, ...args] = process.argv.slice(1)
const command = JSON.parse(launcher)
const result = spawnSync(executable, [...command, '--version'], {encoding: 'utf8', timeout: 5000, maxBuffer: 8192})
if (result.status !== 0 || result.stdout.trim() !== expected) process.exit(1)
if (!args.length) process.exit(0)
const authEnv = '/run/loom/gemini.env'
const env = existsSync(authEnv) ? {...process.env, ...parseEnv(readFileSync(authEnv, 'utf8'))} : process.env
listen(() => {
  const app = spawn(executable, [...command, ...args], {stdio: 'inherit', env})
  app.on('error', () => process.exit(1))
  app.on('exit', code => process.exit(code ?? 1))
}, 6)
`

const antigravitySettings = JSON.stringify({
  agentMode: '', toolPermission: 'strict', allowNonWorkspaceAccess: false, useG1Credits: false, notifications: false,
  permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)'] },
})
const geminiSettings = (selectedType: 'gemini-api-key' | 'oauth-personal') => JSON.stringify({
  security: { auth: { selectedType } }, tools: { core: [] }, telemetry: { enabled: false },
  general: { enableAutoUpdate: false, enableAutoUpdateNotification: false },
})
const geminiPolicy = '[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 999\n'

async function privateFile(path: string) {
  const bytes = await readPrivateFile(path, 64 * 1024).catch(() => undefined)
  if (!bytes) return
  bytes.fill(0)
  return path
}

async function geminiLogin(scratch: string) {
  const home = resolve(process.env.GEMINI_CLI_HOME ?? homedir(), '.gemini')
  const dotenv = await readPrivateFile(join(home, '.env'), 64 * 1024).catch(() => undefined)
  const config = dotenv ? parseEnv(dotenv.toString('utf8')) : {}
  dotenv?.fill(0)
  const key = process.env.GEMINI_API_KEY ?? config.GEMINI_API_KEY
  const validKey = z.string().regex(/^[A-Za-z0-9_\-]{10,256}$/).safeParse(key).data
  const project = process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT_ID ?? config.GOOGLE_CLOUD_PROJECT
  const projectId = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).safeParse(project).data
  const token = await privateFile(join(home, 'oauth_creds.json'))
  if (!validKey && !token) throw new GoogleAgentSetupError('gemini', 'login-required')
  const exactEnv = [
    ...(validKey ? [`GEMINI_API_KEY=${validKey}`] : []),
    ...(projectId ? [`GOOGLE_CLOUD_PROJECT=${projectId}`] : []),
  ].join('\n')
  // Only these settings enter the sandbox. Do not inherit custom endpoints, CLI plugins, or the user's shell environment.
  await writeFile(join(scratch, 'gemini.env'), exactEnv + '\n', { mode: 0o600, flag: 'wx' })
  await writeFile(join(scratch, 'settings.json'), geminiSettings(validKey ? 'gemini-api-key' : 'oauth-personal'), { mode: 0o600, flag: 'wx' })
  await writeFile(join(scratch, 'tools.toml'), geminiPolicy, { mode: 0o600, flag: 'wx' })
  return [
    '--dir', '/state/.gemini',
    '--ro-bind', join(scratch, 'settings.json'), '/state/.gemini/settings.json',
    ...(token && !validKey ? ['--ro-bind', token, '/state/.gemini/oauth_creds.json'] : []),
  ]
}

const streamEvent = z.record(z.string(), z.unknown())
const agyResult = z.object({ status: z.literal('SUCCESS'), response: z.string(), num_turns: z.literal(1) })
const agyInit = z.object({ cwd: z.literal('/work'), permission_mode: z.literal('strict') })
const agyStep = z.object({ step_type: z.enum(['user_input', 'agent_response', 'checkpoint', 'error_message']),
  tool_name: z.never().optional(), tool_info: z.never().optional(), subagent_info: z.never().optional() })
const textEvent = z.object({ role: z.enum(['assistant', 'user']), content: z.string(), delta: z.boolean().optional() })

/** Read only the final text from the native CLI protocol. A tool call invalidates the turn. */
export async function googleAgentResult(agent: GoogleAgent, output: Readable) {
  let text = '', started = false, done = false
  for await (const line of readAgentLines(output)) {
    const event = streamEvent.parse(JSON.parse(line))
    if (started && agent === 'antigravity' && event.event === 'step_update') {
      const { step_type: step } = agyStep.parse(event.step_update)
      // Antigravity may finish updating a checkpoint after reporting the turn result.
      if (done && step !== 'checkpoint' && step !== 'error_message') throw new GoogleAgentSetupError(agent, 'connection-failed')
      continue
    }
    if (done) throw new GoogleAgentSetupError(agent, 'connection-failed')
    if (!started) {
      if (agent === 'antigravity' && event.event === 'init') agyInit.parse(event.init)
      else if (agent !== 'gemini' || event.type !== 'init') throw new GoogleAgentSetupError(agent, 'connection-failed')
      started = true
      continue
    }
    if (agent === 'antigravity') {
      if (event.event !== 'result') throw new GoogleAgentSetupError(agent, 'connection-failed')
      text = agyResult.parse(event.result).response
      done = true
    } else if (event.type === 'result' && event.status === 'success') {
      done = true
    } else if (event.type === 'message') {
      const message = textEvent.parse(event)
      if (message.role === 'assistant') text = message.delta ? text + message.content : message.content
    } else {
      throw new GoogleAgentSetupError(agent, 'connection-failed')
    }
    if (Buffer.byteLength(text) > maxTextBytes) throw new GoogleAgentSetupError(agent, 'connection-failed')
  }
  if (!done || !text.trim()) throw new GoogleAgentSetupError(agent, 'connection-failed')
  return text
}

const agyArgs = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
  '--print-timeout', '590s', '--settings', '/run/loom/settings.json']
const geminiArgs = ['--output-format', 'stream-json', '--admin-policy', '/run/loom/tools.toml', '--extensions', 'none', '--prompt', '']

async function withScratch<T>(run: (scratch: string) => Promise<T>) {
  const scratch = await mkdtemp('/tmp/loom-agent-')
  try { return await run(scratch) }
  finally { await rm(scratch, { recursive: true, force: true }) }
}

export async function loadManagedGoogle(agent: GoogleAgent): Promise<LocalAgentRunner> {
  const runtime = await trustedExecutable(agent)
  const [executable, ...launcher] = runtime.command
  const program = (args: string[]) => ['/usr/bin/node', '--eval', googleNamespaceEntrypoint,
    version[agent], executable!, JSON.stringify(launcher), ...args]
  const libraries = agent === 'antigravity' ? ['libresolv.so.2', 'librt.so.1'] : []
  try {
    await withScratch(scratch => localAgentSandbox({ scratch, program: program([]), mounts: runtime.mounts, libraries }, AbortSignal.timeout(10_000)))
  } catch {
    throw new GoogleAgentSetupError(agent, 'cli-unsupported')
  }
  return { async run(prompt, signal, beforeStart) {
    if (!prompt.trim() || Buffer.byteLength(prompt) > maxTextBytes) throw new GoogleAgentSetupError(agent, 'connection-failed')
    const active = AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)])
    return withScratch(async scratch => {
      const antigravity = agent === 'antigravity'
      const loginFile = antigravity ? await privateFile(join(homedir(), '.gemini/antigravity-cli/antigravity-oauth-token')) : undefined
      const keyring = antigravity && !loginFile ? await antigravityKeyring(active) : undefined
      if (antigravity && !loginFile && !keyring) throw new GoogleAgentSetupError(agent, 'login-required')
      if (antigravity) await writeFile(join(scratch, 'settings.json'), antigravitySettings, { mode: 0o600, flag: 'wx' })
      const mounts = antigravity ? (loginFile ? [
        '--dir', '/state/.gemini/antigravity-cli',
        '--ro-bind', loginFile, '/state/.gemini/antigravity-cli/antigravity-oauth-token',
      ] : []) : await geminiLogin(scratch)
      return withAntigravityKeyring(keyring, scratch, active, async () => {
        const end = new AbortController()
        const relay = nativeTransport(providerHosts[agent], AbortSignal.any([active, end.signal]))
        try {
          await new Promise<void>((resolve, reject) => {
            relay.on('error', reject)
            relay.listen(join(scratch, 'provider.sock'), resolve)
          })
          const result = await localAgentSandbox({
            scratch, program: program(antigravity ? agyArgs : geminiArgs), libraries,
            mounts: [...runtime.mounts, ...mounts, '--ro-bind', '/etc/ssl/certs/ca-certificates.crt', '/etc/ssl/certs/ca-certificates.crt'],
            env: { HTTPS_PROXY: localAgentProxy, HTTP_PROXY: localAgentProxy, LANG: 'C.UTF-8',
              // The cwd is the connector's empty, read-only /work. No host project is mounted.
              ...(!antigravity && { GEMINI_CLI_TRUST_WORKSPACE: 'true' }),
              ...(keyring && { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/loom/keyring.sock' }) },
          }, active, async (input, output, exited) => {
            input.end(antigravity ? JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n' : prompt)
            const text = await googleAgentResult(agent, output)
            if (await exited !== 0) throw new GoogleAgentSetupError(agent, 'connection-failed')
            return text
          }, beforeStart)
          active.throwIfAborted()
          if (!result) throw new GoogleAgentSetupError(agent, 'connection-failed')
          return result
        } finally {
          end.abort()
          const closed = new Promise<void>(resolve => relay.close(() => resolve()))
          relay.closeAllConnections()
          await closed
        }
      })
    })
  } }
}

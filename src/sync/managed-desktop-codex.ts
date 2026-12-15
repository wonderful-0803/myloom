import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, open, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir, release } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'
import type { Duplex, Readable, Writable } from 'node:stream'
import { promisify } from 'node:util'
import type { WorkerProcess } from './codex-worker.ts'
import { DesktopAgentSetupError } from './desktop-agent-errors.ts'
import { nativeTransport, type LocalAgentRunner, type LocalProcessIdentity } from './local-agent-sandbox.ts'
import { CodexLoginRequired, desktopCodexConfig, managedCodexConversation, managedDesktopCodexVersion, readLocalCodexLogin } from './managed-codex.ts'
import { readPrivateFile } from './shared-context-client.ts'

const exec = promisify(execFile)
const asText = { encoding: 'utf8' as const, windowsHide: true, timeout: 5000, maxBuffer: 4096 }
export const windowsCodexProxyPort = 40766
const maxAuthBytes = 64 * 1024
type DesktopHost = { supervisor: string; dataDir: string; privateDirectory(path: string): Promise<void> }
type Program = { file: string; args: string[] }
type Container = { name: string; sid: string }
type TurnFiles = { home: string; work: string; temporary: string; binary: string; helper: string; policyHome?: string }

export function supportsManagedDesktopCodex(platform: string, arch: string, osRelease: string) {
  const [major, , build] = osRelease.split('.').map(Number)
  return platform === 'win32' && arch === 'x64' && major === 10 && (build ?? 0) >= 22000
    || platform === 'darwin' && arch === 'arm64' && (major ?? 0) >= 22
}

/** Windows file times and macOS process start times distinguish reused PIDs across restarts. */
export function desktopWorkerProcess(supervisor: string): WorkerProcess {
  return {
    async milliseconds() {
      const { stdout } = await exec(supervisor, ['clock'], asText)
      const value = Number(stdout.trim())
      if (!/^\d+$/.test(stdout.trim()) || !Number.isSafeInteger(value)) throw new DesktopAgentSetupError('desktop-isolation-failed')
      return value
    },
    async identity(pid) {
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new DesktopAgentSetupError('desktop-isolation-failed')
      try {
        const { stdout } = await exec(supervisor, ['identity', String(pid)], asText)
        const startTicks = stdout.trim()
        if (!/^\d{1,24}$/.test(startTicks)) throw new DesktopAgentSetupError('desktop-isolation-failed')
        return { pid, startTicks }
      } catch (error) {
        if ((error as { code?: unknown }).code === 3) return
        throw new DesktopAgentSetupError('desktop-isolation-failed')
      }
    },
  }
}

function systemDirectory() {
  const root = process.env.SystemRoot ?? 'C:\\Windows'
  if (!/^[A-Za-z]:\\[^\\/]+$/.test(root)) throw new DesktopAgentSetupError('desktop-isolation-failed')
  return root
}

async function appContainer(supervisor: string): Promise<Container> {
  const { stdout: user } = await exec(supervisor, ['user-sid'], asText)
  if (!/^S-1-(?:\d+-){1,14}\d+$/.test(user.trim())) throw new DesktopAgentSetupError('desktop-isolation-failed')
  const name = 'loom.codex.' + createHash('sha256').update(user.trim()).digest('hex').slice(0, 24)
  const { stdout } = await exec(supervisor, ['app-sid', name], asText)
  const sid = stdout.trim()
  if (!/^S-1-15-2-(?:\d+-){6}\d+$/.test(sid)) throw new DesktopAgentSetupError('desktop-isolation-failed')
  return { name, sid }
}

async function allowContainer(directory: string, container: Container, write: boolean) {
  await exec(join(systemDirectory(), 'System32', 'icacls.exe'),
    [directory, '/grant:r', `*${container.sid}:(OI)(CI)${write ? 'M' : 'RX'}`], asText)
}

async function verifyContainerNetwork(supervisor: string, signal: AbortSignal) {
  const shell = join(systemDirectory(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  await exec(shell, ['-NoProfile', '-NonInteractive', '-File', join(dirname(supervisor), 'windows-agent-network.ps1'), '-Check'],
    { ...asText, timeout: 12_000, signal }).catch(() => { throw new DesktopAgentSetupError('desktop-windows-network') })
}

async function isNativeBinary(path: string, windows: boolean) {
  const info = await lstat(path)
  if (!info.isFile() || info.size < 4096) return false
  if (windows ? !/^[A-Za-z]:[\\/]/.test(path) || !basename(path).toLowerCase().endsWith('.exe')
    : (info.uid !== 0 && info.uid !== process.getuid?.()) || (info.mode & 0o6022) !== 0) return false
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const header = Buffer.alloc(windows ? 64 : 8)
    await file.read(header, 0, header.length, 0)
    if (windows) {
      const offset = header.readUInt32LE(60)
      if (header.readUInt16LE(0) !== 0x5a4d || offset > info.size - 6) return false
      await file.read(header, 0, 6, offset)
      return header.readUInt32LE(0) === 0x4550 && header.readUInt16LE(4) === 0x8664
    }
    return header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(4) === 0x0100000c
      || [0xcafebabe, 0xcafebabf].includes(header.readUInt32BE(0))
  } finally { await file.close() }
}

async function findCodex(cwd: string, signal: AbortSignal) {
  const windows = process.platform === 'win32'
  const suffix = windows ? 'codex.exe' : 'codex'
  const platformPkg = windows ? 'codex-win32-x64' : 'codex-darwin-arm64'
  const triple = windows ? 'x86_64-pc-windows-msvc' : 'aarch64-apple-darwin'
  const native = (root: string) => join(root, 'vendor', triple)
  const paths = (process.env.PATH ?? '').split(delimiter).map(value => value.replace(/^"(.*)"$/, '$1')).filter(isAbsolute)
  if (windows) paths.push(join(homedir(), 'AppData', 'Roaming', 'npm'))
  else paths.push('/Applications/Codex.app/Contents/Resources', join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin')
  for (const dir of new Set(paths)) {
    const moduleRoots = [join(dir, 'node_modules'), join(dirname(dir), 'lib', 'node_modules')]
    const candidates = [join(dir, suffix)]
    for (const modules of moduleRoots) {
      const roots = [join(modules, '@openai', platformPkg), join(modules, '@openai', 'codex'),
        join(modules, '@openai', 'codex', 'node_modules', '@openai', platformPkg)]
      candidates.push(...roots.flatMap(root => [join(native(root), 'bin', suffix), join(native(root), 'codex', suffix)]))
    }
    for (const candidate of candidates) {
      signal.throwIfAborted()
      const path = await realpath(candidate).catch(() => undefined)
      if (!path || !await isNativeBinary(path, windows).catch(() => false)) continue
      const version = await exec(path, ['--version'], { ...asText, cwd, signal }).catch(() => undefined)
      if (version?.stdout.trim() === managedDesktopCodexVersion) return path
    }
  }
  throw new DesktopAgentSetupError('desktop-codex-missing')
}

/** The pinned Codex sandbox launcher applies Seatbelt to the entire child. */
export function seatbeltCodexPolicy(files: TurnFiles, loginFile: string) {
  const path = (value: string) => JSON.stringify(value)
  return `default_permissions = "loom-worker"

[features]
network_proxy = true

[shell_environment_policy]
include_only = ["HOME", "CODEX_HOME", "TMPDIR", "PATH", "SSL_CERT_FILE", "SSL_CERT_DIR"]

[permissions.loom-worker.filesystem]
":minimal" = "read"
${path(files.binary)} = "read"
${path(files.helper)} = "read"
${path(files.work)} = "read"
${path(loginFile)} = "read"
${path(files.home)} = "write"
${path(files.temporary)} = "write"

[permissions.loom-worker.network]
enabled = true
allow_local_binding = false
allow_upstream_proxy = false
enable_socks5 = false

[permissions.loom-worker.network.domains]
"chatgpt.com" = "allow"
`
}

async function supervised<T>(host: DesktopHost, clock: WorkerProcess, files: TurnFiles, program: Program, signal: AbortSignal,
  container?: Container, proxy?: string,
  execute?: (input: Writable, output: Readable) => Promise<T>, beforeStart?: (identity: LocalProcessIdentity) => Promise<void>,
) {
  signal.throwIfAborted()
  const owner = await clock.identity(process.pid)
  if (!owner) throw new DesktopAgentSetupError('desktop-isolation-failed')
  const windows = process.platform === 'win32'
  const win = windows ? systemDirectory() : undefined
  const child = spawn(host.supervisor, [
    ...(container ? ['run-container', container.name] : ['run']),
    String(owner.pid), owner.startTicks, program.file, ...program.args,
  ], { cwd: files.work, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore', 'pipe'], env: {
    HOME: files.home, CODEX_HOME: files.policyHome ?? files.home, TEMP: files.temporary, TMP: files.temporary, TMPDIR: files.temporary,
    PATH: win ? join(win, 'System32') : '/usr/bin:/bin',
    ...(win && { SystemRoot: win, WINDIR: win, USERPROFILE: files.home, LOCALAPPDATA: files.home, APPDATA: files.home }),
    ...(proxy && { HTTPS_PROXY: proxy, HTTP_PROXY: proxy }),
  } })
  const reaped = new Promise<number | null>(done => {
    child.once('error', () => done(null))
    child.once('close', done)
  })
  const control = child.stdio[3] as Duplex
  const stdin = child.stdin!, stdout = child.stdout!
  const stop = () => { control.end(); stdin.end() }
  control.on('error', () => {})
  stdin.on('error', () => {})
  stdout.on('error', () => {})
  signal.addEventListener('abort', stop, { once: true })
  try {
    if (beforeStart) {
      const identity = child.pid && await clock.identity(child.pid)
      if (!identity) throw new DesktopAgentSetupError('desktop-isolation-failed')
      await beforeStart(identity)
    }
    signal.throwIfAborted()
    stdin.write('L')
    if (execute) return await execute(stdin, stdout)
    if (await reaped !== 0) throw new DesktopAgentSetupError('desktop-isolation-failed')
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
    stdout.resume()
    await reaped
    control.destroy()
    stdin.destroy()
    stdout.destroy()
  }
}

/** Runs one tool-free native Codex turn in the current desktop user's isolated environment. */
export async function loadManagedDesktopCodex(host: DesktopHost, clock: WorkerProcess, lifetime: AbortSignal): Promise<LocalAgentRunner> {
  if (!supportsManagedDesktopCodex(process.platform, process.arch, release()) || !isAbsolute(host.supervisor))
    throw new DesktopAgentSetupError('desktop-isolation-failed')
  await host.privateDirectory(host.dataDir)
  const windows = process.platform === 'win32'
  const initial = AbortSignal.any([lifetime, AbortSignal.timeout(15_000)])
  const executable = await findCodex(host.dataDir, initial)
  const container = windows ? await appContainer(host.supervisor) : undefined
  const loginHome = process.env.CODEX_HOME ?? join(homedir(), '.codex')
  if (!isAbsolute(loginHome)) throw new CodexLoginRequired()
  const authFile = join(await realpath(loginHome).catch(() => { throw new CodexLoginRequired() }), 'auth.json')
  const readAuth = async (file: string) => {
    if (!windows) return readPrivateFile(file, maxAuthBytes)
    const { stdout } = await exec(host.supervisor, ['read-login', file], { ...asText, encoding: 'buffer', maxBuffer: maxAuthBytes })
    return stdout
  }
  const loadLogin = (signal: AbortSignal) => readLocalCodexLogin(executable, AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    { authFile, readAuth, cwd: host.dataDir })
  await loadLogin(initial)

  return { async run(prompt, signal, beforeStart) {
    const active = AbortSignal.any([lifetime, signal, AbortSignal.timeout(10 * 60_000)])
    const login = await loadLogin(active)
    if (container) await verifyContainerNetwork(host.supervisor, active)
    const root = await realpath(await mkdtemp(join(host.dataDir, 'turn-')))
    const bin = join(root, 'bin')
    const files = { home: join(root, 'home'), work: join(root, 'work'), temporary: join(root, 'tmp'),
      binary: windows ? join(bin, 'codex.exe') : executable, helper: windows ? join(bin, 'probe.exe') : host.supervisor,
      policyHome: windows ? undefined : join(root, 'policy') }
    const canary = join(host.dataDir, '.sandbox-probe-' + randomBytes(12).toString('hex'))
    const forbidden = ['127.0.0.1', '::1'].map(address => ({ address, server: createServer(socket => socket.destroy()) }))
    const closeRelay = new AbortController()
    const proxyKey = windows ? randomBytes(24).toString('hex') : undefined
    const expectedHeader = 'Basic ' + Buffer.from('loom:' + proxyKey).toString('base64')
    const proxy = windows ? nativeTransport(['chatgpt.com'], AbortSignal.any([active, closeRelay.signal]), header => header === expectedHeader) : undefined
    try {
      await host.privateDirectory(root)
      await Promise.all([files.home, files.work, files.temporary, files.policyHome ?? bin].map(dir => mkdir(dir, { mode: 0o700 })))
      if (container) {
        await Promise.all([copyFile(executable, files.binary), copyFile(host.supervisor, files.helper)])
        await allowContainer(root, container, false)
        await allowContainer(files.home, container, true)
        await allowContainer(files.temporary, container, true)
      }
      const auth = join(files.home, 'auth.json')
      if (files.policyHome) {
        await symlink(login.authFile, auth)
        await writeFile(join(files.policyHome, 'config.toml'), seatbeltCodexPolicy(files, login.authFile), { flag: 'wx', mode: 0o600 })
      } else {
        const bytes = await readAuth(login.authFile).catch(() => { throw new CodexLoginRequired() })
        try { await writeFile(auth, bytes, { flag: 'wx', mode: 0o600 }) }
        finally { bytes.fill(0) }
      }
      await writeFile(join(files.home, 'config.toml'), desktopCodexConfig(login), { flag: 'wx', mode: 0o600 })
      await writeFile(canary, 'Loom isolation check', { flag: 'wx', mode: 0o600 })
      const listen = (server: ReturnType<typeof createServer>, host: string, port: number) => new Promise<void>((done, failed) => {
        server.once('error', failed)
        server.listen({ port, host, exclusive: true }, done)
      })
      for (const { server, address } of forbidden) await listen(server, address, 0)
      if (proxy) await listen(proxy, '127.0.0.1', windowsCodexProxyPort)
      const ports = forbidden.map(({ server }) => {
        const address = server.address()
        if (!address || typeof address === 'string') throw new DesktopAgentSetupError('desktop-isolation-failed')
        return String(address.port)
      })
      const command = (file: string, args: string[]): Program => container ? { file, args }
        : { file: executable, args: ['sandbox', '--permission-profile', 'loom-worker', '--cd', files.work,
          '--', '/usr/bin/env', `CODEX_HOME=${files.home}`, file, ...args] }
      const proxyUrl = proxyKey && `http://loom:${proxyKey}@127.0.0.1:${windowsCodexProxyPort}`
      await supervised(host, clock, files, command(files.helper, ['probe', canary, ...ports]),
        AbortSignal.any([active, AbortSignal.timeout(8000)]), container, proxyUrl)
      const result = await supervised(host, clock, files, command(files.binary, ['app-server', '--listen', 'stdio://', '--strict-config']),
        active, container, proxyUrl, (input, output) => managedCodexConversation(prompt, input, output, files.work), beforeStart)
      if (typeof result !== 'string') throw new DesktopAgentSetupError('desktop-model-failed')
      return result
    } finally {
      closeRelay.abort()
      await Promise.all(forbidden.map(({ server }) => new Promise<void>(done => server.close(() => done()))))
      if (proxy) {
        proxy.closeAllConnections()
        await new Promise<void>(done => proxy.close(() => done()))
      }
      await Promise.all([rm(root, { recursive: true, force: true }), rm(canary, { force: true })])
    }
  } }
}

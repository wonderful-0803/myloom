import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { connect } from 'node:net'
import type { Readable, Writable } from 'node:stream'

const unavailable = '本机 Agent 的隔离环境未能启动。'
const coder = new TextDecoder('utf-8', { fatal: true })
export const localAgentProxyPort = 38177
export const localAgentProxy = `http://127.0.0.1:${localAgentProxyPort}`
export interface LocalProcessIdentity { pid: number; startTicks: string }
export interface LocalAgentRunner {
  run(prompt: string, signal: AbortSignal, beforeStart?: (process: LocalProcessIdentity) => Promise<void>): Promise<string>
}

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error(unavailable)
}

function decodeRecord(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text)
  requireValid(value && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}

const libraries = ['libc.so.6', 'libdl.so.2', 'libgcc_s.so.1', 'libm.so.6', 'libpthread.so.0', 'libstdc++.so.6']

function localAgentMounts(extra: string[] = []) {
  requireValid(process.platform === 'linux' && process.arch === 'x64')
  const libraryDir = '/usr/lib/x86_64-linux-gnu'
  return [
    '--ro-bind', '/usr/bin/node', '/usr/bin/node',
    '--ro-bind', `${libraryDir}/ld-linux-x86-64.so.2`, '/lib64/ld-linux-x86-64.so.2',
    ...[...libraries, ...extra].flatMap(name => ['--ro-bind', `${libraryDir}/${name}`, `/lib/x86_64-linux-gnu/${name}`]),
  ]
}

// This runs inside the new network namespace. The only outbound socket is the provider relay.
export const localAgentBridge = `
const {createServer, connect} = require('node:net')
const server = createServer(client => {
  const relay = connect('/run/loom/provider.sock')
  client.on('error', () => relay.destroy())
  relay.on('error', () => client.destroy())
  client.on('close', () => relay.destroy())
  relay.on('close', () => client.destroy())
  client.pipe(relay).pipe(client)
})
server.on('error', () => process.exit(1))
function listen(start, maxConnections = 2) {
  server.maxConnections = maxConnections
  server.listen(${localAgentProxyPort}, '127.0.0.1', start)
}
`

// x86_64 seccomp, installed by bubblewrap before starting any code in the sandbox.
// Reject alternate ABIs and socket families that can bypass the network namespace, such as AF_VSOCK.
const socketPolicy = Buffer.from(Uint32Array.of(
  0x20, 4,                          // seccomp_data.arch
  0x00010015, 0xc000003e,           // AUDIT_ARCH_X86_64 or kill
  0x06, 0x80000000,
  0x20, 0,                          // seccomp_data.nr
  0x01000035, 0x40000000,            // x32 syscall bit
  0x06, 0x80000000,
  0x05000015, 41,                    // socket
  0x20, 16,                         // seccomp_data.args[0]
  0x00030015, 1,                     // AF_UNIX
  0x00020015, 2,                     // AF_INET
  0x00010015, 10,                    // AF_INET6
  0x06, 0x00050001,                 // SECCOMP_RET_ERRNO | EPERM
  0x06, 0x7fff0000,                 // SECCOMP_RET_ALLOW
).buffer)

export async function localAgentSandbox<T>(
  launch: { scratch: string; program: string[]; mounts?: string[]; env?: Record<string, string>; libraries?: string[] },
  signal: AbortSignal,
  execute?: (input: Writable, output: Readable, exit: Promise<number | null>) => Promise<T>,
  beforeStart?: (process: LocalProcessIdentity) => Promise<void>,
): Promise<T | undefined> {
  signal.throwIfAborted()
  const child = spawn('/usr/bin/bwrap', [
    '--unshare-all', '--unshare-user', '--disable-userns', '--as-pid-1',
    '--new-session', '--die-with-parent', '--cap-drop', 'ALL',
    '--clearenv', '--setenv', 'HOME', '/state',
    '--setenv', 'PATH', '/usr/bin', '--setenv', 'TMPDIR', '/tmp',
    ...Object.entries(launch.env ?? {}).flatMap(([name, value]) => ['--setenv', name, value]),
    ...localAgentMounts(launch.libraries),
    '--proc', '/proc', '--remount-ro', '/proc', '--dev', '/dev',
    '--size', '16777216', '--tmpfs', '/tmp',
    '--size', '33554432', '--perms', '0700', '--tmpfs', '/state',
    '--ro-bind', launch.scratch, '/run/loom',
    ...(launch.mounts ?? []),
    '--dir', '/work', '--chdir', '/work', '--remount-ro', '/',
    '--json-status-fd', '3', '--seccomp', '4', '--block-fd', '5',
    '--', ...launch.program,
  ], { cwd: '/tmp', env: {}, stdio: ['pipe', 'pipe', 'ignore', 'pipe', 'pipe', 'pipe'] })
  const reaped = new Promise<number | null>(resolve => {
    child.once('exit', resolve)
    child.once('error', () => resolve(null))
  })
  child.stdin!.on('error', () => {})
  const stdio: readonly (Readable | Writable | null | undefined)[] = child.stdio
  const status = stdio[3] as Readable
  const policy = stdio[4] as Writable
  const namespaceStartGate = stdio[5] as Writable
  policy.on('error', () => {})
  namespaceStartGate.on('error', () => {})
  policy.end(socketPolicy)
  let initPid: number | undefined
  const stop = () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    if (initPid === undefined) {
      child.kill('SIGKILL')
      return
    }
    // bwrap waits for namespace PID 1. The kernel terminates and reaps its descendants.
    try { process.kill(initPid, 'SIGKILL') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL')
    }
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    const line = await Promise.race([readAgentLines(status, 4096).next(), reaped.then(() => { throw new Error(unavailable) })])
    requireValid(!line.done)
    const pid = decodeRecord(line.value)['child-pid']
    requireValid(typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1)
    initPid = pid
    if (beforeStart) {
      const identity = await localProcessIdentity(pid)
      requireValid(identity)
      await beforeStart(identity)
    }
    signal.throwIfAborted()
    status.resume()
    namespaceStartGate.end()
    if (execute) return await execute(child.stdin!, child.stdout!, reaped)
    requireValid(await reaped === 0)
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
    await reaped
    child.stdin?.destroy()
    child.stdout?.destroy()
    status.destroy()
    policy.destroy()
    namespaceStartGate.destroy()
  }
}

/** Uses Linux PID start ticks to distinguish a recorded process from a later process with the same PID. */
export async function localProcessIdentity(pid: number): Promise<LocalProcessIdentity | undefined> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    if (fields[0] === 'Z' || fields[0] === 'X') return
    const startTicks = fields[19]
    requireValid(!!startTicks && /^\d+$/.test(startTicks))
    return { pid, startTicks }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
}

export async function* readAgentLines(stream: Readable, limit = 2 * 1024 * 1024) {
  let bytes = 0
  let remaining = Buffer.alloc(0)
  for await (const chunk of stream) {
    bytes += chunk.length
    requireValid(bytes <= limit)
    remaining = Buffer.concat([remaining, chunk])
    let end: number
    while ((end = remaining.indexOf(10)) !== -1) {
      const line = coder.decode(remaining.subarray(0, end))
      remaining = remaining.subarray(end + 1)
      yield line
    }
  }
  requireValid(remaining.length === 0)
}

/** Allows the isolated CLI to use its native ChatGPT transport through a TLS tunnel to the allowed provider hosts. */
export function nativeTransport(hosts: readonly string[], signal: AbortSignal, authorize?: (header: string | undefined) => boolean): Server {
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 15_000, headersTimeout: 5000 },
    (_request, response) => response.writeHead(403).end())
  server.on('connect', (request, client, head) => {
    const host = hosts.find(allowed => request.url === allowed + ':443')
    if (!host || signal.aborted || (authorize && !authorize(request.headers['proxy-authorization']))) { client.destroy(); return }
    const upstream = connect({ host, port: 443 })
    const close = () => { upstream.destroy(); client.destroy() }
    signal.addEventListener('abort', close, { once: true })
    client.on('error', close)
    upstream.on('error', close)
    upstream.once('close', close)
    client.once('close', () => {
      signal.removeEventListener('abort', close)
      upstream.destroy()
    })
    upstream.setTimeout(15_000, close)
    upstream.once('connect', () => {
      upstream.setTimeout(0)
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      client.pipe(upstream).pipe(client)
    })
  })
  server.maxConnections = 4
  return server
}

import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, rm } from 'node:fs/promises'
import { release } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { codexWorkerConnectUrl } from '../app/codex-worker-types.ts'
import { codexWorkerConnector, type WorkerConsent, type WorkerFiles } from './codex-worker.ts'
import { DesktopAgentSetupError } from './desktop-agent-errors.ts'
import { desktopWorkerProcess, loadManagedDesktopCodex, supportsManagedDesktopCodex } from './managed-desktop-codex.ts'
import { CodexLoginRequired } from './managed-codex.ts'
import { createTopicPreviewServer } from './shared-context-browser.ts'
import { projectOrigin } from './team-project-client.ts'

interface DesktopPairingOptions {
  origin: string
  ca?: string
  supervisor: string
  dataDir: string
  privateDirectory(path: string): Promise<void>
  encrypt(text: string): Buffer
  decrypt(data: Buffer): string
  confirm(group: string, member: string, origin: string, signal: AbortSignal): Promise<boolean>
}

function samePath(first: string, second: string) {
  return process.platform === 'win32' ? first.toLowerCase() === second.toLowerCase() : first === second
}

/** Preserve the HTTPS pairing protocol while storing desktop device credentials with OS-backed encryption. */
export function desktopWorkerFiles(options: Pick<DesktopPairingOptions, 'privateDirectory' | 'encrypt' | 'decrypt'>): WorkerFiles {
  return {
    ensureDirectory: options.privateDirectory,
    encode: options.encrypt,
    async read(path, maxBytes = 4 * 1024) {
      if (!isAbsolute(path)) throw new DesktopAgentSetupError('desktop-isolation-failed')
      const named = await lstat(path)
      if (!named.isFile() || named.nlink !== 1 || !samePath(await realpath(path), path)) throw new DesktopAgentSetupError('desktop-isolation-failed')
      const opened = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      // OS encryption adds a header and can expand the encoded bytes.
      const sealed = Buffer.alloc(maxBytes * 4 + 4097)
      try {
        const info = await opened.stat()
        if (!info.isFile() || named.dev !== info.dev || named.ino !== info.ino || info.size >= sealed.length || info.nlink !== 1)
          throw new DesktopAgentSetupError('desktop-isolation-failed')
        let offset = 0
        while (offset < sealed.length) {
          const { bytesRead } = await opened.read(sealed, offset, sealed.length - offset, offset)
          if (!bytesRead) break
          offset += bytesRead
        }
        if (offset === sealed.length || offset !== info.size) throw new DesktopAgentSetupError('desktop-isolation-failed')
        const text = Buffer.from(options.decrypt(sealed.subarray(0, offset)))
        if (text.length <= maxBytes) return text
        text.fill(0)
        throw new DesktopAgentSetupError('desktop-isolation-failed')
      } finally {
        sealed.fill(0)
        await opened.close()
      }
    },
  }
}

/** Start the same one-use pairing page as Linux, with a native desktop confirmation. */
export async function startDesktopPersonalAgent(options: DesktopPairingOptions) {
  const origin = projectOrigin(options.origin)
  if (!origin || !supportsManagedDesktopCodex(process.platform, process.arch, release()))
    throw new DesktopAgentSetupError('desktop-isolation-failed')
  await options.privateDirectory(options.dataDir)
  const dataDir = await realpath(options.dataDir)
  if (!samePath(dataDir, options.dataDir)) throw new DesktopAgentSetupError('desktop-isolation-failed')
  if (process.platform === 'darwin') {
    const info = await lstat(dataDir)
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
      throw new DesktopAgentSetupError('desktop-isolation-failed')
  }
  // The previous desktop instance has exited. A Windows Job destroys its child
  // when the supervisor exits, and the macOS watcher reaps its worker group.
  for (const entry of await readdir(dataDir, { withFileTypes: true })) {
    if (entry.isDirectory() && /^turn-[a-zA-Z0-9]{6}$/.test(entry.name)) await rm(join(dataDir, entry.name), { recursive: true, force: true })
    if (entry.isFile() && /^\.sandbox-probe-[a-f0-9]{24}$/.test(entry.name)) await rm(join(dataDir, entry.name), { force: true })
  }
  const host = { ...options, dataDir }
  const lifetime = new AbortController()
  const clock = desktopWorkerProcess(host.supervisor)
  await clock.milliseconds()
  const confirm: WorkerConsent = (group, member, _useLocalLogin, agent, signal) => {
    if (agent !== 'codex') throw new DesktopAgentSetupError('desktop-codex-only')
    return options.confirm(group, member, origin.origin, signal)
  }
  const worker = codexWorkerConnector({ origin, dataDir, ca: options.ca, local: {
    confirm,
    process: clock,
    files: desktopWorkerFiles(options),
    load: agent => {
      if (agent !== 'codex') throw new DesktopAgentSetupError('desktop-codex-only')
      return loadManagedDesktopCodex(host, clock, lifetime.signal)
    },
    async verify(runner, signal) {
      try {
        await runner.run('Reply with the single word ready.', AbortSignal.any([signal, AbortSignal.timeout(55_000)]))
      } catch (error) {
        if (error instanceof CodexLoginRequired || error instanceof DesktopAgentSetupError) throw error
        throw new DesktopAgentSetupError('desktop-model-failed')
      }
    },
  } }, lifetime.signal)
  let pairing: Promise<boolean> | undefined
  const server = createTopicPreviewServer(undefined, undefined, async code => {
    pairing = worker.connect(code)
    try { return await pairing }
    finally { pairing = undefined }
  })
  await new Promise<void>((done, failed) => {
    server.once('error', failed)
    server.listen({ host: '127.0.0.1', port: Number(new URL(codexWorkerConnectUrl).port), exclusive: true }, done)
  })
  const serving = worker.serve()
  return {
    async stop() {
      lifetime.abort()
      server.closeAllConnections()
      await Promise.all([serving, pairing?.catch(() => false), new Promise<void>(done => server.close(() => done()))])
    },
  }
}

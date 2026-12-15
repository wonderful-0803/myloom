import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { hostname, type as systemName } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { z } from 'zod'
import { codexWorkerDevicePath, codexWorkerOffer, codexWorkerRequest, codexWorkerResult, codexWorkerSecret, codexWorkerSetup, personalAgentSchema,
  codexWorkerSetupPath, type CodexWorkerOffer, type CodexWorkerRequest, type CodexWorkerResult } from '../app/codex-worker-types.ts'
import { personalAgentNames, type PersonalAgent } from '../personal-agent.ts'
import { localProcessIdentity, type LocalAgentRunner, type LocalProcessIdentity } from './local-agent-sandbox.ts'
import { CodexLoginRequired, loadManagedCodex } from './managed-codex.ts'
import { GoogleAgentSetupError, loadManagedGoogle } from './managed-google.ts'
import { DesktopAgentSetupError } from './desktop-agent-errors.ts'
import { readPrivateFile } from './shared-context-client.ts'
import { ProjectResponseError, requestTeamProject } from './team-project-client.ts'

const exec = promisify(execFile)
const privateToken = z.strictObject({ origin: z.string(), token: codexWorkerSecret, agent: personalAgentSchema.optional() })
const pollResponse = z.strictObject({ offer: codexWorkerOffer.optional() })
const leaseResponse = z.strictObject({ validForMs: z.int().positive().max(45_000) })
const receipt = z.strictObject({ accepted: z.literal(true) })
const processIdentity = z.strictObject({ pid: z.int().positive(), startTicks: z.string().regex(/^\d+$/) })
const launchRecord = z.strictObject({ action: z.literal('launching'), id: codexWorkerSecret, attempt: z.uuid(),
  boot: z.uuid().optional(), owner: processIdentity, namespace: processIdentity.optional() })
const savedReceipt = privateToken.extend({ request: z.union([codexWorkerRequest, launchRecord]) })
type Receipt = Extract<CodexWorkerRequest, { action: 'finish' | 'stopped' }>
type LaunchRecord = z.infer<typeof launchRecord>
type SaveReceipt = (value: Receipt | LaunchRecord | null) => Promise<void>
export interface WorkerProcess {
  milliseconds(): Promise<number>
  identity(pid: number): Promise<LocalProcessIdentity | undefined>
  bootId?(): Promise<string>
}
export interface WorkerFiles {
  ensureDirectory(dir: string): Promise<void>
  read(path: string, maxBytes?: number): Promise<Buffer>
  encode(text: string): string | Buffer
}
export type WorkerConsent = (group: string, member: string, useLocalLogin: boolean, agent: PersonalAgent, signal: AbortSignal) => Promise<boolean>
type Host = {
  origin: URL
  dataDir: string
  profile?: string
  ca?: string
  local?: {
    process: WorkerProcess
    files: WorkerFiles
    confirm: WorkerConsent
    load(agent: PersonalAgent): Promise<LocalAgentRunner>
    verify?(runner: LocalAgentRunner, signal: AbortSignal): Promise<void>
  }
}

async function ensurePrivateDir(dir: string) {
  if (!isAbsolute(dir) || !process.geteuid) throw new Error('Codex Worker needs a private local directory.')
  await mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
  const info = await lstat(dir)
  if (!info.isDirectory() || info.uid !== process.geteuid() || (info.mode & 0o077) !== 0 || await realpath(dir) !== dir)
    throw new Error('Codex Worker needs a private local directory.')
}

async function readConnection(file: string, files: WorkerFiles) {
  const data = await files.read(file)
  try { return privateToken.parse(JSON.parse(data.toString('utf8'))) }
  finally { data.fill(0) }
}

async function consent(group: string, member: string, useLocalLogin: boolean, agent: PersonalAgent, signal: AbortSignal) {
  try {
    const name = personalAgentNames[agent]
    const model = useLocalLogin ? `\n\n后台任务会使用这台电脑当前登录的 ${name} 账号和用量。\n连接后，原有派发会暂停，直到你在偏好设置启用派发。` : ''
    await exec('/usr/bin/zenity', ['--question', '--no-markup', '--title=Loom · 个人 Agent',
      `--text=用「${member.replace(/\s+/g, ' ')}」为「${group.replace(/\s+/g, ' ')}」连接本机 ${name}？\n\n启用后，Friday 接下的任务可以交给这台电脑，并把成果发回原话题。个人 Agent 只接收本群任务材料。${model}`,
      '--ok-label=连接这台电脑', '--cancel-label=取消'], { timeout: 90_000, signal })
    return true
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false
    throw error
  }
}

/** Stores a device-only credential after native consent. The ordinary Codex MCP config is untouched. */
export function codexWorkerConnector(host: Host, lifetime: AbortSignal) {
  const file = join(host.dataDir, 'codex-worker.json')
  const pendingFile = join(host.dataDir, 'codex-worker-receipt.json')
  const clock = host.local?.process ?? linuxProcess
  const files = host.local?.files ?? { ensureDirectory: ensurePrivateDir, read: readPrivateFile, encode: (text: string) => text }
  const sendToBox = (path: string, token: string, signal: AbortSignal, input?: unknown) =>
    requestTeamProject(host.origin, path, token, signal, input, host.ca)
  const runners = new Map<PersonalAgent, Promise<LocalAgentRunner>>()
  const load = host.local?.load ?? ((agent: PersonalAgent) => agent === 'codex' ? loadManagedCodex(host.profile) : loadManagedGoogle(agent))
  function managed(agent: PersonalAgent) {
    const current = runners.get(agent)
    if (current) return current
    const runner = load(agent).catch(error => {
      if (runners.get(agent) === runner) runners.delete(agent)
      throw error
    })
    runners.set(agent, runner)
    return runner
  }
  const connect = async (code: string, confirm = host.local?.confirm ?? consent) => {
    codexWorkerSecret.parse(code)
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(165_000)])
    const preview = codexWorkerSetup.parse(await sendToBox(codexWorkerSetupPath, code, signal))
    const agent = preview.agent ?? 'codex'
    if (!await confirm(preview.group, preview.member, agent !== 'codex' || !host.profile, agent, signal)) return false
    signal.throwIfAborted()
    const connected = await load(agent)
    await host.local?.verify?.(connected, signal)
    if (agent !== 'codex') {
      try {
        await connected.run('Reply with the single word ready.', AbortSignal.any([signal, AbortSignal.timeout(45_000)]))
      } catch (error) {
        if (error instanceof GoogleAgentSetupError) throw error
        throw new GoogleAgentSetupError(agent, 'connection-failed')
      }
    }
    signal.throwIfAborted()
    await files.ensureDirectory(host.dataDir)
    const candidate = join(host.dataDir, `.worker-${createHash('sha256').update(code).digest('hex').slice(0, 24)}.json`)
    const name = hostname().slice(0, 80) || systemName()
    const value = await readConnection(candidate, files).catch(async error => {
      if (error.code !== 'ENOENT') throw error
      const generated = { origin: host.origin.origin, token: randomBytes(32).toString('hex'), ...(preview.agent && { agent }) }
      await writeFile(candidate, files.encode(JSON.stringify(generated)), { flag: 'wx', mode: 0o600, flush: true })
      return generated
    })
    if (value.origin !== host.origin.origin || (value.agent ?? 'codex') !== agent) throw new Error('Loom connection target changed.')
    const redeem = () => sendToBox(codexWorkerSetupPath, code, signal,
      { token: value.token, name, ...(preview.agent && { agent }) })
      .then(result => z.strictObject({ expiresAt: z.iso.datetime() }).parse(result))
    await redeem().catch(error => {
      if (error instanceof ProjectResponseError && error.status < 500) throw error
      return redeem()
    })
    const tokenDigest = createHash('sha256').update(value.token).digest('hex')
    await rename(candidate, join(host.dataDir, 'codex-worker-' + tokenDigest + '.json'))
    runners.set(agent, Promise.resolve(connected))
    return true
  }
  const serve = async () => {
    let reportedError = false
    while (!lifetime.aborted) {
      try {
        await pollBindings()
        reportedError = false
      } catch (error) {
        if (!reportedError && !lifetime.aborted && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
          process.stderr.write('Loom 个人 Agent 正在等待连接或核对本机运行回执。\n')
          reportedError = true
        }
      }
      await delay(2500, undefined, { signal: lifetime }).catch(() => {})
    }
  }
  async function pollBindings() {
    const entries = await readdir(host.dataDir)
    const connections = [file, ...entries.filter(name => /^codex-worker-[a-f0-9]{64}\.json$/.test(name)).map(name => join(host.dataDir, name))]
    let failure: unknown
    for (const path of connections) {
      if (lifetime.aborted || !await flushReceipt()) return
      try {
        const connection = await readConnection(path, files)
        if (connection.origin !== host.origin.origin) continue
        const agent = connection.agent ?? 'codex'
        await runCodexWorkerOnce(host.origin, connection.token, await managed(agent), lifetime,
          value => saveReceipt(connection.token, value), agent, { clock, ca: host.ca })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failure ??= error
      }
    }
    if (failure) throw failure
  }
  async function saveReceipt(token: string, value: Receipt | LaunchRecord | null) {
    if (!value) { await rm(pendingFile, { force: true }); return }
    const candidate = join(host.dataDir, `.worker-receipt-${randomBytes(8).toString('hex')}`)
    try {
      await writeFile(candidate, files.encode(JSON.stringify({ origin: host.origin.origin, token, request: value })), { flag: 'wx', mode: 0o600, flush: true })
      await rename(candidate, pendingFile)
    } finally { await rm(candidate, { force: true }) }
  }
  async function flushReceipt() {
    const data = await files.read(pendingFile, 128 * 1024).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!data) return true
    try {
      const value = savedReceipt.parse(JSON.parse(data.toString('utf8')))
      if (value.origin !== host.origin.origin) throw new Error('Invalid Codex Worker receipt origin.')
      let request = value.request
      if (request.action === 'launching') {
        if (!request.boot || request.boot === await clock.bootId?.()) {
          const prior = request.namespace ?? request.owner
          if ((await clock.identity(prior.pid))?.startTicks === prior.startTicks) return false
        }
        request = { action: 'stopped', id: request.id, attempt: request.attempt }
      }
      if (request.action !== 'finish' && request.action !== 'stopped') throw new Error('Invalid Codex Worker receipt.')
      const send = async (command: CodexWorkerRequest) =>
        receipt.parse(await sendToBox(codexWorkerDevicePath, value.token, lifetime, command))
      try { await send(request) }
      catch (error) {
        if (!explicitRefusal(error)) throw error
        if (request.action === 'finish') {
          const { id, attempt } = request
          await send({ action: 'stopped', id, attempt }).catch(error => { if (!explicitRefusal(error)) throw error })
        }
      }
      await saveReceipt(value.token, null)
      return true
    } finally { data.fill(0) }
  }
  return { connect, serve }
}

async function bootId() {
  return z.uuid().parse((await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim())
}

function explicitRefusal(error: unknown) {
  return error instanceof ProjectResponseError && [400, 401, 403, 404, 409].includes(error.status)
}

async function bootMilliseconds() {
  const [seconds] = (await readFile('/proc/uptime', 'utf8')).split(' ', 1)
  const now = Number(seconds) * 1000
  if (!Number.isFinite(now) || now < 0) throw new Error('Local lease clock is unavailable.')
  return now
}
const linuxProcess: WorkerProcess = { milliseconds: bootMilliseconds, identity: localProcessIdentity, bootId }

/** Claims at most one turn. The caller may repeat this method, including after an interrupted HTTP response. */
export async function runCodexWorkerOnce(origin: URL, token: string, runner: LocalAgentRunner, parent: AbortSignal, save?: SaveReceipt,
  agent: PersonalAgent = 'codex', { clock = linuxProcess, ca }: { clock?: WorkerProcess; ca?: string } = {},
) {
  const command = (input: CodexWorkerRequest, signal: AbortSignal) => requestTeamProject(origin, codexWorkerDevicePath, token, signal, input, ca)
  const acquiredAt = await clock.milliseconds()
  const { offer } = pollResponse.parse(await command({ action: 'poll' }, parent))
  if (!offer) return false
  const { id, attempt } = offer
  let launch: LaunchRecord | undefined
  if (save) {
    launch = launchRecord.parse({ action: 'launching', id, attempt, boot: await clock.bootId?.(), owner: await clock.identity(process.pid) })
    await save(launch)
  }
  const startingAt = await clock.milliseconds()
  let validUntil: number
  try {
    if ((offer.agent ?? 'codex') !== agent || startingAt >= acquiredAt + offer.validForMs) throw new Error('Offer is no longer valid for this agent.')
    const permission = leaseResponse.parse(await command({ action: 'start', id, attempt }, parent))
    validUntil = startingAt + permission.validForMs
  } catch {
    await acknowledgeStop({ action: 'stopped', id, attempt }, command, save)
    return true
  }
  await runOffer(offer, validUntil, runner, command, parent, clock, save, launch)
  return true
}

async function acknowledgeStop(request: Extract<Receipt, { action: 'stopped' }>,
  command: (input: CodexWorkerRequest, signal: AbortSignal) => Promise<unknown>, save?: SaveReceipt) {
  await save?.(request)
  try {
    receipt.parse(await command(request, AbortSignal.timeout(8500)))
    await save?.(null)
  } catch (error) {
    if (explicitRefusal(error)) await save?.(null)
  }
}

async function runOffer(offer: CodexWorkerOffer, validUntil: number, runner: LocalAgentRunner,
  command: (input: CodexWorkerRequest, signal: AbortSignal) => Promise<unknown>, parent: AbortSignal, clock: WorkerProcess, save?: SaveReceipt, launch?: LaunchRecord) {
  const { id, attempt } = offer
  const stopped = new AbortController(), finished = new AbortController()
  const signal = AbortSignal.any([parent, stopped.signal]), heartbeat = AbortSignal.any([signal, finished.signal])
  const watching = (async () => {
    while (!heartbeat.aborted) {
      const remaining = validUntil - await clock.milliseconds()
      if (remaining <= 0) { stopped.abort(); break }
      await delay(Math.min(1000, remaining), undefined, { signal: heartbeat })
    }
  })().catch(() => { if (!heartbeat.aborted) stopped.abort() })
  const renewing = (async () => {
    while (!heartbeat.aborted) {
      try {
        await delay(7500, undefined, { signal: heartbeat })
        const requestedAt = await clock.milliseconds()
        if (requestedAt >= validUntil) { stopped.abort(); break }
        const response = await command({ action: 'renew', id, attempt }, heartbeat)
        if (!heartbeat.aborted && await clock.milliseconds() < validUntil)
          validUntil = requestedAt + leaseResponse.parse(response).validForMs
      } catch (error) {
        if (explicitRefusal(error)) stopped.abort()
      }
    }
  })()
  try {
    let result: CodexWorkerResult
    try {
      signal.throwIfAborted()
      if (await clock.milliseconds() >= validUntil) stopped.abort()
      signal.throwIfAborted()
      const output = await runner.run(offer.prompt, signal, launch && save ? namespace => save({ ...launch, namespace }) : undefined)
      signal.throwIfAborted()
      const value = output.trim(), fenced = /^\x60{3}(?:json)?\s*\n([\s\S]*)\n\x60{3}$/iu.exec(value)
      result = codexWorkerResult.parse(JSON.parse(fenced?.[1] ?? value))
    } catch (error) {
      const name = personalAgentNames[offer.agent ?? 'codex']
      result = { kind: 'blocked', reason: error instanceof GoogleAgentSetupError || error instanceof DesktopAgentSetupError || error instanceof CodexLoginRequired ? error.message
        : `本机 ${name} 未能生成可交付的结果。请确认连接后重试。` }
    }
    const completed = { action: 'finish', id, attempt, result } as const
    if (!signal.aborted && await clock.milliseconds() < validUntil) await save?.(completed)
    while (!signal.aborted && await clock.milliseconds() < validUntil) {
      try {
        receipt.parse(await command(completed, signal))
        await save?.(null)
        return
      } catch (error) {
        if (explicitRefusal(error)) break
        await delay(1500, undefined, { signal }).catch(() => {})
      }
    }
    await acknowledgeStop({ action: 'stopped', id, attempt }, command, save)
  } finally {
    finished.abort()
    await Promise.all([renewing, watching])
  }
}

import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { teamProjectAgentSetupPath, type TeamProjectSetupPreview } from '../app/team-project-types.ts'
import { readPrivateFile } from './shared-context-client.ts'
import { ProjectResponseError, requestTeamProject, teamProjectSecret, teamProjectUnavailable } from './team-project-client.ts'

const exec = promisify(execFile)
const previewSchema = z.strictObject({
  id: z.uuid(), name: z.string().min(1).max(60), member: z.string().min(1).max(200),
}) satisfies z.ZodType<TeamProjectSetupPreview>
const receiptSchema = z.object({ expiresAt: z.iso.datetime() })
const codexEntries = z.array(z.object({ name: z.string(), enabled: z.boolean(), transport: z.unknown() }))
const stdio = z.object({ type: z.literal('stdio'), command: z.string(), args: z.array(z.string()),
  env: z.record(z.string(), z.string()).nullish() })

type ConnectionHost = { origin: URL; mcpFile: string; codex: string; dataDir: string; caFile?: string }

async function privateDirectory(path: string) {
  await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
  const info = await lstat(path)
  if (!info.isDirectory() || !process.geteuid || info.uid !== process.geteuid() || (info.mode & 0o077) !== 0 || await realpath(path) !== path)
    throw new Error(teamProjectUnavailable)
}

async function confirmProject(origin: URL, project: TeamProjectSetupPreview) {
  const member = project.member.replace(/\s+/g, ' ')
  try {
    await exec('/usr/bin/zenity', ['--question', '--title=Loom · 连接本机 Codex', '--no-markup',
      `--text=用「${member}」的飞书授权连接项目「${project.name}」？\n\n${origin.origin}\n\nCodex 可以读取项目进展、提交本人可见的草稿。`,
      '--ok-label=允许连接', '--cancel-label=取消'], { timeout: 90_000 })
    return true
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false
    throw error
  }
}

async function configureCodex(host: ConnectionHost, name: string, mcpFile: string, credentials: string) {
  const env: Record<string, string> = { LOOM_TEAM_PROJECT_CREDENTIALS: credentials }
  if (host.caFile) env.NODE_EXTRA_CA_CERTS = host.caFile
  const options = { cwd: host.dataDir, timeout: 10_000, maxBuffer: 1_000_000 }
  const { stdout } = await exec(host.codex, ['mcp', 'list', '--json'], options)
  const entry = codexEntries.parse(JSON.parse(stdout)).find(item => item.name === name)
  if (entry) {
    const transport = stdio.safeParse(entry.transport)
    if (!entry.enabled || !transport.success || transport.data.command !== process.execPath
      || transport.data.args.length !== 1 || transport.data.args[0] !== mcpFile
      || Object.entries(env).some(([key, value]) => transport.data.env?.[key] !== value)) throw new Error(teamProjectUnavailable)
    return
  }
  const flags = Object.entries(env).flatMap(([key, value]) => ['--env', `${key}=${value}`])
  await exec(host.codex, ['mcp', 'add', name, ...flags, '--', process.execPath, mcpFile], options)
}

/** Installs a single project in the locally selected Codex after trusted, native confirmation. */
export async function connectTeamProject(host: ConnectionHost, code: string, confirm = confirmProject): Promise<boolean> {
  teamProjectSecret.parse(code)
  if (host.origin.protocol !== 'https:' || !isAbsolute(host.codex) || !isAbsolute(host.mcpFile) || !isAbsolute(host.dataDir)
    || host.caFile && !isAbsolute(host.caFile)) throw new Error(teamProjectUnavailable)
  const mcpFile = await realpath(host.mcpFile)
  await Promise.all([access(mcpFile, constants.R_OK), access(host.codex, constants.X_OK), host.caFile && access(host.caFile, constants.R_OK)])
  const signal = AbortSignal.timeout(135_000)
  const project = previewSchema.parse(await requestTeamProject(host.origin, teamProjectAgentSetupPath, code, signal))
  if (!await confirm(host.origin, project)) return false

  await privateDirectory(host.dataDir)
  const suffix = createHash('sha256').update(JSON.stringify([host.origin.origin, project.id])).digest('hex').slice(0, 24)
  const credentials = join(host.dataDir, `${suffix}.json`)
  const previous = await readPrivateFile(credentials).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  previous?.fill(0)
  const token = randomBytes(32).toString('hex')
  const candidate = join(host.dataDir, `.${suffix}-${randomBytes(8).toString('hex')}.json`)
  await writeFile(candidate, JSON.stringify({ origin: host.origin.origin, token }), { flag: 'wx', mode: 0o600 })
  try {
    await configureCodex(host, `loom_team_project_${suffix}`, mcpFile, credentials)
    const redeem = () => requestTeamProject(host.origin, teamProjectAgentSetupPath, code, signal, { token }).then(result => receiptSchema.parse(result))
    await redeem().catch(error => {
      if (error instanceof ProjectResponseError && error.status < 500) throw error
      return redeem()
    })
    await rename(candidate, credentials)
    return true
  } finally {
    await rm(candidate, { force: true })
  }
}

#!/usr/bin/env node
/** Run the actual rc.3 AgentLoop smoke scenarios against a disposable PostgreSQL database. */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { appendFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: {
  'harness-root': { type: 'string' },
  'profile-file': { type: 'string' },
  scenario: { type: 'string' },
  'deny-probe': { type: 'boolean', default: false },
  'context-opportunity': { type: 'boolean', default: false },
} })
const harness = resolve(values['harness-root'] || process.env.LOOM_RC3_HARNESS_ROOT || '')
if (!harness || harness === resolve('.') || !harness.startsWith('/')) throw new Error('Set LOOM_RC3_HARNESS_ROOT or pass --harness-root /absolute/path/to/@deepseek-ai/dsh')
const manifest = JSON.parse(await readFile(join(harness, 'package.json'), 'utf8'))
assert.equal(manifest.name, '@deepseek-ai/dsh')
assert.equal(manifest.version, '0.2.1-rc.3', 'The full AgentLoop replay requires the pinned rc.3 runtime')
if (values.scenario && !['restart', 'takeover', 'selection', 'crash'].includes(values.scenario)) throw new Error('scenario must be restart, takeover, selection or crash')
if (values['profile-file'] && !resolve(values['profile-file']).startsWith('/')) throw new Error('profile-file must be absolute')

const bindir = process.env.PG_BINDIR || execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim()
const libraryPath = process.env.LD_LIBRARY_PATH
const folder = await mkdtemp(join(tmpdir(), 'loom-rc3-agentloop-'))
const data = join(folder, 'data'), log = join(folder, 'postgres.log')
const postgresEnv = { PATH: process.env.PATH, HOME: folder, LC_ALL: 'C', ...(libraryPath ? { LD_LIBRARY_PATH: libraryPath } : {}) }
const pg = (name, args) => execFileSync(join(bindir, name), args, { encoding: 'utf8', env: postgresEnv }).trim()
const freePort = async () => {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}
const credentialFromFile = async path => {
  const text = await readFile(path, 'utf8').catch(() => '')
  const match = text.match(/^\s*DASHSCOPE_API_KEY:\s*(?:['"]([^'"]+)['"]|([^\s#]+))/m)
  return match?.[1] || match?.[2]
}
const modelKey = async () => {
  const direct = process.env.LOOM_B5_LIVE_KEY || process.env.LOOM_CONTEXT_MODEL_KEY || process.env.DASHSCOPE_API_KEY
  if (direct?.trim()) return direct.trim()
  const file = process.env.LOOM_CONTEXT_CREDENTIALS_FILE || join(homedir(), '.local/share/superagent/dsh/.credentials.yaml')
  const key = await credentialFromFile(file)
  if (!key?.trim()) throw new Error(`Live model credential is unavailable. Set LOOM_B5_LIVE_KEY or configure ${file}`)
  return key.trim()
}

let started = false
try {
  const port = await freePort()
  pg('initdb', ['-D', data, '-U', 'loom_replay', '--encoding=UTF8', '--locale=C', '--auth-local=trust', '--auth-host=trust'])
  await appendFile(join(data, 'postgresql.conf'), `\nlisten_addresses = '127.0.0.1'\nunix_socket_directories = '${folder}'\nport = ${port}\n`)
  pg('pg_ctl', ['-D', data, '-w', '-t', '30', '-l', log, 'start'])
  started = true
  pg('createdb', ['-h', '127.0.0.1', '-p', String(port), '-U', 'loom_replay', 'loom_agentloop_test'])
  const key = await modelKey()
  const env = { ...process.env,
    LOOM_DSH_B5_DATABASE_URL: `postgresql://loom_replay@127.0.0.1:${port}/loom_agentloop_test`,
    LOOM_B5_LIVE_URL: process.env.LOOM_B5_LIVE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    LOOM_B5_LIVE_KEY: key,
    LOOM_B5_LIVE_MODEL: process.env.LOOM_B5_LIVE_MODEL || process.env.LOOM_CONTEXT_MODEL || 'deepseek-v4.1-flash-1017',
    ...(libraryPath ? { LD_LIBRARY_PATH: libraryPath } : {}),
  }
  const args = ['scripts/smoke-dsh-office.mjs', '--harness-root', harness, '--live']
  if (values.scenario) args.push('--scenario', values.scenario)
  if (values['profile-file']) args.push('--profile-file', resolve(values['profile-file']))
  if (values['deny-probe']) args.push('--deny-probe')
  if (values['context-opportunity']) args.push('--context-opportunity')
  const child = spawn(process.execPath, args, { cwd: resolve('.'), env, stdio: values['context-opportunity'] ? ['ignore', 'inherit', 'inherit', 'ipc'] : 'inherit' })
  if (values['context-opportunity']) {
    const pidFile = join(data, 'postmaster.pid')
    child.on('message', async message => {
      if (message !== 'restart-postgres') return
      try {
        const pid = async () => (await readFile(pidFile, 'utf8')).split('\n')[0]
        const before = await pid()
        pg('pg_ctl', ['-D', data, '-w', '-t', '30', '-m', 'fast', '-l', log, 'restart'])
        assert.notEqual(await pid(), before, 'Expected a fresh PostgreSQL process')
        child.send('postgres-restarted')
      } catch { child.send('restart-failed') }
    })
  }
  const result = await new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })))
  if (result.signal) throw new Error(`rc.3 AgentLoop replay terminated by ${result.signal}`)
  if (result.code !== 0) process.exitCode = result.code ?? 1
} finally {
  if (started) { try { pg('pg_ctl', ['-D', data, '-w', '-t', '30', '-m', 'fast', 'stop']) } catch {} }
  const pid = await stat(join(data, 'postmaster.pid')).catch(() => undefined)
  if (pid) { try { pg('pg_ctl', ['-D', data, '-w', '-t', '30', '-m', 'fast', 'stop']) } catch {} }
  await rm(folder, { recursive: true, force: true })
}

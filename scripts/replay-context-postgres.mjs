#!/usr/bin/env node
/** Start and restart only the disposable cluster created by this run. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const bin = process.env.PG_BINDIR || execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim()
const folder = await mkdtemp('/tmp/loom-context-pg-')
const data = join(folder, 'data'), log = join(folder, 'server.log')
const options = { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: folder, LC_ALL: 'C' } }
const pgEnv = { ...options.env, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH }
const pg = (name, args) => execFileSync(join(bin, name), args, { ...options, env: pgEnv }).trim()
const control = (...args) => pg('pg_ctl', ['-D', data, '-w', '-t', '30', ...args])
const replay = fileURLToPath(new URL('./replay-context-opportunity.mjs', import.meta.url))
try {
  const postgres = pg('postgres', ['--version'])
  pg('initdb', ['-D', data, '-U', 'loom_replay', '--encoding=UTF8', '--locale=C', '--auth-local=trust', '--auth-host=reject'])
  await appendFile(join(data, 'postgresql.conf'), "\nlisten_addresses = ''\nunix_socket_directories = '" + folder + "'\nport = 5432\n")
  control('-l', log, 'start')
  pg('createdb', ['-h', folder, '-p', '5432', '-U', 'loom_replay', 'loom_context_replay'])
  const phases = []
  for (const phase of ['seed', 'resume', 'verify']) {
    if (phase !== 'seed') control('-m', 'fast', '-l', log, 'restart')
    const postmasterPid = Number((await readFile(join(data, 'postmaster.pid'), 'utf8')).split('\n')[0])
    const result = JSON.parse(execFileSync(process.execPath, ['--experimental-transform-types', replay, phase, folder], options))
    phases.push({ ...result, postmasterPid })
  }
  assert.equal(new Set(phases.map(p => p.postmasterPid)).size, 3)
  assert.equal(new Set(phases.map(p => p.replayPid)).size, 3)
  console.log(JSON.stringify({ postgres, restarts: 2, phases }, null, 2))
} finally {
  // Keep the directory if shutdown fails, so we never remove a running server's data.
  const pid = await stat(join(data, 'postmaster.pid')).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (pid) control('-m', 'fast', 'stop')
  await rm(folder, { recursive: true, force: true })
}

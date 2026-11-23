#!/usr/bin/env node
/** Disposable PostgreSQL launcher for the full synthetic candidate → task → worker → delivery replay. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
const bin = process.env.PG_BINDIR || execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim()
const folder = await mkdtemp('/tmp/loom-context-task-'), data = join(folder, 'data'), log = join(folder, 'server.log')
const providerEnv = ['LOOM_CONTEXT_TASK_PROVIDER', 'LOOM_CONTEXT_MODEL', 'LOOM_CONTEXT_MODEL_URL', 'LOOM_CONTEXT_MODEL_KEY', 'LOOM_CONTEXT_CREDENTIALS_FILE', 'DASHSCOPE_API_KEY']
const env = { PATH: process.env.PATH, HOME: folder, LC_ALL: 'C', ...(process.env.LD_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH } : {}),
  ...Object.fromEntries(providerEnv.filter(name => process.env[name]).map(name => [name, process.env[name]])),
  ...(process.env.LOOM_CONTEXT_TASK_PROVIDER === 'live' && !process.env.LOOM_CONTEXT_CREDENTIALS_FILE && !process.env.LOOM_CONTEXT_MODEL_KEY && !process.env.DASHSCOPE_API_KEY
    ? { LOOM_CONTEXT_CREDENTIALS_FILE: join(process.env.HOME || '', '.local/share/superagent/dsh/.credentials.yaml') } : {}) }
const pg = (name, args) => execFileSync(join(bin, name), args, { encoding: 'utf8', env }).trim()
const control = (...args) => pg('pg_ctl', ['-D', data, '-w', '-t', '30', ...args])
const replay = fileURLToPath(new URL('./replay-context-task.mjs', import.meta.url))
const run = phase => JSON.parse(execFileSync(process.execPath, ['--experimental-transform-types', replay, phase, folder], { encoding: 'utf8', env }).trim())
try {
  const postgres = pg('postgres', ['--version'])
  pg('initdb', ['-D', data, '-U', 'loom_replay', '--encoding=UTF8', '--locale=C', '--auth-local=trust', '--auth-host=reject'])
  await appendFile(join(data, 'postgresql.conf'), `\nlisten_addresses = ''\nunix_socket_directories = '${folder}'\nport = 5432\n`)
  control('-l', log, 'start')
  pg('createdb', ['-h', folder, '-p', '5432', '-U', 'loom_replay', 'loom_context_task'])
  const firstPid = Number((await readFile(join(data, 'postmaster.pid'), 'utf8')).split('\n')[0])
  const seed = run('seed')
  control('-m', 'fast', '-l', log, 'restart')
  const secondPid = Number((await readFile(join(data, 'postmaster.pid'), 'utf8')).split('\n')[0])
  assert.notEqual(firstPid, secondPid)
  const resume = run('resume')
  assert.equal(resume.workerCalls, 0); assert.equal(resume.sentCount, 0)
  console.log(JSON.stringify({ postgres, restarted: true, firstPostmasterPid: firstPid, secondPostmasterPid: secondPid, seed, resume }, null, 2))
} finally {
  const pid = await stat(join(data, 'postmaster.pid')).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (pid) control('-m', 'fast', 'stop')
  await rm(folder, { recursive: true, force: true })
}

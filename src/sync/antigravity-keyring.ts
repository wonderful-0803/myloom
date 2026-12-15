import { execFile, spawn } from 'node:child_process'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { z } from 'zod'

const exec = promisify(execFile)
const secrets = 'org.freedesktop.secrets'
const root = '/org/freedesktop/secrets'
const itemPath = z.string().regex(/^\/org\/freedesktop\/secrets\/collection\/[A-Za-z0-9_]+\/[A-Za-z0-9_]+$/)
const match = z.object({ type: z.literal('aoao'), data: z.tuple([z.array(itemPath).length(1), z.array(itemPath).length(0)]) })

export function antigravityKeyringRules(path: string) {
  const item = itemPath.parse(path)
  const collection = item.slice(0, item.lastIndexOf('/'))
  return [
    `org.freedesktop.DBus.Properties.Get@${root}`,
    `org.freedesktop.Secret.Collection.SearchItems@${collection}`,
    `org.freedesktop.Secret.Service.OpenSession@${root}`,
    // The native client calls Unlock even when the matching item is already unlocked.
    // Prompt, GetSecrets, and all writes stay inaccessible through this proxy.
    `org.freedesktop.Secret.Service.Unlock@${root}`,
    `org.freedesktop.Secret.Item.GetSecret@${item}`,
    `org.freedesktop.Secret.Session.Close@${root}/session/*`,
  ].map(rule => `--call=${secrets}=${rule}`)
}

/** Discover the one unlocked native Antigravity credential by its attributes, without reading its value. */
export async function antigravityKeyring(signal: AbortSignal) {
  const uid = process.geteuid?.()
  if (!uid) return
  const bus = `unix:path=/run/user/${uid}/bus`
  const reply = await exec('/usr/bin/busctl', [
    '--address=' + bus, '--json=short', 'call', secrets, root,
    'org.freedesktop.Secret.Service', 'SearchItems', 'a{ss}', '2', 'username', 'antigravity', 'service', 'gemini',
  ], { cwd: '/tmp', env: {}, signal, timeout: 3000, maxBuffer: 4096 }).catch(() => undefined)
  signal.throwIfAborted()
  if (!reply) return
  const item = match.safeParse(JSON.parse(reply.stdout)).data?.data[0][0]
  if (item) return { bus, rules: antigravityKeyringRules(item) }
}

export async function withAntigravityKeyring<T>(keyring: Awaited<ReturnType<typeof antigravityKeyring>>,
  scratch: string, signal: AbortSignal, run: () => Promise<T>,
) {
  if (!keyring) return run()
  signal.throwIfAborted()
  const child = spawn('/usr/bin/xdg-dbus-proxy',
    ['--fd=3', keyring.bus, join(scratch, 'keyring.sock'), '--filter', ...keyring.rules],
    { cwd: '/tmp', env: {}, stdio: ['ignore', 'ignore', 'ignore', 'pipe'], signal, killSignal: 'SIGKILL' })
  const notify = child.stdio[3] as Readable
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  child.on('error', () => {})
  notify.on('error', () => {})
  try {
    await Promise.race([
      new Promise<void>(resolve => notify.once('data', () => resolve())),
      closed.then(() => { throw new Error('本机 Antigravity 登录连接不可用。') }),
    ])
    signal.throwIfAborted()
    return await run()
  } finally {
    child.kill('SIGTERM')
    notify.destroy()
    await closed
  }
}

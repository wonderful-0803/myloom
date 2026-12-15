import { execFile } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { desktopWorkerFiles } from '../src/sync/desktop-personal-agent.ts'
import { seatbeltCodexPolicy, supportsManagedDesktopCodex } from '../src/sync/managed-desktop-codex.ts'
import { managedDesktopCodexVersion } from '../src/sync/managed-codex.ts'

it('selects native Windows x64 and Apple Silicon and rejects other desktop targets', () => {
  expect(supportsManagedDesktopCodex('win32', 'x64', '10.0.22000')).toBe(true)
  expect(supportsManagedDesktopCodex('win32', 'x64', '10.0.19045')).toBe(false)
  expect(supportsManagedDesktopCodex('win32', 'arm64', '10.0.26100')).toBe(false)
  expect(supportsManagedDesktopCodex('darwin', 'arm64', '22.6.0')).toBe(true)
  expect(supportsManagedDesktopCodex('darwin', 'x64', '25.1.0')).toBe(false)
  expect(supportsManagedDesktopCodex('linux', 'x64', '6.17.0')).toBe(false)
})

it('uses only the sealed credential adapter and rejects renamed links, plaintext and oversized output', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'loom-sealed-device-')))
  const key = randomBytes(32)
  const adapter = desktopWorkerFiles({
    privateDirectory: async () => {},
    encrypt(text) {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
      return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext])
    },
    decrypt(bytes) {
      if (bytes.length < 28) throw new Error('Invalid fixture record')
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12), { authTagLength: 16 })
      decipher.setAuthTag(bytes.subarray(12, 28))
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8')
    },
  })
  try {
    const sealed = join(temp, 'device'), original = 'synthetic test credential'
    const encoded = adapter.encode(original)
    expect(Buffer.from(encoded).includes(original)).toBe(false)
    await writeFile(sealed, encoded, { mode: 0o600 })
    expect((await adapter.read(sealed)).toString()).toBe(original)
    await expect(adapter.read(sealed, 1)).rejects.toThrow()
    const linked = join(temp, 'hardlink'), cleartext = join(temp, 'cleartext')
    await link(sealed, linked)
    await expect(adapter.read(sealed)).rejects.toThrow()
    await rm(linked)
    if (process.platform !== 'win32') {
      const alias = join(temp, 'alias')
      await symlink(sealed, alias)
      await expect(adapter.read(alias)).rejects.toThrow()
    }
    await writeFile(cleartext, original, { mode: 0o600 })
    await expect(adapter.read(cleartext)).rejects.toThrow()
  } finally { await rm(temp, { recursive: true, force: true }) }
})

const cli = process.env.LOOM_TEST_DESKTOP_CODEX_CLI
const exec = promisify(execFile)

// Exercise the pinned CLI's policy parser and proxy on the test host. macOS
// Seatbelt and Windows AppContainer still require native OS acceptance.
it.skipIf(!cli)('loads the named restricted profile, attaches the provider proxy and forwards the temporary CLI home', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'loom-desktop-policy-')))
  const home = join(temp, 'Codex home 中文'), work = join(temp, 'empty work'), policy = join(temp, 'policy'), temporary = join(temp, 'tmp')
  const login = join(temp, 'fixture-login.json'), secret = join(temp, 'outside-profile')
  try {
    await Promise.all([home, work, policy, temporary].map(dir => mkdir(dir)))
    await writeFile(login, 'synthetic login', { mode: 0o600 })
    await writeFile(secret, 'synthetic outside profile', { mode: 0o600 })
    const binary = cli!, helper = '/usr/bin/env'
    expect((await exec(binary, ['--version'], { cwd: work, timeout: 5000 })).stdout.trim()).toBe(managedDesktopCodexVersion)
    await writeFile(join(policy, 'config.toml'), seatbeltCodexPolicy({ home, work, temporary, binary, helper }, login), { mode: 0o600 })
    const { stdout } = await exec(binary, ['sandbox', '--permission-profile', 'loom-worker', '--cd', work,
      '--', helper, `CODEX_HOME=${home}`, '/bin/sh', '-c',
      'test -r "$1" && ! test -r "$2" && ! test -w "$3" && printf "%s\n%s\n" "$CODEX_HOME" "$HTTPS_PROXY"', 'loom-policy', login, secret, work,
    ], { cwd: work, timeout: 10_000, env: { HOME: home, CODEX_HOME: policy, TMPDIR: temporary, PATH: '/usr/bin:/bin' } })
    const [configuredHome, proxy] = stdout.trim().split('\n')
    expect(configuredHome).toBe(home)
    expect(proxy).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/?$/)
  } finally { await rm(temp, { recursive: true, force: true }) }
}, 15_000)

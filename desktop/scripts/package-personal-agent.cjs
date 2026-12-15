'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { X509Certificate } = require('node:crypto')
const { execFileSync } = require('node:child_process')

const desktop = path.resolve(__dirname, '..')
const backend = path.resolve(desktop, '..')

function buildSupervisor(output, arch = process.arch) {
  const windows = process.platform === 'win32' && arch === 'x64'
  if (!(windows || process.platform === 'darwin' && arch === 'arm64'))
    throw new Error('请在 Windows x64 或 macOS 的原生构建环境编译个人 Agent 连接器。')
  fs.mkdirSync(output, { recursive: true })
  const source = path.join(desktop, 'agent-supervisor.c')
  const target = path.join(output, windows ? 'loom-agent-supervisor.exe' : 'loom-agent-supervisor')
  if (windows) {
    execFileSync('cl.exe', ['/nologo', '/O2', '/W4', '/std:c11', '/utf-8', '/MT', '/DUNICODE', '/D_UNICODE',
      `/Fe${target}`, `/Fo${path.join(output, 'agent-supervisor.obj')}`, source, 'advapi32.lib', 'userenv.lib', 'ws2_32.lib'],
    { cwd: output, stdio: 'inherit', windowsHide: true, timeout: 60_000 })
    fs.rmSync(path.join(output, 'agent-supervisor.obj'), { force: true })
    fs.copyFileSync(path.join(__dirname, 'windows-agent-network.ps1'), path.join(output, 'windows-agent-network.ps1'))
  } else {
    execFileSync('/usr/bin/xcrun', ['clang', '-O2', '-Wall', '-Wextra', '-Werror', '-arch', 'arm64', '-mmacosx-version-min=13.0',
      source, '-o', target], { stdio: 'inherit', timeout: 60_000 })
  }
}

function personalAgentConfig(environment = process.env) {
  const value = environment.LOOM_DESKTOP_WORKBENCH_ORIGIN
  if (!value) return
  const origin = new URL(value)
  if (origin.protocol !== 'https:' || origin.origin !== value) throw new Error('个人 Agent 连接器需要公司工作台的完整 HTTPS 来源。')
  const caPath = environment.LOOM_DESKTOP_WORKBENCH_CA_FILE
  if (!caPath) return { origin: value }
  const ca = fs.readFileSync(caPath, 'utf8')
  const certificates = ca.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? []
  if (ca.length > 128 * 1024 || certificates.length === 0 || certificates.join('').replace(/\s/g, '') !== ca.replace(/\s/g, ''))
    throw new Error('CA 文件必须仅包含公开的 PEM 证书。')
  for (const cert of certificates) new X509Certificate(cert)
  return { origin: value, ca }
}

function stagePersonalAgent(destination, arch) {
  const config = personalAgentConfig()
  if (!config) return false
  const bundle = path.join(backend, 'lib', 'desktop-personal-agent.mjs')
  if (!fs.lstatSync(bundle, { throwIfNoEntry: false })?.isFile()) throw new Error('请先在仓库根目录运行 pnpm build。')
  buildSupervisor(destination, arch)
  fs.copyFileSync(bundle, path.join(destination, path.basename(bundle)))
  fs.writeFileSync(path.join(destination, 'personal-agent-config.json'), JSON.stringify(config))
  return true
}

if (require.main === module) buildSupervisor(path.join(desktop, 'dist', 'native-agent'))
module.exports = { personalAgentConfig, stagePersonalAgent }

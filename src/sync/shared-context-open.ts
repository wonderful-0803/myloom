import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { dirname, join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { createTopicPreviewServer, topicPreviewUrl } from './shared-context-browser.ts'
import { loadBridge, readContext } from './shared-context-client.ts'
import { connectTeamProject } from './team-project-connect.ts'
import { projectOrigin } from './team-project-client.ts'
import { codexWorkerConnector } from './codex-worker.ts'

const url = process.argv[2] ?? ''
const [link, code] = /^loom-topic:\/\/open\/([A-Za-z0-9_-]{43})$/.exec(url) ?? []
if (url === '--serve' && process.argv.length === 3) {
  const address = new URL(topicPreviewUrl)
  const bridgePath = process.env.LOOM_SHARED_CONTEXT_BRIDGE
  const bridge = bridgePath && await loadBridge(bridgePath)
  const origin = projectOrigin(bridge ? bridge.endpoint.origin : process.env.LOOM_TEAM_PROJECT_ORIGIN ?? '')
  const mcpFile = process.env.LOOM_TEAM_PROJECT_MCP_FILE
  const dataDir = bridgePath ? join(dirname(bridgePath), 'team-projects') : process.env.LOOM_TEAM_PROJECT_DATA_DIR
  const host = origin && mcpFile && dataDir ? { origin, mcpFile, dataDir,
    codex: process.env.LOOM_TEAM_PROJECT_CODEX ?? '/usr/bin/codex', caFile: process.env.NODE_EXTRA_CA_CERTS } : undefined
  if (!bridge && !host) throw new Error('缺少 Loom 本机连接器配置。')
  const profile = process.env.LOOM_CODEX_WORKER_PROFILE
  const lifetime = new AbortController()
  const worker = origin && dataDir ? codexWorkerConnector({ origin, dataDir, profile }, lifetime.signal) : undefined
  const listener = createTopicPreviewServer(bridge ? preview : undefined, host ? code => connectTeamProject(host, code) : undefined,
    worker ? code => worker.connect(code) : undefined)
  listener.listen(Number(address.port), address.hostname)
  if (worker) {
    const serving = worker.serve()
    const close = () => { lifetime.abort(); listener.close(); void serving }
    for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, close)
  }
} else if (!code || link !== url || process.argv.length !== 3) {
  process.exitCode = 1
} else {
  process.title = 'Loom topic preview'
  try {
    await preview(code)
  } catch {
    spawnSync('/usr/bin/zenity',
      ['--error', '--title=Loom · 话题读取失败', '--no-markup', '--text=请返回任务，确认飞书授权后重新打开话题。'],
      { stdio: 'ignore' })
    process.exitCode = 1
  }
}

async function preview(code: string) {
  const bridge = await loadBridge(process.env.LOOM_SHARED_CONTEXT_BRIDGE ?? '')
  const topic = await readContext(bridge, code, AbortSignal.timeout(10_000))
  const entries = topic.fragments.map(fragment =>
    [new Date(fragment.at).toLocaleString('zh-CN', { hour12: false }), fragment.text, fragment.url].join('\n'))
  if (topic.truncated) entries.push('话题较长，以上是本次读取的消息。')
  const window = spawn('/usr/bin/zenity',
    ['--text-info', '--title=Loom · 话题原文', '--width=720', '--height=540', '--ok-label=关闭'],
    { stdio: ['pipe', 'ignore', 'ignore'] })
  window.stdin.on('error', () => {}) // The dialog can close before the pipe is flushed.
  await once(window, 'spawn')
  window.stdin.end(entries.join('\n\n'))
  await setTimeout(300)
  if (window.signalCode || (window.exitCode !== null && window.exitCode !== 0)) throw new Error('Preview window failed')
}

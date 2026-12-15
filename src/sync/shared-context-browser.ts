import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { teamProjectLocalSetupUrl } from '../app/team-project-types.ts'
import { codexWorkerConnectUrl } from '../app/codex-worker-types.ts'
import { codeSchema } from './shared-context-client.ts'
import { ProjectResponseError, teamProjectSecret } from './team-project-client.ts'
import { CodexLoginRequired } from './managed-codex.ts'
import { GoogleAgentSetupError, googleAgentSetupMessage } from './managed-google.ts'
import { DesktopAgentSetupError, desktopAgentMessages } from './desktop-agent-errors.ts'

export const topicPreviewUrl = 'http://127.0.0.1:40765/open'
const setupPath = new URL(teamProjectLocalSetupUrl).pathname
const workerPath = new URL(codexWorkerConnectUrl).pathname
const connectionErrorHeader = 'x-loom-connection-error'
const workerUnavailable = 'worker-unavailable'
const workerLoginRequired = 'worker-login-required'
const googleSetupOutcomes = Object.fromEntries((['antigravity', 'gemini'] as const).flatMap(agent =>
  (['cli-missing', 'cli-unsupported', 'login-required', 'connection-failed'] as const).map(issue => [`${agent}-${issue}`, googleAgentSetupMessage(agent, issue)])))

function page(res: ServerResponse, mode: 'topic' | 'project' | 'worker') {
  const nonce = randomBytes(18).toString('base64')
  const title = { topic: 'Loom 本机预览', project: '连接本机 Codex', worker: '连接个人 Agent' }[mode]
  const success = mode === 'worker' ? '个人 Agent 已连接。返回偏好设置查看状态，再启用群任务派发。'
    : 'Codex 已配置。请新开一个 Codex 会话使用共享项目。'
  const retry = mode === 'worker' ? '请在「偏好设置 → 个人 Agent」重新发起连接。'
    : '请从共享项目重新发起连接。'
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  })
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Loom · ${title}</title>
    <style>:root{color-scheme:light dark}main{max-width:33rem;margin:12vh auto;padding:0 1.5rem;font:16px/1.65 system-ui}button{font:inherit;min-height:44px;padding:0 .85rem}</style>
    <main><h1>${title}</h1><p id="status" role="status">${mode === 'topic' ? '正在读取已授权的话题…' : '请在本机确认连接。'}</p>
    <button id="back" type="button">${mode === 'worker' ? '返回偏好设置' : '返回授权页'}</button>
    <noscript><p>请在支持 JavaScript 的浏览器里打开 Loom 工作台。</p></noscript></main>
    <script nonce="${nonce}">
      const status = document.getElementById('status')
      const code = location.hash.slice(1)
      const setup = ${mode !== 'topic'}
      const path = location.pathname
      history.replaceState(null, '', path)
      document.getElementById('back').onclick = () => history.back()
      const valid = setup ? /^[a-f0-9]{64}$/.test(code) : /^[A-Za-z0-9_-]{43}$/.test(code)
      if (!valid) {
        status.textContent = setup ? ${JSON.stringify(retry)} : '请从 Loom 工作台打开预览。'
      } else {
        fetch(path, {method:'POST', credentials:'omit', headers:{'content-type':'application/json'}, body:JSON.stringify({code})})
          .then(response => {
            if (setup) {
              const outcomes = {
                ...${mode === 'worker' ? JSON.stringify({ ...googleSetupOutcomes, ...desktopAgentMessages }) : '{}'},
                '${workerUnavailable}': '这台电脑的 Loom 连接器尚未关联工作台。请更新本机连接器后重试。',
                '${workerLoginRequired}': '请先在这台电脑上登录 Codex CLI，再回到工作台重新连接。',
                409: '本机正在处理另一个请求，请稍后重试。',
                410: ${JSON.stringify('授权未能完成。' + retry)},
                422: '已取消连接。',
                424: '盒子暂时无法核验授权。请回到工作台重试。',
                503: '本机连接器没能完成配置检查。请检查本机配置后重新连接。',
              }
              const outcome = response.headers.get('${connectionErrorHeader}') ?? response.status
              status.textContent = response.ok ? ${JSON.stringify(success)}
                : outcomes[outcome] ?? ${JSON.stringify(mode === 'worker' ? '连接未完成。' + retry
                  : '连接未完成。请回到共享项目重试，或使用手动配置。')}
              return
            }
            status.textContent = response.ok ? '话题已在本机窗口打开。' : response.status === 409
              ? '本机正在打开另一个话题，请稍后回到授权页重试。'
              : '无法打开话题。请回到任务重新授权，或确认本机桌面已登录。'
          })
          .catch(() => { status.textContent = '无法连接本机服务，请从工作台重试。' })
      }
    </script></html>`)
}

async function readCode(req: IncomingMessage, setup: boolean) {
  const length = Number(req.headers['content-length'])
  if (!Number.isSafeInteger(length) || length < 1 || length > 128 || req.headers['content-type'] !== 'application/json') return
  const parts: Buffer[] = []
  for await (const chunk of req) parts.push(Buffer.from(chunk))
  const value: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'))
  if (!value || typeof value !== 'object' || !('code' in value) || Object.keys(value).length !== 1) return
  return (setup ? teamProjectSecret : codeSchema).safeParse(value.code).data
}

/** Accepts one-use codes from its own loopback browser page and hands them to the configured native action. */
export function createTopicPreviewServer(openTopic?: (code: string) => Promise<void>,
  connectProject?: (code: string) => Promise<boolean>, connectWorker?: (code: string) => Promise<boolean>) {
  let opening = false
  return createServer({ requestTimeout: 5_000, headersTimeout: 5_000 }, async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    const host = `127.0.0.1:${req.socket.localPort}`
    if (req.headers.host !== host) { res.writeHead(403).end(); return }
    const mode = req.url === setupPath ? 'project' : req.url === workerPath ? 'worker' : req.url === '/open' ? 'topic' : undefined
    if (!mode || mode === 'topic' && !openTopic || mode === 'project' && !connectProject) { res.writeHead(404).end(); return }
    if (req.method === 'GET') { page(res, mode); return }
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    if (req.headers.origin !== `http://${host}`) { res.writeHead(403).end(); return }
    if (opening) { res.writeHead(409).end(); return }
    opening = true
    try {
      const code = await readCode(req, mode !== 'topic').catch(() => undefined)
      if (!code) { res.writeHead(400).end(); return }
      if (mode === 'topic') await openTopic!(code)
      else {
        const connect = mode === 'worker' ? connectWorker : connectProject
        if (!connect) {
          res.writeHead(503, { [connectionErrorHeader]: workerUnavailable }).end()
          return
        }
        if (!await connect(code)) { res.writeHead(422).end(); return }
      }
      res.writeHead(204).end()
    } catch (error) {
      let status = 503
      if (mode === 'worker' && error instanceof CodexLoginRequired) res.setHeader(connectionErrorHeader, workerLoginRequired)
      if (mode === 'worker' && error instanceof GoogleAgentSetupError) res.setHeader(connectionErrorHeader, `${error.agent}-${error.issue}`)
      if (mode === 'worker' && error instanceof DesktopAgentSetupError) res.setHeader(connectionErrorHeader, error.issue)
      if (mode !== 'topic' && error instanceof ProjectResponseError) {
        if (error.status === 401 || error.status === 403) status = 410
        else if (error.status >= 500) status = 424
      }
      res.writeHead(status).end()
    } finally {
      opening = false
    }
  })
}

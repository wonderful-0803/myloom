/** Company product HTTP boundary. Separate from Harness and its loopback-only administration. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { guideRound, guideRoundQuery, legacyGuideRound } from '../app/loom-guide.ts'
import { AccessDenied } from './access.ts'
import { LoginRequired, ProductSessions } from './auth.ts'
import type { StateProduct } from './product.ts'
import { StateConflict } from './ports.ts'
import { requireConsoleOrigin } from './operator-login.ts'
import type { PersonalInstallations } from './personal-installations.ts'
import type { AppGroupAdmins } from './app-group-admins.ts'
import type { WorkbenchHttpControl } from './workbench.ts'
import type { MemoryIdentity, PersonalMemory } from './personal-memory.ts'
import { importedSummaryBodyBytes, type GroupSummaries } from './group-summaries.ts'
import { SummaryBaseCallbackError } from './summary-base.ts'
import { taskMaterialBodyBytes } from './task-material.ts'
import { taskEntryPath, taskEntryQuery } from './group-request.ts'
import { hash } from './hash.ts'
import { topicAuthorizationPrefix, type SharedContext } from './shared-context.ts'
import { topicPreviewUrl } from '../sync/shared-context-browser.ts'
import { teamProjectAgentGroupDraftsPath, teamProjectAgentPath, teamProjectAgentSetupPath, teamProjectsLanding, teamProjectsPath } from '../app/team-project-types.ts'
import { TeamProjectRosterUnavailable, type TeamProjects } from './team-projects.ts'
import type { CodexWorkerDirectory } from './codex-worker-directory.ts'
import { codexWorkerDevicePath, codexWorkerSetupPath } from '../app/codex-worker-types.ts'

export interface WorkspaceDirectory {
  list(actor: string, updates?: boolean): Promise<unknown>; resolve(actor: string, id?: string): Promise<StateProduct>
  chats(actor: string): Promise<unknown>; members(actor: string, chatId: string): Promise<unknown>
  create(actor: string, input: unknown): Promise<unknown>; retry(actor: string, id: string): Promise<unknown>
  gateway?(actor: string, id?: string): Promise<GatewayHttpControl | undefined>
  sharedContext?(): SharedContext | undefined
}
export interface GatewayHttpControl {
  info(actor: string): Promise<unknown>
  pair(actor: string, input: unknown): Promise<unknown>
  register(actor: string, input: unknown): Promise<unknown>
  devices(actor: string): Promise<unknown>
  revoke(actor: string, deviceId: string): Promise<unknown>
}
export interface ProductHttpOptions { product: StateProduct; sessions: ProductSessions; origin: string; assets: string; development?: boolean; admission?: AppGroupAdmins; operatorLogin?: boolean; localOperator?: boolean; workspaces?: WorkspaceDirectory; gateway?: GatewayHttpControl; workbench?: WorkbenchHttpControl; employees?: PersonalInstallations; memory?: PersonalMemory; summaries?: GroupSummaries
  teamProjects?(): TeamProjects | undefined
  workerDirectory?: CodexWorkerDirectory
  privateProduct?(identity: MemoryIdentity): Promise<StateProduct | undefined> }
/** Invalid JSON/size, distinct from an unavailable database. */
class InvalidBody extends Error {}
const summaryLanding = z.object({ baseBoard: z.uuid(), baseReport: z.string().regex(/^[a-f\d]{64}$/),
  baseEvidence: z.string().regex(/^[a-f\d]{64}$/).optional(), baseChild: z.string().max(80).optional() })
function summaryLandingQuery(params: URLSearchParams) {
  const data = summaryLanding.safeParse(Object.fromEntries(params))
  return data.success ? new URLSearchParams(data.data).toString() : undefined
}
function taskLoginDestination(destination: string | undefined) {
  const match = /^\/orchestrator\/loom\/\?([^#]*)#tasks$/.exec(destination ?? '')
  const task = match && taskEntryQuery(new URLSearchParams(match[1]))
  return task ? taskEntryPath(task) : undefined
}
function cookie(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers.cookie ?? ''
  if (raw.length > 8192) throw new AccessDenied('Invalid cookie')
  const matches = raw.split(';').map(value => value.trim()).filter(value => value.startsWith(`${name}=`))
  if (matches.length > 1) throw new AccessDenied('Ambiguous cookie')
  return matches[0]?.slice(name.length + 1)
}
function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
async function body(req: IncomingMessage, limit = 160_000, allowEmpty = false) {
  const chunks: Buffer[] = []; let length = 0
  for await (const chunk of req) { length += chunk.length; if (length > limit) throw new InvalidBody('Request too large'); chunks.push(Buffer.from(chunk)) }
  if (allowEmpty && !length) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown } catch { throw new InvalidBody('Invalid JSON body') }
}
const projectApi = '/orchestrator/api/loom' + teamProjectsPath
const projectLandingQuery = '?team-projects=1'
const agentSecret = /^Bearer ([a-f0-9]{64})$/
const projectBodyBytes = 16_000

async function teamProjectOperation(service: TeamProjects, identity: { actor: string; tenantKey: string; until?: number | null },
  method: string, route: string[], requestId: string, input: () => Promise<unknown>): Promise<unknown> {
  const [id, section, subject, action] = route
  if (route.length === 0 && method === 'GET') return service.catalog(identity)
  if (route.length === 0 && method === 'POST') return service.create(identity, await input(), requestId)
  if (route.length === 1 && method === 'GET') return service.detail(identity, id!)
  if (route.length === 2 && section === 'updates' && method === 'POST') return service.publish(identity, id!, await input(), requestId)
  if (route.length === 2 && section === 'access' && method === 'POST') return service.grant(identity, id!, await input())
  if (route.length === 2 && section === 'access' && method === 'DELETE') return service.revoke(identity, id!)
  if (route.length === 3 && section === 'access' && subject === 'setup' && method === 'POST') return service.prepareAgentSetup(identity, id!, await input())
  if (route.length === 4 && method === 'POST') {
    if (section === 'updates' && action === 'correct') return service.correct(identity, id!, subject!, await input(), requestId)
    if (section === 'updates' && action === 'withdraw') return service.withdraw(identity, id!, subject!, await input(), requestId)
    if (section === 'drafts' && action === 'publish') return service.publishDraft(identity, id!, subject!, await input(), requestId)
    if (section === 'drafts' && action === 'approve-group') return service.approveGroupDraft(identity, id!, subject!, await input(), requestId)
  }
}
function topicAuthorizationPage(res: ServerResponse, grant?: { code: string; expiresAt: string }) {
  const title = grant ? '话题读取已授权' : '未完成话题读取授权'
  const content = grant ? `<p>用这台电脑上的 Loom 打开当前话题。</p>
    <a class="primary" href="${topicPreviewUrl}#${grant.code}" rel="noreferrer">打开本机预览</a>
    <details><summary>没有打开？</summary>
      <p>如果飞书内无法启动本机应用，请在已登记电脑的浏览器里打开工作台后重试。</p>
      <label>手动连接授权码 <input readonly dir="ltr" autocomplete="off" spellcheck="false" value="${grant.code}"></label>
      <p>有效至 ${new Date(grant.expiresAt).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}（北京时间）。</p>
    </details>`
    : '<p>请回到任务，用当前飞书账号重试。若飞书提示权限不足，请联系工作台管理员开通群消息只读权限。</p>'
  res.writeHead(grant ? 200 : 403, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'self'; form-action 'none'" })
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${title} · Loom</title><style>
    :root{color-scheme:light dark}body{max-width:35rem;margin:12vh auto;padding:0 1.5rem;font:16px/1.65 system-ui}
    h1{line-height:1.2}input{box-sizing:border-box;display:block;width:100%;margin-top:.4rem;padding:.65rem;font:16px ui-monospace,monospace}
    .primary{display:inline-flex;align-items:center;min-height:44px;padding:0 1rem;border-radius:.5rem;background:#1d4ed8;color:#fff;text-decoration:none;font-weight:600}
    details{margin:1rem 0}summary{display:list-item;padding:.5rem 0;cursor:pointer}
    </style>
    <main><h1>${title}</h1>${content}<a href="/orchestrator/loom/#tasks">返回任务</a></main></html>`)
}
export function productHttp(options: ProductHttpOptions) {
  const origin = new URL(options.origin)
  if (options.operatorLogin && options.localOperator) throw new Error('Choose one console mode')
  if (options.operatorLogin || options.localOperator) requireConsoleOrigin(options.origin)
  if (origin.origin !== options.origin || origin.username || origin.password || origin.protocol !== 'https:' && !((options.development || options.operatorLogin || options.localOperator) && origin.hostname === '127.0.0.1' && origin.protocol === 'http:')) throw new Error('Product origin must be explicit HTTPS')
  if (options.admission && (!options.employees || !options.workspaces)) throw new Error('Shared admission requires the employee portal and workspace directory')
  if (options.employees && (options.localOperator || options.operatorLogin || origin.protocol !== 'https:')) throw new Error('Employee setup requires verified Feishu HTTPS login')
  if ((options.memory || options.summaries) && (options.localOperator || options.operatorLogin)) throw new Error('Personal workbench features require portal login')
  const secure = origin.protocol === 'https:', sessionName = secure ? '__Host-loom_session' : 'loom_session', browserName = secure ? '__Host-loom_login' : 'loom_login'
  const setCookie = (name: string, value: string, age: number) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`
  const authenticate = (token?: string, csrf?: string, enforceMembership = true) => options.localOperator ? options.sessions.localOperator(csrf) : options.sessions.authenticate(token, csrf, enforceMembership)
  const sharedContext = () => options.workspaces ? options.workspaces.sharedContext?.() : options.product.options.sharedContext
  const teamProjects = () => secure && !options.localOperator && !options.operatorLogin ? options.teamProjects?.() : undefined
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader('referrer-policy', 'no-referrer')
    res.setHeader('x-content-type-options', 'nosniff')
    try {
      if ((options.operatorLogin || options.localOperator) && (req.headers.host !== origin.host || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')))
        throw new AccessDenied('SSH console requires the configured loopback Host and connection')
      if (options.localOperator) {
        res.setHeader('cross-origin-resource-policy', 'same-origin')
        if (req.headers.origin !== undefined && req.headers.origin !== options.origin
          || req.headers['sec-fetch-site'] === 'cross-site' && req.headers['sec-fetch-mode'] !== 'navigate') throw new AccessDenied('Local console requires same-origin requests')
      }
      const url = new URL(req.url ?? '/', options.origin), method = req.method ?? 'GET'
      if (url.pathname === '/healthz') { json(res, 200, { status: 'up' }); return }
      if (url.pathname === codexWorkerDevicePath || url.pathname === codexWorkerSetupPath) {
        const secret = agentSecret.exec(req.headers.authorization ?? '')?.[1]
        const setup = url.pathname === codexWorkerSetupPath, preview = setup && method === 'GET'
        if (!secure || options.operatorLogin || options.localOperator || !secret || url.search
          || !preview && (method !== 'POST' || req.headers.origin !== options.origin
            || req.headers['content-type']?.split(';')[0] !== 'application/json')) throw new AccessDenied()
        const service = options.workerDirectory ? await options.workerDirectory.resolve(setup ? 'setup' : 'device', secret)
          : teamProjects()?.codexWorker ?? options.product.options.codexWorker
        if (!service) throw new AccessDenied()
        if (preview) { json(res, 200, await service.previewSetup(secret)); return }
        const response = setup
          ? await service.redeemSetup(secret, await body(req, 512))
          : await service.deviceRequest(secret, await body(req, 112_000))
        json(res, 200, response); return
      }
      if (url.pathname === teamProjectAgentPath || url.pathname === teamProjectAgentPath + '/drafts' || url.pathname === teamProjectAgentSetupPath || url.pathname === teamProjectAgentGroupDraftsPath) {
        const service = teamProjects(), secret = agentSecret.exec(req.headers.authorization ?? '')?.[1]
        if (!service || !secret || url.search) throw new AccessDenied()
        if (url.pathname === teamProjectAgentSetupPath) {
          if (method === 'GET') { json(res, 200, await service.previewAgentSetup(secret)); return }
          if (method === 'POST' && req.headers['content-type']?.split(';')[0] === 'application/json') {
            json(res, 200, await service.redeemAgentSetup(secret, await body(req, 256))); return
          }
        }
        if (method === 'GET' && url.pathname === teamProjectAgentPath) {
          json(res, 200, await service.readAgent(secret)); return
        }
        const forGroup = url.pathname === teamProjectAgentGroupDraftsPath
        if (method === 'POST' && (forGroup || url.pathname === teamProjectAgentPath + '/drafts')
          && req.headers['content-type']?.split(';')[0] === 'application/json') {
          json(res, 200, await service.stageAgent(secret, await body(req, projectBodyBytes), forGroup)); return
        }
        json(res, 404, { error: 'Not found' }); return
      }
      if (url.pathname === '/orchestrator/api/loom/shared-context/read') {
        const service = sharedContext()
        if (!secure || options.localOperator || options.operatorLogin || !service || method !== 'POST' || url.search
          || req.headers['content-type']?.split(';')[0] !== 'application/json') throw new AccessDenied()
        json(res, 200, await service.read(await body(req, 512))); return
      }
      if (options.localOperator && ['/auth/login', '/auth/operator', '/auth/callback', '/auth/logout'].includes(url.pathname)) {
        if (['GET', 'HEAD'].includes(method)) { res.writeHead(302, { location: '/orchestrator/loom/', 'cache-control': 'no-store' }); res.end() }
        else json(res, 404, { error: '此工作台已取消登录，请直接打开工作台。' })
        return
      }
      if (url.pathname === '/auth/login' && method === 'GET') {
        const report = options.summaries?.base && summaryLandingQuery(url.searchParams)
        const task = taskEntryQuery(url.searchParams)
        const destination = teamProjects() && url.search === projectLandingQuery ? teamProjectsLanding
          : report ? '/orchestrator/loom/?' + report + '#board' : task ? taskEntryPath(task) : undefined
        const value = await options.sessions.begin(cookie(req, browserName), destination)
        res.writeHead(302, { location: value.location, 'set-cookie': setCookie(browserName, value.browser, 300), 'cache-control': 'no-store' }); res.end(); return
      }
      if (options.operatorLogin && url.pathname === '/auth/operator' && method === 'GET') {
        const state = url.searchParams.get('state') ?? ''
        if (!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new AccessDenied('Invalid login state')
        // A non-CORS HTTP form navigation under no-referrer sends Origin: null in Chromium.
        // Keep same-origin provenance for this private form; cross-origin referrers remain suppressed.
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'same-origin',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" })
        res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Loom 管理员登录</title><style>body{max-width:420px;margin:12vh auto;padding:24px;font:16px system-ui;color:#23352c;background:#fafaf7}input,button{box-sizing:border-box;width:100%;padding:12px;margin-top:16px}button{background:#344f40;color:white;border:0;border-radius:6px}</style><h1>Loom 管理员登录</h1><p>请输入通过 SSH 获取的临时登录码。登录码五分钟内有效，仅能使用一次。</p><form method="post" action="/auth/operator"><input type="hidden" name="state" value="${state}"><label>临时登录码<input name="code" type="password" autocomplete="one-time-code" required maxlength="43" minlength="43"></label><button>进入工作台</button></form></html>`); return
      }
      if (options.operatorLogin && url.pathname === '/auth/operator' && method === 'POST') {
        if (req.headers.origin !== options.origin || req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') throw new AccessDenied('Same-origin login form required')
        let encoded = ''
        for await (const chunk of req) { encoded += String(chunk); if (Buffer.byteLength(encoded) > 4096) throw new InvalidBody('Login form exceeds budget') }
        const form = new URLSearchParams(encoded)
        if (form.getAll('state').length !== 1 || form.getAll('code').length !== 1 || [...form.keys()].some(key => !['state', 'code'].includes(key))) throw new InvalidBody('Invalid login form')
        const value = await options.sessions.callback(form.get('state')!, cookie(req, browserName) ?? '', form.get('code')!)
        res.writeHead(303, { location: taskLoginDestination(value.destination) ?? '/orchestrator/loom/', 'set-cookie': [setCookie(sessionName, value.token, 3600), setCookie(browserName, '', 0)], 'cache-control': 'no-store' }); res.end(); return
      }
      if (!options.operatorLogin && url.pathname === '/auth/callback' && method === 'GET') {
        const state = url.searchParams.get('state') ?? ''
        if (options.summaries?.base && state.startsWith('summary-base.')) {
          const token = cookie(req, sessionName), identity = await authenticate(token, undefined, false)
          const query = new URLSearchParams()
          try {
            const result = await options.summaries.base.finish(identity, identity.csrf, state.slice('summary-base.'.length),
              url.searchParams.get('code') ?? '', () => authenticate(token, identity.csrf, false), url.searchParams.get('error') ?? undefined)
            query.set('baseBoard', result.board); query.set('baseReport', result.reportId)
          } catch (error) {
            if (error instanceof SummaryBaseCallbackError) {
              query.set('baseBoard', error.selection.board); query.set('baseReport', error.selection.reportId)
              query.set('baseAction', error.action)
              if (error.issue) query.set('baseIssue', error.issue)
              if (error.scopes?.length) query.set('baseScopes', error.scopes.join(' '))
              if (error.detail) query.set('baseError', error.detail)
            } else {
              query.set('baseIssue', error instanceof AccessDenied ? 'expired' : 'unavailable')
            }
          }
          res.writeHead(302, { location: '/orchestrator/loom/?' + query + '#board', 'cache-control': 'no-store' }); res.end(); return
        }
        if (state.startsWith(topicAuthorizationPrefix)) {
          const service = sharedContext()
          if (!secure || !service || url.searchParams.getAll('state').length !== 1 || url.searchParams.getAll('code').length !== 1) {
            topicAuthorizationPage(res); return
          }
          try {
            const identity = await authenticate(cookie(req, sessionName))
            const grant = await service.finish(identity, state.slice(topicAuthorizationPrefix.length), url.searchParams.get('code')!)
            await authenticate(cookie(req, sessionName), identity.csrf)
            topicAuthorizationPage(res, grant)
          } catch { topicAuthorizationPage(res) }
          return
        }
        if (options.summaries && state.startsWith('summary-import.')) {
          const token = cookie(req, sessionName)
          const identity = await authenticate(token, undefined, false)
          let query: string
          try {
            const result = await options.summaries.finishDocumentImport(identity, identity.csrf, state.slice('summary-import.'.length),
              url.searchParams.get('code') ?? '', () => authenticate(token, identity.csrf, false))
            query = 'reportImport=' + encodeURIComponent(result.id)
          } catch (error) {
            const reason = error instanceof StateConflict ? error.message : '无法导入飞书文档。请确认使用同一飞书账号、有权读取原文档，并已开通工作台的文档只读权限。'
            query = 'reportImportError=' + encodeURIComponent(reason)
          }
          res.writeHead(302, { location:'/orchestrator/loom/?'+query+'#board', 'cache-control':'no-store' }); res.end(); return
        }
        if (options.employees && state.startsWith('employee.')) {
          const identity = await authenticate(cookie(req, sessionName), undefined, false)
          try { await options.admission?.require(identity.actor, true); await options.employees.confirm(identity, state, url.searchParams.get('code') ?? '') }
          catch (error) {
            const reason = error instanceof StateConflict ? error.message : '应用授权未完成，请检查回调地址、当前飞书账号和应用发布状态。'
            res.writeHead(302, { location: '/orchestrator/loom/?setup=1&notice=' + encodeURIComponent(reason), 'cache-control': 'no-store' }); res.end(); return
          }
          res.writeHead(302, { location: '/orchestrator/loom/?setup=1', 'cache-control': 'no-store' }); res.end(); return
        }
        const value = await options.sessions.callback(url.searchParams.get('state') ?? '', cookie(req, browserName) ?? '', url.searchParams.get('code') ?? '')
        const destination = value.destination === teamProjectsLanding && teamProjects() ? teamProjectsLanding
          : value.destination?.startsWith('/orchestrator/loom/?baseBoard=') ? value.destination : taskLoginDestination(value.destination) ?? '/orchestrator/loom/'
        res.writeHead(302, { location: destination, 'set-cookie': [setCookie(sessionName, value.token, 3600), setCookie(browserName, '', 0)], 'cache-control': 'no-store' }); res.end(); return
      }
      const token = options.localOperator ? undefined : cookie(req, sessionName), write = !['GET', 'HEAD'].includes(method)
      if (write && (req.headers.origin !== options.origin || typeof req.headers['x-loom-csrf'] !== 'string')) throw new AccessDenied('Same-origin verified request required')
      const employeeView = url.searchParams.get('installation') === 'mine'
      if (url.searchParams.has('installation') && (!options.employees || !employeeView || url.searchParams.getAll('installation').length !== 1)) throw new AccessDenied()
      const shell = url.pathname === '/' || url.pathname === '/orchestrator/loom' || url.pathname.startsWith('/orchestrator/loom/')
      const projectsPage = shell && !!teamProjects()
      // New Friday administrators may register their first group before gaining any task ACL.
      const directoryRoute = !!options.admission && /^\/orchestrator\/api\/loom\/workspaces(?:\/|$)/.test(url.pathname)
      const identityRoute = directoryRoute || projectsPage || (!!options.employees && (shell || employeeView)) || url.pathname === '/auth/session' || url.pathname === '/auth/logout' || url.pathname.startsWith('/orchestrator/api/loom/workbench/')
      const session = await authenticate(token, write ? String(req.headers['x-loom-csrf']) : undefined, !identityRoute)
      if (url.pathname === '/orchestrator/loom' && method === 'GET') { res.writeHead(308, { location: '/orchestrator/loom/', 'cache-control': 'no-store' }); res.end(); return }
      if (url.pathname === '/' && method === 'GET') { res.writeHead(302, { location: '/orchestrator/loom/', 'cache-control': 'no-store' }); res.end(); return }
      if (url.pathname === '/auth/session' && method === 'GET') { const { actor, tenantKey, csrf, until } = session; json(res, 200, { ...("mode" in session ? { mode: session.mode } : {}), actor, tenantKey, csrf, until }); return }
      if (url.pathname === '/auth/logout' && method === 'POST') {
        await options.sessions.revoke(token!); res.setHeader('set-cookie', setCookie(sessionName, '', 0)); json(res, 200, { loggedOut: true }); return
      }
      const prefix = '/orchestrator/api/loom'
      if (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)) {
        const path = url.pathname.slice(prefix.length).split('/').filter(Boolean).map(decodeURIComponent)
        if (path[0] === 'tasks' && path[2] === 'shared-context-grant' && (!secure || options.operatorLogin || options.localOperator || employeeView)) throw new AccessDenied()
        const requestId = write ? z.string().min(8).max(200).parse(req.headers['idempotency-key']) : 'read'
        if (path[0] === 'workbench') {
          if (path[1] === 'team-projects') {
            const service = teamProjects()
            if (!service || url.search) throw new AccessDenied()
            if (path[2] === 'codex-worker') {
              const worker = service.codexWorker
              if (!worker) throw new AccessDenied()
              if (path.length === 3 && method === 'GET') { json(res, 200, await worker.view(session)); return }
              if (path.length === 3 && method === 'POST') { json(res, 200, await worker.configure(session, await body(req, 512))); return }
              if (path.length === 4 && path[3] === 'setup' && method === 'POST') { json(res, 200, await worker.prepareSetup(session, await body(req, 512, true))); return }
              json(res, 404, { error: 'Not found' }); return
            }
            const result = await teamProjectOperation(service, session, method, path.slice(2), requestId, () => body(req, projectBodyBytes))
            if (result === undefined) { json(res, 404, { error: 'Not found' }); return }
            json(res, 200, result); return
          }
          if (path[1] === 'summaries' && options.summaries) {
            const weeklyHistory = method === 'GET' && path.length === 5 && path[3] === 'weekly-projects' && path[4] === 'history'
            const allowedQuery = weeklyHistory ? ['before', 'projectId'] : ['before', 'report']
            const keys = [...url.searchParams.keys()]
            if (keys.some(key => !allowedQuery.includes(key)) || keys.length !== new Set(keys).size || !weeklyHistory && keys.length > 1)
              throw new AccessDenied('个人看板根据当前飞书身份读取。')
            const service = options.summaries
            const id = path[2]
            if (method === 'GET' && path.length === 2) { json(res, 200, await service.board(session)); return }
            if (method === 'POST' && path.length === 3 && id === 'import' && !url.search) {
              json(res, 202, await service.importReport(session, session.csrf, await body(req, importedSummaryBodyBytes), requestId)); return
            }
            if (method === 'GET' && path.length === 3 && id === 'runs' && !url.search) { json(res, 200, await service.runs(session)); return }
            if (method === 'POST' && path.length === 2) { json(res, 200, await service.save(session, await body(req), requestId)); return }
            if (method === 'PUT' && path.length === 3) { json(res, 200, await service.save(session, await body(req), requestId, id)); return }
            if (method === 'DELETE' && path.length === 3 && id !== 'runs' && !url.search) { json(res, 200, await service.remove(session, id!, await body(req), requestId)); return }
            if (method === 'GET' && path.length === 3) { json(res, 200, await service.report(session, id!, url.searchParams.get('before') ?? undefined, url.searchParams.get('report') ?? undefined)); return }
            if (method === 'POST' && path.length === 4 && path[3] === 'subscription' && !url.search) {
              json(res, 202, await service.updateSubscription(session, id!, await body(req,512), requestId)); return
            }
            if (method === 'PUT' && path.length === 4 && path[3] === 'progress' && !url.search) { json(res, 200, await service.editProgress(session, id!, await body(req), requestId)); return }
            if (method === 'PUT' && path.length === 4 && path[3] === 'row' && !url.search) { json(res, 200, await service.editRow(session, id!, await body(req), requestId)); return }
            if (path[3] === 'weekly-projects') {
              if (path.length === 4 && !url.search) {
                if (method === 'GET') { json(res, 200, await service.weeklyProjects(session, id!)); return }
                if (method === 'PUT') { json(res, 200, await service.editWeeklyProject(session, id!, await body(req), requestId)); return }
              }
              if (weeklyHistory) {
                json(res, 200, await service.weeklyProjectHistory(session, id!, url.searchParams.get('before') ?? undefined,
                  url.searchParams.get('projectId') ?? undefined)); return
              }
            }
            if (path.length === 4 && path[3] === 'base' && service.base) {
              if (method === 'GET' && url.searchParams.has('report')) { json(res, 200, await service.base.status(session, id!, url.searchParams.get('report')!)); return }
              if (method === 'POST' && !url.search) { json(res, 202, await service.base.request(session, session.csrf, id!, await body(req), requestId)); return }
            }
            if (method === 'GET' && path.length === 4 && path[3] === 'base-export' && service.base && url.searchParams.has('report')) {
              json(res, 200, await service.base.exportStatus(session, id!, url.searchParams.get('report')!)); return
            }
            json(res, 404, { error: 'Not found' }); return
          }
          if (path[1] === 'memory' && options.memory) {
            if (url.search) throw new AccessDenied('Personal memory uses only the signed-in portal identity')
            const memory = options.memory
            if (method === 'GET' && path.length === 2) { json(res, 200, await memory.snapshot(session)); return }
            if (method === 'POST' && path.length === 3 && path[2] === 'observations') { json(res, 200, await memory.observe(session, await body(req))); return }
            if (method === 'POST' && path.length === 3 && path[2] === 'tasks') { json(res, 200, await memory.submit(session, await body(req), requestId)); return }
            if (method === 'POST' && path.length === 3 && path[2] === 'direct' && options.privateProduct) {
              const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(await body(req))
              json(res, 200, await memory.directSetting(session, enabled)); return
            }
            if (options.privateProduct && path[2] === 'direct-tasks') {
              const product = await options.privateProduct(session), id = path[3]
              if (method === 'GET' && !id) {
                const tasks = product ? (await product.snapshot(session.actor)).tasks : []
                json(res, 200, { tasks }); return
              }
              if (!product || !id || !/^[a-f0-9]{16,64}$/.test(id)) throw new AccessDenied('Private Feishu task is unavailable')
              if (path.length === 4 && method === 'GET') { json(res, 200, await product.progress(session.actor, id)); return }
              if (path.length === 5 && path[4] === 'artifact' && ['GET', 'PUT'].includes(method)) {
                json(res, 200, await product.handle(session.actor, method, ['artifacts', id], {}, write ? await body(req) : undefined, requestId)); return
              }
              if (path.length === 5 && path[4] === 'artifact-file' && method === 'GET') {
                const file = await product.handle(session.actor, 'GET', ['artifacts', id, 'export'], {}, undefined, requestId) as { content: string; mediaType: string; filename: string }
                await authenticate(token, undefined, false)
                res.writeHead(200, { 'content-type': file.mediaType, 'content-disposition': 'attachment; filename="feishu-result"; filename*=UTF-8\'\'' + encodeURIComponent(file.filename), 'cache-control': 'no-store' })
                res.end(Buffer.from(file.content, 'base64')); return
              }
              if (path.length === 5 && path[4] === 'control' && method === 'POST') {
                json(res, 200, await product.handle(session.actor, 'POST', ['tasks', id, 'control'], {}, await body(req), requestId)); return
              }
            }
            if (method === 'POST' && path.length === 4 && path[2] === 'entries') { json(res, 200, await memory.change(session, path[3]!, await body(req))); return }
            if (method === 'GET' && path.length === 4 && path[2] === 'tasks') { json(res, 200, await memory.result(session, path[3]!)); return }
            if (method === 'GET' && path.length === 5 && path[2] === 'tasks' && path[4] === 'download') {
              const file = await memory.document(session, path[3]!)
              await authenticate(token, undefined, false)
              res.writeHead(200, { 'content-type': file.metadata.mediaType, 'content-disposition': 'attachment; filename="personal-task.docx"', 'cache-control': 'no-store' })
              res.end(file.bytes); return
            }
            json(res, 404, { error: 'Not found' }); return
          }
          if (path[1] === 'personal' && options.employees && path.length === 3) {
            const service = options.employees
            if (path[2] === 'guide' || path[2] === 'dismiss-guide') {
              if (url.search && url.search !== guideRoundQuery) throw new AccessDenied('使用指南按当前飞书账号和引导版本管理。')
              const round = url.search ? guideRound : legacyGuideRound
              if (method === 'GET' && path[2] === 'guide') { json(res, 200, await service.guideStatus(session,round)); return }
              if (method === 'POST' && path[2] === 'dismiss-guide') {
                const { guideKey } = z.object({ guideKey:z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(await body(req))
                json(res, 200, await service.dismissGuide(session,guideKey,round)); return
              }
            }
            if (path[2] === 'release') {
              if (url.search) throw new AccessDenied('版本公告按当前飞书账号管理。')
              if (method === 'GET') { json(res, 200, await service.releaseStatus(session)); return }
              if (method === 'POST') {
                const { receiptKey } = z.object({ receiptKey:z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(await body(req))
                json(res, 200, await service.releaseStatus(session,receiptKey)); return
              }
            }
            if (method === 'GET' && path[2] === 'status') { const personal = await service.status(session,legacyGuideRound)
              const shared = options.workspaces ? await options.workspaces.list(session.actor) as { groups: {spaceId: string}[]; admissionRole?: string } : { groups: [] }
              json(res, 200, { ...personal, sharedSpaceId: shared.groups[0]?.spaceId, admissionRole: shared.admissionRole }); return }
            if (['bind','activate','chats'].includes(path[2]!)) await options.admission?.require(session.actor, write)
            if (method === 'POST' && path[2] === 'bind') { json(res, 200, await service.begin(session, await body(req))); return }
            if (method === 'GET' && path[2] === 'chats') { json(res, 200, await service.chats(session)); return }
            if (method === 'POST' && path[2] === 'activate') { json(res, 200, await service.activate(session, await body(req))); return }
            json(res, 404, { error: 'Not found' }); return
          }
          if (employeeView && !['capabilities','quick-create'].includes(path[1] ?? '')) throw new AccessDenied()
          if (!options.workbench) { json(res, 404, { error: 'Not found' }); return }
          if (method === 'GET' && path[1] === 'status' && path.length === 2) { json(res, 200, await options.workbench.status(session.actor)); return }
          if (method === 'GET' && path[1] === 'capabilities' && path.length === 2) { json(res, 200, await options.workbench.capabilities(session.actor)); return }
          if (method === 'GET' && path[1] === 'quick-create' && path.length === 2) { json(res, 200, await options.workbench.quickCreate(session.actor)); return }
          if (method === 'POST' && path[1] === 'verify' && path.length === 2) { json(res, 200, await options.workbench.verify(session.actor, await body(req))); return }
          if (method === 'POST' && path[1] === 'bind' && path.length === 2) { json(res, 200, await options.workbench.bind(session.actor, await body(req))); return }
          json(res, 404, { error: 'Not found' }); return
        }
        const selected = employeeView ? await options.employees!.directory(session) : { actor: session.actor, workspaces: options.workspaces }
        const { actor, workspaces } = selected
        if (workspaces && path[0] === 'workspaces') {
          let value
          if (employeeView && options.admission && !(method === 'GET' && path.length === 1)) await options.admission.require(session.actor, write)
          if (method === 'GET' && path.length === 1) {
            const updates = url.searchParams.get('updates') === '1'
            value = await workspaces.list(actor, updates)
            if (employeeView && options.admission && await options.admission.role(session.actor) !== 'administrator') value = { ...value as object, canManage: false }
            if (updates) {
              // Run visibility is based on the signed-in account, including in the employee installation.
              const runs = url.searchParams.get('runs') === '1' && options.summaries
                ? await options.summaries.runs(session).catch(() => null) : undefined
              const data = { directory: value, runs }
              const version = hash([session.actor, employeeView, JSON.stringify(data)])
              value = { version, ...(url.searchParams.get('since') !== version && { data }) }
            }
          }
          else if (method === 'GET' && path[1] === 'chats' && path.length === 2) value = await workspaces.chats(actor)
          else if (method === 'GET' && path[1] === 'members' && path.length === 2) value = await workspaces.members(actor, url.searchParams.get('chatId') ?? '')
          else if (method === 'POST' && path.length === 1) value = await workspaces.create(actor, await body(req))
          else if (method === 'POST' && path.length === 3 && path[2] === 'retry') { z.object({}).strict().parse(await body(req)); value = await workspaces.retry(actor, path[1]!) }
          else { json(res, 404, { error: 'Not found' }); return }
          await authenticate(token, undefined, !employeeView && !directoryRoute); json(res, 200, value); return
        }
        if (url.searchParams.getAll('workspace').length > 1) throw new AccessDenied('Ambiguous workspace selection')
        const workspace = url.searchParams.get('workspace') ?? undefined
        if (workspace) z.uuid().parse(workspace)
        const product = workspaces ? await workspaces.resolve(actor, workspace) : options.product
        if (path[0] === 'personal-agent') {
          const worker = product.options.codexWorker
          if (!secure || options.operatorLogin || options.localOperator || !worker || workspace && product.options.scope.spaceId !== workspace) throw new AccessDenied()
          const identity = { actor, tenantKey: session.tenantKey }
          if (path.length === 1 && method === 'GET') { json(res, 200, await worker.view(identity)); return }
          if (path.length === 1 && method === 'POST') { json(res, 200, await worker.configure(identity, await body(req, 512))); return }
          if (path.length === 2 && path[1] === 'setup' && method === 'POST') { json(res, 200, await worker.prepareSetup(identity, await body(req, 512, true))); return }
          json(res, 404, { error: 'Not found' }); return
        }
        if (path[0] === 'tasks' && path[1] && path[2] === 'shared-context-grant' && path.length === 3) {
          const service = product.options.sharedContext
          if (!service || service !== sharedContext() || !['POST', 'DELETE'].includes(method)) throw new AccessDenied()
          z.object({}).strict().parse(await body(req, 512))
          const result = method === 'POST' ? await service.begin(session, path[1]) : await service.revoke(actor, path[1])
          json(res, 200, result); return
        }
        if (path[0] === 'gateway') {
          const gateway = workspaces?.gateway ? await workspaces.gateway(actor, workspace) : employeeView ? undefined : options.gateway
          if (!gateway) throw new AccessDenied('Product operation is unavailable')
          if (method === 'GET' && path.length === 2 && path[1] === 'info') { json(res, 200, await gateway.info(actor)); return }
          if (method === 'POST' && path.length === 2 && path[1] === 'pair') { json(res, 200, await gateway.pair(actor, await body(req))); return }
          if (method === 'POST' && path.length === 2 && path[1] === 'register') { json(res, 200, await gateway.register(actor, await body(req))); return }
          if (method === 'GET' && path.length === 2 && path[1] === 'devices') { json(res, 200, await gateway.devices(actor)); return }
          if (method === 'POST' && path.length === 4 && path[1] === 'devices' && path[3] === 'revoke') { json(res, 200, await gateway.revoke(actor, path[2]!)); return }
          json(res, 404, { error: 'Not found' }); return
        }
        if (path[0] === 'artifacts' && path[1] && path[2] === 'download' && method === 'GET') {
          const version = url.searchParams.has('version') ? z.coerce.number().int().positive().parse(url.searchParams.get('version')) : undefined
          const result = await product.options.artifacts.read(actor, path[1], version, true)
          await authenticate(token, undefined, !employeeView)
          await product.options.store.transaction(product.options.scope, tx => product.options.access.artifact(tx, actor, path[1]!, 'read', result.manifest))
          res.writeHead(200, { 'content-type': result.manifest.file?.mediaType ?? 'text/plain; charset=utf-8', 'cache-control': 'no-store',
            'content-disposition': `attachment; filename="result.${result.manifest.file ? 'docx' : 'txt'}"; filename*=UTF-8''${encodeURIComponent(result.manifest.filename ?? 'result.txt')}` })
          res.end(result.bytes); return
        }
        const limit = path.length === 3 && path[0] === 'tasks' && path[2] === 'intervention' ? taskMaterialBodyBytes : undefined
        const result = await product.handle(actor, method, path, Object.fromEntries(url.searchParams), write ? await body(req, limit) : undefined, requestId)
        if (method === 'GET' && (path[0] === 'catalog' || path[0] === 'tasks' && path.length === 2))
          await authenticate(token, undefined, false)
        json(res, 200, result); return
      }
      if (url.pathname.startsWith('/orchestrator/loom') && ['GET', 'HEAD'].includes(method)) {
        const asset = url.pathname.slice('/orchestrator/loom'.length).replace(/^\//, '') || 'index.html'
        if (asset !== 'index.html' && !/^assets\/[a-zA-Z0-9_.-]+\.(js|css|png)$/.test(asset)) { json(res, 404, { error: 'Not found' }); return }
        let bytes = await readFile(join(options.assets, asset))
        if (asset === 'index.html') bytes = Buffer.from(bytes.toString('utf8').replace('<head>', `<head><meta name="loom-product-server" content="1">${options.employees ? '<meta name="loom-employee-setup" content="1">' : ''}${options.workspaces ? '<meta name="loom-multiple-groups" content="1">' : ''}${options.memory ? '<meta name="loom-personal-memory" content="1">' : ''}${options.summaries ? '<meta name="loom-group-summaries" content="1">' : ''}${teamProjects() ? '<meta name="loom-team-projects" content="1">' : ''}`))
        res.writeHead(200, { 'content-type': asset.endsWith('.png') ? 'image/png' : asset.endsWith('.js') ? 'text/javascript; charset=utf-8' : asset.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8',
          'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'" })
        res.end(method === 'HEAD' ? undefined : bytes); return
      }
      json(res, 404, { error: 'Not found' })
    } catch (error) {
      if (options.operatorLogin && req.method === 'POST' && req.url?.split('?')[0] === '/auth/operator' && error instanceof AccessDenied) {
        const reasons: Record<string, { code: string; text: string }> = {
          'Same-origin login form required': { code: 'login_origin', text: '登录请求的来源校验未通过。请直接打开下方登录入口，在同一地址提交。' },
          'Login state or browser binding missing': { code: 'login_browser_missing', text: '浏览器未保留本次登录的校验信息。请重新打开登录入口，并允许本站 Cookie。' },
          'Login browser binding changed': { code: 'login_browser_changed', text: '登录页面与当前浏览器的校验信息不匹配。请重新打开登录入口，在新页面提交。' },
          'Login state expired or already used': { code: 'login_page_expired', text: '这个登录页面已经过期或已提交。请重新打开登录入口，再使用新的临时登录码。' },
          'Invalid operator code': { code: 'login_code_invalid', text: '临时登录码格式不正确。请仅复制终端输出中 code 的值，不包含引号或其他内容。' },
          'Operator code expired or already used': { code: 'login_code_expired', text: '临时登录码已过期、已使用或不再有效。请重新打开登录入口，然后在终端生成新码。' },
        }
        const reason = reasons[error.message] ?? { code: 'login_denied', text: '当前身份或应用授权未通过校验，请联系管理员核对。' }
        res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" })
        res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Loom 登录未完成</title><style>body{max-width:440px;margin:12vh auto;padding:24px;font:16px system-ui;line-height:1.7;color:#23352c;background:#fafaf7}a{display:inline-block;background:#344f40;color:white;padding:10px 18px;border-radius:6px;text-decoration:none}small{display:block;margin-top:20px;color:#69736c}</style><h1>登录未完成</h1><p>${reason.text}</p><a href="/auth/login">重新打开登录页</a><small>诊断编号：${reason.code}。登录页面和临时登录码分别在五分钟后过期；失败后请重新打开页面。</small></html>`); return
      }
      if (error instanceof LoginRequired) {
        if ((req.headers.accept ?? '').includes('text/html') && req.method === 'GET') {
          const attempted = new URL(req.url ?? '/', options.origin)
          const shell = attempted.pathname === '/orchestrator/loom/'
          const query = shell && ((options.summaries?.base && summaryLandingQuery(attempted.searchParams)) || taskEntryQuery(attempted.searchParams))
          const landing = shell && teamProjects() && attempted.search === projectLandingQuery
            ? '/auth/login' + projectLandingQuery : query ? '/auth/login?' + query : '/auth/login'
          res.writeHead(302, { location: landing, 'cache-control': 'no-store' }); res.end(); return
        }
        json(res, 401, { error: '请登录飞书并确认当前授权。', login: '/auth/login' }); return
      }
      if (error instanceof AccessDenied) {
        const projectRequest = req.url?.startsWith(projectApi) || req.url?.startsWith(teamProjectAgentPath)
        json(res, 403, { error: projectRequest ? '团队项目授权不可用。请核对当前飞书账号、群成员身份和 Agent 连接。' : '当前身份或操作未获授权，请核对应用和任务授权成员范围。' }); return
      }
      if (error instanceof TeamProjectRosterUnavailable) {
        json(res, 503, { error: error.message }); return
      }
      json(res, error instanceof StateConflict ? 409 : error instanceof z.ZodError || error instanceof InvalidBody || error instanceof URIError ? 400 : 503,
        { error: error instanceof StateConflict ? error.message : error instanceof z.ZodError ? '请求参数不完整或无效。' : '服务暂不可用，请稍后重试。' })
    }
  }
}

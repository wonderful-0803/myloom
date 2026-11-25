/** Browser-bound Feishu login and revocable server sessions. Provider tokens never reach Loom clients or the state log. */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { AccessDenied, ProductAccess } from './access.ts'
import { hash } from './hash.ts'
import { StateConflict, type StateScope, type StateStore } from './ports.ts'
import { reportText, reportTitle, type ImportedReportMaterial, type ReportDocument } from './report-import.ts'

export interface LoginUser { openId: string; tenantKey: string; expiresIn: number; unionId?: string; name?: string }
export interface LoginProvider {
  authorizeUrl(state: string): string
  exchange(code: string): Promise<LoginUser>
}
export interface LoginOptions { appId: string; appSecret(): Promise<string>; redirectUri: string; request?: typeof fetch }
/** Normal login requests identity. Report import uses a separate, one-use read grant. */
export class FeishuLogin implements LoginProvider {
  constructor(private options: LoginOptions) {
    const callback = new URL(options.redirectUri)
    if (callback.protocol !== 'https:' || callback.username || callback.password || !/^cli_[a-zA-Z0-9]+$/.test(options.appId)) throw new Error('Feishu login requires HTTPS callback and App ID')
  }
  authorizeUrl(state: string) {
    const url = new URL('https://accounts.feishu.cn/open-apis/authen/v1/authorize')
    url.search = new URLSearchParams({ app_id: this.options.appId, redirect_uri: this.options.redirectUri, state, response_type: 'code' }).toString()
    return url.href
  }
  documentAuthorization(state: string, challenge: string, kind: ReportDocument['kind']) {
    const url = new URL('https://accounts.feishu.cn/open-apis/authen/v1/authorize')
    url.search = new URLSearchParams({ client_id: this.options.appId, redirect_uri: this.options.redirectUri, state, response_type: 'code',
      scope: 'docx:document:readonly' + (kind === 'wiki' ? ' wiki:wiki:readonly' : ''), code_challenge: challenge, code_challenge_method: 'S256' }).toString()
    return url.href
  }
  private async grant(code: string, verifier?: string) {
    if (!code || code.length > 4096) throw new AccessDenied('Invalid login code')
    const request = this.options.request ?? fetch
    const tokenResponse = await request('https://open.feishu.cn/open-apis/authen/v2/oauth/token', { method: 'POST', redirect: 'error',
      signal: AbortSignal.timeout(15_000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant_type: 'authorization_code',
        client_id: this.options.appId, client_secret: await this.options.appSecret(), code, redirect_uri: this.options.redirectUri,
        ...(verifier ? { code_verifier: verifier } : {}) }) })
    if (!tokenResponse.ok) throw new AccessDenied('Feishu login exchange failed')
    const token = z.object({ access_token: z.string().min(1), token_type: z.string().optional(), expires_in: z.number().positive() }).safeParse(await tokenResponse.json())
    if (!token.success) throw new AccessDenied('Feishu login token was not granted')
    return token.data
  }
  private async identity(token: { access_token: string; expires_in: number }): Promise<LoginUser> {
    const request = this.options.request ?? fetch
    const response = await request('https://open.feishu.cn/open-apis/authen/v1/user_info', { redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${token.access_token}` } })
    if (!response.ok) throw new AccessDenied('Feishu login identity lookup failed')
    const user = z.object({ code: z.literal(0), data: z.object({ open_id: z.string().regex(/^ou_[a-zA-Z0-9]+$/), tenant_key: z.string().min(1), union_id: z.string().nullish(), name: z.string().nullish() }) }).safeParse(await response.json())
    if (!user.success) throw new AccessDenied('Feishu login identity was not verified')
    return { openId: user.data.data.open_id, tenantKey: user.data.data.tenant_key, expiresIn: token.expires_in,
      ...(user.data.data.union_id ? { unionId: user.data.data.union_id } : {}), ...(user.data.data.name ? { name: user.data.data.name } : {}) }
  }
  async exchange(code: string): Promise<LoginUser> { return this.identity(await this.grant(code)) }

  async readDocument(code: string, verifier: string, link: ReportDocument, expected: { actor: string; tenantKey: string }): Promise<ImportedReportMaterial> {
    const token = await this.grant(code, verifier), user = await this.identity(token)
    if (user.openId !== expected.actor || user.tenantKey !== expected.tenantKey) throw new AccessDenied('Document authorization identity mismatch')
    const request = this.options.request ?? fetch
    const read = async <T>(path: string, schema: z.ZodType<T>) => {
      const response = await request('https://open.feishu.cn/open-apis/' + path, { redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { authorization: `Bearer ${token.access_token}` } })
      if (!response.ok || !response.body) throw new AccessDenied('Document read permission not verified')
      const reader = response.body.getReader(), chunks: Uint8Array[] = []
      let size = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          size += value.byteLength
          if (size > 400_000) throw new StateConflict('飞书文档正文过长，请拆成几份再导入。')
          chunks.push(value)
        }
      } finally { await reader.cancel().catch(() => {}) }
      const result = z.object({ code: z.literal(0), data: schema }).safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      if (!result.success) throw new AccessDenied('Document read permission not verified')
      return result.data.data
    }
    let id = link.token
    if (link.kind === 'wiki') {
      const { node } = await read('wiki/v2/spaces/get_node?token=' + encodeURIComponent(id), z.object({ node: z.object({ obj_type: z.string(), obj_token: z.string().regex(/^[A-Za-z0-9]{6,128}$/) }) }))
      if (node.obj_type !== 'docx') throw new StateConflict('该知识库链接没有指向新版云文档。')
      id = node.obj_token
    }
    const endpoint = 'docx/v1/documents/' + encodeURIComponent(id)
    const [meta, body] = await Promise.all([read(endpoint, z.object({ document: z.object({ title: z.string() }) })),
      read(endpoint + '/raw_content', z.object({ content: z.string() }))])
    return { title: reportTitle(meta.document.title), text: reportText(body.content), source: 'feishu', url: link.url }
  }
}
interface LoginState { kind: 'login'; browser: string; until: number; used: boolean; appId: string }
interface BrowserSession { kind: 'session'; unionId?: string; actor: string; tenantKey: string; appId: string; until: number; csrf: string; revoked: boolean }
/** Missing/expired browser authentication, distinct from a logged-in user losing resource permissions. */
export class LoginRequired extends AccessDenied {}
const nonce = () => randomBytes(32).toString('base64url')
const validToken = (value: string) => /^[A-Za-z0-9_-]{43}$/.test(value)
/** Uses one persisted authority for login callbacks and every subsequent product request, including revocation. */
export class ProductSessions {
  constructor(private store: StateStore, private scope: StateScope, private access: ProductAccess, private provider: LoginProvider,
    private membership?: (actor: string) => Promise<void>, private allowIdentity = false) {}
  /** Trusted multi-group host only. Business routes must still check the selected workspace's current access. */
  withMembership(authorize: (actor: string) => Promise<void>, options: { allowIdentity?: boolean } = {}) {
    return new ProductSessions(this.store, this.scope, this.access, this.provider, authorize, options.allowIdentity ?? this.allowIdentity)
  }
  /** Explicit loopback-only personal console. Identity comes from server configuration, never from browser data. */
  async localOperator(csrf?: string) {
    const result = await this.store.transaction(this.scope, async tx => {
      const config = await this.access.configuration(tx), actor = config.installation.operator
      await this.access.user(tx, actor, true)
      const id = 'local-console', previous = await tx.get<{ kind: string; actor: string; appId: string; tenantKey: string; csrf: string }>('auth-session', id)
      let value = previous?.value
      if (!value || value.kind !== 'local-console' || value.actor !== actor || value.appId !== config.installation.appId || value.tenantKey !== config.installation.tenantKey) {
        value = { kind: 'local-console', actor, appId: config.installation.appId, tenantKey: config.installation.tenantKey, csrf: nonce() }
        await tx.put('auth-session', id, value, previous?.revision ?? 0)
      }
      if (csrf !== undefined && (!validToken(csrf) || !timingSafeEqual(Buffer.from(csrf), Buffer.from(value.csrf)))) throw new AccessDenied('Request verification failed')
      return { actor, tenantKey: config.installation.tenantKey, csrf: value.csrf, until: null, mode: 'local-operator' as const }
    })
    await this.membership?.(result.actor)
    return result
  }
  async begin(existingBrowser?: string) {
    const state = nonce(); let browser = nonce()
    await this.store.transaction(this.scope, async tx => {
      const config = await this.access.configuration(tx), now = await tx.now()
      const pending = await tx.scan<LoginState>('auth-session', { relation: 'pending-login', limit: 500 })
      // Opening a second login tab must not invalidate the first tab's browser binding.
      // Reuse only a server-issued nonce with a current, unused state for this installation.
      if (existingBrowser && validToken(existingBrowser) && pending.some(row => !row.value.used && row.value.until > now
        && row.value.appId === config.installation.appId && row.value.browser === hash(existingBrowser))) browser = existingBrowser
      for (const row of pending) if (row.value.used || row.value.until <= now) await tx.remove('auth-session', row.id, row.revision)
      if (pending.filter(row => !row.value.used && row.value.until > now).length >= 120) throw new AccessDenied('Too many pending login attempts; retry after expiry')
      await tx.put<LoginState>('auth-session', `login/${hash(state)}`, { kind: 'login', browser: hash(browser), used: false, until: await tx.now() + 300_000, appId: config.installation.appId }, 0, { relation: 'pending-login' })
    })
    return { location: this.provider.authorizeUrl(state), browser }
  }
  async callback(state: string, browser: string, code: string) {
    if (!validToken(state) || !validToken(browser)) throw new AccessDenied('Login state or browser binding missing')
    const appId = await this.store.transaction(this.scope, async tx => {
      const row = await tx.get<LoginState>('auth-session', `login/${hash(state)}`)
      if (!row || row.value.used || row.value.until <= await tx.now()) throw new AccessDenied('Login state expired or already used')
      if (row.value.browser !== hash(browser)) throw new AccessDenied('Login browser binding changed')
      const config = await this.access.configuration(tx)
      if (row.value.appId !== config.installation.appId) throw new AccessDenied('Application changed during login')
      await tx.put('auth-session', row.id, { ...row.value, used: true }, row.revision, { relation: 'pending-login' })
      return row.value.appId
    })
    const user = await this.provider.exchange(code), token = nonce(), csrf = nonce()
    if (!this.allowIdentity) await this.membership?.(user.openId)
    await this.store.transaction(this.scope, async tx => {
      const config = await (this.membership || this.allowIdentity ? this.access.configuration(tx) : this.access.user(tx, user.openId))
      if (config.installation.tenantKey !== user.tenantKey || config.installation.appId !== appId || !Number.isFinite(user.expiresIn) || user.expiresIn < 1) throw new AccessDenied('Login installation or tenant mismatch')
      await tx.put<BrowserSession>('auth-session', `session/${hash(token)}`, { kind: 'session', actor: user.openId, tenantKey: user.tenantKey, appId, ...(user.unionId ? { unionId: user.unionId } : {}),
        until: await tx.now() + Math.min(3600, user.expiresIn) * 1000, csrf, revoked: false }, 0, { relation: user.openId, active: true })
    })
    return { token, csrf }
  }
  async authenticate(token: string | undefined, csrf?: string, enforceMembership = true) {
    if (!token || !validToken(token)) throw new LoginRequired('Login required')
    const result = await this.store.transaction(this.scope, async tx => {
      const row = await tx.get<BrowserSession>('auth-session', `session/${hash(token)}`)
      if (!row || row.value.kind !== 'session' || row.value.revoked || row.value.until <= await tx.now()) throw new LoginRequired('Login expired')
      const config = await (this.membership || this.allowIdentity ? this.access.configuration(tx) : this.access.user(tx, row.value.actor))
      if (config.installation.tenantKey !== row.value.tenantKey || config.installation.appId !== row.value.appId) throw new AccessDenied('Application identity changed')
      if (csrf !== undefined && (!validToken(csrf) || !timingSafeEqual(Buffer.from(csrf), Buffer.from(row.value.csrf)))) throw new AccessDenied('Request verification failed')
      return { ...(row.value.unionId ? { unionId: row.value.unionId } : {}), actor: row.value.actor, tenantKey: row.value.tenantKey, csrf: row.value.csrf, until: row.value.until }
    })
    if (enforceMembership) await this.membership?.(result.actor)
    return result
  }
  async revoke(token: string) {
    await this.store.transaction(this.scope, async tx => {
      const row = await tx.get<BrowserSession>('auth-session', `session/${hash(token)}`)
      if (row) await tx.put('auth-session', row.id, { ...row.value, revoked: true }, row.revision, { relation: row.value.actor, active: false })
    })
  }
}

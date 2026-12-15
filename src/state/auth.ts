/** Browser-bound Feishu login and revocable server sessions. Provider tokens never reach Loom clients or the state log. */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { readFeishuMessages, type FeishuExactMessage } from '../sources/feishu-read.ts'
import type { LoomSummaryBaseIssue, LoomWeeklyReportSubscription } from '../app/loom-types.ts'
import { AccessDenied, ProductAccess } from './access.ts'
import { hash } from './hash.ts'
import { StateConflict, type StateScope, type StateStore } from './ports.ts'
import { blockReportLinks, hasReportTableFields, plainReportLinks, reportCoverage, reportDate, reportImportChars, reportText, reportTitle, selectReportLinks, tableReportFields,
  type ImportedReportMaterial, type ImportedReportSource, type ReportDocument, type ReportLink, type ReportReadTarget } from './report-import.ts'

export interface LoginUser { openId: string; tenantKey: string; expiresIn: number; unionId?: string; name?: string }
export interface LoginProvider {
  authorizeUrl(state: string): string
  exchange(code: string): Promise<LoginUser>
}
export interface LoginOptions { appId: string; appSecret(): Promise<string>; redirectUri: string; request?: typeof fetch }
export type FeishuTopicReader = (ids: readonly string[], signal: AbortSignal) => Promise<FeishuExactMessage[]>
export const feishuBaseGrant = z.object({ accessToken: z.string().min(1), expiresAt: z.number(), refreshToken: z.string().min(1).optional(), refreshUntil: z.number().optional() })
export type FeishuBaseGrant = z.infer<typeof feishuBaseGrant>
export const reportSubscriptionScopes = ['docx:document:readonly', 'wiki:wiki:readonly', 'offline_access'] as const
export type SubscribedReport = ReportLink & { id?: string; material?: ImportedReportSource }
const wikiToken = z.string().regex(/^[A-Za-z0-9]{6,128}$/)
const wikiObject = z.object({ obj_type:z.string(), obj_token:wikiToken })
const wikiNode = wikiObject.extend({
  node_token:wikiToken.optional(), space_id:z.string().regex(/^\d{1,32}$/).optional(),
  has_child:z.boolean().optional(), title:z.string().optional(),
})
const wikiChild = wikiObject.extend({ node_token:wikiToken, title:z.string() })
type SubscriptionEntry = { id: string; objectId: string; wikiId?: string }
type SubscribedReports = {
  title: string; reports: SubscribedReport[]; complete: boolean
  wikiId?: string; wikiCounts?: LoomWeeklyReportSubscription['wikiCounts']; incompleteLinks?: boolean
}
function isWeeklyReport(title: string) {
  const label = title.normalize('NFKC')
  return /周报|周(?:度|工作)(?:总结|汇报|进展)|本周(?:工作)?(?:总结|汇报)|\bweekly\s+(?:work\s+)?(?:report|summary|update)\b/iu.test(label)
    && !/目录|入口|模板|指南|填(?:写|报)说明|\b(?:directory|index|template|guidelines?)\b/iu.test(label)
}
const baseTokenResponse = z.object({ code: z.literal(0), access_token: z.string().min(1), expires_in: z.number().positive(),
  refresh_token: z.string().min(1).optional(), refresh_token_expires_in: z.number().positive().optional(), scope: z.string().optional() })
/** An OAuth failure with a fixed reason and, when known, the requested scopes that were omitted. */
export class FeishuBaseAuthorizationError extends AccessDenied {
  constructor(readonly issue: LoomSummaryBaseIssue, readonly missing?: readonly string[]) { super('Feishu Base authorization: ' + issue) }
}
/** Normal login requests identity. Report import and subscriptions request separate read grants. */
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
  documentAuthorization(state: string, challenge: string, kind: ReportDocument['kind'] | 'linked') {
    const url = new URL('https://accounts.feishu.cn/open-apis/authen/v1/authorize')
    url.search = new URLSearchParams({ client_id: this.options.appId, redirect_uri: this.options.redirectUri, state, response_type: 'code',
      scope: 'docx:document:readonly' + (kind === 'docx' ? '' : ' wiki:wiki:readonly'), code_challenge: challenge, code_challenge_method: 'S256' }).toString()
    return url.href
  }
  private async tokenResponse(body: Record<string, string>) {
    return (this.options.request ?? fetch)('https://open.feishu.cn/open-apis/authen/v2/oauth/token', { method: 'POST', redirect: 'error',
      signal: AbortSignal.timeout(15_000), headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: this.options.appId, client_secret: await this.options.appSecret(), ...body }) })
  }

  private async grant(code: string, verifier?: string) {
    if (!code || code.length > 4096) throw new AccessDenied('Invalid login code')
    const tokenResponse = await this.tokenResponse({ grant_type: 'authorization_code', code, redirect_uri: this.options.redirectUri,
      ...(verifier ? { code_verifier: verifier } : {}) })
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

  async authorizeTopic(code: string, verifier: string, expected: { actor: string; tenantKey: string }): Promise<FeishuTopicReader> {
    const token = await this.grant(code, verifier), user = await this.identity(token)
    if (user.openId !== expected.actor || user.tenantKey !== expected.tenantKey) throw new AccessDenied('Topic authorization identity mismatch')
    return (ids, signal) => readFeishuMessages(path => this.userData(token.access_token, path, signal, 1_048_576,
      () => new AccessDenied('Topic response exceeds the verification budget')), ids)
  }

  private async userData(token: string, path: string, signal: AbortSignal, maxBytes: number, tooLarge: () => Error): Promise<unknown> {
    const request = this.options.request ?? fetch
    const response = await request('https://open.feishu.cn' + path, { redirect: 'error', signal,
      headers: { authorization: `Bearer ${token}` } })
    if (!response.ok || !response.body) throw new AccessDenied('Feishu read permission not verified')
    const reader = response.body.getReader(), chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > maxBytes) throw tooLarge()
        chunks.push(value)
      }
    } finally { await reader.cancel().catch(() => {}) }
    const result = z.object({ code: z.literal(0), data: z.unknown() }).safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    if (!result.success) throw new AccessDenied('Feishu read permission not verified')
    return result.data.data
  }

  topicAuthorization(state: string, challenge: string) {
    return this.scopedAuthorization(state, challenge, ['im:message:readonly', 'im:message.group_msg:get_as_user'])
  }

  baseAuthorization(state: string, challenge: string, scopes: readonly string[]) {
    return this.scopedAuthorization(state, challenge, scopes)
  }

  private scopedAuthorization(state: string, challenge: string, scopes: readonly string[]) {
    const url = new URL('https://accounts.feishu.cn/open-apis/authen/v1/authorize')
    url.search = new URLSearchParams({ client_id: this.options.appId, redirect_uri: this.options.redirectUri, response_type: 'code', state,
      scope: scopes.join(' '), code_challenge: challenge, code_challenge_method: 'S256' }).toString()
    return url.href
  }

  basePermissionsUrl() { return `https://open.feishu.cn/app/${this.options.appId}/auth` }

  private async baseToken(body: Record<string, string>) {
    const response = await this.tokenResponse(body)
    const value: unknown = await response.json().catch(() => undefined)
    const parsed = baseTokenResponse.safeParse(value)
    if (response.ok && parsed.success) return parsed.data
    const failure = z.object({ code: z.number().optional(), error: z.string().optional() }).safeParse(value)
    const code = failure.data?.code
    if (failure.data?.error === 'invalid_scope' || code === 20068) throw new FeishuBaseAuthorizationError('scope')
    if (code === 20009 || code === 20010 || code === 20069) throw new FeishuBaseAuthorizationError('app-access')
    if (failure.data?.error === 'invalid_grant' || [20003,20004,20037,20064,20065,20073].some(value=>value===code))
      throw new FeishuBaseAuthorizationError('expired')
    throw new FeishuBaseAuthorizationError('unavailable')
  }

  private baseCredential(token: z.infer<typeof baseTokenResponse>, automatic: boolean): FeishuBaseGrant {
    if (automatic && (!token.refresh_token || !token.refresh_token_expires_in)) throw new FeishuBaseAuthorizationError('scope', ['offline_access'])
    return { accessToken: token.access_token, expiresAt: Date.now() + token.expires_in * 1000,
      ...(automatic && { refreshToken: token.refresh_token, refreshUntil: Date.now() + token.refresh_token_expires_in! * 1000 }) }
  }

  async exchangeBase(code: string, verifier: string, expected: { actor: string; tenantKey: string }, scopes: readonly string[]) {
    if (!code || code.length > 4096) throw new FeishuBaseAuthorizationError('expired')
    const token = await this.baseToken({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: this.options.redirectUri })
    const user = await this.identity(token).catch(() => { throw new FeishuBaseAuthorizationError('unavailable') })
    if (user.openId !== expected.actor || user.tenantKey !== expected.tenantKey) throw new FeishuBaseAuthorizationError('account')
    const granted = new Set(token.scope?.split(/\s+/))
    const missing = scopes.filter(scope => scope !== 'offline_access' && !granted.has(scope))
    if (missing.length) throw new FeishuBaseAuthorizationError('scope', missing)
    return this.baseCredential(token, scopes.includes('offline_access'))
  }

  async refreshBase(refreshToken: string) {
    return this.baseCredential(await this.baseToken({ grant_type: 'refresh_token', refresh_token: refreshToken }), true)
  }

  /** Derive the subscription encryption key inside the configured Feishu login provider. */
  async reportSubscriptionKey() {
    const secret = await this.options.appSecret()
    if (!secret) throw new AccessDenied('Weekly report authorization unavailable')
    return createHmac('sha256',secret).update('loom/weekly-report-subscription/v1').digest()
  }

  async readDocument(code: string, verifier: string, target: ReportReadTarget, expected: { actor: string; tenantKey: string },
    follow?: { date?: string }): Promise<ImportedReportMaterial> {
    const deadline = AbortSignal.timeout(45_000)
    const token = await this.grant(code, verifier), user = await this.identity(token)
    if (user.openId !== expected.actor || user.tenantKey !== expected.tenantKey) throw new AccessDenied('Document authorization identity mismatch')
    const { resolve, readSource } = this.documentReader(token.access_token, deadline)
    const entryId = 'document' in target ? await resolve(target.document) : undefined
    const document = 'document' in target ? await readSource(target.document,entryId!,!!follow) : undefined
    const root = document?.material ?? ('material' in target ? target.material : undefined)
    if (!root) throw new AccessDenied('Missing authorized document')
    if (!follow) return root
    const candidates = 'links' in target ? [...target.links] : plainReportLinks(root.text)
    let unavailableMaterials = 0
    if (document?.structure && root.url) {
      if (!document.structure.complete) unavailableMaterials++
      candidates.push(...blockReportLinks(document.structure.blocks,new URL(root.url).origin))
    }
    const selected = selectReportLinks(candidates,follow.date)
    unavailableMaterials+=selected.omitted
    const seen = new Set(entryId ? [entryId] : []), linked: ImportedReportSource[] = []
    let remaining = reportImportChars-root.text.length
    for (let i=0;i<selected.links.length;i+=4) {
      const batch = selected.links.slice(i,i+4)
      if (deadline.aborted || remaining<=0) { unavailableMaterials+=selected.links.length-i; break }
      const ids = await Promise.allSettled(batch.map(resolve))
      const sources = await Promise.allSettled(ids.map(async (result,index) => {
        if (result.status==='rejected') throw result.reason
        if (seen.has(result.value)) return
        seen.add(result.value)
        return (await readSource(batch[index]!,result.value)).material
      }))
      for (const result of sources) {
        if (result.status==='rejected') { unavailableMaterials++; continue }
        if (!result.value) continue
        if (result.value.text.length>remaining) { unavailableMaterials++; continue }
        remaining-=result.value.text.length
        linked.push(result.value)
      }
    }
    if (!linked.length && (!root.text || (selected.links.length>0 && unavailableMaterials>0)))
      throw new StateConflict('没有读到链接周报的正文，请检查飞书文档权限或缩小导入范围。')
    return { ...root, linked, linkedReports:{read:linked.length,...(selected.date && {date:selected.date})}, unavailableMaterials }
  }

  async subscriptionEntry(grant: FeishuBaseGrant, document: ReportDocument): Promise<SubscriptionEntry> {
    if (document.kind==='docx') return { id:document.token,objectId:document.token }
    const node = await this.documentReader(grant.accessToken, AbortSignal.timeout(15_000),true).getNode(document)
    const wikiId = node.node_token && 'wiki/'+node.node_token
    if (node.has_child) {
      if (!wikiId || !node.space_id) throw new AccessDenied('Wiki directory identity not verified')
      return { id:wikiId,objectId:node.obj_token,wikiId }
    }
    const id = this.documentId(node)
    return { id,objectId:id,wikiId }
  }

  async readSubscribedReports(grant: FeishuBaseGrant, document: ReportDocument, entryId: string, validate: () => Promise<void>,
    signal: AbortSignal): Promise<SubscribedReports> {
    const reader = () => this.documentReader(grant.accessToken, AbortSignal.any([signal,AbortSignal.timeout(45_000)]), true)
    await validate()
    const rootReader = reader()
    const node = document.kind==='wiki' ? await rootReader.getNode(document) : undefined
    let wiki: SubscribedReports | undefined
    if (node && (node.has_child || entryId.startsWith('wiki/'))) {
      const wikiId = node.node_token && 'wiki/'+node.node_token
      if (!node.node_token || !wikiId || !node.space_id || (entryId!==wikiId && entryId!==node.obj_token))
        throw new AccessDenied('Weekly report directory changed')
      const title = reportTitle(node.title ?? '')
      const children = node.has_child ? await rootReader.listChildren(node.space_id,node.node_token,validate) : []
      if (!children) return { title,reports:[],complete:false,wikiId }
      const origin = new URL(document.url).origin
      const documents = new Map<string,z.infer<typeof wikiChild>>()
      for (const child of children) {
        if (child.obj_type==='docx' && child.obj_token!==node.obj_token && !documents.has(child.obj_token))
          documents.set(child.obj_token,child)
      }
      const unique = [...documents.values()]
      const reports: SubscribedReport[] = []
      for (let offset=0;offset<unique.length;offset+=4) {
        await validate()
        const current = reader()
        const batch = await Promise.all(unique.slice(offset,offset+4).map(async child=>{
          const link: ReportDocument = { kind:'wiki',token:child.node_token,url:origin+'/wiki/'+child.node_token }
          const id = child.obj_token, title = reportTitle(child.title)
          const date = reportDate(title), period = reportCoverage(title,'')
          try {
            const { material } = await current.readSource(link,id,false,title)
            const actual = reportCoverage('',material.text) ?? period
            return { document:link,id,date:actual?.start ?? date,period:actual,material:{...material,documentId:id,...(actual && {period:actual})} }
          } catch (error) {
            if (error instanceof FeishuBaseAuthorizationError) throw error
            return { document:link,id,date,period }
          }
        }))
        reports.push(...batch)
      }
      signal.throwIfAborted()
      wiki = { title,reports,complete:true,wikiId,
        wikiCounts:{children:children.length,documents:unique.length,read:reports.filter(report=>report.material).length} }
    }
    if (wiki && node?.obj_type!=='docx') return wiki
    const id = node ? this.documentId(node) : document.token
    if (!wiki && id !== entryId) throw new AccessDenied('Weekly report directory changed')
    await validate()
    let page
    try {
      page = await reader().readSource(document,id,true)
    } catch (error) {
      if (!wiki || signal.aborted || error instanceof FeishuBaseAuthorizationError) throw error
      return { ...wiki,incompleteLinks:true }
    }
    signal.throwIfAborted()
    const { material:root, structure } = page
    if (!wiki && !structure?.complete) return { title:root.title, reports:[], complete:false }
    const candidates = [...plainReportLinks(root.text), ...blockReportLinks(structure?.blocks ?? [], new URL(document.url).origin)]
    const priority = (link: ReportLink) => link.period ? 2 : link.date ? 1 : 0
    const links = new Map<string,ReportLink>()
    for (const link of candidates) {
      const key = link.document.kind + '/' + link.document.token, previous = links.get(key)
      if (!previous || priority(link)>priority(previous)) links.set(key,link)
    }
    const listed = [...links.values()].sort((a,b)=>priority(b)-priority(a))
    const reports = wiki?.reports ?? []
    const seen = new Set([id,...reports.flatMap(report=>report.id ? [report.id] : [])])
    for (let offset=0; offset<listed.length; offset+=4) {
      await validate()
      const batch = listed.slice(offset,offset+4), current = reader()
      const ids = await Promise.allSettled(batch.map(link=>current.resolve(link.document)))
      const results = await Promise.all(batch.map(async (link,index) => {
        const result = ids[index]!
        if (result.status==='rejected') {
          if (result.reason instanceof FeishuBaseAuthorizationError) throw result.reason
          return link
        }
        const id = result.value
        if (seen.has(id)) return
        seen.add(id)
        try {
          const title = await current.readTitle(id)
          if (!isWeeklyReport(title)) return
          const { material } = await current.readSource(link.document,id,false,title)
          return { ...link,id,material:{...material,documentId:id} }
        } catch (error) {
          if (error instanceof FeishuBaseAuthorizationError) throw error
          return { ...link,id }
        }
      }))
      for (const result of results) if (result) reports.push(result)
    }
    signal.throwIfAborted()
    return { title:wiki?.title ?? root.title, reports, complete:true, wikiId:wiki?.wikiId, wikiCounts:wiki?.wikiCounts,
      incompleteLinks:!structure?.complete }
  }

  private documentId(node: z.infer<typeof wikiObject>) {
    if (node.obj_type!=='docx') throw new StateConflict('该知识库链接没有指向新版云文档。')
    return node.obj_token
  }

  private documentReader(accessToken: string, deadline: AbortSignal, allPages = false) {
    const request = this.options.request ?? fetch
    const fetchDocument = async (path: string) => {
      const response = await request('https://open.feishu.cn/open-apis/' + path, { redirect: 'error', signal: AbortSignal.any([deadline,AbortSignal.timeout(12_000)]),
        headers: { authorization: `Bearer ${accessToken}` } })
      if (response.status===429) { await response.body?.cancel(); return { limited:true } }
      if (allPages && response.status===401) {
        await response.body?.cancel()
        throw new FeishuBaseAuthorizationError('expired')
      }
      if ((!response.ok && response.status!==400) || !response.body) throw new AccessDenied('Document read permission not verified')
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
      const value = z.object({ code:z.number(), data:z.unknown().optional() }).parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      return { limited:value.code===99991400, value:response.ok && value.code===0 ? value.data : undefined }
    }
    const read = async <T>(path: string, schema: z.ZodType<T>) => {
      for (let attempt=0;attempt<3;attempt++) {
        const result = await fetchDocument(path)
        if (!result.limited) {
          const parsed = schema.safeParse(result.value)
          if (parsed.success) return parsed.data
          break
        }
        if (attempt<2) await delay(350 * 2 ** attempt,undefined,{signal:deadline})
      }
      throw new AccessDenied('Document read permission or availability not verified')
    }
    const getNode = async (link: ReportDocument) => {
      const { node } = await read('wiki/v2/spaces/get_node?token='+encodeURIComponent(link.token),z.object({node:wikiNode}))
      return node
    }
    const resolve = async (link: ReportDocument) => link.kind==='docx' ? link.token : this.documentId(await getNode(link))
    const listChildren = async (space: string, parent: string, validate: () => Promise<void>) => {
      const children = new Map<string,z.infer<typeof wikiChild>>(), cursors = new Set<string>()
      const query = new URLSearchParams({ parent_node_token:parent,page_size:'50' })
      const shape = z.object({ items:z.array(wikiChild).optional(),has_more:z.boolean(),page_token:z.string().max(1024).optional() })
      for (;;) {
        await validate()
        const data = await read('wiki/v2/spaces/'+space+'/nodes?'+query,shape).catch(error=>{
          if (error instanceof FeishuBaseAuthorizationError) throw error
          return undefined
        })
        if (!data || !data.items && data.has_more) return
        for (const child of data.items ?? []) children.set(child.node_token,child)
        if (!data.has_more) return [...children.values()]
        if (!data.page_token || cursors.has(data.page_token)) return
        cursors.add(data.page_token)
        query.set('page_token',data.page_token)
      }
    }
    const readBlocks = async (endpoint: string) => {
      const pageShape = z.object({ items:z.array(z.unknown()), has_more:z.boolean().optional(), page_token:z.string().max(1024).optional() })
      const blocks: unknown[] = []
      try {
        let pageToken = ''
        const cursors = new Set<string>()
        for (let page=0; allPages || page<8; page++) {
          const data = await read(endpoint+'/blocks?page_size=200'+(pageToken ? '&page_token='+encodeURIComponent(pageToken) : ''),pageShape)
          blocks.push(...data.items)
          if (!data.has_more) return {blocks,complete:true}
          if (!data.page_token || cursors.has(data.page_token)) break
          cursors.add(data.page_token)
          pageToken=data.page_token
        }
      } catch (error) {
        if (error instanceof FeishuBaseAuthorizationError) throw error
        // One-shot imports can still use the available pages and readable plain text.
      }
      return {blocks,complete:false}
    }
    const documentPath = (id: string) => 'docx/v1/documents/' + encodeURIComponent(id)
    const readTitle = async (id: string) => {
      const meta = await read(documentPath(id),z.object({ document:z.object({ title:z.string() }) }))
      return reportTitle(meta.document.title)
    }
    const readSource = async (link: ReportDocument, id: string, directory = false, knownTitle?: string) => {
      const endpoint = documentPath(id)
      const [title, body] = await Promise.all([knownTitle ?? readTitle(id),
        read(endpoint+'/raw_content?lang=0',z.object({ content:z.string() }))])
      const text = allPages ? body.content.replace(/\r\n?/g, '\n').trim() : directory && !body.content.trim() ? '' : reportText(body.content)
      if ((!text && !directory) || text.includes('\0')) throw new StateConflict('未读取到有效报告正文。')
      const hasFields = hasReportTableFields(text)
      const structure = directory || hasFields ? await readBlocks(endpoint) : undefined
      if (allPages && !directory && structure && !structure.complete) throw new AccessDenied('Weekly report table was not fully read')
      const projectFields = hasFields && structure ? tableReportFields(structure.blocks,text) : []
      const material: ImportedReportSource = { title,text,source:'feishu',url:link.url,
        ...(projectFields.length && {projectFields}) }
      return {material,structure}
    }
    return { resolve,getNode,listChildren,readSource,readTitle }
  }
}
interface LoginState { kind: 'login'; browser: string; until: number; used: boolean; appId: string; destination?: string }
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
  async begin(existingBrowser?: string, destination?: string) {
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
      await tx.put<LoginState>('auth-session', `login/${hash(state)}`, { kind: 'login', browser: hash(browser), used: false,
        until: await tx.now() + 300_000, appId: config.installation.appId, ...(destination && { destination }) }, 0, { relation: 'pending-login' })
    })
    return { location: this.provider.authorizeUrl(state), browser }
  }
  async callback(state: string, browser: string, code: string) {
    if (!validToken(state) || !validToken(browser)) throw new AccessDenied('Login state or browser binding missing')
    const { appId, destination } = await this.store.transaction(this.scope, async tx => {
      const row = await tx.get<LoginState>('auth-session', `login/${hash(state)}`)
      if (!row || row.value.used || row.value.until <= await tx.now()) throw new AccessDenied('Login state expired or already used')
      if (row.value.browser !== hash(browser)) throw new AccessDenied('Login browser binding changed')
      const config = await this.access.configuration(tx)
      if (row.value.appId !== config.installation.appId) throw new AccessDenied('Application changed during login')
      await tx.put('auth-session', row.id, { ...row.value, used: true }, row.revision, { relation: 'pending-login' })
      return row.value
    })
    const user = await this.provider.exchange(code), token = nonce(), csrf = nonce()
    if (!this.allowIdentity) await this.membership?.(user.openId)
    await this.store.transaction(this.scope, async tx => {
      const config = await (this.membership || this.allowIdentity ? this.access.configuration(tx) : this.access.user(tx, user.openId))
      if (config.installation.tenantKey !== user.tenantKey || config.installation.appId !== appId || !Number.isFinite(user.expiresIn) || user.expiresIn < 1) throw new AccessDenied('Login installation or tenant mismatch')
      await tx.put<BrowserSession>('auth-session', `session/${hash(token)}`, { kind: 'session', actor: user.openId, tenantKey: user.tenantKey, appId, ...(user.unionId ? { unionId: user.unionId } : {}),
        until: await tx.now() + Math.min(3600, user.expiresIn) * 1000, csrf, revoked: false }, 0, { relation: user.openId, active: true })
    })
    return { token, csrf, ...(destination && { destination }) }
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

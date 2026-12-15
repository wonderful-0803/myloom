/** The portal identifies employees. A second, browser-bound Feishu grant identifies that same employee inside their bot. */
import { randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { guideRound, type GuideRound } from '../app/loom-guide.ts'
import { currentLoomRelease, type LoomReleaseStatus } from '../app/loom-releases.ts'
import { KV } from '../kv.ts'
import { AccessDenied, type Installation } from './access.ts'
import type { LoginProvider } from './auth.ts'
import { joinedChats, verifiedGroup, type CompanyGroupRecord } from './company-groups.ts'
import type { FeishuWire } from './feishu.ts'
import type { WorkspaceDirectory } from './http.ts'
import { hash } from './hash.ts'
import { StateConflict, type StateScope, type StateStore } from './ports.ts'
import { WorkbenchCredentials, type WorkbenchHttpControl } from './workbench.ts'

export interface PortalIdentity { actor: string; tenantKey: string; csrf: string; unionId?: string }
export interface EmployeeBot {
  owner: string; secretRef: string; installation: Installation; permissions?: BotPermissions
  first?: { group: CompanyGroupRecord; mode: 'observe' | 'auto' }
}
interface BotPermissions { verifiedByList: boolean; requested: string[] }
interface Pending { permissions: BotPermissions; appId: string; botId: string; name: string; secretRef: string; browser: string; state: string; until: number; exchanging?: boolean }
export interface PersonalOptions {
  store: StateStore; scope: StateScope; portalAppId: string; verifier: Pick<WorkbenchHttpControl, 'verify'>
  secrets: { save(secret: string): Promise<string>; read(ref: string): Promise<string>; remove(ref: string): Promise<void> }
  login(appId: string, secret: () => Promise<string>): LoginProvider
  wire(bot: EmployeeBot): Promise<FeishuWire>
  start(bot: EmployeeBot, wire: FeishuWire): Promise<WorkspaceDirectory>
}
/** Connects portal identities to separately authorized employee bot installations and starts their persisted workspace runtimes. */
export class PersonalInstallations {
  private runtimes = new Map<string, Promise<WorkspaceDirectory>>()
  constructor(private options: PersonalOptions) {}
  private owner(id: PortalIdentity) { return 'employee/' + hash([id.tenantKey, id.actor]) }
  private record(id: PortalIdentity) {
    return this.options.store.transaction(this.options.scope, async tx => (await tx.get<EmployeeBot>('installation', this.owner(id)))?.value)
  }
  private async requireBot(id: PortalIdentity) {
    const bot = await this.record(id)
    if (!bot || bot.owner !== id.actor || bot.installation.tenantKey !== id.tenantKey) throw new StateConflict('请先连接自己的机器人并确认飞书身份。')
    return bot
  }
  private guideKey(id: PortalIdentity, round: GuideRound) {
    return hash([this.options.portalAppId,id.tenantKey,id.actor,round])
  }
  async guideStatus(id: PortalIdentity, round: GuideRound = guideRound) {
    const guideKey = this.guideKey(id,round)
    const guideSeen = await this.options.store.transaction(this.options.scope, async tx => !!await tx.get('kv',KV.workbench.guideSeen(guideKey)))
    return { guideKey, guideSeen }
  }
  async status(id: PortalIdentity, round: GuideRound = guideRound) {
    const guideKey = this.guideKey(id,round)
    return this.options.store.transaction(this.options.scope, async tx => {
      const bot = (await tx.get<EmployeeBot>('installation',this.owner(id)))?.value
      const guideSeen = !!await tx.get('kv',KV.workbench.guideSeen(guideKey))
      return { guideKey, guideSeen, phase: bot?.first ? 'workspace' : bot ? 'group' : 'bot', name: bot?.installation.name,
        permissions: bot?.permissions, appId: bot?.installation.appId, spaceId: bot?.first?.group.spaceId }
    })
  }
  async dismissGuide(id: PortalIdentity, guideKey: string, round: GuideRound = guideRound) {
    if (guideKey !== this.guideKey(id,round)) throw new StateConflict('使用指南已更新，请刷新页面。')
    return this.options.store.transaction(this.options.scope, async tx => {
      const key = KV.workbench.guideSeen(guideKey)
      if (!await tx.get('kv', key)) await tx.put('kv', key, { seen: true }, 0)
      return { guideKey, guideSeen: true }
    })
  }
  async releaseStatus(id: PortalIdentity, acknowledge?: string): Promise<LoomReleaseStatus> {
    const version = currentLoomRelease.version
    const receiptKey = hash([this.options.portalAppId,id.tenantKey,id.actor,version])
    if (acknowledge!==undefined && acknowledge!==receiptKey) throw new StateConflict('版本公告已更新，请刷新页面。')
    return this.options.store.transaction(this.options.scope, async tx => {
      const key = KV.workbench.releaseSeen(receiptKey)
      const receipt = await tx.get('kv',key)
      if (!receipt && acknowledge===receiptKey) await tx.put('kv',key,{ seen:true },0)
      return { version, receiptKey, seen:!!receipt || acknowledge===receiptKey }
    })
  }
  async begin(id: PortalIdentity, raw: unknown) {
    if (!id.unionId) throw new StateConflict('请重新从飞书打开工作台以验证跨应用身份。')
    const input = WorkbenchCredentials.parse(raw), owner = this.owner(id)
    if (input.appId === this.options.portalAppId || await this.record(id)) throw new StateConflict('请使用尚未绑定的个人应用，企业入口机器人已保留。')
    let checked
    try { checked = await this.options.verifier.verify(id.actor, input) }
    catch (error) { if (error instanceof AccessDenied) throw new StateConflict('请检查 App ID、App Secret，以及是否启用并发布了机器人能力。'); throw error }
    if (checked.permissionCheck === 'scope-list' && checked.missingScopes.length) throw new StateConflict('请在飞书开放平台补齐并发布权限：' + checked.missingScopes.join('、'))
    const state = 'employee.' + randomBytes(32).toString('base64url'), secretRef = await this.options.secrets.save(input.appSecret)
    let old
    try {
      old = await this.options.store.transaction(this.options.scope, async tx => {
        if (await tx.get('installation', 'employee-app/' + input.appId) || await tx.get('installation', owner)) throw new StateConflict('这个机器人或当前账号已经完成绑定。')
        const prior = await tx.get<Pending>('auth-session', owner)
        if (prior?.value.exchanging && prior.value.until > await tx.now()) throw new StateConflict('正在向飞书确认授权，请稍后重试。')
        await tx.put<Pending>('auth-session', owner, { appId: input.appId, botId: checked.botId, name: checked.name,
          permissions: { verifiedByList: checked.permissionCheck === 'scope-list', requested: [...new Set([...checked.requiredScopes,...input.optionalScopes])] }, secretRef, state: hash(state), browser: hash(id.csrf), until: await tx.now() + 300000 }, prior?.revision ?? 0, { relation: 'employee-pending' })
        return prior?.value.secretRef
      })
    } catch (error) { await this.options.secrets.remove(secretRef); throw error }
    if (old) await this.options.secrets.remove(old)
    return { location: this.options.login(input.appId, () => this.options.secrets.read(secretRef)).authorizeUrl(state) }
  }
  async confirm(id: PortalIdentity, state: string, code: string) {
    const owner = this.owner(id)
    const pending = await this.options.store.transaction(this.options.scope, async tx => {
      const row = await tx.get<Pending>('auth-session', owner)
      if (!row || row.value.state !== hash(state) || row.value.until <= await tx.now() || row.value.browser !== hash(id.csrf)) throw new StateConflict('验证已过期或浏览器已变更，请重新连接机器人。')
      await tx.put('auth-session', owner, { ...row.value, state: '', exchanging: true, until: await tx.now() + 60000 }, row.revision, { relation: 'employee-pending' })
      return row.value
    })
    try {
      const user = await this.options.login(pending.appId, () => this.options.secrets.read(pending.secretRef)).exchange(code)
      if (!id.unionId || user.unionId !== id.unionId || user.tenantKey !== id.tenantKey) throw new StateConflict('请使用同一企业的同一飞书账号，并选择本企业自建应用。')
      await this.options.store.transaction(this.options.scope, async tx => {
        const active = await tx.get<Pending>('auth-session', owner)
        if (!active?.value.exchanging || active.value.secretRef !== pending.secretRef || active.value.until <= await tx.now()) throw new StateConflict('验证已过期，请重新绑定。')
        await tx.put('auth-session', owner, { ...active.value, exchanging: false, secretRef: '', until: 0 }, active.revision)
        const key = 'employee-app/' + pending.appId
        if (await tx.get('installation', key) || await tx.get('installation', owner)) throw new StateConflict('该账号或机器人已绑定。')
        const installation: Installation = { id: randomUUID(), enabled: true, operator: user.openId, tenantKey: id.tenantKey, since: new Date(await tx.now()).toISOString(),
          appId: pending.appId, botId: pending.botId, name: pending.name }
        await tx.put('installation', key, { owner }, 0)
        await tx.put<EmployeeBot>('installation', owner, { owner: id.actor, secretRef: pending.secretRef, installation, permissions: pending.permissions }, 0, { relation: 'employee-bot' })
        await tx.put('audit', 'employee-bound/' + installation.id, { actor: id.actor, appId: installation.appId, at: installation.since }, 0)
      })
    } catch (error) {
      await this.options.store.transaction(this.options.scope, async tx => {
        const active = await tx.get<Pending>('auth-session', owner)
        if (active?.value.secretRef === pending.secretRef) await tx.put('auth-session', owner, { ...active.value, secretRef: '', exchanging: false, until: 0 }, active.revision)
      })
      await this.options.secrets.remove(pending.secretRef); throw error
    }
  }
  async chats(id: PortalIdentity) {
    const bot = await this.requireBot(id)
    try { return await joinedChats(await this.options.wire(bot)) }
    catch { throw new StateConflict('无法读取群列表，请检查机器人已发布、群读取权限已获批，再刷新。') }
  }
  async activate(id: PortalIdentity, raw: unknown) {
    const input = z.object({ chatId: z.string().regex(/^oc_[A-Za-z0-9]+$/), mode: z.enum(['observe','auto']) }).strict().parse(raw)
    const bot = await this.requireBot(id)
    if (!bot.first) {
      const wire = await this.options.wire(bot)
      let verified
      try { verified = await verifiedGroup(wire, bot.installation.operator, input.chatId) }
      catch { throw new StateConflict('请确认你和机器人都已加入这个群，并开通读取群及群成员权限。') }
      try {
        // Check the approved group's history permission for a one-second window. No history is imported by this probe.
        const at = Math.ceil(Date.now() / 1000)
        await wire.lark(['api', 'GET', '/open-apis/im/v1/messages', '--params', JSON.stringify({ container_id_type: 'chat', container_id: input.chatId,
          start_time: String(at - 1), end_time: String(at), page_size: 1 })], AbortSignal.timeout(30000))
      } catch { throw new StateConflict('无法读取此群的消息，请在飞书开通 im:message.group_msg 和 im:message:readonly 并发布后重试。') }
      await this.options.store.transaction(this.options.scope, async tx => {
        const row = await tx.get<EmployeeBot>('installation', this.owner(id))
        if (!row || row.value.installation.id !== bot.installation.id) throw new AccessDenied()
        if (row.value.first) return
        const group = { spaceId: randomUUID(), chatId: input.chatId, name: verified.name, since: new Date(await tx.now()).toISOString(), requestId: randomUUID(), inputHash: hash(input) }
        await tx.put('installation', row.id, { ...row.value, first: { group, mode: input.mode } }, row.revision, { relation: 'employee-bot' })
        await tx.put('audit', 'employee-group/' + group.spaceId, { actor: id.actor, chatId: group.chatId, mode: input.mode, at: group.since }, 0)
      })
    }
    const current = await this.requireBot(id)
    if (current.first?.group.chatId !== input.chatId || current.first.mode !== input.mode) throw new StateConflict('首次工作群已登记，请在群管理中添加其他群。')
    await this.runtime(current)
    return { spaceId: current.first.group.spaceId }
  }
  private runtime(bot: EmployeeBot) {
    if (!bot.first) throw new StateConflict('请先选择首个工作群。')
    const key = bot.installation.id, previous = this.runtimes.get(key)
    if (previous) return previous
    const pending = this.options.wire(bot).then(wire => this.options.start(bot, wire)).catch(() => {
      this.runtimes.delete(key); throw new StateConflict('工作群暂未启动，请核对机器人权限与长连接配置后重试。')
    })
    this.runtimes.set(key, pending)
    return pending
  }
  async directory(id: PortalIdentity) {
    const bot = await this.requireBot(id)
    return { actor: bot.installation.operator, workspaces: await this.runtime(bot) }
  }
  async expirePending() {
    let after: string | undefined
    for (;;) {
      const page = await this.options.store.transaction(this.options.scope, async tx => {
        const rows = await tx.scan<Pending>('auth-session', { relation: 'employee-pending', after, limit: 100 })
        const expired = [], now = await tx.now()
        for (const row of rows) if (row.value.until <= now) {
          expired.push(row.value.secretRef)
          await tx.put('auth-session', row.id, { ...row.value, secretRef: '', state: '', until: 0 }, row.revision)
        }
        return { expired, next: rows.length === 100 ? rows.at(-1)!.id : undefined }
      })
      for (const ref of page.expired) await this.options.secrets.remove(ref)
      if (!page.next) return
      after = page.next
    }
  }
  async restore() {
    let after: string | undefined
    for (;;) {
      const rows = await this.options.store.transaction(this.options.scope, tx => tx.scan<EmployeeBot>('installation', { relation: 'employee-bot', limit: 50, after }))
      for (const row of rows) if (row.value.first) await this.runtime(row.value).catch(() => console.error('Loom employee workspace pending retry', row.value.installation.id))
      if (rows.length < 50) return
      after = rows[rows.length - 1]!.id
    }
  }
}

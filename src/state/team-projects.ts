import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  teamProjectKinds, teamProjectsLanding, type TeamProject, type TeamProjectCatalog, type TeamProjectContent,
  type TeamProjectDetail, type TeamProjectDraft, type TeamProjectOrigin, type TeamProjectPublished,
  type TeamProjectGroupDelivery, type TeamProjectGroupDestination, type TeamProjectSetupPreview, type TeamProjectSnapshot, type TeamProjectStaged, type TeamProjectUpdate,
} from '../app/team-project-types.ts'
import type { Trigger } from '../core/index.ts'
import { inGroup, type GroupWorkspace } from '../group-mode.ts'
import { KV } from '../kv.ts'
import { findGroupAgentMember, groupAgentRosterLifetime as rosterLifetime, GroupAgentRosterUnavailable as TeamProjectRosterUnavailable } from './group-agent-access.ts'
import { feishuTriggerId } from '../sources/feishu-trigger.ts'
import { AccessDenied, type ProductAccess } from './access.ts'
import type { JobContext, JobResult } from './consumer.ts'
import type { FeishuWire } from './feishu.ts'
import { hash } from './hash.ts'
import type { CodexWorkers } from './codex-workers.ts'
import { StateConflict, type SessionLease, type StateRecord, type StateScope, type StateStore, type StateTransaction } from './ports.ts'

export const TeamProjectsProfileSchema = z.strictObject({ spaceId: z.uuid(), since: z.iso.datetime(), groupDelivery: z.boolean().optional() })
export type TeamProjectsProfile = z.infer<typeof TeamProjectsProfileSchema>
export const teamProjectFeishuJob = 'team-project.feishu'
export const teamProjectDeliveryJob = 'team-project.deliver'

/** A project operation could not verify the current Feishu group roster. */
export { TeamProjectRosterUnavailable }

const idSchema = z.uuid()
const actorSchema = z.string().regex(/^ou_[A-Za-z0-9]+$/).max(200)
const identitySchema = z.object({ actor: actorSchema, tenantKey: z.string().min(1).max(200), until: z.int().nullish() })
const nameSchema = z.string().trim().min(1).max(60).regex(/^[^」\r\n]+$/)
const requestSchema = z.string().min(8).max(200)
const tokenSchema = z.string().regex(/^[a-f0-9]{64}$/)
const versionSchema = z.int().positive()
const contentSchema = z.strictObject({ kind: z.enum(teamProjectKinds), text: z.string().trim().min(1).max(2000) })
const groupContentSchema = contentSchema.extend({
  text: z.string().min(1).max(2000).regex(/[\p{L}\p{N}]/u)
    .refine(text => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Cs}]|\r(?!\n)|<at\b/iu.test(text)),
})
const messageIdSchema = z.string().regex(/^om_[A-Za-z0-9_-]{1,150}$/)
const profileKey = 'team-project/profile'
const grantLifetime = 3_600_000
const setupLifetime = 300_000
const updateLimit = 100

type Identity = z.infer<typeof identitySchema>
type Attribution = { actor: string; displayName: string }
type ActiveProfile = Pick<TeamProjectsProfile, 'since' | 'groupDelivery'>
type Authority = {
  group: GroupWorkspace; tenantKey: string; epoch: string; generation: string; fence: string; checkedAt: number; sourceSince: number
  groupSender?: string
}
type AgentGrant = Identity & { projectId: string; generation: string; until: number }
type AgentSetup = Identity & {
  projectId: string; generation: string; expiresAt: number; grantRevision: number; redeemedToken?: string
}
type CurrentGrant = { tokenHash: string | null }
type FeishuIntake = {
  actor: string; at: number; projectId: string; profileSince: string; generation: string; contentHash: string
  origin: Extract<TeamProjectOrigin, { kind: 'feishu' }>
}
type GroupShare = { grant: string; until: number; chatId: string; destination: TeamProjectGroupDestination }
type PrivateDraft = { draft: TeamProjectDraft; published?: TeamProjectPublished; groupShare?: GroupShare }
type GroupDelivery = {
  id: string; draftId: string; projectId: string; generation: string; profileSince: string
  actor: string; share: GroupShare; digest: string; published: TeamProjectPublished; approvedAt: string
} & ({ status: 'queued' | 'cancelled' } | { status: 'sending' | 'unknown'; attempt: string }
  | { status: 'sent'; attempt: string; messageId: string })
type Projection = { owner: string; update: TeamProjectUpdate }
type ActiveRevision = Projection & { type: 'update'; projectId: string; actor: string }
type Retraction = { type: 'withdraw'; projectId: string; id: string; version: number; actor: string; author: string; at: string; supersedes: string }
type Revision = ({ content: TeamProjectContent; previous?: StateRecord<Projection> }
  | { content?: never; previous: StateRecord<Projection> }) & {
  by: Attribution; owner: string; origin: TeamProjectOrigin
}

const denied = () => new AccessDenied('团队项目不可用，请核对当前飞书群成员身份与授权。')
const projectKey = (authority: Authority, projectId: string) => KV.teamProject(`project/${authority.epoch}/${projectId}`)
const projectRelation = (authority: Authority) => `team-project/catalog/${authority.epoch}`
const projectNameKey = (authority: Authority, name: string) => KV.teamProject(`name/${authority.epoch}/${hash(name)}`)
const historyKey = (id: string) => KV.teamProject(`history/${id}`)
const updateRelation = (projectId: string) => `team-project/current/${projectId}`
const updateKey = (projectId: string, version: number) =>
  KV.teamProject(`current/${projectId}/${String(Number.MAX_SAFE_INTEGER - version).padStart(16, '0')}`)
const draftRelation = (authority: Pick<Authority, 'generation'>, actor: string, projectId: string) => `team-project/drafts/${hash([authority.generation, actor, projectId])}`
const draftKey = (relation: string, draftId: string) => KV.teamProject(`draft/${relation}/${draftId}`)
const deliveryKey = (id: string) => KV.teamProject(`group-delivery/${id}`)
const deliveryRelation = (drafts: string) => drafts + '/deliveries'
const deliveryId = (relation: string, draftId: string) => hash([relation, draftId])
const deliveryView = (value: GroupDelivery): TeamProjectGroupDelivery => ({
  ...value.published, draftId: value.draftId, destination: value.share.destination, status: value.status,
})
const tokenKey = (tokenHash: string) => `team-project/token/${tokenHash}`
const setupKey = (code: string) => `team-project/setup/${hash(code)}`
const currentGrantKey = (actor: string, projectId: string) => `team-project/current-grant/${hash([actor, projectId])}`
const feishuIntakeKey = (key: string) => `team-project/feishu/${key}`

function safeFeishuLink(value: string | undefined) {
  if (!value || value.length > 1024) return
  const url = URL.parse(value)
  if (url?.protocol === 'https:' && !url.username && !url.password && !url.port
    && ['applink.feishu.cn', 'applink.larksuite.com'].includes(url.hostname)) return url.href
}

/** Shares versioned projects within one Feishu group after checking current membership and activation. */
export class TeamProjects {
  codexWorker?: CodexWorkers
  private readonly profile: TeamProjectsProfile

  constructor(private readonly options: {
    store: StateStore; scope: StateScope; access: ProductAccess; wire: FeishuWire; profile: TeamProjectsProfile
    bot?: { appId: string; botId: string }
  }) {
    const profile = TeamProjectsProfileSchema.parse(options.profile)
    if (profile.spaceId !== options.scope.spaceId || options.access.direct) throw denied()
    this.profile = { ...profile, since: new Date(profile.since).toISOString() }
  }

  async activate(): Promise<void> {
    await this.transaction(async tx => {
      const { group } = await this.options.access.configuration(tx)
      if (group?.spaceId !== this.profile.spaceId) throw denied()
      const active = await tx.get<ActiveProfile>('grant', profileKey), { since, groupDelivery } = this.profile
      if (!active || active.value.since < since || active.value.since === since && active.value.groupDelivery === undefined && groupDelivery !== undefined)
        await tx.put('grant', profileKey, { since, groupDelivery }, active?.revision ?? 0)
    })
  }

  private transaction<T>(work: (tx: StateTransaction) => Promise<T>) {
    return this.options.store.transaction(this.options.scope, work)
  }

  async authority(tx: StateTransaction, since = this.profile.since): Promise<Authority> {
    const active = await tx.get<ActiveProfile>('grant', profileKey)
    if (active?.value.since !== since) throw denied()
    // A process with an older optional profile can claim work for the active profile during a restart.
    if (since !== this.profile.since) throw new StateConflict('团队项目配置尚未更新。')
    const { group, installation, settings, registry, row } = await this.options.access.configuration(tx)
    if (!group || group.spaceId !== this.profile.spaceId || !settings.sources.feishu?.enabled
      || !registry.scope({ source: 'feishu', meta: { chatId: group.chatId, direct: false, loomSpace: group.spaceId } }).listened) throw denied()
    const checkedAt = await tx.now()
    const epoch = hash([installation.id, installation.appId, installation.botId, installation.tenantKey, group.spaceId, group.chatId, group.since])
    const sourceSince = Math.max(Date.parse(since), Date.parse(installation.since), Date.parse(group.since))
    const bot = this.options.bot
    const groupSender = active.value.groupDelivery && this.profile.groupDelivery
      && bot?.appId === installation.appId && bot.botId === installation.botId ? installation.name || installation.botId : undefined
    return { group, tenantKey: installation.tenantKey, epoch, generation: hash([epoch, since, installation.since]), sourceSince,
      fence: hash([epoch, since, installation, row.revision]), checkedAt, groupSender }
  }

  private async confirmAuthority(tx: StateTransaction, before: Authority) {
    const current = await this.authority(tx)
    if (current.fence !== before.fence) throw denied()
    if (current.checkedAt - before.checkedAt > rosterLifetime) throw new Error('飞书群成员核验已超过有效时间。')
    return current
  }

  private async findMember(authority: Authority, actor: string, parent?: AbortSignal): Promise<Attribution | undefined> {
    return findGroupAgentMember(this.options.wire, authority.group.chatId, actor, parent)
  }

  private requireIdentity(authority: Authority, identity: Identity) {
    if (identity.tenantKey !== authority.tenantKey || identity.until != null && identity.until <= authority.checkedAt) throw denied()
  }

  private async authorized<T, Principal extends Identity>(
    authenticate: (tx: StateTransaction, authority: Authority) => Promise<Principal>,
    work: (tx: StateTransaction, authority: Authority, principal: Principal & Attribution) => Promise<T>,
  ) {
    const before = await this.transaction(async tx => {
      const authority = await this.authority(tx)
      const principal = await authenticate(tx, authority)
      this.requireIdentity(authority, principal)
      return { authority, principal }
    })
    const member = await this.findMember(before.authority, before.principal.actor)
    if (!member) throw denied()
    return this.transaction(async tx => {
      const authority = await this.confirmAuthority(tx, before.authority)
      const principal = await authenticate(tx, authority)
      this.requireIdentity(authority, principal)
      if (principal.actor !== member.actor) throw denied()
      return work(tx, authority, { ...principal, ...member })
    })
  }

  asMember<T>(input: unknown, work: (tx: StateTransaction, authority: Authority, identity: Identity & Attribution) => Promise<T>) {
    const identity = identitySchema.parse(input)
    return this.authorized(async () => identity, work)
  }

  private asAgent<T>(token: unknown, work: (tx: StateTransaction, authority: Authority, grant: AgentGrant & Attribution & { tokenHash: string }) => Promise<T>) {
    const tokenHash = hash(tokenSchema.parse(token))
    return this.authorized(async (tx, authority) => {
      const grant = (await tx.get<AgentGrant>('grant', tokenKey(tokenHash)))?.value
      if (!grant || grant.generation !== authority.generation
        || (await tx.get<{ tokenHash: string }>('grant', currentGrantKey(grant.actor, grant.projectId)))?.value.tokenHash !== tokenHash) throw denied()
      return { ...grant, tokenHash }
    }, work)
  }

  private async project(tx: StateTransaction, authority: Authority, projectId: string) {
    const row = await tx.get<TeamProject>('kv', projectKey(authority, projectId))
    if (!row) throw denied()
    return row
  }

  private async current(tx: StateTransaction, authority: Authority, projectId: string) {
    const { value: project } = await this.project(tx, authority, projectId)
    const entries = await tx.scan<Projection>('kv', { relation: updateRelation(projectId), active: true, limit: updateLimit })
    return { project, entries: entries.map(({ value }) => value) }
  }

  private async snapshotRows(tx: StateTransaction, authority: Authority, projectId: string) {
    const { project, entries } = await this.current(tx, authority, projectId)
    return { project, updates: entries.map(({ update }) => update) }
  }

  async catalog(identity: unknown): Promise<TeamProjectCatalog> {
    return this.asMember(identity, async (tx, authority, { actor }) => {
      const projects: TeamProject[] = [], relation = projectRelation(authority)
      for (let after: string | undefined;;) {
        const page = await tx.scan<TeamProject>('kv', { relation, after, limit: 100 })
        projects.push(...page.map(({ value }) => value))
        if (page.length < 100) break
        after = page.at(-1)!.id
      }
      return { group: authority.group.name, canCreate: actor === authority.group.operator,
        projects: projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)) }
    })
  }

  async snapshot(identity: unknown, projectId: unknown): Promise<TeamProjectSnapshot> {
    const id = idSchema.parse(projectId)
    return this.asMember(identity, (tx, authority) => this.snapshotRows(tx, authority, id))
  }

  async detail(identity: unknown, projectId: unknown): Promise<TeamProjectDetail> {
    const id = idSchema.parse(projectId)
    return this.asMember(identity, async (tx, authority, { actor }) => {
      const { project, entries } = await this.current(tx, authority, id)
      const relation = draftRelation(authority, actor, id)
      const pending = await tx.scan<PrivateDraft>('kv', { relation, active: true, recent: true, limit: 100 })
      const editable = entries.filter(({ owner }) => actor === owner || actor === authority.group.operator).map(({ update }) => update.id)
      const drafts: TeamProjectDraft[] = []
      for (const { value } of pending) {
        if (!value.groupShare || await this.shareAuthorized(tx, authority, actor, id, value.groupShare)) drafts.push(value.draft)
      }
      const deliveries = await tx.scan<GroupDelivery>('kv', { relation: deliveryRelation(relation), recent: true, limit: 100 })
      return { project, updates: entries.map(({ update }) => update), drafts, editable,
        ...(deliveries.length && { groupDeliveries: deliveries.map(({ value }) => deliveryView(value)) }) }
    })
  }

  private async receipt<T>(tx: StateTransaction, key: string, parameters: unknown, apply: () => Promise<T>) {
    const id = `team-project/${key}`, fingerprint = hash(parameters)
    const row = await tx.get<{ fingerprint: string; result: T }>('command', id)
    if (row) {
      if (row.value.fingerprint !== fingerprint) throw new StateConflict('请求编号已用于不同的团队项目操作。')
      return { result: row.value.result, replayed: true }
    }
    const result = await apply()
    await tx.put('command', id, { fingerprint, result }, 0)
    return { result, replayed: false }
  }

  private browserReceipt<T>(tx: StateTransaction, authority: Authority, actor: string, requestId: string, parameters: unknown, apply: () => Promise<T>) {
    return this.receipt(tx, `workbench/${hash([authority.epoch, actor, requestId])}`, parameters, apply).then(({ result }) => result)
  }

  async create(identity: unknown, input: unknown, requestId: unknown): Promise<TeamProject> {
    const { name } = z.strictObject({ name: nameSchema }).parse(input), request = requestSchema.parse(requestId)
    return this.asMember(identity, async (tx, authority, { actor }) => {
      if (actor !== authority.group.operator) throw denied()
      return this.browserReceipt(tx, authority, actor, request, ['create', name], async () => {
        const nameKey = projectNameKey(authority, name)
        if (await tx.get('kv', nameKey)) throw new StateConflict('此群已有同名团队项目。')
        const project: TeamProject = { id: randomUUID(), name, version: 0, updatedAt: new Date(await tx.now()).toISOString() }
        await tx.put('kv', projectKey(authority, project.id), project, 0, { relation: projectRelation(authority) })
        await tx.put('kv', nameKey, { id: project.id }, 0)
        return project
      })
    })
  }

  private async append(tx: StateTransaction, authority: Authority, project: StateRecord<TeamProject>, revision: Revision): Promise<TeamProjectPublished> {
    const id = randomUUID(), version = project.value.version + 1, at = new Date(await tx.now()).toISOString()
    const { by: { actor, displayName: author }, owner, origin, content, previous } = revision, projectId = project.value.id
    if (previous) await tx.remove('kv', previous.id, previous.revision)
    if (content) {
      const update: TeamProjectUpdate = { ...content, id, version, author, at, origin, ...(previous && { supersedes: previous.value.update.id }) }
      await tx.put<ActiveRevision>('kv', historyKey(id), { type: 'update', projectId, actor, owner, update }, 0)
      await tx.put<Projection>('kv', updateKey(projectId, version), { owner, update }, 0, { relation: updateRelation(projectId), active: true, at })
    } else {
      await tx.put<Retraction>('kv', historyKey(id), { type: 'withdraw', projectId, id, version, actor, author, at, supersedes: revision.previous.value.update.id }, 0)
    }
    await tx.put('kv', project.id, { ...project.value, version, updatedAt: at }, project.revision, { relation: projectRelation(authority) })
    return { id, version }
  }

  async publish(identity: unknown, projectId: unknown, input: unknown, requestId: unknown): Promise<TeamProjectPublished> {
    const id = idSchema.parse(projectId), content = contentSchema.parse(input), request = requestSchema.parse(requestId)
    return this.asMember(identity, (tx, authority, member) =>
      this.browserReceipt(tx, authority, member.actor, request, ['publish', id, content], async () =>
        this.append(tx, authority, await this.project(tx, authority, id), { by: member, owner: member.actor, origin: { kind: 'workbench' }, content })))
  }

  async correct(identity: unknown, projectId: unknown, updateId: unknown, input: unknown, requestId: unknown): Promise<TeamProjectPublished> {
    const { expectedVersion, ...content } = contentSchema.extend({ expectedVersion: versionSchema }).parse(input)
    return this.modify(identity, projectId, updateId, requestId, expectedVersion, content)
  }

  async withdraw(identity: unknown, projectId: unknown, updateId: unknown, input: unknown, requestId: unknown): Promise<TeamProjectPublished> {
    const { expectedVersion } = z.strictObject({ expectedVersion: versionSchema }).parse(input)
    return this.modify(identity, projectId, updateId, requestId, expectedVersion)
  }

  private modify(identity: unknown, projectId: unknown, updateId: unknown, requestId: unknown, expectedVersion: number, content?: TeamProjectContent) {
    const id = idSchema.parse(projectId), update = idSchema.parse(updateId), request = requestSchema.parse(requestId)
    const action = content ? ['correct', id, update, expectedVersion, content] : ['withdraw', id, update, expectedVersion]
    return this.asMember(identity, (tx, authority, member) =>
      this.browserReceipt(tx, authority, member.actor, request, action, async () => {
        const project = await this.project(tx, authority, id)
        const revision = (await tx.get<ActiveRevision | Retraction>('kv', historyKey(update)))?.value
        if (revision?.type !== 'update' || revision.projectId !== id || member.actor !== revision.owner && member.actor !== authority.group.operator) throw denied()
        const previous = await tx.get<Projection>('kv', updateKey(id, revision.update.version))
        if (project.value.version !== expectedVersion || !previous) throw new StateConflict('项目已有新的版本，请刷新后重试。')
        const change = { by: member, owner: revision.owner, origin: { kind: 'workbench' } as const, previous }
        return this.append(tx, authority, project, content ? { ...change, content } : change)
      }))
  }

  async grant(identity: unknown, projectId: unknown, input: unknown): Promise<{ expiresAt: string }> {
    const id = idSchema.parse(projectId), { token } = z.strictObject({ token: tokenSchema }).parse(input), tokenHash = hash(token)
    return this.asMember(identity, async (tx, authority, member) => {
      await this.project(tx, authority, id)
      return this.issueGrant(tx, authority, member, id, tokenHash)
    })
  }

  private async issueGrant(tx: StateTransaction, authority: Authority, member: Identity, id: string, tokenHash: string) {
    const key = currentGrantKey(member.actor, id)
    const current = await tx.get<CurrentGrant>('grant', key)
    const prior = (await tx.get<AgentGrant>('grant', tokenKey(tokenHash)))?.value
    if (prior) {
      if (prior.actor !== member.actor || prior.projectId !== id || prior.generation !== authority.generation
        || current?.value.tokenHash !== tokenHash || prior.until <= authority.checkedAt || prior.until > (member.until ?? Infinity)) throw denied()
      return { expiresAt: new Date(prior.until).toISOString() }
    }
    const until = Math.min(authority.checkedAt + grantLifetime, member.until ?? Infinity)
    await tx.put<AgentGrant>('grant', tokenKey(tokenHash), { actor: member.actor, tenantKey: member.tenantKey, projectId: id, generation: authority.generation, until }, 0)
    await tx.put('grant', key, { tokenHash }, current?.revision ?? 0)
    return { expiresAt: new Date(until).toISOString() }
  }

  async prepareAgentSetup(identity: unknown, projectId: unknown, input: unknown) {
    const id = idSchema.parse(projectId), { code } = z.strictObject({ code: tokenSchema }).parse(input), key = setupKey(code)
    return this.asMember(identity, async (tx, authority, member) => {
      await this.project(tx, authority, id)
      const grantRevision = (await tx.get<CurrentGrant>('grant', currentGrantKey(member.actor, id)))?.revision ?? 0
      const existing = (await tx.get<AgentSetup>('grant', key))?.value
      if (existing) {
        if (existing.actor !== member.actor || existing.projectId !== id || existing.generation !== authority.generation
          || existing.grantRevision !== grantRevision || existing.expiresAt <= authority.checkedAt || existing.redeemedToken) throw denied()
        return { expiresAt: new Date(existing.expiresAt).toISOString() }
      }
      const expiresAt = Math.min(authority.checkedAt + setupLifetime, member.until ?? Infinity)
      await tx.put<AgentSetup>('grant', key, { actor: member.actor, tenantKey: member.tenantKey, until: member.until,
        projectId: id, generation: authority.generation, grantRevision, expiresAt }, 0)
      return { expiresAt: new Date(expiresAt).toISOString() }
    })
  }

  private withAgentSetup<T>(code: unknown, redeeming: string | undefined, work: (
    tx: StateTransaction, authority: Authority, row: StateRecord<AgentSetup>, member: Attribution,
  ) => Promise<T>) {
    const key = setupKey(tokenSchema.parse(code))
    return this.authorized(async (tx, authority) => {
      const row = await tx.get<AgentSetup>('grant', key), setup = row?.value
      if (!row || !setup || setup.generation !== authority.generation || setup.expiresAt <= authority.checkedAt) throw denied()
      if (setup.redeemedToken) {
        if (redeeming !== setup.redeemedToken) throw denied()
      } else if (((await tx.get<CurrentGrant>('grant', currentGrantKey(setup.actor, setup.projectId)))?.revision ?? 0) !== setup.grantRevision) throw denied()
      return { ...setup, row }
    }, (tx, authority, member) => work(tx, authority, member.row, member))
  }

  async previewAgentSetup(code: unknown): Promise<TeamProjectSetupPreview> {
    return this.withAgentSetup(code, undefined, async (tx, authority, row, member) => {
      const { value: project } = await this.project(tx, authority, row.value.projectId)
      return { id: project.id, name: project.name, member: member.displayName }
    })
  }

  async redeemAgentSetup(code: unknown, input: unknown) {
    const { token } = z.strictObject({ token: tokenSchema }).parse(input)
    if (token === code) throw denied()
    const tokenHash = hash(token)
    return this.withAgentSetup(code, tokenHash, async (tx, authority, row) => {
      const setup = row.value
      const receipt = await this.issueGrant(tx, authority, setup, setup.projectId, tokenHash)
      if (!setup.redeemedToken) await tx.put<AgentSetup>('grant', row.id, { ...setup, redeemedToken: tokenHash }, row.revision)
      return receipt
    })
  }

  async revoke(identity: unknown, projectId: unknown): Promise<{ revoked: true }> {
    const id = idSchema.parse(projectId)
    return this.asMember(identity, async (tx, authority, { actor }) => {
      await this.project(tx, authority, id)
      const key = currentGrantKey(actor, id), current = await tx.get<CurrentGrant>('grant', key)
      await tx.put<CurrentGrant>('grant', key, { tokenHash: null }, current?.revision ?? 0)
      return { revoked: true }
    })
  }

  async readAgent(token: unknown): Promise<TeamProjectSnapshot> {
    return this.asAgent(token, (tx, authority, grant) => this.snapshotRows(tx, authority, grant.projectId))
  }

  async stageAgent(token: unknown, input: unknown, forGroup = false): Promise<TeamProjectStaged> {
    const { requestId, ...content } = (forGroup ? groupContentSchema : contentSchema).extend({ requestId: requestSchema }).parse(input)
    return this.asAgent(token, async (tx, authority, { actor, projectId, tokenHash, until, displayName }) => {
      await this.project(tx, authority, projectId)
      const sender = authority.groupSender
      if (forGroup && !sender) throw denied()
      const groupShare: GroupShare | undefined = sender && forGroup ? {
        grant: tokenHash, until, chatId: authority.group.chatId,
        destination: { group: authority.group.name || authority.group.chatId, bot: sender, reviewer: displayName },
      } : undefined
      const receiptKey = groupShare ? ['group-draft', authority.generation, actor, projectId, tokenHash, requestId]
        : [authority.generation, actor, projectId, requestId]
      const { result } = await this.receipt(tx, `draft/${hash(receiptKey)}`, content, async () => {
        const id = randomUUID(), relation = draftRelation(authority, actor, projectId)
        const draft: TeamProjectDraft = { id, ...content, digest: hash(groupShare ? [content, groupShare] : content),
          createdAt: new Date(await tx.now()).toISOString(), ...(groupShare && { groupDestination: groupShare.destination }) }
        await tx.put<PrivateDraft>('kv', draftKey(relation, id), { draft, groupShare }, 0, { relation, active: true, at: draft.createdAt })
        return { id, reviewUrl: teamProjectsLanding + '#' + projectId }
      })
      return result
    })
  }

  private async shareAuthorized(tx: StateTransaction, authority: Authority, actor: string, projectId: string, share: GroupShare) {
    return share.until > authority.checkedAt && share.destination.bot === authority.groupSender
      && share.chatId === authority.group.chatId && share.destination.group === (authority.group.name || authority.group.chatId)
      && (await tx.get<CurrentGrant>('grant', currentGrantKey(actor, projectId)))?.value.tokenHash === share.grant
  }

  async publishDraft(identity: unknown, projectId: unknown, draftId: unknown, input: unknown, requestId: unknown): Promise<TeamProjectPublished> {
    const id = idSchema.parse(projectId), draft = idSchema.parse(draftId), request = requestSchema.parse(requestId)
    const { digest } = z.strictObject({ digest: tokenSchema }).parse(input)
    return this.asMember(identity, (tx, authority, member) => {
      const relation = draftRelation(authority, member.actor, id)
      return this.browserReceipt(tx, authority, member.actor, request, ['publish-draft', authority.generation, id, draft, digest], async () => {
        const project = await this.project(tx, authority, id)
        const row = await tx.get<PrivateDraft>('kv', draftKey(relation, draft))
        if (!row || row.value.groupShare) throw denied()
        const { kind, text } = row.value.draft
        if (row.value.draft.digest !== digest || digest !== hash({ kind, text })) throw new StateConflict('草稿内容已变化，请重新核对。')
        if (row.value.published) return row.value.published
        const published = await this.append(tx, authority, project, { by: member, owner: member.actor, origin: { kind: 'agent', draftId: draft }, content: { kind, text } })
        await tx.put<PrivateDraft>('kv', row.id, { draft: row.value.draft, published }, row.revision, { relation, active: false, at: row.value.draft.createdAt })
        return published
      })
    })
  }

  async approveGroupDraft(identity: unknown, projectId: unknown, draftId: unknown, input: unknown, requestId: unknown): Promise<TeamProjectGroupDelivery> {
    const id = idSchema.parse(projectId), draft = idSchema.parse(draftId), request = requestSchema.parse(requestId)
    const { digest } = z.strictObject({ digest: tokenSchema }).parse(input)
    return this.asMember(identity, async (tx, authority, member) => {
      const relation = draftRelation(authority, member.actor, id), key = deliveryId(relation, draft)
      await this.browserReceipt(tx, authority, member.actor, request, ['group-draft', authority.generation, id, draft, digest], async () => {
        const project = await this.project(tx, authority, id)
        const row = await tx.get<PrivateDraft>('kv', draftKey(relation, draft)), share = row?.value.groupShare
        if (!row || !share) throw denied()
        const { kind, text } = row.value.draft
        const content = { kind, text }
        if (row.value.draft.digest !== digest || digest !== hash([content, share])) throw new StateConflict('草稿内容已变化，请重新核对。')
        if (!row.value.published) {
          if (!await this.shareAuthorized(tx, authority, member.actor, id, share)) throw denied()
          const published = await this.append(tx, authority, project, { by: member, owner: member.actor, origin: { kind: 'agent', draftId: draft }, content })
          const approvedAt = new Date(await tx.now()).toISOString()
          const delivery: GroupDelivery = {
            id: key, draftId: draft, projectId: id, generation: authority.generation, profileSince: this.profile.since,
            actor: member.actor, share, digest, published, approvedAt, status: 'queued',
          }
          await tx.put<PrivateDraft>('kv', row.id, { ...row.value, published }, row.revision, { relation, active: false, at: row.value.draft.createdAt })
          await this.saveDelivery(tx, delivery, 0)
          await tx.jobs.enqueue(teamProjectDeliveryJob, key, null)
        }
        return key
      })
      const delivery = await tx.get<GroupDelivery>('kv', deliveryKey(key))
      if (!delivery) throw new StateConflict('群投递记录缺失。')
      return deliveryView(delivery.value)
    })
  }

  private saveDelivery(tx: StateTransaction, value: GroupDelivery, revision: number) {
    const relation = draftRelation({ generation: value.generation }, value.actor, value.projectId)
    return tx.put('kv', deliveryKey(value.id), value, revision, { relation: deliveryRelation(relation), at: value.approvedAt })
  }

  private async deliveryAuthority(tx: StateTransaction, value: GroupDelivery) {
    const authority = await this.authority(tx, value.profileSince).catch(error => {
      if (!(error instanceof AccessDenied)) throw error
    })
    if (authority?.generation === value.generation
      && await this.shareAuthorized(tx, authority, value.actor, value.projectId, value.share)) return authority
  }

  async runGroupDelivery(context: JobContext): Promise<JobResult> {
    const { claim, signal } = context
    const done = { state: 'done' } as const
    if (claim.kind !== teamProjectDeliveryJob || !tokenSchema.safeParse(claim.key).success) return done
    const retry = { state: 'retry', delayMs: Math.min(60_000, 1000 * claim.attempts) } as const
    const key = deliveryKey(claim.key)
    const currentClaim = () => context.assertCurrent().then(() => true, () => false)
    if (!await currentClaim()) return retry
    const prepared = await this.transaction(async tx => {
      const row = await tx.get<GroupDelivery>('kv', key)
      if (!row) return
      const value = row.value
      if (value.status === 'sending') await this.saveDelivery(tx, { ...value, status: 'unknown' }, row.revision)
      if (value.status !== 'queued') return
      const authority = await this.deliveryAuthority(tx, value)
      if (!authority) {
        await this.saveDelivery(tx, { ...value, status: 'cancelled' }, row.revision)
        return
      }
      return { row, authority }
    }).catch(error => {
      if (error instanceof StateConflict) return retry
      throw error
    })
    if (!prepared) return done
    if ('state' in prepared) return prepared
    const { value } = prepared.row
    const roster = await this.findMember(prepared.authority, value.actor, signal).then(member => ({ member }), () => undefined)
    if (!roster || !await currentClaim()) return retry
    const permit = await this.transaction(async tx => {
      const row = await tx.get<GroupDelivery>('kv', key)
      if (!row || row.revision !== prepared.row.revision || row.value.status !== 'queued') return
      const authority = await this.deliveryAuthority(tx, value)
      if (authority && (authority.fence !== prepared.authority.fence || authority.checkedAt - prepared.authority.checkedAt > rosterLifetime))
        return retry
      const projection = await tx.get<Projection>('kv', updateKey(value.projectId, value.published.version))
      const update = projection?.value.update
      if (!authority || !roster.member || update?.id !== value.published.id || projection?.value.owner !== value.actor
        || hash([{ kind: update.kind, text: update.text }, value.share]) !== value.digest) {
        await this.saveDelivery(tx, { ...value, status: 'cancelled' }, row.revision)
        return
      }
      if (signal.aborted) return retry
      await this.saveDelivery(tx, { ...value, status: 'sending', attempt: claim.token }, row.revision)
      return { text: update.text }
    }).catch(() => retry)
    if (!permit) return done
    if ('state' in permit) return permit
    let receipt: string | undefined
    try {
      signal.throwIfAborted()
      const result = await this.options.wire.lark<unknown>([
        'im', '+messages-send', '--chat-id', value.share.chatId, '--msg-type', 'text',
        '--content', JSON.stringify({ text: permit.text }), '--idempotency-key', claim.key.slice(0, 32),
      ], AbortSignal.any([signal, AbortSignal.timeout(60_000)]))
      receipt = z.object({ message_id: messageIdSchema }).parse(result).message_id
    } catch {
      receipt = undefined
    }
    return this.transaction(async tx => {
      const row = await tx.get<GroupDelivery>('kv', key)
      if (row && (row.value.status === 'sending' || row.value.status === 'unknown') && row.value.attempt === claim.token) {
        const status = receipt ? { status: 'sent', messageId: receipt } as const : { status: 'unknown' } as const
        await this.saveDelivery(tx, { ...row.value, ...status }, row.revision)
      }
      return done
    }).catch(() => retry)
  }

  async stageFeishu(trigger: Trigger, projectName: unknown, input: unknown, lease: SessionLease): Promise<'stored' | 'duplicate' | 'filtered'> {
    const name = nameSchema.safeParse(projectName), content = contentSchema.safeParse(input)
    const actor = actorSchema.safeParse(trigger.actor.id), message = messageIdSchema.safeParse(trigger.meta.messageId)
    const at = Date.parse(trigger.at)
    if (!name.success || !content.success || !actor.success || !message.success || !Number.isFinite(at)
      || !trigger.human || trigger.actor.source !== 'feishu' || trigger.addressed !== 'mention'
      || trigger.meta.direct !== false || trigger.meta.historyImport || trigger.meta.groupSignalSender
      || trigger.id !== feishuTriggerId(message.data) || trigger.channel?.source !== 'feishu'
      || trigger.channel.address.messageId !== message.data || trigger.channel.address.chatId !== trigger.meta.chatId) return 'filtered'
    const url = safeFeishuLink(trigger.url), messageId = message.data
    const leaseInstallation = this.options.access.installationId
    if (lease.sessionId !== `source/${leaseInstallation}` && lease.sessionId !== `subscription/${leaseInstallation}`) throw denied()
    return this.transaction(async tx => {
      await tx.leases.assert(lease)
      const authority = await this.authority(tx).catch(error => {
        if (error instanceof AccessDenied) return
        throw error
      })
      if (!authority || !inGroup(trigger, authority.group)) return 'filtered'
      const key = hash([authority.epoch, messageId]), intakeKey = feishuIntakeKey(key)
      const existing = await tx.get<FeishuIntake>('source-state', intakeKey)
      if (existing) return existing.value.actor === actor.data ? 'duplicate' : 'filtered'
      if (at < authority.sourceSince) return 'filtered'
      const project = await tx.get<{ id: string }>('kv', projectNameKey(authority, name.data))
      if (!project) return 'filtered'
      const eventId = hash({ installationId: leaseInstallation, sourceEventId: messageId })
      if (await tx.get('source-event', eventId) || await tx.get('trigger', trigger.id)) return 'duplicate'
      await tx.put('source-event', eventId, {
        installationId: leaseInstallation, sourceEventId: messageId, triggerId: trigger.id, parameterHash: hash(trigger),
        teamProject: { actor: actor.data, chatId: authority.group.chatId },
      }, 0)
      await tx.put<FeishuIntake>('source-state', intakeKey, {
        actor: actor.data, at, projectId: project.value.id, profileSince: this.profile.since, generation: authority.generation,
        contentHash: hash(content.data), origin: { kind: 'feishu', messageId, ...(url && { url }) },
      }, 0)
      await tx.jobs.enqueue(teamProjectFeishuJob, key, content.data)
      return 'stored'
    })
  }

  async runFeishu(context: JobContext): Promise<JobResult> {
    const { claim, signal } = context, content = contentSchema.safeParse(claim.value)
    const done = { state: 'done' } as const
    if (claim.kind !== teamProjectFeishuJob || !tokenSchema.safeParse(claim.key).success || !content.success) return done
    const retry = { state: 'retry', delayMs: Math.min(60_000, 1000 * claim.attempts) } as const
    try {
      const before = await this.transaction(async tx => {
        const intake = (await tx.get<FeishuIntake>('source-state', feishuIntakeKey(claim.key)))?.value
        if (!intake || intake.contentHash !== hash(content.data)) return
        const authority = await this.authority(tx, intake.profileSince)
        if (authority.generation === intake.generation && intake.at >= authority.sourceSince) return { intake, authority }
      })
      if (!before) return done
      const { intake } = before
      const roster = await this.findMember(before.authority, intake.actor, signal).then(member => ({ member }), () => undefined)
      if (!roster) return retry
      await context.assertCurrent()
      return await this.transaction(async tx => {
        const authority = await this.authority(tx, intake.profileSince)
        if (authority.generation !== intake.generation) return done
        if (authority.fence !== before.authority.fence || authority.checkedAt - before.authority.checkedAt > rosterLifetime) return retry
        signal.throwIfAborted()
        if (!await tx.jobs.complete(claim)) return retry
        const { member } = roster
        if (!member) return done
        await this.receipt(tx, `feishu/${claim.key}`, intake, async () => this.append(tx, authority,
          await this.project(tx, authority, intake.projectId), { by: member, owner: intake.actor, content: content.data, origin: intake.origin }))
        signal.throwIfAborted()
        return done
      })
    } catch (error) {
      if (error instanceof AccessDenied) return done
      if (error instanceof StateConflict || error instanceof z.ZodError || signal.aborted) return retry
      throw error
    }
  }
}

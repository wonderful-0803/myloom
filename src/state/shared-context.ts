import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from 'node:crypto'
import { z } from 'zod'
import type { Ticket, Trigger } from '../core/index.ts'
import { feishuExactMessageLink, readFeishuTopic, type FeishuExactMessage } from '../sources/feishu-read.ts'
import { readFeishuMembers } from '../sources/feishu-members.ts'
import { feishuRef, feishuTime, feishuTriggerId, withMentionNames } from '../sources/feishu-trigger.ts'
import { AccessDenied, type ProductAccess } from './access.ts'
import type { FeishuLogin, FeishuTopicReader } from './auth.ts'
import type { FeishuWire } from './feishu.ts'
import { hash } from './hash.ts'
import type { StateRecord, StateScope, StateStore, StateTransaction } from './ports.ts'

export const SharedContextPilotSchema = z.object({
  spaceId: z.string().min(1).max(200),
  appId: z.string().regex(/^cli_[A-Za-z0-9]+$/),
  chatId: z.string().regex(/^oc_[A-Za-z0-9]+$/),
  generation: z.number().int().positive(),
  enabled: z.boolean().default(false),
  clients: z.array(z.object({ actor: z.string().regex(/^ou_[A-Za-z0-9]+$/),
    publicKey: z.string().startsWith('-----BEGIN PUBLIC KEY-----').max(256) }).strict()).min(1).max(2),
}).strict()
export type SharedContextPilot = z.infer<typeof SharedContextPilotSchema>

const codeSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const requestSchema = z.object({ code: codeSchema, proof: z.string().regex(/^[A-Za-z0-9_-]{86}$/) }).strict()
export const topicAuthorizationPrefix = 'shared-context.'
const nativeMessageId = z.string().regex(/^om_[A-Za-z0-9_-]{1,150}$/)
const nativeThreadId = z.string().regex(/^omt?_[A-Za-z0-9_-]{1,150}$/)
const grantTtl = 5 * 60_000
const maxFragments = 20
const maxTextBytes = 16 * 1024
const profileKey = 'shared-context/profile'
const nonce = () => randomBytes(32).toString('base64url')
const actorKey = (actor: string) => 'shared-context/grant/' + hash(actor)
const grantRelation = (code: string) => 'shared-context/code/' + hash(code)
const approvalRelation = (state: string) => 'shared-context/oauth/' + hash(state)
const denied = () => new AccessDenied('飞书话题授权不可用，请重新核对群权限和授权码。')
const plainText = z.object({ text: z.string() })

type Profile = { generation: number; fingerprint: string; instance: string }
type Binding = { actor: string; ticketId: string; authority: string; generation: number; until: number }
type Receipt = { state: 'revoked'; at: number } | { state: 'redeemed'; at: number; references: { id: string; digest: string }[] }
type Grant = Binding & ({ state: 'authorizing'; browser: string; verifier: string; relation: string }
  | { state: 'exchanging' }
  | { state: 'issued'; relation: string }
  | Receipt)
type Topic = { anchor: Trigger; root: Trigger; chatId: string; since: number; tenantKey: string; authority: string }
type Fragment = { id: string; at: string; text: string; url: string }
type CurrentAccess = Awaited<ReturnType<ProductAccess['user']>>
type BrowserIdentity = { actor: string; tenantKey: string; csrf: string }
type SharedTopic = { fragments: Fragment[]; truncated: boolean }

const textOf = (message: FeishuExactMessage) => withMentionNames(plainText.parse(JSON.parse(message.body?.content ?? '')).text, message.mentions ?? [])
const edited = (message: FeishuExactMessage) => message.updated || !!message.update_time && message.update_time !== message.create_time
const versionTime = (message: FeishuExactMessage) => message.update_time ?? message.create_time

function link(value: string | undefined) {
  if (!value || value.length > 1024) return undefined
  const url = URL.parse(value)
  return url && url.protocol === 'https:' && !url.username && !url.password && !url.port
    && ['applink.feishu.cn', 'applink.larksuite.com'].includes(url.hostname) ? url.href : undefined
}

/** Releases one Feishu topic only after current task access, employee consent and a managed-client signature agree. */
export class SharedContext {
  private readonly clients = new Map<string, KeyObject>()
  private readonly profile: Profile
  private readonly permissions = new Map<string, { read: FeishuTopicReader; timer: NodeJS.Timeout }>()
  private closed = false

  constructor(private options: { store: StateStore; scope: StateScope; access: ProductAccess; wire: FeishuWire; origin: string;
    pilot: SharedContextPilot; consent: Pick<FeishuLogin, 'topicAuthorization' | 'authorizeTopic'> }) {
    const { pilot, scope, origin } = options
    const endpoint = new URL(origin)
    if (scope.spaceId !== pilot.spaceId || options.access.direct || endpoint.protocol !== 'https:' || endpoint.origin !== origin)
      throw new Error('Shared context requires the selected HTTPS group workspace')
    const keys = new Set<string>()
    for (const { actor, publicKey } of pilot.clients) {
      const key = createPublicKey(publicKey)
      const fingerprint = key.export({ type: 'spki', format: 'der' }).toString('base64url')
      if (key.asymmetricKeyType !== 'ed25519' || this.clients.has(actor) || keys.has(fingerprint))
        throw new Error('Shared context requires a separate Ed25519 client key for each employee')
      keys.add(fingerprint)
      this.clients.set(actor, key)
    }
    this.profile = { generation: pilot.generation, fingerprint: hash([pilot, scope, origin, options.access.installationId]), instance: nonce() }
  }

  async activate() {
    if (this.closed) throw denied()
    const { store, scope, access, pilot } = this.options
    await store.transaction(scope, async tx => {
      const config = await access.configuration(tx)
      if (config.installation.appId !== pilot.appId || config.group?.chatId !== pilot.chatId) throw denied()
      const current = await tx.get<Profile>('grant', profileKey)
      if (current && (current.value.generation > this.profile.generation
        || current.value.generation === this.profile.generation && current.value.fingerprint !== this.profile.fingerprint))
        throw new Error('Shared context configuration must use a new generation')
      await tx.put('grant', profileKey, this.profile, current?.revision ?? 0)
    })
  }

  close() {
    this.closed = true
    for (const relation of this.permissions.keys()) this.forget(relation)
  }

  private async requireActive(tx: StateTransaction, actor: string, config: CurrentAccess) {
    const { pilot } = this.options
    if (this.closed || !pilot.enabled || config.installation.appId !== pilot.appId || config.group?.chatId !== pilot.chatId
      || !config.settings.sources.feishu?.enabled || !this.clients.has(actor)) throw denied()
    const active = await tx.get<Profile>('grant', profileKey)
    if (active?.value.instance !== this.profile.instance || active.value.fingerprint !== this.profile.fingerprint) throw denied()
  }

  async available(tx: StateTransaction, actor: string, ticket: Ticket, config: CurrentAccess): Promise<boolean> {
    try { await this.taskTopic(tx, actor, ticket, config); return true }
    catch (error) { if (error instanceof AccessDenied) return false; throw error }
  }

  async begin(identity: BrowserIdentity, ticketId: string) {
    const { actor, tenantKey, csrf } = identity, state = nonce(), verifier = nonce()
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const replaced = await this.options.store.transaction(this.options.scope, async tx => {
      const topic = await this.topic(tx, actor, ticketId), id = actorKey(actor)
      if (topic.tenantKey !== tenantKey) throw denied()
      const existing = await tx.get<Grant>('grant', id), until = await tx.now() + grantTtl
      await tx.put<Grant>('grant', id, { actor, ticketId, authority: topic.authority, generation: this.profile.generation, until, state: 'authorizing',
        browser: hash(csrf), verifier, relation: approvalRelation(state) }, existing?.revision ?? 0)
      return existing?.value.state === 'issued' ? existing.value.relation : undefined
    })
    this.forget(replaced)
    return { location: this.options.consent.topicAuthorization(topicAuthorizationPrefix + state, challenge) }
  }

  async finish(identity: BrowserIdentity, state: string, authorizationCode: string) {
    if (!codeSchema.safeParse(state).success || !authorizationCode) throw denied()
    const { actor, tenantKey, csrf } = identity, id = actorKey(actor), relation = approvalRelation(state)
    const authorization = await this.options.store.transaction(this.options.scope, async tx => {
      const record = await tx.get<Grant>('grant', id), pending = record?.value
      if (!record || !pending || pending.state !== 'authorizing' || pending.relation !== relation
        || pending.until <= await tx.now() || pending.browser !== hash(csrf)) throw denied()
      const topic = await this.topic(tx, actor, pending.ticketId)
      if (topic.authority !== pending.authority || topic.tenantKey !== tenantKey) throw denied()
      const { ticketId, authority, generation, until, verifier } = pending
      const revision = await tx.put<Grant>('grant', id, { actor, ticketId, authority, generation, until, state: 'exchanging' }, record.revision)
      return { verifier, revision }
    })
    const permission = await this.options.consent.authorizeTopic(authorizationCode, authorization.verifier, { actor, tenantKey })
    const code = nonce(), issued = grantRelation(code)
    const until = await this.options.store.transaction(this.options.scope, async tx => {
      const current = await tx.get<Grant>('grant', id), pending = current?.value, now = await tx.now()
      if (!pending || pending.state !== 'exchanging' || current?.revision !== authorization.revision || pending.until <= now) throw denied()
      const latest = await this.topic(tx, actor, pending.ticketId)
      if (latest.authority !== pending.authority || latest.tenantKey !== tenantKey) throw denied()
      const until = now + grantTtl
      await tx.put<Grant>('grant', id, { ...pending, state: 'issued', until, relation: issued }, current.revision, { relation: issued, active: true })
      return until
    })
    if (this.closed) throw denied()
    this.permissions.set(issued, { read: permission, timer: setTimeout(() => this.forget(issued), grantTtl).unref() })
    return { code, expiresAt: new Date(until).toISOString() }
  }

  async revoke(actor: string, ticketId: string) {
    const revoked = await this.options.store.transaction(this.options.scope, async tx => {
      const config = await this.options.access.user(tx, actor)
      await this.requireActive(tx, actor, config)
      const grant = await tx.get<Grant>('grant', actorKey(actor))
      if (!grant || grant.value.ticketId !== ticketId || ['redeemed', 'revoked'].includes(grant.value.state)) return
      await this.settle(tx, grant, { state: 'revoked', at: await tx.now() })
      return grant.value.state === 'issued' ? grant.value.relation : undefined
    })
    this.forget(revoked)
    return { revoked: true as const }
  }

  async read(input: unknown) {
    const { code, proof } = requestSchema.parse(input), relation = grantRelation(code)
    const { store, scope, origin } = this.options
    const { record, topic } = await store.transaction(scope, async tx => {
      const rows = await tx.scan<Grant>('grant', { relation, active: true, limit: 2 })
      if (rows.length !== 1) throw denied()
      const record = rows[0]!, { actor, ticketId, state, until, authority } = record.value
      const key = this.clients.get(actor)
      if (!key || record.id !== actorKey(actor) || state !== 'issued' || until <= await tx.now()
        || !verify(null, Buffer.from(JSON.stringify(['loom-shared-context-read-v1', origin, code])), key, Buffer.from(proof, 'base64url'))) throw denied()
      const topic = await this.topic(tx, actor, ticketId)
      if (topic.authority !== authority) throw denied()
      return { record, topic }
    })
    const permission = this.permissions.get(relation)
    if (!permission) throw denied()
    const result = await this.readTopic(record.value.actor, topic, permission.read).catch(() => { throw denied() })
    await store.transaction(scope, async tx => {
      const current = await tx.get<Grant>('grant', record.id)
      if (current?.revision !== record.revision || current.value.state !== 'issued' || current.value.until <= await tx.now()) throw denied()
      const latest = await this.topic(tx, current.value.actor, current.value.ticketId)
      if (latest.authority !== current.value.authority) throw denied()
      await this.settle(tx, current, { state: 'redeemed', at: await tx.now(),
        references: result.fragments.map(fragment => ({ id: fragment.id, digest: hash(fragment) })) })
    })
    this.forget(relation)
    return result
  }

  private forget(relation?: string) {
    if (!relation) return
    const permission = this.permissions.get(relation)
    if (permission) clearTimeout(permission.timer)
    this.permissions.delete(relation)
  }

  private async settle(tx: StateTransaction, record: StateRecord<Grant>, result: Receipt) {
    const { actor, ticketId, authority, generation, until } = record.value
    await tx.put<Grant>('grant', record.id, { actor, ticketId, authority, generation, until, ...result }, record.revision, { active: false })
  }

  private async topic(tx: StateTransaction, actor: string, ticketId: string): Promise<Topic> {
    const { access } = this.options
    const config = await access.user(tx, actor), ticket = await access.ticket(tx, actor, ticketId)
    return this.taskTopic(tx, actor, ticket, config)
  }

  private async taskTopic(tx: StateTransaction, actor: string, ticket: Ticket, config: CurrentAccess): Promise<Topic> {
    await this.requireActive(tx, actor, config)
    const group = config.group!
    const anchor = (await tx.get<Trigger>('trigger', ticket.origin.triggerId))?.value
    if (!anchor || !this.validAnchor(anchor, group.chatId)) throw denied()
    const rootRef = nativeMessageId.safeParse(anchor.meta.rootId ?? anchor.meta.messageId)
    if (!rootRef.success) throw denied()
    const rootId = rootRef.data
    const root = (await tx.get<Trigger>('trigger', feishuTriggerId(rootId)))?.value
    if (!root || !this.validAnchor(root, group.chatId) || root.meta.messageId !== rootId || root.meta.rootId && root.meta.rootId !== rootId) throw denied()
    await this.options.access.source(tx, actor, root)
    return { anchor, root, chatId: group.chatId, since: Date.parse(group.since), tenantKey: config.installation.tenantKey,
      authority: hash([this.profile, config.installation, config.row.revision, ticket.id, anchor, root]) }
  }

  private validAnchor(trigger: Trigger, chatId: string) {
    return trigger.source === 'feishu' && trigger.human && trigger.meta.direct === false && trigger.meta.chatId === chatId
      && !trigger.meta.history && !trigger.meta.historyImport && !trigger.meta.messageType
      && nativeMessageId.safeParse(trigger.meta.messageId).success && Buffer.byteLength(trigger.text) <= maxTextBytes
  }

  private async readTopic(actor: string, topic: Topic, userRead: FeishuTopicReader): Promise<SharedTopic> {
    const signal = AbortSignal.timeout(8000)
    const lark = <T>(args: string[]) => this.options.wire.lark<T>(args, signal)
    const anchor = feishuRef(topic.anchor)!, root = feishuRef(topic.root)!, mandatory = new Map([[root.messageId, topic.root], [anchor.messageId, topic.anchor]])
    const expectedThread = topic.anchor.meta.threadId === undefined ? undefined : nativeThreadId.parse(topic.anchor.meta.threadId)
    const result = await readFeishuTopic({ lark }, anchor, maxFragments), threadId = result.threadId
    if (expectedThread && threadId !== expectedThread) throw denied()
    const belongs = (message: FeishuExactMessage) => message.chat_id === topic.chatId
      && (!message.thread_id || message.thread_id === threadId) && (!message.root_id || message.root_id === root.messageId)
      && (message.message_id === root.messageId
        ? !message.parent_id || message.parent_id === root.messageId
        : message.root_id === root.messageId || message.parent_id === root.messageId || !!threadId && message.thread_id === threadId)
    if (result.messages.some(message => !belongs(message))) throw denied()
    const candidates = result.messages.filter(message => message.msg_type === 'text' && message.sender.sender_type === 'user'
      && Number(message.create_time) >= topic.since)
    const listed = new Map(candidates.map(message => [message.message_id, message]))
    if (listed.size !== candidates.length) throw denied()
    const all = [...new Set([...mandatory.keys(), ...listed.keys()])], selected = all.slice(0, maxFragments)
    const verified = await userRead(selected, signal)
    const byId = new Map(verified.map(message => [message.message_id, message]))
    if (byId.size !== selected.length) throw denied()
    const fragments: Fragment[] = []
    let bytes = 0, truncated = all.length > selected.length || result.hasMore
    for (const id of selected) {
      const message = byId.get(id), retained = mandatory.get(id), listedMessage = listed.get(id)
      // For the retained source, the exact text and sender checks below establish whether the original changed.
      if (!message || !belongs(message) || message.deleted || (!retained && edited(message)) || message.msg_type !== 'text'
        || message.sender.sender_type !== 'user') throw denied()
      const at = feishuTime(message.create_time), text = textOf(message)
      const href = link(message.message_app_link ?? listedMessage?.message_app_link ?? retained?.url) ?? feishuExactMessageLink(message, threadId)
      if (Number(message.create_time) < topic.since || !href || retained && (retained.text !== text || retained.at !== at
        || (retained.meta.groupSignalSender ?? retained.actor.id) !== message.sender.id)
        || listedMessage && (listedMessage.deleted || (!retained && edited(listedMessage))
          || versionTime(listedMessage) !== versionTime(message) || listedMessage.sender.id !== message.sender.id
          || listedMessage.create_time !== message.create_time || textOf(listedMessage) !== text)) throw denied()
      const size = Buffer.byteLength(text)
      if (bytes + size > maxTextBytes) { if (retained) throw denied(); truncated = true; continue }
      bytes += size
      fragments.push({ id, at, text, url: href })
    }
    const members = await readFeishuMembers(topic.chatId, lark)
    signal.throwIfAborted()
    if (!members.complete || !members.users.some(member => member.member_id === actor)) throw denied()
    return { fragments: fragments.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)), truncated }
  }
}

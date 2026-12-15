import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { readFeishuMembers } from '../sources/feishu-members.ts'
import type { GroupWorkspace } from '../group-mode.ts'
import { AccessDenied, type ProductAccess } from './access.ts'
import type { FeishuWire } from './feishu.ts'
import { FeishuBotOutsideChat } from './feishu-cli.ts'
import { hash } from './hash.ts'
import type { StateScope, StateStore, StateTransaction } from './ports.ts'

export const groupAgentRosterLifetime = 30_000

/** The current Feishu membership could not be verified and the caller may retry. */
export class GroupAgentRosterUnavailable extends Error {}

export async function findGroupAgentMember(wire: FeishuWire, chatId: string, actor: string, parent?: AbortSignal) {
  const timeout = AbortSignal.timeout(10_000)
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout
  let members: Awaited<ReturnType<typeof readFeishuMembers>>
  try {
    members = await readFeishuMembers(chatId, async args => {
      const readPage = () => wire.lark(args, signal)
      return readPage().catch(async error => {
        if (error instanceof FeishuBotOutsideChat) throw error
        await delay(200, undefined, { signal })
        return readPage()
      })
    })
    signal.throwIfAborted()
  } catch (cause) {
    const message = cause instanceof FeishuBotOutsideChat
      ? '工作空间绑定的机器人不在此飞书群。请群管理员在「群设置 → 群机器人」添加该机器人，再点重试。'
      : '暂时无法核验飞书群成员，请稍后重试。'
    throw new GroupAgentRosterUnavailable(message, { cause })
  }
  if (!members.complete) throw new GroupAgentRosterUnavailable('飞书群成员列表不完整，请稍后重新核验。')
  const member = members.users.find(user => user.member_id === actor)
  if (member) return { actor, displayName: member.name?.trim() || actor }
}

type Identity = { actor: string; tenantKey: string; displayName: string }
export type WorkerAuthority = { group: GroupWorkspace; tenantKey: string; generation: string }
export interface WorkerGroupAccess {
  authority(tx: StateTransaction): Promise<WorkerAuthority>
  asMember<T>(input: unknown, work: (tx: StateTransaction, authority: WorkerAuthority, member: Identity) => Promise<T>): Promise<T>
}
const identity = z.object({ actor: z.string().regex(/^ou_[a-zA-Z0-9_]+$/), tenantKey: z.string().min(1).max(200), until: z.int().nullish() })
const denied = () => new AccessDenied('个人 Agent 的群授权已失效。')

/** Worker access depends on the live group configuration and membership in that installation. */
export class GroupAgentAccess implements WorkerGroupAccess {
  constructor(private readonly options: { store: StateStore; scope: StateScope; access: ProductAccess; wire: FeishuWire }) {}

  async authority(tx: StateTransaction) {
    const { group, installation, settings, registry, row } = await this.options.access.configuration(tx)
    if (!group || group.spaceId !== this.options.scope.spaceId || this.options.access.direct || !settings.sources.feishu?.enabled
      || !registry.scope({ source: 'feishu', meta: { chatId: group.chatId, direct: false, loomSpace: group.spaceId } }).listened) throw denied()
    const generation = hash([installation.id, installation.appId, installation.botId, installation.tenantKey, installation.since,
      group.spaceId, group.chatId, group.since, group.operator])
    return { group, tenantKey: installation.tenantKey, generation, fence: hash([generation, row.revision]), checkedAt: await tx.now() }
  }

  async asMember<T>(input: unknown, work: (tx: StateTransaction, authority: WorkerAuthority, member: Identity) => Promise<T>) {
    const principal = identity.parse(input)
    const { store, scope, wire } = this.options
    const before = await store.transaction(scope, tx => this.authority(tx))
    if (principal.tenantKey !== before.tenantKey || principal.until != null && principal.until <= before.checkedAt) throw denied()
    const member = await findGroupAgentMember(wire, before.group.chatId, principal.actor)
    if (!member) throw denied()
    return store.transaction(scope, async tx => {
      const current = await this.authority(tx)
      if (current.fence !== before.fence || principal.until != null && principal.until <= current.checkedAt) throw denied()
      if (current.checkedAt - before.checkedAt > groupAgentRosterLifetime) throw new GroupAgentRosterUnavailable('飞书群成员核验已超过有效时间。')
      return work(tx, current, { ...member, tenantKey: principal.tenantKey })
    })
  }
}

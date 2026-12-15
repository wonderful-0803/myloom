import { z } from 'zod'

const roster = z.object({
  users: z.array(z.object({ member_id: z.string().regex(/^ou_[A-Za-z0-9]+$/), name: z.string().max(100).optional() })).max(10_000),
  has_more: z.boolean(), truncations: z.array(z.unknown()).optional(),
})

export async function readFeishuMembers(chatId: string, read: (args: string[]) => Promise<unknown>) {
  const result = roster.parse(await read(['im', '+chat-members-list', '--chat-id', chatId, '--member-types', 'user', '--page-all', '--page-limit', '0']))
  return { users: result.users, complete: !result.has_more && !result.truncations?.length }
}

type Members = { member_id: string; name?: string }[]
/** Per-runtime display cache. A cold or failed Feishu lookup never blocks the inbox or grants membership. */
export class FeishuMemberNames {
  private entry?: { scope: string; names: Map<string, string>; refreshAt: number }
  private revision = 0

  snapshotVersion() {
    return [this.revision, !!this.entry && Date.now() >= this.entry.refreshAt]
  }

  lookup(scope: string, actor: string, load: () => Promise<Members>): string | undefined {
    if (!/^ou_[A-Za-z0-9]+$/.test(actor)) return
    if (this.entry?.scope !== scope) {
      if (this.entry?.names.size) this.revision++
      this.entry = { scope, names: new Map(), refreshAt: 0 }
    }
    const entry = this.entry
    if (Date.now() >= entry.refreshAt) {
      entry.refreshAt = Infinity
      void Promise.resolve().then(load).then(users => {
        const names = new Map<string, string>()
        for (const user of users) {
          const name = user.name?.trim()
          if (name && name !== user.member_id) names.set(user.member_id, name)
        }
        if (entry === this.entry && (names.size !== entry.names.size || [...names].some(([id, name]) => entry.names.get(id) !== name))) this.revision++
        entry.names = names
        entry.refreshAt = Date.now() + 300_000
      }).catch(() => {
        if (entry === this.entry && entry.names.size) this.revision++
        entry.names.clear(); entry.refreshAt = Date.now() + 30_000
      })
    }
    return entry.names.get(actor)
  }
}

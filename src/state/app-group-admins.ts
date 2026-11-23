import { z } from 'zod'
import type { FeishuWire } from './feishu.ts'
import { AccessDenied } from './access.ts'
import { StateConflict } from './ports.ts'

export type AdmissionRole = 'administrator' | 'member' | 'unavailable'
const roster = z.object({ collaborators: z.array(z.object({ type: z.string(), user_id: z.string() })) })

/** Verified portal open IDs only. Cache the display decision for all callers together.
 * Admission writes re-read the roster, including after a revocation within the cache window. */
export class AppGroupAdmins {
  private cache?: { until: number; ids: Set<string> | null }
  private pending?: Promise<Set<string> | null>
  constructor(private wire: FeishuWire, readonly appId: string, readonly operator: string) {}
  async role(actor: string, fresh = false): Promise<AdmissionRole> {
    if (actor === this.operator) return 'administrator'
    if (!this.pending && (fresh || !this.cache || Date.now() >= this.cache.until)) {
      this.pending = this.load().then(ids => {
        this.cache = { ids, until: Date.now() + 60_000 }
        return ids
      }).finally(() => { this.pending = undefined })
    }
    const ids = this.pending ? await this.pending : this.cache!.ids
    if (!ids) return 'unavailable'
    return ids.has(actor) ? 'administrator' : 'member'
  }
  private async load() {
    try {
      const response = await this.wire.lark(['api', 'GET', `/open-apis/application/v6/applications/${this.appId}/collaborators`, '--params', '{"user_id_type":"open_id"}'], AbortSignal.timeout(8000))
      return new Set(roster.parse(response).collaborators.filter(row => row.type === 'administrator').map(row => row.user_id))
    } catch { return null }
  }
  async require(actor: string, fresh = false) {
    const role = await this.role(actor, fresh)
    if (role === 'unavailable') throw new StateConflict('暂时无法核验 Friday 的应用管理员，请检查飞书权限和连接后重试。')
    if (role !== 'administrator') throw new AccessDenied()
  }
}

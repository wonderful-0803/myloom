import { AccessDenied } from './access.ts'
import type { CodexWorkers } from './codex-workers.ts'
import { hash } from './hash.ts'
import { GroupAgentRosterUnavailable } from './group-agent-access.ts'
import type { StateScope, StateStore } from './ports.ts'

type Kind = 'setup' | 'device'
type Route = StateScope & { until?: number }
const unavailable = () => new AccessDenied('个人 Agent 的飞书或设备授权已失效。')
const scopeKey = (scope: StateScope) => scope.tenantId + '/' + scope.spaceId
const routeKey = (kind: Kind, secret: string) => 'codex-worker/route/' + kind + '/' + hash(secret)

/** An opaque credential selects a group only. That group's worker still authorizes every operation. */
export class CodexWorkerDirectory {
  private readonly workers = new Map<string, CodexWorkers>()
  private legacy?: CodexWorkers

  constructor(private readonly store: StateStore, private readonly anchor: StateScope) {}

  register(scope: StateScope, worker: CodexWorkers, legacy = false) {
    const key = scopeKey(scope)
    this.workers.set(key, worker)
    if (legacy) this.legacy = worker
    return () => {
      if (this.workers.get(key) === worker) this.workers.delete(key)
      if (this.legacy === worker) this.legacy = undefined
    }
  }

  async remember(scope: StateScope, kind: Kind, secret: string, until?: number) {
    const caller = this.workers.get(scopeKey(scope))
    if (kind === 'device' && this.legacy && caller !== this.legacy && await this.legacy.knows(kind, secret)) throw unavailable()
    await this.store.transaction(this.anchor, async tx => {
      const key = routeKey(kind, secret), previous = await tx.get<Route>('grant', key)
      if (previous && scopeKey(previous.value) !== scopeKey(scope)) throw unavailable()
      if (!previous) await tx.put<Route>('grant', key, { ...scope, until }, 0)
    })
  }

  async resolve(kind: Kind, secret: string) {
    const route = await this.store.transaction(this.anchor, async tx => {
      const row = await tx.get<Route>('grant', routeKey(kind, secret))
      if (row?.value.until !== undefined && row.value.until <= await tx.now()) throw unavailable()
      return row?.value
    })
    if (route) {
      const worker = this.workers.get(scopeKey(route))
      if (!worker) throw new GroupAgentRosterUnavailable('群工作空间正在恢复，请稍后重试。')
      return worker
    }
    // Before multi-group support, every credential belonged to the single pilot.
    if (this.legacy && await this.legacy.knows(kind, secret)) return this.legacy
    throw unavailable()
  }
}

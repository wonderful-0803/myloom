import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { LoomSummary, LoomSummaryBase, LoomSummaryBaseExport, LoomSummaryBaseIssue } from '../app/loom-types.ts'
import { summaryPeriodText, summaryProjectPriority, summaryProjectRows, summaryProjectStatus } from '../app/summary-project-rows.ts'
import { KV } from '../kv.ts'
import { AccessDenied } from './access.ts'
import { feishuBaseGrant, FeishuBaseAuthorizationError, type FeishuBaseGrant, type FeishuLogin } from './auth.ts'
import { DurableConsumer, type JobContext, type JobResult } from './consumer.ts'
import { baseExportScopes, baseScopes, exportRowKey, feishuBaseResource, FeishuBaseDenied, type BaseCells, type BaseRecord, type BaseResource, type FeishuBasePort } from './feishu-base.ts'
import { hash } from './hash.ts'
import { StateConflict, type StateScope, type StateStore, type StateTransaction } from './ports.ts'

type Identity = { actor: string; tenantKey: string }
export type SummaryBaseOptions = {
  store: StateStore; scope: StateScope; cli: FeishuBasePort; login: Pick<FeishuLogin, 'baseAuthorization' | 'basePermissionsUrl' | 'exchangeBase' | 'refreshBase'>
  key: string; origin: string; template?: string; ready?(): boolean
  ownsBoard(tx: StateTransaction, identity: Identity, board: string): Promise<unknown>
  readReport(identity: Identity, board: string, reportId: string): Promise<{ report?: LoomSummary }>
}
type Binding = { epoch: string; automatic: boolean; sealed?: string; target?: BaseResource; copy?: true; copyAttempted?: true; detached?: true }
type Publication = Pick<LoomSummaryBase, 'state' | 'message' | 'issue' | 'syncedAt'> & { epoch: string }
type WriteJournal = { ids?: Record<string, string>; pending?: string[] }
type PublicationJob = { board: string; reportId: string; identity: Identity; epoch: string; manual: boolean }
type ExportJob = { board: string; reportId: string; identity: Identity; epoch: string }
type ExportRecord = Pick<LoomSummaryBaseExport, 'state' | 'url' | 'message' | 'issue'> & {
  epoch: string; name: string; sealed?: string; rows?: BaseCells[]; target?: BaseResource; creating?: true; pending?: string[]
}
type BaseIntent = { board: string; reportId: string } & (
  { purpose: 'copy' | 'bind' | 'authorize'; epoch?: string; target?: BaseResource; automatic: boolean; publish: boolean }
  | { purpose: 'export'; version: string }
)
type Authorization = BaseIntent & { owner: string; browser: string; verifier: string; until: number }
const reportId = z.string().regex(/^[a-f0-9]{64}$/)
const action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('copy'), reportId, automatic: z.boolean() }).strict(),
  z.object({ action: z.literal('bind'), reportId, automatic: z.boolean(), url: z.string().max(2048) }).strict(),
  z.object({ action: z.literal('publish'), reportId }).strict(),
  z.object({ action: z.literal('export'), reportId }).strict(),
  z.object({ action: z.literal('automatic'), reportId, enabled: z.boolean() }).strict(),
  z.object({ action: z.literal('disconnect') }).strict(),
])
const syncJob = 'summary-base.publish', exportJob = 'summary-base.export', expire = 'summary-base.expire'
const owner = (identity: Identity) => hash([identity.tenantKey, identity.actor])
const bindKey = (identity: Identity, board: string) => KV.summaryBase.binding(hash([owner(identity), board]))
const publicationKey = (binding: string, id: string) => KV.summaryBase.publication(hash([binding, id]))
const targetKey = (tenant: string, target: BaseResource) => KV.summaryBase.target(hash([tenant, target.token]))
const marker = 'Loom 当前发布期'
const reauthorize = '请重新授权飞书多维表格。'
const copyReview = '建表回执待核对。请在飞书云空间查找新表，再用它的链接绑定。'
const rowReview = '飞书写入回执待核对。可再次点击同步以核对现有记录。'
const exportRowReview = '部分记录的写入结果待确认。点击「核对导出」可继续检查这张表。'
const done = { state: 'done' } as const
const retry = (delayMs = 1000) => ({ state: 'retry', delayMs }) as const
/** The remote request may have committed. Inspect existing records before doing any more writes. */
class ReviewPublication extends Error {
  constructor(message: string, readonly issue?: LoomSummaryBaseIssue) { super(message) }
}

/** Can only be constructed once the state is consumed by the initiating account and browser. */
export class SummaryBaseCallbackError extends AccessDenied {
  readonly action: 'export' | 'sync'
  constructor(readonly selection: Pick<BaseIntent, 'board' | 'reportId' | 'purpose'>, readonly issue?: LoomSummaryBaseIssue,
    readonly scopes?: readonly string[], readonly detail?: string) {
    super('Feishu Base callback failed')
    this.action = selection.purpose === 'export' ? 'export' : 'sync'
  }
}

function cellText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(item => typeof item === 'string' ? item : typeof item?.text === 'string' ? item.text : '').join('')
  return ''
}

function reportRows(report: LoomSummary, key: string, origin: string, pointer?: string): BaseCells[] {
  const period = report.period ? summaryPeriodText(report.period) : report.label
  return summaryProjectRows(report).flatMap(group => [group.root, ...group.children].map((row, index) => {
    const entry = row.values, status = index ? row.status : group.status
    const url = new URL('/orchestrator/loom/', origin)
    url.search = new URLSearchParams({ baseBoard: report.delegationId, baseReport: report.id, baseEvidence: row.entry.id,
      ...(row.subproject && { baseChild: row.subproject }) }).toString()
    url.hash = 'board'
    const cells: BaseCells = {
      '项目 / 子项目': entry.name, '所属母项目': group.root.values.name, '层级': [index ? '子项目' : '母项目'],
      '状态': [summaryProjectStatus[status]], '负责人': entry.responsible || null,
      '当前卡点': (index ? entry.blocker : group.blocker) || null, '本期进展': entry.progress || null, '下一步': entry.next || null,
      '报告周期': period, '项目周期': row.projectPeriod ? summaryPeriodText(row.projectPeriod) : null,
      '来源工作空间': row.entry.group, '依据': entry.evidence.length || entry.evidenceNote ? url.href : null,
      [pointer ? 'Loom 同步键' : exportRowKey]: hash([key, report.id, row.key]),
    }
    if (pointer) {
      Object.assign(cells, { 'Loom 报告 ID': report.id, '发布设置': [{ id: pointer }],
        '有卡点': status === 'blocked', '有进展': index ? !!entry.progress : group.progressing, '卡点优先级': summaryProjectPriority.indexOf(status) })
      cells['Loom 行版本'] = hash(cells)
    }
    return cells
  }))
}

function exportSnapshot(report: LoomSummary, key: string, origin: string) {
  const rows = reportRows(report, key, origin)
  const period = report.period ? summaryPeriodText(report.period) : report.label
  const name = Array.from(`Loom · ${report.cadence === 'weekly' ? '项目周报' : '日报总结'} · ${period}`).slice(0, 120).join('')
  const version = hash([rows, name])
  return { id: KV.summaryBase.export(hash([key, report.id, version])), version, rows, name }
}

/** User-authorized publication. The worker never receives Feishu credentials or a Base write tool. */
export class SummaryBaseSync {
  readonly template?: BaseResource
  private readonly encryption: Buffer
  private readonly consumer: DurableConsumer

  constructor(private readonly options: SummaryBaseOptions) {
    if (!/^[a-f\d]{64}$/i.test(options.key) || new URL(options.origin).protocol !== 'https:') throw new Error('Base publication requires a private 32-byte key and HTTPS workbench origin')
    this.encryption = Buffer.from(options.key, 'hex')
    this.template = options.template ? feishuBaseResource(options.template) : undefined
    this.consumer = new DurableConsumer({ ...options, lanes: [{ kinds: [syncJob, exportJob, expire], concurrency: 1,
      pool: { name: syncJob, limit: 1 }, handle: context => this.run(context) }] })
  }

  start() { this.consumer.start() }
  stop() { return this.consumer.stop() }
  idle() { return this.consumer.idle() }

  configuration() {
    return { template: !!this.template, permissionsUrl: this.options.login.basePermissionsUrl(), exportScopes: baseExportScopes, syncScopes: baseScopes }
  }

  private seal(key: string, epoch: string, grant: FeishuBaseGrant) {
    const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.encryption, nonce)
    cipher.setAAD(Buffer.from(key + '/' + epoch))
    const bytes = Buffer.concat([cipher.update(JSON.stringify(grant)), cipher.final()])
    return Buffer.concat([nonce, cipher.getAuthTag(), bytes]).toString('base64url')
  }

  private open(key: string, binding: Pick<Binding, 'sealed' | 'epoch'>): FeishuBaseGrant | undefined {
    if (!binding.sealed) return
    const bytes = Buffer.from(binding.sealed, 'base64url'), decipher = createDecipheriv('aes-256-gcm', this.encryption, bytes.subarray(0, 12))
    decipher.setAAD(Buffer.from(key + '/' + binding.epoch)); decipher.setAuthTag(bytes.subarray(12, 28))
    return feishuBaseGrant.parse(JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8')))
  }

  async status(identity: Identity, board: string, id: string): Promise<LoomSummaryBase> {
    z.uuid().parse(board); reportId.parse(id)
    return this.options.store.transaction(this.options.scope, async tx => {
      await this.options.ownsBoard(tx, identity, board)
      const key = bindKey(identity, board), binding = (await tx.get<Binding>('kv', key))?.value
      if (!binding || binding.detached) return { state: 'unbound', automatic: false, checkCopy: binding?.copyAttempted }
      const publication = publicationKey(key, id), stored = (await tx.get<Publication>('kv', publication))?.value
      const status = stored?.epoch === binding.epoch ? stored : undefined
      const moving = status?.state === 'queued' || status?.state === 'running'
      const job = moving ? await tx.jobs.get<PublicationJob>(syncJob, publication) : undefined
      const active = moving && job?.value.epoch === binding.epoch && !job.held && (job.value.manual || binding.automatic)
      return { url: binding.target?.url, automatic: binding.automatic, checkCopy: !binding.target && binding.copyAttempted,
        state: !status || moving && !active ? binding.target ? 'ready' : 'unbound' : status.state,
        message: status?.message, issue: status?.issue, syncedAt: status?.syncedAt }
    })
  }

  async exportStatus(identity: Identity, board: string, id: string): Promise<LoomSummaryBaseExport> {
    z.uuid().parse(board); reportId.parse(id)
    const { report } = await this.options.readReport(identity, board, id)
    if (!report) throw new AccessDenied('该报告不可用。')
    const snapshot = exportSnapshot(report, bindKey(identity, board), this.options.origin)
    return this.options.store.transaction(this.options.scope, async tx => {
      await this.options.ownsBoard(tx, identity, board)
      const saved = (await tx.get<ExportRecord>('kv', snapshot.id))?.value
      if (!saved) return { state: 'ready' }
      const { state, url, message, issue } = saved
      if ((state === 'queued' || state === 'running') && !await this.exportPending(tx, snapshot.id))
        return saved.creating && !saved.target ? { state: 'review', message: this.exportCreateReview(saved.name), canRetry: false }
          : { state: 'failed', message: '导出已中断，请重试。' }
      return { state, url, message, issue, ...(state === 'review' && { canRetry: !!saved.target }) }
    })
  }

  private async exportPending(tx: StateTransaction, id: string) {
    const job = await tx.jobs.get<ExportJob>(exportJob, id)
    return !!job && !job.held
  }

  private exportCreateReview(name: string) {
    return `飞书尚未确认建表结果。请在「我的文档库」查找「${name}」。`
  }

  private async beginAuthorization(tx: StateTransaction, identity: Identity, browser: string, intent: BaseIntent, now: number) {
    const verifier = randomBytes(32).toString('base64url'), state = randomBytes(32).toString('base64url')
    const token = 'summary-base/oauth/' + hash(state)
    const authorization: Authorization = { ...intent, owner: owner(identity), browser: hash(browser), verifier, until: now + 8 * 60_000 }
    await tx.put('auth-session', token, authorization, 0)
    await tx.jobs.enqueue(expire, token, {}, 8 * 60_000)
    return this.options.login.baseAuthorization('summary-base.' + state, createHash('sha256').update(verifier).digest('base64url'), this.scopes(intent))
  }

  async request(identity: Identity, browser: string, board: string, body: unknown, requestId: string) {
    z.uuid().parse(board)
    const input = action.parse(body), key = bindKey(identity, board)
    const selected = 'reportId' in input ? (await this.options.readReport(identity, board, input.reportId)).report : undefined
    if ('reportId' in input && !selected) throw new AccessDenied('该报告不可用。')
    const fingerprint = hash(input), receipt = 'summary-base/command/' + hash([key, requestId, hash(browser)])
    const result = await this.options.store.transaction(this.options.scope, async tx => {
      await this.options.ownsBoard(tx, identity, board)
      const prior = await tx.get<{ fingerprint: string; location?: string }>('command', receipt)
      if (prior) {
        if (prior.value.fingerprint !== fingerprint) throw new StateConflict('多维表格请求已变更。')
        return { location: prior.value.location }
      }
      const record = await tx.get<Binding>('kv', key), binding = record?.value, now = await tx.now()
      let location: string | undefined
      if (input.action === 'disconnect') {
        await this.disconnect(tx, identity, board)
      } else if (input.action === 'export') {
        const snapshot = exportSnapshot(selected!, key, this.options.origin)
        if (!snapshot.rows.length) throw new StateConflict('本期报告没有项目可导出。')
        const saved = (await tx.get<ExportRecord>('kv', snapshot.id))?.value
        if (saved?.state !== 'done' && !await this.exportPending(tx, snapshot.id)) {
          if (saved?.creating && !saved.target) throw new StateConflict(this.exportCreateReview(saved.name))
          location = await this.beginAuthorization(tx, identity, browser, { board, reportId: input.reportId, purpose: 'export', version: snapshot.version }, now)
        }
      } else {
        const { reportId: id } = input
        const automatic = input.action === 'automatic' ? input.enabled : input.action === 'publish' ? binding?.automatic === true : input.automatic
        const purpose = input.action === 'copy' || input.action === 'bind' ? input.action : 'authorize'
        if (purpose === 'copy' && (!this.template || binding?.copyAttempted)) throw new StateConflict(binding?.copyAttempted ? copyReview : '请先配置飞书多维表格模板。')
        if (purpose !== 'authorize' && binding && !binding.detached && binding.target) throw new StateConflict('请先解除当前多维表格绑定。')
        if (purpose === 'authorize' && (!binding || binding.detached || (!binding.target && !binding.copy))) throw new StateConflict('请先绑定飞书多维表格。')
        if (input.action === 'automatic' && !automatic && binding && record) {
          let grant: FeishuBaseGrant | undefined
          try { grant = this.open(key, binding) } catch { /* Disabling is always possible. */ }
          const sealed = grant && this.seal(key, binding.epoch, { accessToken: grant.accessToken, expiresAt: grant.expiresAt })
          await tx.put('kv', key, { ...binding, automatic: false, sealed }, record.revision)
        } else {
          let grant: FeishuBaseGrant | undefined
          try { if (binding) grant = this.open(key, binding) } catch { /* A new grant replaces an unreadable credential. */ }
          const status = input.action === 'publish' ? await tx.get<Publication>('kv', publicationKey(key, id)) : undefined
          if (input.action === 'publish' && (status?.value.epoch !== binding?.epoch || status?.value.state !== 'authorize') && binding && grant &&
            (grant.expiresAt > now + 60_000 || automatic && (grant.refreshUntil ?? 0) > now)) {
            await this.enqueue(tx, key, { board, reportId: id, identity, epoch: binding.epoch, manual: true })
          } else {
            const intent: BaseIntent = { epoch: binding?.epoch, board, reportId: id, purpose, automatic, publish: input.action !== 'automatic',
              ...(input.action === 'bind' && { target: feishuBaseResource(input.url) }) }
            if (intent.target) await this.checkTarget(tx, identity, key, intent.target)
            location = await this.beginAuthorization(tx, identity, browser, intent, now)
          }
        }
      }
      await tx.put('command', receipt, { fingerprint, location }, 0)
      return { location }
    })
    this.consumer.kick()
    return result
  }

  private scopes(value: BaseIntent) {
    if (value.purpose === 'export') return baseExportScopes
    return [...baseScopes, ...(value.purpose === 'copy' ? ['base:app:copy'] : []), ...(value.automatic ? ['offline_access'] : [])]
  }

  async finish(identity: Identity, browser: string, state: string, code: string, validate: () => Promise<unknown>, providerError?: string) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new AccessDenied('Invalid Base authorization state')
    const token = 'summary-base/oauth/' + hash(state)
    const claim = await this.options.store.transaction(this.options.scope, async tx => {
      const entry = await tx.get<Authorization>('auth-session', token)
      if (!entry || entry.value.until <= await tx.now() || entry.value.owner !== owner(identity) || entry.value.browser !== hash(browser)) throw new AccessDenied('Base authorization expired or changed')
      await tx.remove('auth-session', token, await tx.put('auth-session', token, {}, entry.revision))
      await tx.jobs.cancel(expire, token)
      return entry.value
    })
    const scopes = this.scopes(claim)
    const selection = { board: claim.board, reportId: claim.reportId, purpose: claim.purpose }
    try {
      if (providerError === 'invalid_scope') throw new FeishuBaseAuthorizationError('scope')
      if (providerError === 'access_denied' || !providerError && !code) throw new FeishuBaseAuthorizationError('cancelled')
      if (providerError) throw new FeishuBaseAuthorizationError('unavailable')
      return await this.applyAuthorization(identity, claim, code, scopes, validate)
    } catch (error) {
      if (error instanceof FeishuBaseAuthorizationError || error instanceof FeishuBaseDenied) {
        const permissions = error.issue === 'scope' ? (error instanceof FeishuBaseAuthorizationError ? error.missing : undefined) ?? scopes : undefined
        throw new SummaryBaseCallbackError(selection, error.issue, permissions)
      }
      if (error instanceof StateConflict) throw new SummaryBaseCallbackError(selection, undefined, undefined, error.message)
      if (error instanceof AccessDenied) throw new SummaryBaseCallbackError(selection, undefined, undefined, '当前报告或来源授权已失效。')
      throw new SummaryBaseCallbackError(selection, 'unavailable')
    }
  }

  private async applyAuthorization(identity: Identity, claim: Authorization, code: string, scopes: readonly string[], validate: () => Promise<unknown>) {
    const key = bindKey(identity, claim.board), { cli, login } = this.options
    const grant = await login.exchangeBase(code, claim.verifier, identity, scopes)
    const { report } = await this.options.readReport(identity, claim.board, claim.reportId)
    if (!report) throw new AccessDenied('报告已不可用。')
    if (claim.purpose === 'export') {
      const snapshot = exportSnapshot(report, key, this.options.origin)
      if (claim.version !== snapshot.version) throw new StateConflict('这期报告已更新，请重新导出。')
      await validate()
      await this.queueExport(identity, claim, snapshot, grant)
      this.consumer.kick()
      return { board: claim.board, reportId: claim.reportId }
    }
    const template = claim.purpose === 'copy' ? this.template : claim.target
    if (template) await cli.inspect(grant.accessToken, template, AbortSignal.timeout(45_000))
    if (claim.purpose === 'bind' && !claim.target || claim.purpose === 'copy' && !template) throw new StateConflict('同步目标已变更，请重新绑定。')
    await validate()
    await this.options.store.transaction(this.options.scope, async tx => {
      await this.options.ownsBoard(tx, identity, claim.board)
      const entry = await tx.get<Binding>('kv', key), previous = entry?.value
      if (previous?.epoch !== claim.epoch) throw new StateConflict('绑定设置已变更，请重新授权。')
      if (claim.purpose === 'copy' && previous?.copyAttempted) throw new StateConflict(copyReview)
      const epoch = claim.purpose === 'authorize' && previous ? previous.epoch : randomUUID()
      const binding: Binding = { epoch, automatic: claim.automatic, sealed: this.seal(key, epoch, grant),
        ...(claim.purpose === 'authorize' && { target: previous?.target, copy: previous?.copy, copyAttempted: previous?.copyAttempted }),
        ...(claim.purpose === 'copy' && { copy: true }),
        ...(claim.target && { target: claim.target }) }
      if (binding.target) await this.reserve(tx, identity, key, binding.target)
      await tx.put('kv', key, binding, entry?.revision ?? 0)
      if (claim.publish) await this.enqueue(tx, key, { board: claim.board, reportId: claim.reportId, identity, epoch, manual: true })
    })
    this.consumer.kick()
    return { board: claim.board, reportId: claim.reportId }
  }

  private async queueExport(identity: Identity, { board, reportId }: BaseIntent, snapshot: ReturnType<typeof exportSnapshot>, grant: FeishuBaseGrant) {
    const { store, scope } = this.options, { id, name, rows } = snapshot
    await store.transaction(scope, async tx => {
      await this.options.ownsBoard(tx, identity, board)
      const entry = await tx.get<ExportRecord>('kv', id)
      if (entry?.value.state === 'done' || await this.exportPending(tx, id)) return
      if (entry?.value.creating && !entry.value.target) throw new StateConflict(this.exportCreateReview(entry.value.name))
      const epoch = randomUUID()
      const sealed = this.seal(id, epoch, { accessToken: grant.accessToken, expiresAt: grant.expiresAt })
      await tx.put('kv', id, { ...entry?.value, epoch, name, rows, sealed, state: 'queued', message: undefined, issue: undefined }, entry?.revision ?? 0)
      await tx.jobs.enqueue<ExportJob>(exportJob, id, { board, reportId, identity, epoch })
    })
  }

  private async checkTarget(tx: StateTransaction, identity: Identity, key: string, target: BaseResource) {
    const record = await tx.get<string>('kv', targetKey(identity.tenantKey, target))
    if (record && record.value !== key) throw new StateConflict('这张多维表格已用于另一个看板。请为本看板选择独立的表格。')
    if (this.template?.token === target.token) throw new StateConflict('请使用模板的副本作为同步目标。')
    return record
  }

  private async reserve(tx: StateTransaction, identity: Identity, key: string, target: BaseResource) {
    if (!await this.checkTarget(tx, identity, key, target)) await tx.put('kv', targetKey(identity.tenantKey, target), key, 0)
  }

  async disconnect(tx: StateTransaction, identity: Identity, board: string) {
    const key = bindKey(identity, board), entry = await tx.get<Binding>('kv', key)
    if (entry) await tx.put('kv', key, { epoch: randomUUID(), detached: true, automatic: false,
      copyAttempted: !entry.value.target && entry.value.copyAttempted }, entry.revision)
  }

  async enqueueAutomatic(tx: StateTransaction, identity: Identity, board: string, id: string) {
    const key = bindKey(identity, board), binding = (await tx.get<Binding>('kv', key))?.value
    if (binding?.automatic && !binding.detached) await this.enqueue(tx, key, { board, reportId: id, identity, epoch: binding.epoch, manual: false })
  }

  private async enqueue(tx: StateTransaction, key: string, job: PublicationJob) {
    const id = publicationKey(key, job.reportId), queued = await tx.jobs.get<PublicationJob>(syncJob, id)
    if (queued && queued.value.epoch === job.epoch && !queued.held && (!job.manual || queued.value.manual)) return
    const entry = await tx.get<Publication>('kv', id)
    await tx.put('kv', id, { epoch: job.epoch, state: 'queued', syncedAt: entry?.value.epoch === job.epoch ? entry.value.syncedAt : undefined }, entry?.revision ?? 0)
    await tx.jobs.enqueue(syncJob, id, job)
  }

  private run(context: JobContext): Promise<JobResult> {
    if (context.claim.kind === expire) return this.options.store.transaction(this.options.scope, async tx => {
      const row = await tx.get<Authorization>('auth-session', context.claim.key)
      if (row) await tx.remove('auth-session', row.id, await tx.put('auth-session', row.id, {}, row.revision))
      return done
    })
    if (this.options.ready && !this.options.ready()) return Promise.resolve(retry())
    if (context.claim.kind === exportJob) return this.publishExport(context, context.claim.value as ExportJob)
    return this.publish(context, context.claim.value as PublicationJob)
  }

  private async publishExport(context: JobContext, { identity, board, reportId, epoch }: ExportJob): Promise<JobResult> {
    const { store, scope, cli } = this.options, { key: id } = context.claim, signal = context.signal
    const validate = async () => {
      if (!(await this.options.readReport(identity, board, reportId)).report) throw new AccessDenied('该报告不可用。')
      await context.assertCurrent()
    }
    const change = async (patch: Partial<ExportRecord>) => {
      await context.assertCurrent()
      await store.transaction(scope, async tx => {
        const row = await tx.get<ExportRecord>('kv', id)
        if (!row || row.value.epoch !== epoch) throw new AccessDenied('该导出请求已变更。')
        if (patch.target) await this.reserve(tx, identity, id, patch.target)
        await tx.put('kv', id, { ...row.value, ...patch }, row.revision)
      })
    }
    try {
      const entry = await store.transaction(scope, tx => tx.get<ExportRecord>('kv', id))
      if (!entry || entry.value.epoch !== epoch || entry.value.state === 'done') return done
      const { name, creating, pending, rows } = entry.value
      let { target } = entry.value
      if (creating && !target) throw new ReviewPublication(this.exportCreateReview(name))
      let grant: FeishuBaseGrant | undefined
      try { grant = this.open(id, entry.value) } catch { throw new FeishuBaseDenied() }
      if (!grant || grant.expiresAt <= Date.now()) throw new FeishuBaseDenied()
      if (!rows?.length) throw new StateConflict('这期报告没有项目可导出。')
      const token = grant.accessToken
      await validate()
      await change({ state: 'running' })
      if (!target) {
        // Record the attempt before sending it. A lost create response cannot safely be retried.
        await change({ creating: true })
        try { target = await cli.createExport(token, name, signal) }
        catch (error) { throw new ReviewPublication(this.exportCreateReview(name), error instanceof FeishuBaseDenied ? error.issue : undefined) }
        await change({ target, creating: undefined })
      }
      const table = await cli.inspectExport(token, target, signal)
      const lookup = async () => this.records(await cli.list(token, target, table, undefined, signal), exportRowKey)
      let present = await lookup()
      if (pending?.some(key => !present.has(key))) throw new ReviewPublication(exportRowReview)
      if (pending) await change({ pending: undefined })
      const missing = rows.filter(row => !present.has(String(row[exportRowKey])))
      for (let offset = 0; offset < missing.length; offset += 200) {
        const batch = missing.slice(offset, offset + 200), keys = batch.map(row => String(row[exportRowKey]))
        await validate()
        await change({ pending: keys })
        try { await cli.create(token, target, table, batch, signal) } catch { /* Reconcile the batch below. */ }
        present = await lookup()
        if (keys.some(key => !present.has(key))) throw new ReviewPublication(exportRowReview)
        await change({ pending: undefined })
      }
      await validate()
      const url = new URL(target.url)
      url.searchParams.set('table', table.id)
      await change({ state: 'done', url: url.href, rows: undefined, sealed: undefined })
      return done
    } catch (error) {
      if (signal.aborted) return retry()
      const known = error instanceof AccessDenied || error instanceof StateConflict || error instanceof ReviewPublication || error instanceof FeishuBaseDenied
      if (!known && context.claim.attempts < 3) return retry(5000 * context.claim.attempts)
      const state = error instanceof ReviewPublication ? 'review' : error instanceof FeishuBaseDenied ? 'authorize' : 'failed'
      const message = error instanceof ReviewPublication || error instanceof StateConflict ? error.message
        : error instanceof FeishuBaseDenied ? reauthorize : error instanceof AccessDenied ? '当前报告或来源授权已失效。' : '飞书暂时无法完成导出，请重试。'
      const issue = error instanceof FeishuBaseDenied || error instanceof ReviewPublication ? error.issue : undefined
      await change({ state, message, issue, rows: undefined, sealed: undefined })
      return { state: 'hold', reason: message }
    }
  }

  private async publish(context: JobContext, job: PublicationJob): Promise<JobResult> {
    const { store, scope, cli, login, origin } = this.options, { identity, board, reportId: id, epoch, manual } = job
    const key = bindKey(identity, board), publication = publicationKey(key, id)
    const config = async (tx: StateTransaction) => {
      const row = await tx.get<Binding>('kv', key)
      if (!row || row.value.epoch !== epoch || row.value.detached || !manual && !row.value.automatic) return
      await this.options.ownsBoard(tx, identity, board)
      return row
    }
    const validate = async () => {
      await context.assertCurrent()
      if (!await store.transaction(scope, config)) throw new AccessDenied('该同步的绑定已变更。')
    }
    const loadReport = async () => {
      const { report } = await this.options.readReport(identity, board, id)
      if (!report) throw new AccessDenied('报告已不可用。')
      return report
    }
    const publicationState = async (change: Partial<Publication>) => {
      await context.assertCurrent()
      return store.transaction(scope, async tx => {
        if (!await config(tx)) return
        const prior = await tx.get<Publication>('kv', publication)
        const value: Publication = { epoch, state: 'queued', ...prior?.value, ...change }
        await tx.put('kv', publication, value, prior?.revision ?? 0)
        return value
      })
    }
    try {
      const entry = await store.transaction(scope, config)
      if (!entry) return done
      const report = await loadReport()
      await publicationState({ state: 'running', message: undefined, issue: undefined })
      let binding = entry.value
      if (binding.copyAttempted && !binding.target) throw new ReviewPublication(copyReview)
      let grant: FeishuBaseGrant | undefined
      try { grant = this.open(key, binding) } catch { throw new FeishuBaseDenied() }
      if (!grant) throw new FeishuBaseDenied()
      if (grant.expiresAt < Date.now() + 60_000) {
        if (!binding.automatic || !grant.refreshToken || (grant.refreshUntil ?? 0) <= Date.now()) throw new FeishuBaseDenied()
        await validate()
        try { grant = await login.refreshBase(grant.refreshToken) } catch { throw new FeishuBaseDenied() }
        const sealed = this.seal(key, epoch, grant)
        await store.transaction(scope, async tx => {
          const current = await config(tx)
          if (!current?.value.automatic || current.value.sealed !== binding.sealed) throw new AccessDenied('飞书授权已变更。')
          await tx.put('kv', key, { ...current.value, sealed }, current.revision)
        })
      }
      const token = grant.accessToken, signal = context.signal
      if (!binding.target) {
        if (!binding.copy || !this.template) throw new StateConflict('多维表格模板暂不可用。')
        await validate()
        await store.transaction(scope, async tx => {
          const current = await config(tx)
          if (!current || current.value.copyAttempted) throw new ReviewPublication(copyReview)
          await tx.put('kv', key, { ...current.value, copyAttempted: true }, current.revision)
        })
        const name = report.cadence === 'weekly' ? 'Loom · 项目周报' : 'Loom · 日报总结'
        let target: BaseResource
        try { target = await cli.copy(token, this.template, name, signal) }
        catch (error) { throw new ReviewPublication(copyReview, error instanceof FeishuBaseDenied ? error.issue : undefined) }
        await validate()
        binding = await store.transaction(scope, async tx => {
          const current = await config(tx)
          if (!current) throw new AccessDenied('该同步的绑定已变更。')
          await this.reserve(tx, identity, key, target)
          const value: Binding = { ...current.value, target, copy: undefined, copyAttempted: undefined }
          await tx.put('kv', key, value, current.revision)
          return value
        })
      }
      const target = binding.target!, { projects, settings } = await cli.inspect(token, target, signal)
      const journalKey = KV.summaryBase.rows(hash([key, target.token, id]))
      const pointerKey = KV.summaryBase.pointer(hash([key, target.token]))
      const changeJournal = async (change: Partial<WriteJournal>) => {
        await context.assertCurrent()
        return store.transaction(scope, async tx => {
          if (!await config(tx)) throw new AccessDenied('该同步的绑定已变更。')
          const row = await tx.get<WriteJournal>('kv', journalKey)
          await tx.put('kv', journalKey, { ...row?.value, ...change }, row?.revision ?? 0)
        })
      }
      const pointerRows = () => cli.list(token, target, settings, ['名称', marker], signal)
      let [pointer, duplicate] = await pointerRows()
      if (duplicate) throw new StateConflict('「同步设置」中有重复的当前发布期记录。')
      if (!pointer) {
        await loadReport(); await validate()
        await store.transaction(scope, async tx => {
          if (!await config(tx)) throw new AccessDenied('该同步的绑定已变更。')
          if (await tx.get('kv', pointerKey)) throw new ReviewPublication(rowReview)
          await tx.put('kv', pointerKey, { requested: true }, 0)
        })
        try { await cli.create(token, target, settings, [{ 名称: marker }], signal) } catch { /* Reconcile the write below. */ }
        ;[pointer, duplicate] = await pointerRows()
        if (!pointer || duplicate) throw new ReviewPublication(rowReview)
      }
      const pointerId = pointer.id
      await store.transaction(scope, async tx => {
        if (!await config(tx)) throw new AccessDenied('该同步的绑定已变更。')
        const previous = await tx.get<{ id?: string }>('kv', pointerKey)
        if (previous?.value.id && previous.value.id !== pointerId) throw new StateConflict('多维表格的发布设置记录已变更。')
        if (!previous?.value.id) await tx.put('kv', pointerKey, { id: pointerId }, previous?.revision ?? 0)
      })
      const journal = await store.transaction(scope, tx => tx.get<WriteJournal>('kv', journalKey))
      const expected = reportRows(report, key, origin, pointer.id)
      const lookup = async () => this.records(await cli.list(token, target, projects, ['Loom 报告 ID', id], signal))
      let present = await lookup()
      if (journal?.value.pending?.some(row => !present.has(row))) throw new ReviewPublication(rowReview)
      if (journal?.value.pending) await changeJournal({ pending: undefined })
      const missing = expected.filter(row => !present.has(String(row['Loom 同步键'])))
      const changed = expected.filter(row => {
        const recorded = present.get(String(row['Loom 同步键']))
        return recorded && cellText(recorded.cells['Loom 行版本']) !== row['Loom 行版本']
      })
      for (let offset = 0; offset < missing.length; offset += 200) {
        const batch = missing.slice(offset, offset + 200), keys = batch.map(row => String(row['Loom 同步键']))
        await loadReport(); await validate()
        await changeJournal({ pending: keys })
        try { await cli.create(token, target, projects, batch, signal) } catch { /* Reconcile even after a timeout. */ }
        present = await lookup()
        if (!keys.every(row => present.has(row))) throw new ReviewPublication(rowReview)
        await changeJournal({ pending: undefined })
      }
      for (let offset = 0; offset < changed.length; offset += 200) {
        await loadReport(); await validate()
        await cli.update(token, target, projects, Object.fromEntries(changed.slice(offset, offset + 200).map(row => [present.get(String(row['Loom 同步键']))!.id, row])), signal)
      }
      if (changed.length) present = await lookup()
      if (expected.some(row => cellText(present.get(String(row['Loom 同步键']))?.cells['Loom 行版本']) !== row['Loom 行版本'])) throw new Error('Base rows not confirmed')

      // The single marker switches all template views and metrics only after the complete report is visible.
      const order = [report.period?.end ?? report.end.slice(0, 10), report.createdAt, id].join('/')
      if (hash((await loadReport()).progressEdits ?? []) !== hash(report.progressEdits ?? [])) return retry(0)
      if (cellText(pointer.cells['当前期排序']) <= order && cellText(pointer.cells['当前报告']) !== id) {
        await loadReport(); await validate()
        await cli.update(token, target, settings, { [pointer.id]: { 当前报告: id, 当前期排序: order } }, signal)
        const verified = (await pointerRows())[0]
        if (verified?.id !== pointer.id || cellText(verified.cells['当前报告']) !== id) throw new Error('Base period not confirmed')
      }
      const ids = Object.fromEntries(expected.map(row => [String(row['Loom 同步键']), present.get(String(row['Loom 同步键']))!.id]))
      if (hash((await loadReport()).progressEdits ?? []) !== hash(report.progressEdits ?? [])) return retry(0)
      await changeJournal({ ids })
      await publicationState({ state: 'done', syncedAt: new Date().toISOString(), message: undefined })
      return done
    } catch (error) {
      if (context.signal.aborted) return retry()
      const state = error instanceof ReviewPublication ? 'review' : error instanceof FeishuBaseDenied ? 'authorize' : 'failed'
      const message = error instanceof ReviewPublication || error instanceof StateConflict ? error.message
        : error instanceof FeishuBaseDenied ? reauthorize : error instanceof AccessDenied ? '当前报告或来源授权已失效。' : '飞书表格暂时无法同步，请检查表格是否可编辑后重试。'
      if (!(error instanceof AccessDenied || error instanceof StateConflict || error instanceof ReviewPublication || error instanceof FeishuBaseDenied) && context.claim.attempts < 3)
        return retry(5000 * context.claim.attempts)
      const issue = error instanceof FeishuBaseDenied || error instanceof ReviewPublication ? error.issue : undefined
      await publicationState({ state, message, issue }).catch(() => {})
      return { state: 'hold', reason: message }
    }
  }

  private records(records: BaseRecord[], column = 'Loom 同步键') {
    const indexed = new Map<string, BaseRecord>()
    for (const row of records) {
      const key = cellText(row.cells[column])
      if (!key || indexed.has(key)) throw new StateConflict(`发现重复或缺少「${column}」的飞书记录，请核对「项目明细」。`)
      indexed.set(key, row)
    }
    return indexed
  }
}

import { LiveContextResearch } from './live-context.ts'
/** Explicit company service composition. No legacy Runtime, SQLite mirror or Harness administration routes are mounted. */
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { isAbsolute, join, relative, sep } from 'node:path'
import { feishuSettings } from '../sources/feishu.ts'
import { SettingsSchema } from '../policy.ts'
import { AccessDenied, InstallationSchema, ProductAccess } from './access.ts'
import type { Installation, SettingsRecord } from './access.ts'
import { DurableArtifacts } from './artifacts.ts'
import { FeishuLogin, ProductSessions } from './auth.ts'
import { OperatorLogin, requireConsoleOrigin } from './operator-login.ts'
import type { LoginProvider } from './auth.ts'
import { LocalBlobStore } from './blobs.ts'
import { CliFeishuWire, feishuDelivery } from './feishu-cli.ts'
import { DurableFeishuSource } from './feishu.ts'
import type { FeishuWire } from './feishu.ts'
import { productHttp } from './http.ts'
import { SharedContext, type SharedContextPilot } from './shared-context.ts'
import { TeamProjects, teamProjectDeliveryJob, teamProjectFeishuJob, type TeamProjectsProfile } from './team-projects.ts'
import { CodexWorkers } from './codex-workers.ts'
import type { CodexWorkerDirectory } from './codex-worker-directory.ts'
import { GroupAgentAccess } from './group-agent-access.ts'
import { PostgresStateStore } from './postgres.ts'
import { StateProduct } from './product.ts'
import { DurableResults } from './results.ts'
import { AsyncTaskRuntime } from './runtime.ts'
import type { AsyncRuntimeOptions } from './runtime.ts'
import type { NativeOptions } from './native.ts'
import { DurableAssistant } from './assistant.ts'
import { DurableMeetings } from './meetings.ts'
import { families } from './ports.ts'
import type { StateStore, StateScope } from './ports.ts'
import { validateScope, StateConflict } from './ports.ts'
import { z } from 'zod'
import { DeviceGateway, GatewayRequestLedger, MultiScopeGatewayDirectory, MultiScopeGatewayLedgerBackend, StateGatewayDirectory, StateGatewayLedgerBackend } from '../execution/gateway.ts'
import { TlsGatewayServer } from '../execution/tls.ts'
import { loadGatewayTlsMaterial, loadOrCreateGatewayIdentity } from '../execution/gateway-config.ts'
import { CompanyRemoteExecution, requestsRunner, type RemoteExecutionProfile } from '../execution/company.ts'
import { key, type EngineOptions, type Trigger } from '../core/index.ts'
import { acceptedRequest, groupRequestFeedbackKey, incompleteRequest, namedGroupRequest, taskEntryPath, unavailableRequest } from './group-request.ts'
import { GROUP_BRIEF_RULE } from '../group-mode.ts'
import { WorkbenchBotService } from './workbench.ts'
import type { WorkbenchHttpControl } from './workbench.ts'
import type { PersonalCompletion } from './personal-memory.ts'
import { MemoryWorkflow, memoryObserveKind } from './memory-workflow.ts'
import type { MemoryWorkflowAuthority } from './memory-workflow.ts'
import type { RoleModel } from '../policy.ts'
import { WorkspaceMemory, workspaceDream } from './workspace-memory.ts'
import { GroupHistory, groupHistoryKind } from './group-history.ts'
import { DeadlineRequests, deadlineJobs } from './deadlines.ts'
import type { CompanyCapacity } from './company-capacity.ts'

export interface CompanyBackend extends Pick<AsyncRuntimeOptions, 'assess' | 'work' | 'stop'> { readonly supportsWorkerTeam?: boolean; close(): Promise<void>; recover?(ticketId?: string): Promise<void>; groupSummary?: import('./group-summaries.ts').RunSummaryTurn }
export interface CompanyGatewayOptions { host: string; port: number; tlsKey: string; tlsCert: string; identityKey: string; requestCert?: boolean; ca?: string }
/** One TLS listener and one Gateway identity shared by every group in a company host. */
export class CompanyGatewayHost {
  private readonly tlsGateway: TlsGatewayServer
  private started?: Promise<void>
  private stopped = false
  private constructor(private readonly options: CompanyGatewayOptions, private readonly directory: MultiScopeGatewayDirectory,
    private readonly ledger: MultiScopeGatewayLedgerBackend, readonly gateway: DeviceGateway, tlsGateway: TlsGatewayServer) { this.tlsGateway = tlsGateway }
  static async open(options: CompanyGatewayOptions, store: StateStore): Promise<CompanyGatewayHost> {
    const directory = new MultiScopeGatewayDirectory(store), ledger = new MultiScopeGatewayLedgerBackend(store)
    const identity = await loadOrCreateGatewayIdentity(options.identityKey), material = await loadGatewayTlsMaterial(options.tlsKey, options.tlsCert)
    const gateway = new DeviceGateway({ keyPair: identity, directory, ledger: new GatewayRequestLedger(ledger) }), tls = new TlsGatewayServer({ gateway, key: material.key, cert: material.cert, host: options.host, port: options.port,
      requestCert: options.requestCert ?? false, rejectUnauthorized: options.requestCert ?? false })
    return new CompanyGatewayHost(options, directory, ledger, gateway, tls)
  }
  registerScope(scope: StateScope): void { this.directory.register(scope); this.ledger.register(scope) }
  start(): Promise<void> { return this.started ??= this.tlsGateway.start().then(() => undefined) }
  async stop(): Promise<void> { if (this.stopped) return; this.stopped = true; await this.tlsGateway.stop() }
  get address() { return { host: this.options.host, port: this.options.port } }
}
export interface CompanyServerOptions {
  personalInstallation?: boolean
  scope: StateScope; installationId: string; databaseUrl?: string; store?: StateStore; blobRoot: string; scratch: string; assets: string
  origin: string; port: number; cli: string; appSecret?: () => Promise<string>
  backend(services: Omit<NativeOptions, 'context'>): Promise<CompanyBackend>
  personalCompletion?(input: Parameters<PersonalCompletion>[0], model: RoleModel | null): Promise<string>
  memoryAuthority?: MemoryWorkflowAuthority
  workspaceMemory?: { capacity: CompanyCapacity; foreground?: () => Promise<boolean> }
  /** The broker grants one authenticated actor and p2p chat on this embedded scope. */
  direct?: NonNullable<ProductAccess['direct']>
  wire?: FeishuWire; login?: LoginProvider; development?: boolean; loginMode?: 'feishu' | 'feishu-workbench' | 'ssh-operator' | 'local-operator'
  /** Private directory for bot secrets collected by the Workbench binding wizard. */
  botSecretRoot?: string
  contextResearchSince?: string
  sharedContext?: SharedContextPilot
  teamProjects?: TeamProjectsProfile
  workerDirectory?: CodexWorkerDirectory
  gateway?: CompanyGatewayOptions
  gatewayHost?: CompanyGatewayHost
  /** Explicit opt-in profile for routing accepted company tasks to one paired read-only Runner. */
  remoteExecution?: RemoteExecutionProfile
  /** Embedded only in the authenticated multi-group host; no per-group HTTP listener or real bot connection. */
  embedded?: boolean
}
function within(parent: string, child: string) { const path = relative(parent, child); return path === '' || path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path) }
/** Runs product HTTP, native execution and one installed Feishu source against the same persistent stores. */
export class CompanyServer {
  memoryWorkflow?: MemoryWorkflow
  private unregisterWorker?: () => void
  groupSummary<T>(input: import('./group-summaries.ts').SummaryTurn<T>) {
    if (!this.backend.groupSummary) throw new StateConflict('拾序尚未启用。')
    return this.backend.groupSummary(input)
  }
  async completePersonal(input: Parameters<PersonalCompletion>[0]): Promise<string> {
    if (!this.options.personalCompletion) throw new Error('Personal model is not configured')
    const model = await this.store.transaction(this.options.scope, async tx => (await this.access.configuration(tx)).settings.executor.model)
    input.signal.throwIfAborted()
    return this.options.personalCompletion(input, model)
  }
  readonly runtime: AsyncTaskRuntime
  readonly product: StateProduct
  readonly artifacts: DurableArtifacts
  readonly results: DurableResults
  readonly sessions: ProductSessions
  readonly workbench: WorkbenchHttpControl
  readonly gateway?: DeviceGateway
  private http?: Server
  private sourceRun?: Promise<void>
  private readonly lifetime = new AbortController()
  private stopped?: Promise<void>
  private started = false
  private sourceState: 'starting' | 'ready' | 'error' | 'paused' = 'starting'
  private sourceDetail = ''
  get sourceHealth() { return this.sourceState }
  get sourceHealthDetail() { return this.sourceDetail }
  get scope() { return this.options.scope }
  get installationId() { return this.options.installationId }
  private constructor(private options: CompanyServerOptions, readonly store: StateStore, readonly access: ProductAccess,
    artifacts: DurableArtifacts, results: DurableResults, runtime: AsyncTaskRuntime, product: StateProduct, sessions: ProductSessions,
    private source: DurableFeishuSource, private backend: CompanyBackend, gateway: DeviceGateway | undefined, workbench: WorkbenchHttpControl,
    private tlsGateway?: TlsGatewayServer, private gatewayHost?: CompanyGatewayHost, readonly teamProjects?: TeamProjects) {
    this.artifacts = artifacts; this.results = results; this.runtime = runtime; this.product = product; this.sessions = sessions; this.gateway = gateway; this.workbench = workbench
  }
  static async open(input: CompanyServerOptions): Promise<CompanyServer> {
    const options = { ...input, scope: validateScope(input.scope) }
    if (options.embedded && !options.wire) throw new Error('Embedded groups require the shared host source adapter')
    const consoleMode = options.loginMode === 'ssh-operator' || options.loginMode === 'local-operator'
    if (consoleMode) { requireConsoleOrigin(options.origin); if (options.login) throw new Error('Operator mode cannot override its login authority') }
    if (![options.blobRoot, options.scratch, options.assets].every(isAbsolute) || within(options.scratch, options.blobRoot) || within(options.blobRoot, options.scratch)) throw new Error('Persistent blobs and replaceable scratch must be separate absolute directories')
    if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) throw new Error('Invalid product port')
    const store = options.store ?? await PostgresStateStore.open({ connectionString: options.databaseUrl })
    let backend: CompanyBackend | undefined, runtime: AsyncTaskRuntime | undefined, gateway: DeviceGateway | undefined, tlsGateway: TlsGatewayServer | undefined, remoteExecution: CompanyRemoteExecution | undefined
    try {
      const access = new ProductAccess(options.installationId), config = await store.transaction(options.scope, tx => access.configuration(tx))
      if (feishuSettings(config.registry).cardsEnabled) throw new AccessDenied('Company entry currently uses explicit text controls and workbench; disable legacy card callbacks before cutover')
      if (options.direct) {
        const source = feishuSettings(config.registry)
        if (!options.embedded || !options.memoryAuthority || config.group || options.direct.actor !== config.installation.operator ||
          !source.ownerOnly || !source.directMessages || source.chats.length || source.otherChats !== 'none') throw new AccessDenied('Direct workspace requires an isolated verified owner')
        access.direct = options.direct
      } else if (!config.group) throw new AccessDenied('Company entry requires the existing explicitly authorized single-group workspace; personal desktop Runtime remains separate')
      const contextResearch = config.group ? new LiveContextResearch(access, options.contextResearchSince ?? config.group.since, !!options.contextResearchSince) : undefined
      const workspaceMemory = config.group && options.workspaceMemory ? new WorkspaceMemory({
        store, scope: options.scope, access, ...options.workspaceMemory,
        ...(options.personalCompletion ? { complete: input => service.completePersonal(input) } : {}),
      }) : undefined
      let meetings: DurableMeetings, workflow: MemoryWorkflow | undefined
      const blobs = await LocalBlobStore.open(options.blobRoot), artifacts = new DurableArtifacts({ store, scope: options.scope, blobs, requireWorkerBindings: true, authorize: (tx, actor, subject, op, version) => access.artifact(tx, actor, subject, op, version), checkSource: (actor, subject) => meetings.checkSource(actor, subject), evidence: (tx, actor, subject) => meetings.evidence(tx, actor, subject),
        humanRevision: async (tx, manifest) => { await workflow?.stageRevision(tx, manifest) } })
      if (options.memoryAuthority) workflow = new MemoryWorkflow({ store, scope: options.scope, access, artifacts, authority: options.memoryAuthority })
      const bot = { cli: options.cli, appId: config.installation.appId, botId: config.installation.botId, name: config.installation.name, brand: 'feishu' as const }
      const wire = options.wire ?? new CliFeishuWire(bot)
      const teamProjects = !consoleMode && !options.direct && options.teamProjects?.spaceId === options.scope.spaceId
        && new URL(options.origin).protocol === 'https:'
        ? new TeamProjects({ store, scope: options.scope, access, wire, bot, profile: options.teamProjects })
        : undefined
      const groupHistory = config.group ? new GroupHistory({ store, scope: options.scope, access, wire }) : undefined
      if (!options.embedded) await wire.verify?.(AbortSignal.timeout(60_000))
      if (options.gatewayHost) {
        options.gatewayHost.registerScope(options.scope)
        gateway = options.gatewayHost.gateway
      } else if (options.gateway) {
        if (!Number.isInteger(options.gateway.port) || options.gateway.port < 1 || options.gateway.port > 65535) throw new Error('Invalid Gateway TLS port')
        if (options.gateway.requestCert) throw new Error('Gateway client-certificate TLS is not enabled yet; use the paired Ed25519 device handshake')
        const identity = await loadOrCreateGatewayIdentity(options.gateway.identityKey), material = await loadGatewayTlsMaterial(options.gateway.tlsKey, options.gateway.tlsCert)
        gateway = new DeviceGateway({ keyPair: identity, directory: new StateGatewayDirectory(store, options.scope), ledger: new GatewayRequestLedger(new StateGatewayLedgerBackend(store, options.scope)) })
        tlsGateway = new TlsGatewayServer({ gateway, key: material.key, cert: material.cert, host: options.gateway.host, port: options.gateway.port,
          ...(options.gateway.ca ? { ca: await (await import('node:fs/promises')).readFile(options.gateway.ca) } : {}), requestCert: options.gateway.requestCert ?? false,
          rejectUnauthorized: options.gateway.requestCert ?? false })
      }
      if (options.remoteExecution) {
        if (!gateway) throw new Error('Remote execution requires the TLS Gateway')
        remoteExecution = new CompanyRemoteExecution({ gateway, store, scope: options.scope, access, profile: options.remoteExecution })
      }
      let service: CompanyServer
      const membership = teamProjects ?? (!consoleMode && !options.direct && config.group && options.workerDirectory
        ? new GroupAgentAccess({ store, scope: options.scope, access, wire }) : undefined)
      const codexWorker = membership ? new CodexWorkers({ store, scope: options.scope, access, membership, directory: options.workerDirectory,
        artifacts, runtime: () => runtime!, meetings: () => meetings }) : undefined
      if (teamProjects) teamProjects.codexWorker = codexWorker
      const results = new DurableResults({ store, scope: options.scope, access, artifacts, wire, codexWorker })
      let product: StateProduct
      const assistant = new DurableAssistant({ store, scope: options.scope, access, artifacts, wire, botName: bot.name, product: () => product })
      const deadlines = config.group ? new DeadlineRequests({ store, scope: options.scope, access, wire, runtime: () => runtime! }) : undefined
      const prepareTicket: EngineOptions['prepareTicket'] = remoteExecution ? (ticket, outcome, trigger) => outcome.rules?.includes(GROUP_BRIEF_RULE.id)
        || ticket.mandate.basis.scope?.groupAutomaticRecording === true || !requestsRunner(ticket, trigger) ? ticket : ({
        ...ticket,
        execution: {
          name: outcome.name ?? `remote-${ticket.id.slice(0, 12)}`,
          directory: `${options.scratch}/remote/${ticket.id}`,
          assignment: outcome.note ?? '',
          target: { kind: 'runner' as const, environmentId: options.remoteExecution!.environmentId, workspaceId: options.remoteExecution!.workspaceId },
        },
      }) : undefined
      runtime = new AsyncTaskRuntime({ contextResearch, store, scope: options.scope, actorId: config.installation.operator, codexWorker: !!codexWorker,
        authorize: async (tx, command) => {
          const authority = await access.authorize(tx, command)
          const local = command.name === 'decide' ? await codexWorker?.prepareTicket(tx) : undefined
          if (!local && !prepareTicket) return authority
          return { ...authority, prepareTicket: (ticket, outcome, trigger) => {
            const placed = prepareTicket?.(ticket, outcome, trigger) ?? ticket
            return local?.(placed, outcome, trigger) ?? placed
          } }
        },
        requireWorkerBindings: true, reported: results.reported, deciding: async (tx, triggerId, outcome) => {
          await meetings.deciding(tx, triggerId, outcome)
          const scheduled = await deadlines?.deciding(tx, triggerId, outcome)
          if (scheduled || !config.group || !outcome.evalId || outcome.kind === 'stop') return scheduled
          const trigger = (await tx.get<Trigger>('trigger', triggerId))?.value
          if (!trigger || !namedGroupRequest(trigger, bot.name)) return
          await access.source(tx, trigger.actor.id, trigger)
          if (outcome.kind === 'accept') {
            const query = new URLSearchParams({ workspace: options.scope.spaceId, task: key('ticket', outcome.evalId) })
            if (options.personalInstallation) query.set('installation', 'mine')
            const entry = new URL(taskEntryPath(query.toString()), options.origin)
            return { ...outcome, acknowledgement: `${acceptedRequest.text} [打开任务](${entry.href})` }
          }
          const feedback = outcome.kind === 'unavailable' ? unavailableRequest : incompleteRequest
          const id = groupRequestFeedbackKey(triggerId)
          if (!await tx.get('source-state', id)) await tx.put('source-state', id, feedback, 0)
          await assistant.queue(tx, trigger, feedback.text, id)
        }, decided: async (...args) => { await meetings.decided(...args); await deadlines?.decided(...args) }, concurrency: config.settings.executor.maxWorkers,
        assess: (...args) => backend!.assess(...args),
        work: (request, job) => request.ticket.execution?.target?.kind === 'codex-worker'
          ? codexWorker?.work(request, job) ?? Promise.resolve({ state: 'hold', reason: '个人 Agent 未启用。' }) : backend!.work(request, job),
        stop: (request, job) => request.ticket.execution?.target?.kind === 'codex-worker'
          ? codexWorker?.stop(request, job) ?? Promise.resolve({ state: 'hold', reason: '个人 Agent 未启用。' }) : backend!.stop(request, job),
        delivery: feishuDelivery(access, wire),
        lanes: [{ kinds: ['product.result'], concurrency: 1, retryOnShutdown: true, pool: { name: 'result-delivery', limit: 1 }, handle: context => results.deliver(context) },
          ...(workflow ? [{ kinds: [memoryObserveKind], concurrency: 1, pool: { name: memoryObserveKind, limit: 1 }, handle: (context: import('./consumer.ts').JobContext) => workflow!.capture(context) }] : []),
          ...(workspaceMemory ? [{ kinds: [workspaceDream], concurrency: 1, pool: { name: workspaceDream, limit: 1 }, handle: (context: import('./consumer.ts').JobContext) => workspaceMemory.dream(context) }] : []),
          ...(teamProjects ? [
            { kinds: [teamProjectFeishuJob], concurrency: 1, pool: { name: teamProjectFeishuJob, limit: 1 }, handle: (context: import('./consumer.ts').JobContext) => teamProjects.runFeishu(context) },
            { kinds: [teamProjectDeliveryJob], concurrency: 1, retryOnShutdown: true, pool: { name: teamProjectDeliveryJob, limit: 1 }, handle: (context: import('./consumer.ts').JobContext) => teamProjects.runGroupDelivery(context) },
          ] : []),
          ...(groupHistory ? [{ kinds: [groupHistoryKind], concurrency: 1, pool: { name: groupHistoryKind, limit: 1 }, handle: (context: import('./consumer.ts').JobContext) => groupHistory.run(context) }] : []),
          ...(deadlines ? [{ kinds: deadlineJobs, concurrency: 1, pool: { name: 'deadlines', limit: 1 }, handle: (context: import('./consumer.ts').JobContext) => deadlines.handle(context) }] : []),
          { kinds: ['product.assistant'], concurrency: 1, pool: { name: 'assistant-delivery', limit: 1 }, handle: context => assistant.deliver(context) },
          { kinds: ['meeting.discover', 'meeting.start'], concurrency: 1, pool: { name: 'recordings', limit: 1 }, handle: context => context.claim.kind === 'meeting.start' ? meetings.start(context) : meetings.discover(context) }] })
      meetings = new DurableMeetings({ store, scope: options.scope, access, wire, blobs, assistant, scratch: options.scratch, runtime: () => runtime! })
      access.taskGuard = (tx, actor, ticket) => meetings.authorize(tx, actor, ticket)
      backend = await options.backend({ contextResearch, store, scope: options.scope, access, app: runtime.app, artifacts, scratch: options.scratch, meetings, memoryWorkflow: workflow, workspaceMemory,
        ...(remoteExecution ? { execution: remoteExecution.router, remoteExecution: options.remoteExecution } : {}) })
      const feishuLogin = () => new FeishuLogin({ appId: config.installation.appId,
        appSecret: options.appSecret ?? (async () => { throw new AccessDenied('Feishu login secret reference not configured') }), redirectUri: `${options.origin}/auth/callback` })
      const login = options.login ?? (consoleMode ? new OperatorLogin(store, options.scope, access, options.origin) : feishuLogin())
      const sharedContext = !consoleMode && !options.direct && options.sharedContext?.spaceId === options.scope.spaceId
        ? new SharedContext({ store, scope: options.scope, access, wire, origin: options.origin, pilot: options.sharedContext,
          consent: login instanceof FeishuLogin ? login : feishuLogin() }) : undefined
      await sharedContext?.activate()
      await teamProjects?.activate()
      product = new StateProduct({ workerTeam: backend.supportsWorkerTeam, codexWorker, workspaceMemory, groupHistory, deadlines, sharedContext, store, scope: options.scope, access, artifacts, results, runtime, meetings, wire, health: () => [{ id: 'feishu', state: service.sourceState }], recover: id => backend!.recover?.(id) ?? Promise.resolve() })
      const sessions = new ProductSessions(store, options.scope, access, login, undefined, options.loginMode === 'feishu' || options.loginMode === 'feishu-workbench')
      const source = new DurableFeishuSource({ contextResearch, store, scope: options.scope, access, runtime, bot, wire, ...(options.embedded ? { leaseId: `subscription/${options.installationId}` } : {}),
        teamProjects,
        denyRequest: (tx, trigger) => assistant.queueGroupDenial(tx, trigger), recording: (trigger, lease) => meetings.receive(trigger, lease), command: async (trigger, lease) => await deadlines?.reply(trigger, lease) || await meetings.receive(trigger, lease) || await assistant.receive(trigger, lease), health: (state, detail) => {
        service.sourceState = state; service.sourceDetail = detail
        if (state === 'error') console.error(`Loom Feishu source error (${options.scope.spaceId}): ${detail}`)
      } })
      const workbench = new WorkbenchBotService({ store, scope: options.scope, access, installationId: options.installationId,
        secretRoot: options.botSecretRoot ?? join(options.blobRoot, '..', 'bot-secrets') })
      service = new CompanyServer(options, store, access, artifacts, results, runtime, product, sessions, source, backend, gateway, workbench, tlsGateway, options.gatewayHost, teamProjects)
      service.memoryWorkflow = workflow
      if (codexWorker) service.unregisterWorker = options.workerDirectory?.register(options.scope, codexWorker, !!teamProjects)
      return service
    } catch (error) { await tlsGateway?.stop().catch(() => {}); await runtime?.stop(); await backend?.close(); if (!options.store) await store.close(); throw error }
  }
  async start(): Promise<{ host: '127.0.0.1'; port: number }> {
    if (this.started || this.stopped) throw new Error('Company service already started or stopping')
    this.started = true
    try {
      await this.backend.recover?.()
      if (this.gatewayHost) await this.gatewayHost.start()
      else await this.tlsGateway?.start()
    } catch (error) { this.started = false; throw error }
    if (this.options.embedded) {
      this.runtime.start()
      this.sourceRun = this.source.run(this.lifetime.signal).catch(() => { if (!this.lifetime.signal.aborted) this.sourceState = 'error' })
      return { host: '127.0.0.1', port: 0 }
    }
    const handler = productHttp({ product: this.product, sessions: this.sessions, origin: this.options.origin, assets: this.options.assets, development: this.options.development,
      operatorLogin: this.options.loginMode === 'ssh-operator', localOperator: this.options.loginMode === 'local-operator', gateway: this.gateway ? this.gatewayHttp() : undefined, workbench: this.workbench,
      teamProjects: () => this.teamProjects, workerDirectory: this.options.workerDirectory })
    this.http = createServer((req, res) => {
      if (req.url === '/readyz') {
        void this.store.transaction(this.options.scope, tx => this.access.configuration(tx)).then(() => {
          const ready = ['ready', 'paused'].includes(this.sourceState)
          res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify({ ready, source: this.sourceState }))
        }, () => { res.writeHead(503); res.end('unavailable') }); return
      }
      void handler(req, res)
    })
    this.http.requestTimeout = 30_000; this.http.headersTimeout = 10_000; this.http.maxHeadersCount = 50
    try { await new Promise<void>((resolve, reject) => { this.http!.once('error', reject); this.http!.listen(this.options.port, '127.0.0.1', resolve) }) }
    catch (error) { await this.tlsGateway?.stop().catch(() => {}); this.started = false; throw error }
    this.runtime.start()
    this.sourceRun = this.source.run(this.lifetime.signal).catch(() => { if (!this.lifetime.signal.aborted) this.sourceState = 'error' })
    return { host: '127.0.0.1', port: (this.http.address() as { port: number }).port }
  }
  stop(): Promise<void> {
    return this.stopped ??= (async () => {
      this.lifetime.abort()
      this.unregisterWorker?.()
      this.product.options.sharedContext?.close()
      await Promise.allSettled([this.sourceRun, this.tlsGateway?.stop(), this.runtime.stop(), this.backend.close(), new Promise<void>(resolve => this.http ? this.http.close(() => resolve()) : resolve())])
      if (!this.options.store) await this.store.close()
    })()
  }

  /** Controls exposed to the shared multi-group product HTTP host. */
  gatewayHttpControl() {
    if (!this.gateway) return undefined
    return this.gatewayHttp()
  }

  /** Workbench onboarding is installation-scoped and can be mounted by a shared host once. */
  workbenchHttpControl() { return this.workbench }

  private gatewayHttp() {
    return { info: (actor: string) => this.gatewayInfo(actor), pair: (actor: string, input: unknown) => this.gatewayPair(actor, input), register: (actor: string, input: unknown) => this.gatewayRegister(actor, input),
      devices: (actor: string) => this.gatewayDevices(actor), revoke: (actor: string, deviceId: string) => this.gatewayRevoke(actor, deviceId) }
  }

  private async operator(actor: string): Promise<void> {
    await this.store.transaction(this.options.scope, tx => this.access.user(tx, actor, true).then(() => {}))
  }

  private async gatewayPair(actor: string, input: unknown) {
    if (!this.gateway) throw new AccessDenied('Remote device gateway is not configured')
    await this.operator(actor)
    const value = z.object({ environmentId: z.string().min(1).max(200), ttlMs: z.number().int().min(30_000).max(600_000).optional(), capabilities: z.array(z.string().min(1).max(200)).max(20).default([]) }).strict().parse(input)
    const challenge = await this.gateway.createPairing({ tenantId: this.options.scope.tenantId, spaceId: this.options.scope.spaceId, userId: actor, environmentId: value.environmentId }, value.ttlMs, value.capabilities)
    return challenge
  }

  private async gatewayInfo(actor: string) {
    const address = this.options.gateway ?? this.gatewayHost?.address
    if (!this.gateway || !address) throw new AccessDenied('Remote device gateway is not configured')
    await this.operator(actor)
    return { host: address.host, port: address.port, gatewayPublicKey: this.gateway.publicKey }
  }

  private async gatewayRegister(actor: string, input: unknown) {
    if (!this.gateway) throw new AccessDenied('Remote device gateway is not configured')
    await this.operator(actor)
    const value = z.object({ challengeId: z.string().min(1).max(200), code: z.string().min(20).max(200), deviceId: z.uuid(), devicePublicKey: z.string().min(1).max(2000), capabilities: z.array(z.string().min(1).max(200)).max(20).default([]) }).strict().parse(input)
    const device = await this.gateway.registerPairing(value.challengeId, value.code, value.devicePublicKey, value.capabilities, value.deviceId)
    return { ...device, devicePublicKey: undefined }
  }

  private async gatewayDevices(actor: string) {
    if (!this.gateway) throw new AccessDenied('Remote device gateway is not configured')
    await this.operator(actor)
    return (await this.gateway.devicesForOwner(this.options.scope.tenantId, this.options.scope.spaceId, actor)).map(device => ({ ...device, devicePublicKey: undefined }))
  }

  private async gatewayRevoke(actor: string, deviceId: string) {
    if (!this.gateway) throw new AccessDenied('Remote device gateway is not configured')
    await this.operator(actor)
    const device = await this.gateway.device(z.string().min(1).max(200).parse(deviceId))
    if (!device || device.tenantId !== this.options.scope.tenantId || device.spaceId !== this.options.scope.spaceId || device.userId !== actor) throw new AccessDenied('Device is outside the current owner scope')
    await this.gateway.revoke(device.deviceId)
    return { deviceId: device.deviceId, status: 'revoked' }
  }
}
/** Explicit fresh-instance setup only. Existing data uses the offline importer; never initialized on server startup. */
export async function initializeCompany(store: StateStore, scope: StateScope, installation: Installation, input: unknown): Promise<void> {
  installation = InstallationSchema.parse(installation)
  const settings = SettingsSchema.parse(input)
  await store.transaction(scope, async tx => {
    for (const family of families) if ((await tx.scan(family, { limit: 1, includeDeleted: true })).length) throw new StateConflict('Existing state requires explicit migration; initialization refused')
    if ((await tx.jobs.list(1)).length || await tx.jobs.hasClaims()) throw new StateConflict('Initialization destination has existing work')
    const record: SettingsRecord = { revision: 1, settings, actor: installation.operator, at: new Date(await tx.now()).toISOString() }
    await tx.put('installation', installation.id, installation, 0)
    await tx.put('settings', 'current', record, 0)
    await tx.put('settings', 'version/000000000001', record, 0)
    await new ProductAccess(installation.id).user(tx, installation.operator, true)
  })
}

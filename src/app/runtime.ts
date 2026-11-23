/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, key, liveTicket, reasonText, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { TaskControls } from './task-control.ts'
import { LocalExecutionPort, type ExecutionPort } from '../execution/port.ts'
import { TaskProgress } from './task-progress.ts'
import { ResultDelivery } from './result-delivery.ts'
import { CodexDaily } from './codex-daily.ts'
import { CodexHistory } from './codex-history.ts'
import { DeviceSync } from '../sync/client.ts'
import { SyncDatabase } from '../sync/database.ts'
import { FeishuSync } from '../sync/feishu.ts'
import { FeishuDrive } from '../sync/feishu-drive.ts'
import { desktopFeishuConfig, FeishuUserConfig } from '../sync/feishu-config.ts'
import { FeishuAssistant } from './feishu-assistant.ts'
import { Artifacts } from './artifacts.ts'
import { LoomWorkspace } from './loom.ts'
import { groupWorkspace, groupMaster } from '../group-mode.ts'
import { Delegations } from './delegations.ts'
import { Meetings } from './meetings.ts'
import { QuietDrafts } from './quiet-drafts.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly controls: TaskControls
  readonly execution: ExecutionPort
  readonly progress: TaskProgress
  readonly resultDelivery: ResultDelivery
  readonly codexHistory: CodexHistory
  readonly codexDaily: CodexDaily
  readonly deviceSync: DeviceSync
  readonly feishuSync: FeishuSync
  readonly feishuAssistant: FeishuAssistant
  readonly artifacts: Artifacts
  readonly quietDrafts: QuietDrafts
  readonly loom: LoomWorkspace
  readonly delegations: Delegations
  readonly meetings: Meetings
  readonly engine: Engine
  readonly passes: Passes
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void, execution: ExecutionPort = new LocalExecutionPort()) {
    super(ctx, 'orchestrator')
    this.execution = execution
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const controls = this.controls = new TaskControls({ store,
        canResume: id => {
          const ticket = store.tickets.get(id)
          if (ticket && (groupWorkspace(store.settings()) || ticket.mandate.basis.scope?.loomSpace))
            return this.artifacts.canReadContext(ticket, ticket.mandate.actor.id) && settingsPolicy(store.settings(), this.sources).revalidate(ticket.mandate)
          return !ticket || ticket.mandate.strength !== 'inferred' || !ticket.mandate.basis.rules?.some(rule => rule.startsWith('loom-delegate-'))
            || settingsPolicy(store.settings(), this.sources).revalidate(ticket.mandate)
        },
        quiesce: async id => { this.outbox.hold(id); this.resultDelivery?.hold(id); await this.executor.quiesce(id) },
        resume: id => {
          const ticket = store.tickets.get(id)
          if (ticket && liveTicket(ticket)) {
            this.engine.note(id, 'Human explicitly returned control. Reread the current files and requirements, preserve human edits, and continue from the current state.')
            this.executor.resumeTask(id)
          }
          this.passes.request()
        } })
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const github = () => setup.configured() && !!setup.deployment.github
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu, github)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const artifacts = this.artifacts = new Artifacts({ store, sources, controls, recordingAllowed: ticket => this.meetings?.mayRead(ticket) ?? true,
        recordingEvidence: ticket => this.meetings?.evidence(ticket.id) })
      const quietDrafts = this.quietDrafts = new QuietDrafts({ context: ctx, store, sources, effects, artifacts,
        lifetime: this.lifetime, configured: () => setup.configured() })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        recordingTranscript: (id, offset, limit) => this.meetings.transcript(id, offset, limit),
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link,
        recordGroupContext: (id, triggers) => {
          const ids = [...new Set([...(store.get(KV.group.reads(id)) ?? []), ...triggers.map(trigger => trigger.id)])]
          if (ids.length > 500) throw new Error('当前任务最多召回 500 条群消息，请缩小时间范围或拆分任务。')
          store.set(KV.group.reads(id), ids)
        },
        canReadTrigger: trigger => groupWorkspace(store.settings()) ? artifacts.sourceAllowed(trigger, groupWorkspace(store.settings())!.operator)
          : !trigger.meta.loomSpace && (trigger.source !== 'codex-daily' || artifacts.sourceAllowed(trigger, trigger.actor.id)),
        canReadTicket: ticket => groupWorkspace(store.settings()) || ticket.mandate.basis.scope?.loomSpace
          ? artifacts.canReadContext(ticket, ticket.mandate.actor.id)
          : ticket.mandate.actor.source !== 'codex-daily' || artifacts.canReadContext(ticket, ticket.mandate.actor.id) }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        lifetime: this.lifetime, controls, execution,
        closing: () => this.closing(), environment,
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent) })
      const revalidateControls = () => {
        const policy = settingsPolicy(store.settings(), sources)
        for (const ticket of store.tickets.open()) {
          if ((groupWorkspace(store.settings()) || ticket.mandate.basis.scope?.loomSpace) && !artifacts.canReadContext(ticket, ticket.mandate.actor.id)
            && controls.view(ticket.id).mode === 'agent') controls.change(ticket.id, 'pause', controls.view(ticket.id).revision)
          if (ticket.mandate.strength === 'inferred' && ticket.mandate.basis.rules?.some(id => id.startsWith('loom-delegate-'))
            && !policy.revalidate(ticket.mandate) && controls.view(ticket.id).mode === 'agent') controls.change(ticket.id, 'pause', controls.view(ticket.id).revision)
        }
      }
      this.settings = new Settings({ store, sources, engine: { policyChanged: (...args) => this.engine.policyChanged(...args) }, revalidateControls, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, controls, sessions, execution, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(masterId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, controls, paused: () => this.paused(),
        canDeliver: id => {
          const ticket = store.tickets.get(id)
          return !!ticket && (!['feishu', 'codex-daily'].includes(ticket.mandate.actor.source) || artifacts.canReadContext(ticket, ticket.mandate.actor.id))
        } })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          if (event.type === 'decision.recorded') {
            const decision = store.decisions.get(event.data.decisionId)
            if (decision) quietDrafts.observe(decision)
          }
          // Notify the main Session only about domain events it did not initiate itself.
          const group = groupWorkspace(store.settings()), eventTicket = 'ticketId' in event.data && typeof event.data.ticketId === 'string' ? store.tickets.get(event.data.ticketId) : undefined
          const eventTrigger = 'triggerId' in event.data && typeof event.data.triggerId === 'string' ? store.triggers.get(event.data.triggerId) : undefined
          const visible = !group || (eventTicket ? artifacts.canReadContext(eventTicket, group.operator)
            : eventTrigger ? artifacts.sourceAllowed(eventTrigger, group.operator) : true)
          const notice = this.quiet || !visible ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = visible && !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { this.codexDaily?.tick(); this.deviceSync?.tick(); this.feishuSync?.tick(); engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.feishuAssistant = new FeishuAssistant({ store, controls, sources, effects, commands, artifacts, quietDrafts, stateDir: machine.stateDir, configured: () => setup.configured() })
      this.resultDelivery = new ResultDelivery({ store, sources, controls, artifacts, effects, commands, mail: this.feishuAssistant.mail,
        stateDir: machine.stateDir, paused: () => this.paused(), validateSource: id => this.meetings.validateSource(id) })
      this.codexHistory = new CodexHistory({ store, lifetime: this.lifetime })
      const syncData = new SyncDatabase(join(machine.stateDir, 'device-sync', 'local.sqlite'))
      this.deviceSync = new DeviceSync(syncData, { owner: () => this.loom.owner(), paused: () => this.paused(), lifetime: this.lifetime })
      this.disposers.push(() => syncData.close())
      const feishuData = new SyncDatabase(join(machine.stateDir, 'device-sync', 'feishu.sqlite'))
      const syncIdentity = () => ({ appId: setup.deployment.feishu?.appId ?? '', owner: this.loom.owner() })
      const syncUserConfig = new FeishuUserConfig(join(machine.stateDir, 'device-sync', 'user-cli'),
        () => desktopFeishuConfig(machine.stateDir, { ...syncIdentity(), cli: setup.deployment.feishu?.cli ?? '' }), syncIdentity)
      this.feishuSync = new FeishuSync(feishuData, new FeishuDrive(join(machine.stateDir, 'device-sync', 'transfers'), undefined, undefined, () => setup.commandEnvironment, syncUserConfig), {
        owner: () => this.loom.owner(), appId: () => setup.deployment.feishu?.appId ?? '', paused: () => this.paused(), lifetime: this.lifetime })
      this.disposers.push(() => feishuData.close())
      this.codexDaily = new CodexDaily({ store, sources, effects, history: this.codexHistory, engine, lifetime: this.lifetime, configured: () => setup.configured(), paused: () => this.paused() })
      this.meetings = new Meetings({ store, sources, effects, commands, controls, engine, stateDir: machine.stateDir,
        lifetime: this.lifetime, configured: () => setup.configured(), paused: () => this.paused(), pass: trigger => passes.receive(trigger) })
      this.delegations = new Delegations({ store, sources, settings: this.settings, codexDaily: this.codexDaily })
      this.progress = new TaskProgress({ store, controls, inspect: async (id, signal) => {
        const history = await ctx.sessionController.inspect(workerSessionId(id) as SessionId, signal)
        return history.events.slice(history.inheritedEventCount ?? 0)
      } })
      this.loom = new LoomWorkspace({ workerRunning: ticket => this.executor.running(ticket), store, controls, sources, artifacts, quietDrafts, mail: this.feishuAssistant.mail,
        meetings: this.meetings, delegations: this.delegations, settings: this.settings, progress: this.progress, resultDelivery: this.resultDelivery, codexHistory: this.codexHistory, codexDaily: this.codexDaily, deviceSync: this.deviceSync, feishuSync: this.feishuSync,
        commands, health: () => this.health, configured: () => setup.configured(), deployment: () => setup.deployment, syncPort: () => ctx.webServer.port })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => this.receive(trigger),
        cardAction: event => this.closing() ? 'filtered' : this.feishuAssistant.receiveCard(event) }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources, controls, artifacts, resultDelivery: this.resultDelivery, meetings: this.meetings,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize(revalidateControls)
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      for (const dispose of this.disposers.reverse()) dispose()
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult {
    if (this.closing()) throw new Error('Orchestrator is stopping')
    const group = groupWorkspace(this.store.settings())
    if (group) {
      if (trigger.source !== 'feishu' || trigger.actor.source !== 'feishu' || trigger.meta.direct === true || trigger.meta.chatId !== group.chatId
        || trigger.channel?.source !== 'feishu' || trigger.channel.address.chatId !== trigger.meta.chatId || trigger.channel.address.messageId !== trigger.meta.messageId
        || !Number.isFinite(Date.parse(trigger.at)) || Date.parse(trigger.at) < Date.parse(group.since)) return 'filtered'
      // This stamp is assigned by trusted intake, never inferred from message text or model output.
      const previous = this.store.triggers.get(trigger.id)
      if (previous) return 'duplicate'
      trigger = { ...trigger, meta: { ...trigger.meta, loomSpace: group.spaceId } }
      if (!this.sources.scope({ source: trigger.source, meta: trigger.meta }).listened) return 'filtered'
      if (!trigger.human || !groupMaster(group, trigger.actor.id)) {
        if (!trigger.human) return 'filtered'
        // Preserve discussion as source material without evaluating, waking workers or replying.
        trigger = { ...trigger, meta: { ...trigger.meta, groupContextOnly: true } }
        this.store.atomic(() => { this.store.triggers.save(trigger); this.store.triggers.saveDisposition(trigger.id, { fanout: [], at: new Date().toISOString() }) })
        return 'stored'
      }
    } else if (trigger.meta.loomSpace) return 'filtered'
    return this.meetings.receive(trigger) ?? this.feishuAssistant.receive(trigger) ?? this.passes.receive(trigger)
  }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(revalidateControls: () => void): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.executor.install()
    this.controls.recover()
    await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // Recording grants bind the verified bot identity. Do not read them before Setup resolves it.
    // Revalidate after source synchronization and before any worker or delivery loop resumes.
    revalidateControls()
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, controls: this.controls, loom: this.loom, health, machine, masterId, ready, sourceLinks,
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    await this.deviceSync?.idle()
    await this.feishuSync?.idle()
    try {
      this.assessor.stop()
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.controls.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}

/** Authorized async product commands and read models shared by HTTP, Feishu and desktop adapters. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { key, latestReport, threadKey } from '../core/index.ts'
import type { Decision, Thread, Ticket, Trigger, TriggerDisposition } from '../core/index.ts'
import { DelegationInput } from '../app/delegations.ts'
import type { GroupRequestFeedback, LoomArtifact, LoomArtifactRow, LoomCatalogHit, LoomCatalogPage, LoomCatalogSource, LoomDelegation, LoomProgress, LoomSnapshot, LoomTask, LoomTaskDetail, LoomTaskRow } from '../app/loom-types.ts'
import { normalizeSearch, recordSearchLabel, searchRank } from '../app/loom-search.ts'
import { RuleSchema, SettingsSchema, policyVersion, settingsPolicy, policyEffects } from '../policy.ts'
import type { Rule, Settings } from '../policy.ts'
import { FeishuMemberNames, readFeishuMembers } from '../sources/feishu-members.ts'
import { feishuSettings, feishuKind } from '../sources/feishu.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { changeControl } from './controls.ts'
import { groupWorkspace, GroupMasterSchema, GroupWorkspaceSchema } from '../group-mode.ts'
import type { FeishuWire } from './feishu.ts'
import { asrInfo } from '../audio.ts'
import { projectTaskProgress } from '../app/task-progress.ts'
import type { ProgressEvent } from '../app/task-progress.ts'
import type { AsyncTaskRuntime } from './runtime.ts'
import { AccessDenied, ProductAccess } from './access.ts'
import type { SettingsRecord } from './access.ts'
import type { ArtifactManifest, DurableArtifacts } from './artifacts.ts'
import type { DurableResults } from './results.ts'
import type { DurableMeetings } from './meetings.ts'
import { control } from './controls.ts'
import { hash } from './hash.ts'
import { KV } from '../kv.ts'
import { specialistRoster, specialistView, type SpecialistBinding } from '../worker-team.ts'
import { StateConflict } from './ports.ts'
import { Reconciliation, reconcileOutcome } from './recovery.ts'
import type { StateScope, StateStore, StateTransaction } from './ports.ts'
import type { FeishuSignal } from './signals.ts'
import type { WorkspaceMemory } from './workspace-memory.ts'
import type { GroupHistory } from './group-history.ts'
import type { DeadlineRequests } from './deadlines.ts'
import { parseTaskIntervention } from './task-material.ts'
import { requestsRunner } from '../execution/company.ts'
import { defaultWorkFrequency, workFrequencies } from '../work-frequency.ts'
import { recordFrequencyChange, WorkSignalReviewSchema } from './work-frequency.ts'
import { needsFinalWorkerReport, taskNextStep, unfinishedWorkerTurn } from './worker-turn.ts'
import { acceptedRequest, clarificationRequest, groupRequestFeedbackKey, namedGroupRequest } from './group-request.ts'
import type { SharedContext } from './shared-context.ts'
import type { CodexWorkers } from './codex-workers.ts'
import { personalAgentNames, type PersonalAgent } from '../personal-agent.ts'

export interface ProductOptions { workerTeam?: boolean; codexWorker?: CodexWorkers; workspaceMemory?: WorkspaceMemory; groupHistory?: GroupHistory; deadlines?: DeadlineRequests; sharedContext?: SharedContext; store: StateStore; scope: StateScope; access: ProductAccess; runtime: AsyncTaskRuntime; artifacts: DurableArtifacts; results?: DurableResults; meetings?: DurableMeetings; wire?: FeishuWire; health?(): { id: string; state: string }[]; recover?(ticketId: string): Promise<void> }
const localAgent = (agent: PersonalAgent = 'codex') => ({ id: `${agent}-worker`, label: `本机 ${personalAgentNames[agent]}` })
const rev = z.number().int().nonnegative()
/** Product boundary with explicit authenticated actor, bounded reads and atomic versioned writes. */
export class StateProduct {
  private readonly memberNames = new FeishuMemberNames()
  private readonly snapshotKey = randomUUID()
  constructor(readonly options: ProductOptions) {}
  private tx<T>(work: (tx: StateTransaction) => Promise<T>) { return this.options.store.transaction(this.options.scope, work) }
  private health() {
    const { runtime, health } = this.options
    return [{ id: 'runtime', state: runtime.health.get()?.state ?? 'starting' }, { id: 'jobs', state: runtime.jobsHealth.get()?.state ?? 'starting' }, ...health?.() ?? []]
  }
  async snapshotVersion(tx: StateTransaction, actor: string) {
    await this.options.access.user(tx, actor)
    return hash([this.snapshotKey, actor, await tx.workbenchState(), this.health(), this.memberNames.snapshotVersion()])
  }
  async snapshot(actor: string, after = ''): Promise<LoomSnapshot & { next?: string }> {
    const { access } = this.options
    const snapshot = await this.tx<LoomSnapshot & { next?: string }>(async tx => {
      const config = await access.user(tx, actor), settings = config.settings, source = feishuSettings(config.registry)
      const { rows, next } = await this.ticketPage(tx, after, true)
      const held = await this.heldTickets(tx), now = await tx.now(), tasks: LoomTask[] = [], artifacts: LoomArtifact[] = []
      const clarifications = new Map<string, string>()
      for (const row of rows) {
        const ticket = await this.visibleTicket(tx, actor, row.id)
        if (!ticket) continue
        if (!ticket.ended && ticket.attention?.requesterOnly) clarifications.set(ticket.id, ticket.attention.question)
        tasks.push(await this.taskDto(tx, ticket, held, now, { actor, config }))
        const manifest = await this.authorizedManifest(tx, actor, ticket.id)
        if (manifest) artifacts.push(this.artifactDto(manifest, ''))
      }
      const { deadlines, pending } = await this.taskDeadlines(tx, actor)
      for (const { ticketId, deadline } of deadlines) {
        const task = tasks.find(task => task.id === ticketId)
        if (task) task.deadline = deadline
      }
      tasks.push(...pending)
      const events = await this.events(tx, actor, new Map(deadlines.map(item => [item.triggerId, item])), clarifications)
      const resultReceipts: LoomSnapshot['resultDeliveries'] = []
      for (const row of await tx.scan<LoomSnapshot['resultDeliveries'][number]>('kv', { relation: 'results.receipt', recent: true, limit: 100 })) {
        try { await access.ticket(tx, actor, row.value.ticketId) } catch (error) { if (error instanceof AccessDenied) continue; throw error }
        resultReceipts.push(row.value)
      }
      let workerTeam: LoomSnapshot['workerTeam']
      if (this.options.workerTeam) {
        const local = new Map<string, { id: string; label: string }>()
        const selected = await this.options.codexWorker?.selectedAgent(tx)
        if (selected) {
          const worker = localAgent(selected)
          local.set(worker.id, worker)
        }
        for (const task of tasks) {
          if (!task.completed && task.intervention?.codexWorker && task.specialist) {
            const { id, label } = task.specialist
            local.set(id, { id, label })
          }
        }
        workerTeam = [...specialistRoster, ...local.values()]
      }
      return { identity: { uid: actor, tenantKey: config.installation.tenantKey }, at: new Date(await tx.now()).toISOString(), paused: settings.paused, mode: settings.eval.mode,
        model: settings.executor.model?.model ?? 'Harness default',
        workspace: this.workspace(config, actor),
        automation: { revision: config.row.value.revision, maxWorkers: settings.executor.maxWorkers, timeoutSeconds: settings.eval.timeoutSeconds,
          ...(config.group && { workFrequency: settings.eval.workFrequency ?? defaultWorkFrequency }) },
        delivery: this.options.results ? (await this.options.results.viewIn(tx, actor)).setting : { mode: config.group ? 'feishu' : 'default', effectiveMode: 'feishu', revision: 0 }, resultDeliveries: resultReceipts,
        connection: { appId: config.installation.appId, name: config.installation.name, cardsEnabled: source.cardsEnabled, draftsEnabled: source.draftsEnabled,
          mailProvider: config.group ? 'unavailable-in-group' : 'configured-by-owner', chats: source.chats.map(chat => ({ ...chat, name: chat.name ?? chat.chatId })),
          health: this.health() },
        ...(workerTeam && { workerTeam }), tasks, artifacts, drafts: [], events, policyRevision: config.row.value.revision,
        delegations: this.delegations(settings, actor, tasks), rules: settings.policy.rules.filter(rule => !rule.delegation).map(rule => ({ id: rule.id, name: rule.name, enabled: rule.enabled, text: rule.instruction })),
        deliveries: [], ...(this.options.meetings && config.group ? { recordings: await this.options.meetings.list(tx, actor) } : {}), ...(next && { next }) }
    })
    this.nameEvents(snapshot.workspace, snapshot.connection.appId, snapshot.events)
    return snapshot
  }
  private workspace(config: Awaited<ReturnType<ProductAccess['user']>>, actor: string): NonNullable<LoomSnapshot['workspace']> {
    const { settings } = config
    return { mode: config.group ? 'group' : 'personal', operator: config.installation.operator, revision: config.row.value.revision, scopeFixed: true, canManage: actor === config.installation.operator,
      ...(this.options.workspaceMemory && config.group ? { memoryAvailable: true } : {}),
      ...(this.options.groupHistory && config.group && settings.sources.feishu?.enabled ? { historyAvailable: true } : {}),
      ...(this.options.codexWorker && config.group && { codexWorkerAvailable: true, codexWorkerCanManage: config.group.operator === actor }),
      ...(config.group ? { group: { chatId: config.group.chatId, name: config.group.name, masters: config.group.masters } } : {}) }
  }
  private nameEvents(workspace: LoomSnapshot['workspace'], appId: string, events: LoomSnapshot['events']) {
    const group = workspace?.group, wire = this.options.wire
    if (group && wire) {
      const scope = JSON.stringify([appId, this.options.scope.spaceId, group.chatId])
      const members = async () => (await readFeishuMembers(group.chatId, args => wire.lark(args, AbortSignal.timeout(10_000)))).users
      for (const event of events) {
        if (event.chat === group.chatId && !event.direct && event.actor)
          event.actorName = this.memberNames.lookup(scope, event.actor, members) ?? group.masters.find(person => person.id === event.actor)?.name
      }
    }
  }
  private async ticketPage(tx: StateTransaction, after: string, includeActive = false) {
    const before = after ? z.object({ at: z.string().max(40), id: z.string().min(1).max(2048) }).strict().parse(JSON.parse(Buffer.from(after, 'base64url').toString('utf8'))) : undefined
    const rows = await tx.scan<Ticket>('ticket', { recent: true, before, limit: 100 })
    // Include active assignments even when their ticket predates the first history page.
    const visibleRows = new Map(rows.map(row => [row.id, row]))
    if (includeActive && this.options.workerTeam && !before && rows.length === 100) {
      let cursor: string | undefined
      do {
        const active = await tx.scan<Ticket>('ticket', { active: true, after: cursor, limit: 100 })
        for (const row of active) if (!row.value.ended) visibleRows.set(row.id, row)
        cursor = active.length === 100 ? active.at(-1)!.id : undefined
      } while (cursor)
    }
    const next = rows.length === 100 ? Buffer.from(JSON.stringify({ at: rows.at(-1)!.at, id: rows.at(-1)!.id })).toString('base64url') : undefined
    return { rows: [...visibleRows.values()], next }
  }
  private async heldTickets(tx: StateTransaction) {
    const ids = new Set<string>()
    for (const job of await tx.jobs.list<{ ticketId?: string }>(1000)) {
      if (job.held && job.value?.ticketId) ids.add(job.value.ticketId)
    }
    return ids
  }
  private async visibleTicket(tx: StateTransaction, actor: string, id: string) {
    try { return await this.options.access.ticket(tx, actor, id) }
    catch (error) { if (!(error instanceof AccessDenied)) throw error }
  }
  private async readManifest(tx: StateTransaction, id: string, version?: number) {
    const head = version ?? (await tx.get<number>('artifact-head', id))?.value
    if (head) return (await tx.get<ArtifactManifest>('artifact-version', `${id}/${String(head).padStart(12, '0')}`))?.value
  }
  private async allowedManifest(tx: StateTransaction, actor: string, manifest: ArtifactManifest | undefined) {
    if (!manifest) return
    try { await this.options.access.artifactSources(tx, actor, manifest); return manifest }
    catch (error) { if (!(error instanceof AccessDenied)) throw error }
  }
  private async authorizedManifest(tx: StateTransaction, actor: string, id: string, version?: number) {
    return this.allowedManifest(tx, actor, await this.readManifest(tx, id, version))
  }
  private taskDto(tx: StateTransaction, ticket: Ticket, held: ReadonlySet<string>, now: number, detail: { actor: string; config: Awaited<ReturnType<ProductAccess['user']>> }): Promise<LoomTask>
  private taskDto(tx: StateTransaction, ticket: Ticket, held: ReadonlySet<string>, now: number, detail: false): Promise<LoomTaskRow>
  private async taskDto(tx: StateTransaction, ticket: Ticket, held: ReadonlySet<string>, now: number, detail: false | { actor: string; config: Awaited<ReturnType<ProductAccess['user']>> }): Promise<LoomTaskRow | LoomTask> {
    const state = (await control(tx, ticket.id)).value, assignment = ticket.assignments.at(-1), report = latestReport(ticket)
    const needsFinal = await needsFinalWorkerReport(tx, ticket)
    const waiting = assignment?.report?.state === 'waiting' || needsFinal
    let specialist: LoomTask['specialist']
    let executionState: LoomTask['executionState'] = held.has(ticket.id) || waiting ? 'waiting' : assignment?.state === 'running' ? 'running' : 'queued'
    const target = ticket.execution?.target
    if (target?.kind === 'codex-worker') {
      specialist = { ...localAgent(target.agent), assigned: true }
      if (!ticket.ended && !held.has(ticket.id)) executionState = await this.options.codexWorker?.progress(tx, ticket.id) ?? 'waiting'
    } else if (this.options.workerTeam) {
      const saved = (await tx.get<SpecialistBinding>('kv', KV.workerTeam.binding(ticket.id)))?.value
      if (saved || !ticket.ended) {
        const origin = saved ? undefined : (await tx.get<Trigger>('trigger', ticket.origin.triggerId))?.value
        specialist = specialistView(ticket, typeof origin?.meta.recordingId === 'string', saved, origin?.text)
        if (!ticket.ended && !held.has(ticket.id)) {
          const lease = saved && await tx.leases.current('worker-' + ticket.id)
          executionState = lease && lease.until > now ? 'running' : waiting ? 'waiting' : 'queued'
        }
      }
    }
    const nextStep = taskNextStep(ticket, needsFinal)
    const intervention = assignment && { waiting: !ticket.ended && (waiting || ['blocked', 'failed'].includes(assignment.report?.state ?? '')),
      ...(nextStep && { nextStep }),
      ...(target?.kind === 'codex-worker' && { codexWorker: true as const }),
      ...(ticket.ended?.by === 'human' && ticket.ended.outcome === 'completed' && { manualCompletion: true }) }
    const blocked = held.has(ticket.id) || ['failed', 'blocked'].includes(assignment?.report?.state ?? '')
    const row: LoomTaskRow = { ...(specialist ? { specialist } : {}), ...(intervention && { intervention }), id: ticket.id, title: ticket.title,
      description: ticket.mandate.scope, status: ticket.ended ? 'ended' : blocked ? 'blocked' : 'open',
      updatedAt: Date.parse(report?.at ?? ticket.createdAt), summary: report?.summary ?? '',
      completed: !!ticket.ended && ticket.ended.outcome === 'completed', executionState,
      ruleIds: ticket.mandate.basis.rules ?? [], control: { mode: state.mode } }
    if (!detail) return { ...row, summary: row.summary.slice(0, 180) }
    const runner = target?.kind === 'runner'
    const original = runner ? (await tx.get<Trigger>('trigger', ticket.origin.triggerId))?.value : undefined
    const sharedContextAvailable = await this.options.sharedContext?.available(tx, detail.actor, ticket, detail.config)
    return { ...row, ...(sharedContextAvailable && { sharedContextAvailable: true }),
      ...(ticket.ended && { outcome: ticket.ended.outcome }), createdAt: Date.parse(ticket.createdAt),
      control: { mode: state.mode, revision: state.revision, pending: state.operations.length },
      intervention: assignment && intervention ? { ...intervention, assignment: assignment.id,
        ...(!ticket.ended && held.has(ticket.id) && { recoveryRequired: true }), runner,
        useServerByDefault: runner && !requestsRunner(ticket, original), materialCount: ticket.inputs.filter(input => input.kind === 'material').length } : undefined }
  }
  private async taskDeadlines(tx: StateTransaction, actor: string) {
    const deadlines = (await this.options.deadlines?.list(tx, actor) ?? []).map(({ triggerId, ticketId, scheduledAt, ...item }) => {
      const { id, original, title, at, quote, question, questionId, prompt, dueAt, confirmedVia, url } = item
      return { triggerId, ticketId, deadline: { id, title, original, at, quote, question, questionId, prompt,
        scheduledAt: scheduledAt ?? (!ticketId ? dueAt : undefined), dueAt, confirmedVia, url } }
    })
    const pending: LoomTask[] = deadlines.filter(item => !item.ticketId).map(({ deadline }) => ({
      id: deadline.id, title: deadline.title, description: deadline.original, deadline, awaitingDeadline: !deadline.scheduledAt, deadlinePending: true,
      status: 'open', completed: false, executionState: 'queued', createdAt: Date.parse(deadline.at), updatedAt: Date.parse(deadline.at),
      summary: '', ruleIds: [], control: { mode: 'agent', revision: 0, pending: 0 },
    }))
    return { deadlines, pending }
  }
  private async events(tx: StateTransaction, actor: string, bySource: Map<string, Awaited<ReturnType<StateProduct['taskDeadlines']>>['deadlines'][number]>,
    clarifications: ReadonlyMap<string, string>, sources?: ReadonlyMap<string, string>) {
    const { access } = this.options
    const config = await access.user(tx, actor)
    const signalRows = await tx.scan<FeishuSignal>('audit', { relation: 'signal.feishu', recent: true, limit: 100 })
    const signals = new Map(signalRows.map(row => [row.value.triggerId, row.value.kind]))
    const triggers = await tx.scan<Trigger>('trigger', { recent: true, limit: 100 }), events: LoomSnapshot['events'] = []
    const threads = new Map<string, Thread | undefined>()
    for (const row of triggers) {
      if (row.value.meta.deadlineRequest || sources && !sources.has(row.id) && signals.get(row.id) !== 'attachment') continue
      try { await access.source(tx, actor, row.value) } catch (error) { if (error instanceof AccessDenied) continue; throw error }
      const disposition = (await tx.get<TriggerDisposition & { contextOnly?: boolean }>('disposition', row.id))?.value
      const decision = disposition?.decisionId ? (await tx.get<Decision>('decision', disposition.decisionId))?.value : undefined
      const ref = row.value.threads[0], inputKind = signals.get(row.id)
      let processing: LoomSnapshot['events'][number]['processing'], batched = (decision?.triggerIds?.length ?? 0) > 1
      if (ref && !decision && disposition && !disposition.contextOnly && !disposition.filtered && !disposition.fanout.length) {
        const id = threadKey(ref)
        if (!threads.has(id)) threads.set(id, (await tx.get<Thread>('thread', id))?.value)
        const thread = threads.get(id)
        if (thread?.evaluating?.triggerIds.includes(row.id)) {
          processing = 'evaluating'
          batched = thread.evaluating.triggerIds.length > 1
        } else if (thread?.pending.includes(row.id)) processing = 'queued'
      }
      const deadline = bySource.get(row.id)
      let requestFeedback: GroupRequestFeedback | undefined
      if (config.group && !deadline && namedGroupRequest(row.value, config.installation.name)) {
        const question = decision?.ticketId && clarifications.get(decision.ticketId)
        requestFeedback = question ? clarificationRequest(question) : decision?.kind === 'accept' ? acceptedRequest
          : (await tx.get<GroupRequestFeedback>('source-state', groupRequestFeedbackKey(row.id)))?.value
      }
      events.push({ id: row.id, text: row.value.text, at: row.value.at, chat: String(row.value.meta.chatId ?? ''), direct: row.value.meta.direct === true,
        ...(requestFeedback && { requestFeedback }),
        ...(deadline ? { receivedDeadline: true } : {}), ...(decision?.strength === 'explicit' && !row.value.meta.recordingId ? { explicitRequest: true } : {}),
        ...(decision?.kind === 'ignore' && decision.audit?.workSignal === true ? { workSignal: true } : {}),
        actor: typeof row.value.meta.groupSignalSender === 'string' ? row.value.meta.groupSignalSender : row.value.actor.id,
        contextOnly: disposition?.contextOnly === true, ...(row.value.meta.historyImport ? { importedHistory: true } : {}), observed: !decision || decision.audit?.would_accept === true,
        decision: decision?.kind, processing, ...(inputKind && inputKind !== 'message' ? { inputKind } : {}), ...(batched ? { batched } : {}),
        taskIds: [...new Set([...disposition?.fanout ?? [], ...decision?.ticketId ? [decision.ticketId] : [], ...deadline ? [deadline.ticketId ?? deadline.deadline.id] : []])] })
    }
    return events
  }
  private artifactDto(manifest: ArtifactManifest, body: string): LoomArtifact {
    return { subject: manifest.subject, kind: manifest.kind, title: manifest.title, version: manifest.version, body, hash: manifest.body.sha256,
      author: manifest.author, at: manifest.at, sources: manifest.sources, ...(manifest.editedBy ? { editedBy: manifest.editedBy, editedVia: 'loom' } : {}),
      ...(manifest.filename ? { filename: manifest.filename } : {}), ...(manifest.file ? { file: manifest.file } : {}) }
  }
  private artifactRow({ subject, kind, title, version, body, author, at, filename }: ArtifactManifest): LoomArtifactRow {
    return { subject, kind, title, version, hash: body.sha256, author, at, ...(filename && { filename }) }
  }
  async catalog(actor: string, after = ''): Promise<LoomCatalogPage> {
    return this.tx(async tx => {
      const config = await this.options.access.user(tx, actor)
      const { rows, next } = await this.ticketPage(tx, after, true)
      const held = await this.heldTickets(tx), now = await tx.now(), tasks: LoomTaskRow[] = [], artifacts: LoomArtifactRow[] = []
      for (const { id } of rows) {
        const ticket = await this.visibleTicket(tx, actor, id)
        if (!ticket) continue
        tasks.push(await this.taskDto(tx, ticket, held, now, false))
        const manifest = await this.authorizedManifest(tx, actor, id)
        if (manifest) artifacts.push(this.artifactRow(manifest))
      }
      if (!after) {
        for (const { id, title, description, updatedAt, summary, status, completed, executionState, ruleIds, control, awaitingDeadline, deadlinePending }
          of (await this.taskDeadlines(tx, actor)).pending) {
          tasks.push({ id, title, description, updatedAt, summary, status, completed, executionState, ruleIds, control: { mode: control.mode }, awaitingDeadline, deadlinePending })
        }
      }
      const subjects = new Set(artifacts.map(artifact => artifact.subject))
      const receipts = subjects.size ? await tx.scan<LoomSnapshot['resultDeliveries'][number]>('kv', { relation: 'results.receipt', recent: true, limit: 100 }) : []
      const resultDeliveries = receipts.flatMap(({ value: { ticketId, version, status } }) => subjects.has(ticketId) ? [{ ticketId, version, status }] : [])
      const delegations = config.settings.policy.rules.flatMap(rule => rule.delegation?.owner === actor ? [{ id: rule.id, title: rule.name }] : [])
      return { workspace: this.workspace(config, actor), paused: config.settings.paused, tasks, artifacts, delegations, drafts: [], resultDeliveries, next }
    })
  }
  async catalogSearch(actor: string, query: string, label: string, after = '') {
    return this.tx(async tx => {
      await this.options.access.user(tx, actor)
      const { rows, next } = await this.ticketPage(tx, after)
      const hits: LoomCatalogHit[] = []
      const taskLabel = recordSearchLabel('task', label)
      for (const { value } of rows) {
        const taskRank = searchRank(query, value.title, taskLabel, value.mandate.scope)
        const manifest = await this.readManifest(tx, value.id)
        const title = manifest?.title || manifest?.filename || '未命名交付物', draft = manifest?.kind === 'draft'
        const docRank = manifest && searchRank(query, title, recordSearchLabel('doc', label, draft), manifest.filename)
        if ((taskRank === undefined && docRank === undefined) || !await this.visibleTicket(tx, actor, value.id)) continue
        if (taskRank !== undefined) hits.push({ kind: 'task', id: value.id, title: value.title, rank: taskRank })
        if (docRank !== undefined && await this.allowedManifest(tx, actor, manifest))
          hits.push({ kind: 'doc', id: value.id, title, rank: docRank, ...(draft && { draft }) })
      }
      if (!after) for (const { id, title, description } of (await this.taskDeadlines(tx, actor)).pending) {
        const rank = searchRank(query, title, taskLabel, description)
        if (rank !== undefined) hits.push({ kind: 'task', id, title, rank })
      }
      return { hits: hits.sort((a, b) => a.rank - b.rank).slice(0, 8), next }
    })
  }
  async catalogSources(actor: string): Promise<LoomCatalogSource[]> {
    const { events, workspace, appId, hashes } = await this.tx(async tx => {
      const config = await this.options.access.user(tx, actor), hashes = new Map<string, string>()
      let cursor = ''
      do {
        const { rows, next } = await this.ticketPage(tx, cursor)
        for (const { id } of rows) {
          const candidate = await this.readManifest(tx, id)
          const manifest = candidate && await this.visibleTicket(tx, actor, id) && await this.allowedManifest(tx, actor, candidate)
          for (const source of manifest?.sources ?? []) hashes.set(source.triggerId, source.hash)
        }
        cursor = next ?? ''
      } while (cursor)
      const events = await this.events(tx, actor, new Map(), new Map(), hashes)
      return { events, workspace: this.workspace(config, actor), appId: config.installation.appId, hashes }
    })
    this.nameEvents(workspace, appId, events)
    return events.map(event => ({ event, hash: hashes.get(event.id) }))
  }
  async taskDetail(actor: string, id: string, artifactVersion?: number): Promise<LoomTaskDetail> {
    return this.tx(async tx => {
      const config = await this.options.access.user(tx, actor)
      const { deadlines, pending } = await this.taskDeadlines(tx, actor)
      const scheduled = deadlines.find(item => item.ticketId === id || item.deadline.id === id)
      const ticketId = scheduled?.ticketId ?? id
      const ticket = await this.visibleTicket(tx, actor, ticketId)
      const task = ticket ? await this.taskDto(tx, ticket, await this.heldTickets(tx), await tx.now(), { actor, config }) : pending.find(task => task.id === id)
      if (!task) throw new AccessDenied('Task is unavailable')
      if (ticket && scheduled) task.deadline = scheduled.deadline
      if (artifactVersion && (!ticket || !await this.authorizedManifest(tx, actor, ticket.id, artifactVersion)))
        throw new AccessDenied('Artifact version is unavailable')
      const manifest = ticket && await this.authorizedManifest(tx, actor, ticket.id)
      return { workspace: this.workspace(config, actor), paused: config.settings.paused, task, ...(manifest && { artifact: this.artifactRow(manifest) }) }
    })
  }
  async artifact(actor: string, id: string, version?: number) {
    const value = await this.options.artifacts.read(actor, id, version)
    return this.artifactDto(value.manifest, value.bytes.toString('utf8'))
  }
  async progress(actor: string, ticketId: string): Promise<LoomProgress> {
    return this.tx(async tx => {
      const ticket = await this.options.access.ticket(tx, actor, ticketId), fence = (await control(tx, ticketId)).value, assignment = ticket.assignments.at(-1)
      const rows = await tx.scan<ProgressEvent>('progress', { relation: ticketId, recent: true, limit: 1000 })
      const jobs = (await tx.jobs.list(1000)).filter(job => (job.value as { ticketId?: string }).ticketId === ticketId && job.held)
      const recovery = (await tx.get<{ state: string }>('grant', `native-recovery-status/${ticketId}`))?.value
      const reasons: Record<string, string> = { alive: '旧计算进程仍在运行；不会并行恢复同一任务。', unverifiable: '无法核验旧计算进程是否退出；需在原主机或由受信监督程序确认。',
        unsafe: '持久日志或执行结果需要核查；不会自动重放。', operations: '存在未确认的外部操作；先核对回执再恢复。', authorization: '任务来源或授权已变化；恢复被阻止。', control: '保持人工控制或暂停状态；不会自动接续。' }
      const stop = await tx.jobs.get('control.stop', ticketId)
      const detail = stop?.held === 'runner-receipt-pending' || recovery?.state === 'runner-receipt-pending' && stop?.held
        ? 'Runner 有未确认的执行结果。请等设备重新连接并核查回执。'
        : jobs.length ? reasons[recovery?.state ?? ''] ?? '后台作业已挂起，等待核查；不会自动重复执行。' : undefined
      const view = { mode: fence.mode, drained: fence.drained, detail,
        history: fence.history.map(item => ({ ...item, at: new Date(item.at).toISOString() })),
        operations: fence.operations.map(op => ({ ...op, name: 'managed', startedAt: new Date(op.at).toISOString() })) }
      const result = projectTaskProgress(ticket, rows.map(row => row.value), view)
      if (fence.mode === 'agent' && await needsFinalWorkerReport(tx, ticket)) {
        result.phase = 'waiting'; result.label = unfinishedWorkerTurn
      }
      const decision = (await tx.get<Decision>('decision', ticket.decisionId))?.value
      const signal = WorkSignalReviewSchema.safeParse(decision?.audit?.workFrequency)
      if (signal.success) {
        let visible = true
        for (const { id, quote } of signal.data.evidence) {
          const source = (await tx.get<Trigger>('trigger', id))?.value
          if (!source || !source.text.includes(quote)) { visible = false; break }
          try { await this.options.access.source(tx, actor, source) }
          catch (error) {
            if (!(error instanceof AccessDenied)) throw error
            visible = false; break
          }
        }
        if (visible) result.workSignal = signal.data
      }
      if (stop?.held && ['taking_over', 'pausing'].includes(fence.mode)) result.label = '停止状态待核查'
      if (jobs.length && fence.mode === 'agent') { result.phase = 'blocked'; result.label = '等待后台作业核查'; result.unavailable = view.detail }
      return result
    })
  }
  private delegations(settings: Settings, actor: string, tasks: LoomTask[]): LoomDelegation[] {
    return settings.policy.rules.flatMap(rule => rule.delegation?.owner === actor ? [{ id: rule.id, title: rule.name, description: rule.instruction,
      enabled: rule.enabled, mode: rule.delegation.mode, chatIds: rule.delegation.chatIds, keywords: rule.delegation.keywords,
      ...(rule.delegation.codex ? { codex: rule.delegation.codex } : {}), ...(rule.delegation.meeting ? { meeting: rule.delegation.meeting } : {}),
      createdAt: rule.delegation.createdAt, updatedAt: rule.delegation.updatedAt, available: true,
      scopes: rule.delegation.chatIds.map(chatId => ({ chatId, name: chatId })), taskIds: tasks.filter(task => task.ruleIds.includes(rule.id)).map(task => task.id) }] : [])
  }
  private async save(tx: StateTransaction, actor: string, expected: number, settings: Settings, frequencyOnly = false) {
    const config = await this.options.access.user(tx, actor), current = config.row
    if (current.value.revision !== expected) throw new StateConflict('Settings version changed')
    const record: SettingsRecord = { revision: expected + 1, settings: SettingsSchema.parse(settings), at: new Date(await tx.now()).toISOString(), actor,
      ...(frequencyOnly && { contextRevision: config.contextRevision }) }
    await tx.put('settings', 'current', record, current.revision)
    await recordFrequencyChange(tx, config.settings.eval.workFrequency ?? defaultWorkFrequency,
      record.settings.eval.workFrequency ?? defaultWorkFrequency, record.at, record.revision)
    await tx.put('settings', `version/${String(record.revision).padStart(12, '0')}`, record, 0)
    const updatedGroup = groupWorkspace(record.settings)
    for (const member of config.group?.masters ?? []) {
      if (updatedGroup?.masters.some(person => person.id === member.id)) continue
      const key = 'memory-revoked/' + member.id, row = await tx.get('personal-memory', key)
      await tx.put('personal-memory', key, record.at, row?.revision ?? 0)
    }
    await tx.put('audit', `settings/${randomUUID()}`, { actor, at: record.at, revision: record.revision, from: policyVersion(config.settings), to: policyVersion(settings) }, 0)
    if (frequencyOnly) return { revision: record.revision, message: '本群工作频率已保存，从新消息起生效。' }
    const registry = new SourceRegistry(() => record.settings); registry.register(feishuKind)
    const policy = settingsPolicy(record.settings, registry), active = await tx.scan<Ticket>('ticket', { active: true, limit: 1000 })
    if (active.length === 1000) throw new StateConflict('Revalidate active tasks in an explicit batch before changing this large workspace')
    for (const row of active) if (!policy.revalidate(row.value.mandate)) {
      const fence = await control(tx, row.id)
      if (fence.value.mode === 'agent') await changeControl(tx, row.id, fence.value.revision, 'pause', actor)
    }
    if (policyVersion(config.settings) !== policy.version) {
      const scopeFor = (value: Settings) => { const registry = new SourceRegistry(() => value); registry.register(feishuKind); return registry }
      const effects = policyEffects(active.map(row => row.value), config.settings, record.settings, scopeFor)
      await tx.jobs.enqueue('policy.changed', String(record.revision), { from: policyVersion(config.settings), to: policy.version, effects: [...effects] })
    }
    return { revision: record.revision, message: '配置已保存；后续执行将使用当前授权。' }
  }
  async delegation(actor: string, id: string | undefined, body: unknown, toggle = false) {
    const input = toggle ? z.object({ revision: rev, enabled: z.boolean() }).strict().parse(body)
      : DelegationInput.extend({ revision: rev, requestId: z.uuid().optional() }).strict().parse(body)
    const creationId = 'requestId' in input && typeof input.requestId === 'string' ? input.requestId : undefined
    const result = await this.tx(async tx => {
      const config = await this.options.access.user(tx, actor), settings = structuredClone(config.settings), at = new Date(await tx.now()).toISOString()
      const old = id ? settings.policy.rules.find(rule => rule.id === id) : undefined
      if (id && (!old?.delegation || old.delegation.owner !== actor)) throw new AccessDenied('Delegation is unavailable')
      if (!id && (toggle || !('requestId' in input) || !input.requestId)) throw new Error('Creation requestId required')
      const ruleId = id ?? `loom-delegate-${key('standing', creationId!).slice(0, 20)}`
      if (!id && await tx.get('kv', KV.delegations.removed(ruleId))) throw new StateConflict('该委托已删除，请重新打开新建表单。')
      if (!old && settings.policy.rules.filter(rule => rule.delegation?.owner === actor).length >= 20) throw new Error('At most 20 delegations per owner')
      let rule: Rule
      if (toggle) rule = { ...old!, enabled: input.enabled, delegation: { ...old!.delegation!, updatedAt: at, ...(input.enabled ? { since: at } : {}) } }
      else {
        const fields = DelegationInput.parse(input)
        if (fields.codex && (!fields.codexConsent || config.group) || fields.meeting && (!fields.meetingConsent || !config.group || fields.meeting.provider !== asrInfo().provider)) throw new AccessDenied('Delegation connector consent or mode is invalid')
        if (fields.chatIds.some(chatId => !feishuSettings(config.registry).chats.some(chat => chat.chatId === chatId && chat.listen === 'all'))
          || config.group && fields.chatIds.some(chatId => chatId !== config.group!.chatId)) throw new AccessDenied('Delegation source is not authorized')
        if (old && (!!old.delegation?.codex !== !!fields.codex || !!old.delegation?.meeting !== !!fields.meeting)) throw new StateConflict('Cannot change delegation source type')
        rule = RuleSchema.parse({ id: ruleId, name: fields.title, instruction: fields.description ?? fields.title, enabled: fields.enabled,
          delegation: { owner: actor, ...(config.group ? { groupSpace: config.group.spaceId } : {}), chatIds: fields.chatIds, keywords: fields.keywords, mode: fields.mode,
            ...(fields.codex ? { codex: fields.codex } : {}), ...(fields.meeting ? { meeting: fields.meeting } : {}), createdAt: old?.delegation?.createdAt ?? at,
            updatedAt: at, since: at, requestId: old?.delegation?.requestId ?? creationId!, initialHash: key(JSON.stringify(fields)) } })
      }
      const existing = settings.policy.rules.find(value => value.id === ruleId)
      if (!id && existing) {
        if (existing.delegation?.owner !== actor || existing.delegation.initialHash !== rule.delegation?.initialHash) throw new StateConflict('Delegation request reused with changed content')
        return { id: ruleId, revision: config.row.value.revision, replay: true }
      }
      if (!old && rule.delegation?.meeting) throw new StateConflict('新录音由当前工作空间自动处理，无需新建录音委托。')
      settings.policy.rules = [...settings.policy.rules.filter(value => value.id !== ruleId), rule]
      await tx.put('delegation', ruleId, rule, (await tx.get('delegation', ruleId))?.revision ?? 0, { relation: actor, active: rule.enabled })
      return { id: ruleId, ...await this.save(tx, actor, input.revision, settings) }
    })
    this.options.runtime.consumer.kick(); return result
  }
  private async removeDelegation(actor: string, id: string, body: unknown) {
    RuleSchema.shape.id.parse(id)
    const { revision } = z.object({ revision: rev }).strict().parse(body)
    const result = await this.tx(async tx => {
      const config = await this.options.access.user(tx, actor), rules = config.settings.policy.rules
      const groupSpace = config.group?.spaceId, marker = KV.delegations.removed(id)
      const removed = (await tx.get<{ owner: string; groupSpace?: string; revision: number }>('kv', marker))?.value
      const authority = removed ?? rules.find(rule => rule.id === id)?.delegation
      if (authority?.owner !== actor || authority.groupSpace !== groupSpace) throw new AccessDenied('Delegation is unavailable')
      if (removed) {
        if (revision !== removed.revision - 1) throw new StateConflict('委托已删除，请刷新列表。')
        return { id, revision: removed.revision, message: '委托已删除。' }
      }
      if (revision !== config.row.value.revision) throw new StateConflict('委托列表已更新，请关闭弹窗后重新确认。')
      const settings = { ...config.settings, policy: { ...config.settings.policy, rules: rules.filter(rule => rule.id !== id) } }
      const saved = await this.save(tx, actor, revision, settings)
      const row = await tx.get('delegation', id)
      if (row) await tx.remove('delegation', id, row.revision)
      await tx.put('kv', marker, { owner: actor, groupSpace, revision: saved.revision }, 0)
      return { id, revision: saved.revision, message: '委托已删除。' }
    })
    this.options.runtime.consumer.kick()
    return result
  }
  private async members(actor: string, chatId: string) {
    const before = await this.tx(tx => this.options.access.user(tx, actor, true))
    if (!before.group || before.group.chatId !== chatId || !this.options.wire) throw new AccessDenied('Only current installed group membership is available')
    const result = await readFeishuMembers(chatId, args => this.options.wire!.lark(args, AbortSignal.timeout(60_000)))
    if (!result.complete) throw new StateConflict('群成员列表不完整，请稍后重新核验。')
    await this.tx(async tx => { const current = await this.options.access.user(tx, actor, true); if (current.row.value.revision !== before.row.value.revision) throw new StateConflict('Workspace changed while verifying membership') })
    return result.users.map(user => ({ id: user.member_id, name: user.name }))
  }
  async handle(actor: string, method: string, path: string[], query: Record<string, string>, body: unknown, requestId: string) {
    const [kind, id, action] = path, identity = { id: requestId, userId: actor }
    if (method === 'GET' && !kind) return this.snapshot(actor, query.after)
    if (method === 'GET' && kind === 'catalog') {
      if (path.length === 1) return this.catalog(actor, query.after)
      if (id === 'sources' && path.length === 2) return this.catalogSources(actor)
      if (id === 'search' && path.length === 2) {
        const q = normalizeSearch(z.string().trim().min(1).max(512).parse(query.q))
        return this.catalogSearch(actor, q, z.string().max(512).parse(query.label ?? ''), query.after)
      }
    }
    if (method === 'GET' && kind === 'tasks' && id && path.length === 2)
      return this.taskDetail(actor, id, query.artifactVersion ? z.coerce.number().int().positive().parse(query.artifactVersion) : undefined)
    if (kind === 'deadlines' && id && path.length === 2 && method === 'POST' && this.options.deadlines)
      return this.options.deadlines.manual(actor, id, body)
    if (kind === 'group-history' && path.length === 1 && this.options.groupHistory) {
      if (method === 'GET') return this.options.groupHistory.status(actor)
      if (method === 'POST') {
        const view = await this.options.groupHistory.start(actor, body, requestId)
        this.options.runtime.consumer.kick()
        return view
      }
    }
    if (kind === 'group-history' && id === 'messages' && path.length === 2 && method === 'GET' && this.options.groupHistory)
      return this.options.groupHistory.messages(actor, query.before)
    const workspaceMemory = this.options.workspaceMemory
    if (kind === 'workspace-memory' && workspaceMemory) {
      if (method === 'GET' && path.length === 1) return workspaceMemory.list(actor, query.after)
      if (method === 'GET' && path.length === 2) return workspaceMemory.detail(actor, id!)
      if (method === 'POST' && path.length === 2) return workspaceMemory.change(actor, id!, body, requestId)
    }
    if (method === 'GET' && kind === 'workspace' && id === 'members') return { members: await this.members(actor, z.string().regex(/^oc_[A-Za-z0-9]+$/).parse(query.chatId)) }
    if (method === 'GET' && kind === 'workspace' && !id) return (await this.snapshot(actor)).workspace
    if (method === 'PUT' && kind === 'workspace' && id === 'source') {
      const input = z.object({ enabled: z.boolean(), revision: rev }).strict().parse(body)
      const value = await this.tx(async tx => {
        const config = await this.options.access.user(tx, actor, true), settings = structuredClone(config.settings)
        if (input.enabled && !settings.sources.feishu!.enabled) {
          const installation = (await tx.get<import('./access.ts').Installation>('installation', this.options.access.installationId))!
          await tx.put('installation', installation.id, { ...installation.value, since: new Date(await tx.now()).toISOString() }, installation.revision)
        }
        settings.sources.feishu!.enabled = input.enabled
        if (!input.enabled) settings.paused = true
        return this.save(tx, actor, input.revision, settings)
      })
      this.options.runtime.consumer.kick(); return value
    }
    if (method === 'PUT' && kind === 'workspace' && !id) {
      const input = z.object({ mode: z.literal('group'), revision: rev, chatId: z.string(), masters: z.array(GroupMasterSchema).min(1).max(20) }).strict().parse(body)
      const members = await this.members(actor, input.chatId), ids = new Set(input.masters.map(person => person.id))
      if (ids.size !== input.masters.length || input.masters.some(person => !members.some(member => member.id === person.id))) throw new StateConflict('Select current verified group members without duplicates')
      return this.tx(async tx => { const config = await this.options.access.user(tx, actor, true), settings = structuredClone(config.settings)
        if (!config.group || config.group.chatId !== input.chatId) throw new AccessDenied('Changing group or personal mode requires an explicitly separate server scope')
        settings.policy.sources.feishu!.workspace = GroupWorkspaceSchema.parse({ ...config.group, masters: members.filter(member => ids.has(member.id)) })
        return this.save(tx, actor, input.revision, settings) })
    }
    if (method === 'POST' && kind === 'tasks' && id && action === 'recovery') {
      z.object({}).strict().parse(body)
      await this.tx(async tx => { await this.options.access.user(tx, actor, true); await this.options.access.ticket(tx, actor, id) })
      if (!this.options.recover) throw new StateConflict('Native recovery inspector is unavailable')
      await this.options.recover(id)
      await this.tx(async tx => { await this.options.access.user(tx, actor, true); await this.options.access.ticket(tx, actor, id) })
      this.options.runtime.consumer.kick()
      return this.progress(actor, id)
    }
    if (method === 'GET' && kind === 'tasks' && id && action === 'progress') return this.progress(actor, id)
    if (method === 'GET' && kind === 'artifacts' && id && path.length === 2) {
      const artifact = await this.artifact(actor, id, query.version ? z.coerce.number().int().positive().parse(query.version) : undefined)
      const versions = await this.tx(async tx => {
        await this.options.access.artifact(tx, actor, id, 'read')
        const rows = await tx.scan<ArtifactManifest>('artifact-version', { relation: id, limit: 100 })
        for (const row of rows) await this.options.access.artifact(tx, actor, id, 'read', row.value)
        return rows.map(({ value }) => ({ version: value.version, hash: value.body.sha256, author: value.author, at: value.at, ...(value.editedBy ? { editedVia: 'loom' } : {}) }))
      })
      return { artifact, versions }
    }
    if (method === 'GET' && kind === 'artifacts' && id && action === 'export') {
      const value = await this.options.artifacts.read(actor, id, query.version ? z.coerce.number().int().positive().parse(query.version) : undefined, true)
      return { filename: value.manifest.filename ?? 'result.txt', content: value.bytes.toString('base64'), encoding: 'base64', mediaType: value.manifest.file?.mediaType ?? 'text/plain; charset=utf-8', sha256: value.manifest.fileBlob?.sha256 ?? value.manifest.body.sha256 }
    }
    if (method === 'PUT' && kind === 'artifacts' && id) {
      const input = z.object({ version: rev, body: z.string().min(1).max(100_000) }).strict().parse(body)
      await this.options.artifacts.publish(identity, { subject: id, expectedVersion: input.version, body: input.body, author: 'human' })
      return this.artifact(actor, id)
    }
    if (method === 'POST' && kind === 'tasks' && id && action === 'control') {
      const input = z.object({ revision: rev, action: z.enum(['pause', 'resume', 'takeover', 'return']) }).strict().parse(body)
      return this.options.runtime.app.changeControl(identity, id, input.revision, input.action)
    }
    if (kind === 'tasks' && id && action === 'intervention' && path.length === 3) {
      if (method === 'GET') return this.tx(async tx => {
        const ticket = await this.options.access.ticket(tx, actor, id)
        return ticket.inputs.flatMap(input => input.kind === 'material' ? [{
          id: input.id, at: input.at, instruction: input.instruction, name: input.material?.name, text: input.material?.text, url: input.url,
        }] : [])
      })
      if (method === 'POST') {
        await this.tx(async tx => { await this.options.access.ticket(tx, actor, id) })
        return this.options.runtime.app.intervene(identity, id, parseTaskIntervention(body))
      }
    }
    if (method === 'POST' && kind === 'tasks' && id && action === 'note') {
      const input = z.object({ text: z.string().min(1).max(20_000) }).strict().parse(body); return this.options.runtime.app.note(identity, id, input.text)
    }
    if (method === 'POST' && kind === 'tasks' && id && action === 'stop') return this.options.runtime.app.stopTicket(identity, id)
    if (method === 'POST' && kind === 'tasks' && id && action === 'retry') return this.options.runtime.app.retryTicket(identity, id)
    if (method === 'POST' && kind === 'tasks' && id && action === 'rerun') {
      const input = z.object({ note: z.string().min(1).max(20_000) }).strict().parse(body)
      return this.options.runtime.app.rerunTicket(identity, id, input.note)
    }
    if (method === 'POST' && kind === 'tasks' && id && action === 'reconcile') return this.tx(async tx => { await reconcileOutcome(tx, this.options.access, actor, id, Reconciliation.parse(body)); return { message: '已记录核查结果；任务仍保持当前控制状态，请重新查看后明确继续。' } })
    if (method === 'PUT' && kind === 'pause') {
      const input = z.object({ revision: rev, paused: z.boolean() }).strict().parse(body)
      return this.tx(async tx => { const config = await this.options.access.user(tx, actor, true)
        if ((await tx.get<{ executionEnabled?: boolean }>('migration', 'status'))?.value.executionEnabled === false) throw new StateConflict('迁移仍处于停写核查阶段，请先完成管理员激活。')
        const settings = structuredClone(config.settings); settings.paused = input.paused
        return this.save(tx, actor, input.revision, settings) })
    }
    if (kind === 'delegations' && (method === 'POST' || method === 'PUT' || method === 'PATCH')) return this.delegation(actor, id, body, method === 'PATCH')
    if (kind === 'delegations' && method === 'DELETE' && id && path.length === 2) return this.removeDelegation(actor, id, body)
    if ((method === 'PATCH' && kind === 'mode') || method === 'PUT' && kind === 'automation') {
      const input = z.object({ revision: rev, mode: z.enum(['off', 'observe', 'auto']).optional(), workFrequency: z.enum(workFrequencies).optional() })
        .strict().refine(v => kind === 'mode' ? !!v.mode && !v.workFrequency : !!v.mode || !!v.workFrequency).parse(body)
      return this.tx(async tx => {
        const config = await this.options.access.user(tx, actor, true), settings = structuredClone(config.settings)
        if (input.mode) settings.eval.mode = input.mode
        if (input.workFrequency) {
          if (!config.group) throw new AccessDenied('工作频率仅适用于群工作空间')
          settings.eval.workFrequency = input.workFrequency
        }
        return this.save(tx, actor, input.revision, settings, !!input.workFrequency && settings.eval.mode === config.settings.eval.mode)
      })
    }
    if (method === 'PATCH' && kind === 'rules' && id) {
      const input = z.object({ revision: rev, enabled: z.boolean() }).strict().parse(body)
      return this.tx(async tx => {
        const config = await this.options.access.user(tx, actor, true), settings = structuredClone(config.settings)
        const rule = settings.policy.rules.find(value => value.id === id && !value.delegation)
        if (!rule) throw new StateConflict('Unknown base rule'); rule.enabled = input.enabled
        return this.save(tx, actor, input.revision, settings)
      })
    }
    if (this.options.results && (kind === 'delivery' || kind === 'tasks' && id && action === 'delivery')) {
      const taskId = kind === 'tasks' ? id : undefined
      if (method === 'GET') return taskId ? this.options.results.view(actor, taskId) : (await this.options.results.view(actor)).setting
      if (method === 'PUT') return this.options.results.save(actor, z.object({ mode: z.enum(['default', 'feishu', 'none', 'mail']), revision: rev, mailboxKey: z.string().optional() }).strict().parse(body), taskId)
    }
    throw new AccessDenied('Product operation is unavailable')
  }
}

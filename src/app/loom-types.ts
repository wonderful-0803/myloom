/** Browser-safe personal workspace contract. Contains no credentials, CLI paths or model keys. */
import type { TaskNextStep } from '../task-next-step.ts'

export type GroupRequestFeedback = { kind: 'accepted' | 'clarification' | 'permission' | 'incomplete' | 'unavailable'; text: string }

export interface LoomArtifact {
  subject: string; kind: 'task' | 'draft'; title: string; version: number; body: string; hash: string
  author: 'agent' | 'human'; at: string; editedVia?: 'loom'
  editedBy?: string
  sources: { triggerId: string; hash: string }[]
  filename?: string
  file?: import('../document-format.ts').ArtifactFile
}
export interface LoomSpecialist { id: string; label: string }
export interface LoomWorkspaceMemory {
  id: string; revision: number; topic: string; subject: string; text: string
  kind: 'decision' | 'constraint' | 'question' | 'action'
  status: 'active' | 'closed'
  at: string; correctedAt?: string
}
export interface LoomWorkspaceMemoryDetail extends LoomWorkspaceMemory {
  sources: { id: string; quote: string; at: string; url?: string }[]
}
export interface LoomWorkspaceMemoryPage { entries: LoomWorkspaceMemory[]; next?: string }
export interface LoomGroupHistoryRun {
  id: string; start: string; end: string; state: 'running' | 'done' | 'failed'; added: number; duplicate: number; detail?: string
}
export interface LoomGroupHistory { before: string; run?: LoomGroupHistoryRun }
export interface LoomGroupHistoryPage { messages: LoomSnapshot['events']; next?: string }
export interface LoomTaskDeadline {
  id: string; title: string; original: string; at: string; quote: string; question: string; questionId?: string; url?: string
  prompt: 'silent' | 'queued' | 'sending' | 'sent' | 'unknown'; scheduledAt?: string; dueAt?: string
  confirmedVia?: 'feishu' | 'workbench' | 'request'
}
export interface LoomSummaryGroup { workspace: string; installation: 'shared' | 'mine' }
export interface LoomSummaryImport { title: string; source: 'file' | 'feishu' }
export interface LoomWeeklyReportPeriod {
  id: string; reportId?: string; label: string; date?: string; period?: LoomSummaryPeriod
  status: 'synced' | 'failed'; reason?: string; syncedAt?: string; urls: string[]
}
export interface LoomWeeklyReportSubscription {
  phase?: string
  url: string; status: 'queued' | 'syncing' | 'synced' | 'failed'; checkedAt?: string; needsAuthorization?: boolean
  wikiCounts?: { children: number; documents: number; read: number }
}
export interface LoomSummaryDelegation {
  id: string; revision: number; cadence: 'daily' | 'weekly'; groups: LoomSummaryGroup[]
  day: number; time: string; enabled: boolean; nextRun: string; latest?: string; lastFailure?: string
  imported?: LoomSummaryImport
  subscription?: LoomWeeklyReportSubscription
  weeklyProjects?: true
}
export interface LoomSummaryBoard {
  groups: (LoomSummaryGroup & { name: string })[]
  delegations: LoomSummaryDelegation[]
  documentImport?: boolean
  weeklyReportSubscription?: boolean
  baseSync?: { template: boolean; permissionsUrl: string; exportScopes: readonly string[]; syncScopes: readonly string[] }
}
export interface LoomSummaryBoardReport {
  report?: LoomSummary; hasOlder: boolean; delegation: LoomSummaryDelegation
  periods?: LoomWeeklyReportPeriod[]; selectedPeriod?: string
}
export type LoomSummaryBaseIssue = 'scope' | 'cancelled' | 'expired' | 'account' | 'app-access' | 'table-access' | 'unavailable'
export interface LoomSummaryBase {
  url?: string; automatic: boolean; state: 'unbound' | 'ready' | 'queued' | 'running' | 'done' | 'failed' | 'authorize' | 'review'
  message?: string; issue?: LoomSummaryBaseIssue; syncedAt?: string; checkCopy?: boolean
}
export interface LoomSummaryBaseExport {
  state: 'ready' | 'queued' | 'running' | 'done' | 'failed' | 'authorize' | 'review'
  url?: string
  message?: string
  issue?: LoomSummaryBaseIssue
  canRetry?: boolean
}
export interface LoomSummaryPeriod { start: string; end: string }
export interface LoomSummarySource { id: string; group: string; at: string; text: string; url?: string; label?: string; period?: LoomSummaryPeriod }
export type LoomSummaryStatus = 'progress' | 'blocked' | 'stalled' | 'no_update'
export interface LoomSummaryItem {
  title: string; status: LoomSummaryStatus; text: string; next: string; subproject?: string
  evidence: { id: string; text: string }[]
  responsible?: string
  period?: LoomSummaryPeriod
}
export interface LoomSummaryProject {
  id: string; name: string; group: string; scope?: LoomSummaryGroup; status: LoomSummaryStatus
  items: LoomSummaryItem[]
  responsibility?: { name: string; evidence: { id: string; text: string } }
  period?: LoomSummaryPeriod
}
export interface LoomSummary {
  id: string; delegationId: string; cadence: LoomSummaryDelegation['cadence']; groups: LoomSummaryGroup[]
  start: string; end: string; label: string; createdAt: string; projects: LoomSummaryProject[]; sources: LoomSummarySource[]; unassigned: LoomSummarySource[]
  period?: LoomSummaryPeriod
  progressEdits?: LoomSummaryProgressEdit[]
  unavailableMaterials?: number
  linkedReports?: { read: number; date?: string }
}
export interface LoomSummaryRowFields {
  name: string; responsible: string; progress?: string; blocker: string; next: string; evidence: string[]; evidenceNote: string
  parentProjectId?: string
}
export interface LoomSummaryProgressEdit { projectId: string; subproject?: string; text: string; revision: number; at: string; fields?: LoomSummaryRowFields }
export interface LoomSummaryRun {
  id: string; delegationId: string; reportId?: string; cadence: LoomSummaryDelegation['cadence']; label: string
  groups: LoomSummaryBoard['groups']; state: 'running' | 'queued' | 'done' | 'failed'; phase: string
  startedAt?: string; updatedAt: string
  imported?: LoomSummaryImport
}
export interface LoomTaskMaterial {
  id: string; at: string; instruction?: string; name?: string; text?: string; url?: string
}
export interface LoomTask {
  sharedContextAvailable?: boolean
  summaryRun?: LoomSummaryRun
  deadline?: LoomTaskDeadline; awaitingDeadline?: boolean; deadlinePending?: boolean
  specialist?: LoomSpecialist & { assigned: boolean }
  id: string; title: string; description: string; status: 'open' | 'ended' | 'blocked'; outcome?: string
  createdAt: number; updatedAt: number; summary: string; completed: boolean
  intervention?: {
    assignment: string; waiting: boolean; runner: boolean; useServerByDefault: boolean; materialCount: number; manualCompletion?: boolean; codexWorker?: true
    nextStep?: TaskNextStep; recoveryRequired?: boolean
  }
  executionState?: 'queued' | 'running' | 'waiting'
  ruleIds: string[]
  control: { mode: 'agent' | 'pausing' | 'paused' | 'taking_over' | 'human'; revision: number; pending: number }
}
export interface LoomMail {
  token: string; ticketId: string; to: string; subject: string; body: string; status: string
  artifactVersion?: number; createdAt: string
}
export interface LoomDelegation {
  id: string; title: string; description: string; enabled: boolean; mode: 'observe' | 'auto'; chatIds: string[]; keywords: string[]
  codex?: { projects: string[]; sessions: string[]; time: string; timezone: 'Asia/Shanghai'; delivery: 'none' | 'feishu' | 'default' }
  meeting?: { audio: 'confirm'; provider?: 'bailian' | 'local' }
  runs?: { id: string; date: string; status: string; at: string; updatedAt: string; ticketId?: string; detail?: string; sessions?: number; messages?: number; warnings?: string[] }[]
  createdAt: string; updatedAt: string; available: boolean; scopes: { chatId: string; name: string }[]; taskIds: string[]
}
export interface LoomProgressEvent {
  id: string; at: string; kind: 'model' | 'tool' | 'retry' | 'report' | 'control' | 'assignment'; title: string
  status: 'running' | 'done' | 'failed' | 'interrupted'; durationMs?: number; detail?: string
}
export interface LoomProgress {
  workSignal?: import('../work-frequency.ts').WorkSignalReview
  taskId: string; at: string; phase: string; label: string; lastActivityAt?: string; currentSince?: string
  elapsedMs: number; modelMs: number; toolMs: number; modelSteps: number; toolCalls: number; failedTools: number; outputTokens: number
  events: LoomProgressEvent[]; unavailable?: string; truncated: boolean
  control: { mode: LoomTask['control']['mode']; drained: boolean; detail?: string; pending: { id: string; label: string; startedAt: string; unknown: boolean }[] }
}
export interface LoomSnapshot {
  /** Authenticated Feishu identity, safe to render in the browser. */
  identity?: { uid: string; tenantKey: string }
  workspace?: { mode: 'personal' | 'group'; operator: string; revision: number;
    scopeFixed?: boolean; canManage?: boolean; memoryAvailable?: boolean; historyAvailable?: boolean; codexWorkerAvailable?: boolean; codexWorkerCanManage?: boolean
    group?: { chatId: string; name: string; masters: { id: string; name?: string }[] } }
  at: string; paused: boolean; mode: 'off' | 'observe' | 'auto'; model: string
  automation: { revision: number; maxWorkers: number; timeoutSeconds: number; workFrequency?: import('../work-frequency.ts').WorkFrequency }
  delivery: LoomDeliverySetting
  resultDeliveries: LoomResultReceipt[]
  connection: { appId: string; name: string; cardsEnabled: boolean; draftsEnabled: boolean; mailProvider: string
    chats: { chatId: string; name: string; listen: string }[]; health: { id: string; state: string }[] }
  workerTeam?: LoomSpecialist[]
  tasks: LoomTask[]; artifacts: LoomArtifact[]
  drafts: { id: string; title: string; status: string; at: string; confirmedVersion?: number }[]
  events: { id: string; text: string; at: string; chat: string; direct: boolean; actor?: string; actorName?: string; contextOnly?: boolean; importedHistory?: boolean; receivedDeadline?: boolean; action?: string; decision?: string; observed: boolean; explicitRequest?: boolean; workSignal?: boolean; system?: boolean; taskIds?: string[]; processing?: 'queued' | 'evaluating'; inputKind?: 'attachment' | 'thread-reply'; batched?: boolean; requestFeedback?: GroupRequestFeedback }[]
  policyRevision: number; delegations: LoomDelegation[]
  recordings?: { available: boolean; provider: 'bailian' | 'local'; model: string; items: { id: string; title: string; status: string; at: string; updatedAt: string; ticketId?: string; duration?: number; processedSeconds?: number; detail?: string; automatic?: boolean; transcriptReady: boolean }[] }
  rules: { id: string; name: string; enabled: boolean; text: string }[]
  deliveries: { id: string; action: string; status: string; at: string }[]
}
export type LoomTaskRow = Pick<LoomTask, 'id' | 'title' | 'description' | 'updatedAt' | 'summary' | 'status' | 'completed' |
  'executionState' | 'ruleIds' | 'specialist' | 'awaitingDeadline' | 'deadlinePending' | 'summaryRun'> & {
  control: Pick<LoomTask['control'], 'mode'>
  intervention?: Pick<NonNullable<LoomTask['intervention']>, 'waiting' | 'manualCompletion' | 'nextStep' | 'codexWorker'>
}
export type LoomArtifactRow = Pick<LoomArtifact, 'subject' | 'kind' | 'title' | 'version' | 'hash' | 'author' | 'at' | 'filename'>
export interface LoomCatalogPage extends Pick<LoomSnapshot, 'workspace' | 'paused' | 'drafts'> {
  tasks: LoomTaskRow[]
  artifacts: LoomArtifactRow[]
  delegations: Pick<LoomDelegation, 'id' | 'title'>[]
  resultDeliveries: Pick<LoomResultReceipt, 'ticketId' | 'version' | 'status'>[]
  next?: string
}
export type LoomCatalogSource = { event: LoomSnapshot['events'][number]; hash?: string }
export type LoomCatalogHit = { id: string; kind: 'task' | 'doc'; title: string; draft?: boolean; rank: number }
export type LoomTaskDetail = Pick<LoomSnapshot, 'workspace' | 'paused'> & { task: LoomTask; artifact?: LoomArtifactRow }
export interface LoomDeliverySetting {
  mode: 'feishu' | 'none' | 'mail' | 'default'; revision: number; effectiveMode: 'feishu' | 'none' | 'mail'; address?: string
}
export interface LoomResultReceipt {
  id: string; ticketId: string; version: number; mode: 'feishu' | 'none' | 'mail'; status: string; at: string
  updatedAt: string; destination: string; detail?: string
}
export interface LoomCodexAccess {
  enabled: boolean; date: string; revision: number; timezone: 'Asia/Shanghai'; source: string
}
export interface LoomCodexSession {
  id: string; title: string; cwd: string; createdAt: number; updatedAt: number; source: string; archived: boolean
}
export interface LoomCodexMessage {
  id: string; turnId: string; role: 'user' | 'assistant'; at: number; text: string; phase?: string
  truncated: boolean; omittedAttachments: boolean
}
export interface LoomCodexSessions {
  date: string; timezone: 'Asia/Shanghai'; sessions: LoomCodexSession[]; truncated: boolean
}
export interface LoomCodexMessages {
  date: string; timezone: 'Asia/Shanghai'; session: LoomCodexSession; messages: LoomCodexMessage[]
  nextCursor: string | null; skippedUndated: number; limited: boolean
}

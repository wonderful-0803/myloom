/**
 * Typed key-value store keys and key families grouped by the single component that owns and writes each family.
 * Readers and writers refer to a record by its entry here so each key is spelled once with its value type.
 */
import type { PromptVersion } from './app/prompts.ts'
import type { SettingsVersion } from './app/store.ts'
import type { SettingsSave } from './policy.ts'
import type { Retry } from './sources/github.ts'
import type { TaskControlState } from './app/task-control.ts'
import type { AssistantRequest } from './app/feishu-assistant.ts'
import type { MailProposal } from './app/feishu-mail.ts'
import type { ArtifactVersion } from './app/artifacts.ts'
import type { CardGrant } from './app/feishu-cards.ts'
import type { QuietDraft } from './app/quiet-drafts.ts'
import type { DelegationActivity } from './app/delegations.ts'
import type { DeliverySetting, ResultReceipt } from './app/result-delivery.ts'
import type { CodexDailyRun } from './app/codex-daily.ts'
import type { CodexHistoryAccess } from './app/codex-history.ts'
import type { MeetingRecording, MeetingMessage } from './app/meetings.ts'
import type { SpecialistBinding } from './worker-team.ts'
import type { WorkbenchBotConnectionRecord } from './state/workbench.ts'

/** Key of a KV record whose value has type `V`; a plain string represents an untyped key. */
export type Key<V> = string & { readonly __value?: V }
/** Family of KV records sharing a prefix: callable to build a key from its name parts, and exposing `prefix` for listing. */
export type Family<V, A extends unknown[]> = ((...name: A) => Key<V>) & { readonly prefix: string }
/** Define a single typed KV key; external Source plugins use `record` and `family` to type their own keys. */
export const record = <V>(key: string) => key as Key<V>
/** Define a KV key family whose keys join `prefix` and name parts with `:` (or a custom `format`). */
export function family<V, A extends unknown[] = [string]>(prefix: string, format = (...name: A) => name.join(':')): Family<V, A> {
  return Object.assign((...name: A) => `${prefix}${format(...name)}` as Key<V>, { prefix })
}

export const KV = {
  /** Store: current database schema version. */
  store: { schema: record<number>('schema') },
  /** Settings: current revision, per-block revision, and saved settings snapshots (including the current one). */
  settings: { revision: record<number>('settings-revision'),
    block: family<number, [block: SettingsSave]>('settings-block-revision:'),
    version: family<SettingsVersion, [revision: number]>('settings-version:') },
  /** Prompts: current revision and saved prompt versions. */
  prompts: { revision: record<number>('prompt-revision'), version: family<PromptVersion, [revision: number]>('prompt-version:'),
    /** The built-in text of a prompt part an override was edited from, by its `base`, which shows what an upgrade changed. */
    builtIn: family<string, [base: string]>('prompt-built-in:') },
  /** Runtime: the main Session's ID. */
  runtime: { masterId: record<string>('master-id') },
  group: { reads: family<string[], [ticket: string]>('group-context-reads:') },
  teamProject: family<unknown>('team-project:'),
  workerTeam: { binding: family<SpecialistBinding, [ticket: string]>('worker-specialist:') },
  meetings: { record: family<MeetingRecording, [id: string]>('meeting-recording:'), message: family<MeetingMessage, [id: string]>('meeting-message:') },
  /** Task control leases and operator handover history. */
  controls: { task: family<TaskControlState, [ticket: string]>('task-control:') },
  /** Immutable artifact revisions and the current version number; never store credentials here. */
  artifacts: { head: family<number, [subject: string]>('artifact-head:'),
    version: family<ArtifactVersion, [subject: string, version: number]>('artifact-version:'),
    file: family<string, [sha256: string]>('artifact-file:') },
  results: { setting: family<DeliverySetting, [owner: string, subject: string]>('result-setting:'),
    receipt: family<ResultReceipt, [id: string]>('result-receipt:') },
  /** Explicit local Codex read access, bound to this owner and one Shanghai calendar day. No transcripts or credentials. */
  codexHistory: { access: family<CodexHistoryAccess, [owner: string]>('codex-history-access:') },
  codexDaily: { run: family<CodexDailyRun, [id: string]>('codex-daily-run:') },
  cards: { grant: family<CardGrant, [token: string]>('feishu-card-grant:') },
  /** Company execution gateway: pairing challenges and registered device directory. */
  gateway: { pairing: family<unknown, [id: string]>('gateway-pairing:'), device: family<unknown, [id: string]>('gateway-device:') },
  drafts: { record: family<QuietDraft, [id: string]>('quiet-draft:') },
  delegations: {
    activity: family<DelegationActivity, [id: string]>('delegation-activity:'),
    removed: family<{ owner: string; groupSpace?: string; revision: number }, [id: string]>('delegation-removed:'),
  },
  /** Private StateStore-backed summary schedules, published reports, and execution records. */
  groupSummaries: { config: family<unknown>('summary/config/'), report: family<unknown>('summary/report/'), run: family<unknown>('summary/run/'),
    hierarchy: family<unknown>('summary/hierarchy/') },
  /** Owner-scoped current projects and their weekly report evidence. */
  weeklyProjects: { board: family<unknown>('weekly-projects/board/'),
    history: family<unknown, [board: string, event: string]>('weekly-projects/history/', (board, event) => board + '/' + event) },
  /** Private Base publication bindings, exports, target reservation and reconciliation receipts. */
  summaryBase: { binding: family<unknown>('summary-base/binding/'), publication: family<unknown>('summary-base/publication/'),
    export: family<unknown>('summary-base/export/'), target: family<string>('summary-base/target/'),
    rows: family<unknown>('summary-base/rows/'), pointer: family<unknown>('summary-base/pointer/') },
  /** Sessions: prompt revisions each Session has worked under, ordered oldest first; the last entry (`.at(-1)`) is its active revision. */
  sessions: { prompts: family<number[], [session: string]>('session-prompts:') },
  /** Schema 11 migration: legacy main-Session queues imported into the effect table. */
  queues: { relays: record<{ id: string; text: string }[]>('relay-queue'), unsubscribed: record<string[]>('subscription-results'),
    prompts: record<number | null>('prompt-notification'), settings: record<number | null>('settings-notification') },
  /** Per-Source resolved display names mapping a named ID (such as a Feishu chat ID) to its display name. */
  sources: { labels: family<Record<string, string>, [source: string]>('source-labels:') },
  /** Feishu Workbench onboarding state. Secrets are kept in a private file, never in this KV record. */
  workbench: { guideSeen: family<{ seen: true }, [guideKey: string]>('workbench-intro:'),
    releaseSeen: family<{ seen: true }, [receiptKey: string]>('workbench-release:'),
    legacyGuideSeen: family<{ seen: true }, [portalIdentity: string]>('workbench-intro-v1:'),
    bot: record<WorkbenchBotConnectionRecord | undefined>('workbench-bot-connection') },
  /**
   * GitHub Source: notification cursor and pending retries; per-Issue/PR read cursor shared by notification and polled reads;
   * per-stream cursor, start times by kind, and ETag; default-branch CI state; and per-PR CI fingerprint and revision (`revision`
   * counts reported CI changes so each produces a distinct Trigger ID).
   */
  github: { since: record<string>('github-since'), retries: record<Record<string, Retry>>('github-retry'),
    cursor: family<string, [number: number]>('github-cursor:'),
    stream: family<{ since: string; started: Record<string, string>; etag?: string }, [stream: string]>('github-stream:'),
    branchCi: record<{ branch?: string; failures?: string[]; revision: number }>('github-branch-ci'),
    ci: family<{ fingerprint: string; revision: number }, [number: number]>('github-ci:') },
  /**
   * Feishu Source: known chats (`true` for direct messages); per-chat history cursor and active topics mapped from topic ID
   * to last-seen timestamp; and per-polled-thread seen message IDs and initialization flag.
   */
  feishu: { chats: record<Record<string, boolean>>('feishu-chats'), history: family<string, [chat: string]>('feishu-history:'),
    assistant: family<AssistantRequest, [trigger: string]>('feishu-assistant:'),
    assistantThread: family<string, [message: string]>('feishu-assistant-task:'),
    assistantMessage: family<string, [message: string]>('feishu-assistant-message:'),
    /** Last explicitly selected private context, scoped to both owner and chat, never a global recent task. */
    assistantFocus: family<{ requestId: string; at: string }, [owner: string, chat: string]>('feishu-assistant-focus:'),
    mail: family<MailProposal, [token: string]>('feishu-mail:'),
    topics: family<Record<string, string>, [chat: string]>('feishu-history-threads:'),
    seen: family<string[], [thread: string]>('thread-seen:'), initialized: family<boolean, [thread: string]>('thread-initialized:') },
}

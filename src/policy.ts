/**
 * Runtime settings schemas, assessment validation, and policy gate evaluation.
 * Who may originate work is configured per Source in that Source's own identities; the Policy never maps a person across Sources.
 */
import { CodexDailySchema, codexScopeKey } from './codex-delegation.ts'
import { MeetingDelegationSchema } from './meeting-delegation.ts'
import { LIMITS } from './limits.ts'
import { z } from 'zod'
import { groupWorkspace, groupMaster } from './group-mode.ts'
import { ADMISSION_DEFAULTS, type Admission, type AdmissionCell, type AdmissionRow } from './admission.ts'
import { key, type AssessmentOutcome, type Mandate, type Policy, type PolicyEffect, type SourceScope, type Strength, type Thread, type Ticket,
  type Trigger, type ActorRef, type GateResult } from './core/index.ts'
import { sameName } from './infra/text.ts'
import { WORKER_COMMANDS } from './infra/environment.ts'
import { includesFrequency, minimumFrequency, workFrequencies, type WorkSignalReview } from './work-frequency.ts'

export const RuleIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)
export const RuleMatchSchema = z.object({ rule_id: RuleIdSchema, reason: z.string().trim().min(1).max(500) }).strict()
export type RuleMatch = z.infer<typeof RuleMatchSchema>
export const RuleAssessmentSchema = RuleMatchSchema.extend({ matched: z.boolean() }).strict()
export type RuleAssessment = z.infer<typeof RuleAssessmentSchema>
export const AdmissionDirectionSchema = z.object({
  implementation_requested: z.boolean(),
  target_basis: z.enum(['specified', 'existing-standard', 'undetermined']),
  requires_design_decision: z.boolean(),
  evidence: z.string().trim().min(1).max(700),
}).strict()
export type AdmissionDirection = z.infer<typeof AdmissionDirectionSchema>
/** Check whether an assessment established implementation intent and a settled target without open design decisions. */
export function directionAllowed(value: unknown): value is AdmissionDirection {
  const result = AdmissionDirectionSchema.safeParse(value)
  return result.success && result.data.implementation_requested && result.data.target_basis !== 'undetermined' && !result.data.requires_design_decision
}
export interface Assessment {
  decision: 'accept' | 'ignore' | 'unavailable'; rule_assessments: RuleAssessment[]; direction: unknown
  title: string; scope: string; reason: string; intent_evidence?: string | null; acknowledgement?: string | null; worktree_name?: string
}
/**
 * Validate an assessment against enabled rules and convert it into an engine `AssessmentOutcome`.
 * Acceptance requires `intent_evidence`. Inferred work needs a settled direction and a matched automatic rule.
 * Explicit routing can omit the proactive direction assessment.
 * A clear group request without an enabled rule can still be shown as a work signal.
 * @throws when `rule_assessments` does not cover every enabled rule exactly once, or an accept omits `intent_evidence`.
 */
export function assessmentOutcome(assessment: Assessment, settings: Pick<Settings, 'policy' | 'eval'>, strength: Strength, triggers: readonly Trigger[] = [], signal?: WorkSignalReview): AssessmentOutcome {
  const enabled = settings.policy.rules.filter(rule => rule.enabled)
  const judged = assessment.rule_assessments
  const ids = new Set(judged.map(item => item.rule_id))
  if (judged.length !== enabled.length || ids.size !== judged.length || enabled.some(rule => !ids.has(rule.id))) {
    throw new Error('Exactly one assessment for every enabled rule is required; disabled, unknown or missing rule IDs are not allowed')
  }
  let matches = judged.filter(item => item.matched && enabled.some(rule => rule.id === item.rule_id && (!rule.delegation || delegationMatches(rule, triggers))))
    .map(({ rule_id, reason }) => ({ rule_id, reason }))
  const belowThreshold = !!signal && !includesFrequency(signal.frequency, minimumFrequency[signal.kind])
  // Independently configured delegations retain their own matching and execution policy.
  if (belowThreshold) matches = matches.filter(match => enabled.some(rule => rule.id === match.rule_id && rule.delegation))
  const evidence = assessment.intent_evidence ? { intent_evidence: assessment.intent_evidence } : {}
  const audit = { matches, rule_assessments: judged, direction: assessment.direction, ...evidence, ...(signal && { workFrequency: signal }) }
  if (assessment.decision !== 'accept') return { kind: assessment.decision, reason: assessment.reason, audit }
  if (belowThreshold && !matches.length) return { kind: 'ignore', reason: '工作线索未达到本群工作频率', audit }
  const direction = AdmissionDirectionSchema.safeParse(assessment.direction)
  const initiative = signal && signal.kind !== 'request' && !belowThreshold && direction.success
    && direction.data.target_basis !== 'undetermined' && !direction.data.requires_design_decision
    && (!matches.length || matches.some(match => enabled.some(rule => !rule.delegation && rule.id === match.rule_id)))
  const unsettled = strength === 'explicit'
    ? direction.success && (direction.data.target_basis === 'undetermined' || direction.data.requires_design_decision)
    : !directionAllowed(assessment.direction) && !initiative
  if (unsettled)
    return { kind: 'ignore', audit, reason: { code: 'directionUnsettled' } }
  const { title, scope, worktree_name: name } = assessment
  if (strength === 'inferred' && !matches.length) {
    const signal = !!assessment.intent_evidence && settings.eval.mode !== 'off' && triggers.length > 0
      && triggers.every(trigger => trigger.human && trigger.source === 'feishu' && !trigger.addressed && trigger.meta.direct === false
        && typeof trigger.meta.loomSpace === 'string' && !trigger.meta.historyImport)
    return { kind: 'ignore', reason: { code: 'noRuleMatched' },
      audit: signal ? { ...audit, workSignal: true, proposal: { title, scope, worktree_name: name } } : audit }
  }
  if (!assessment.intent_evidence) throw new Error('Acceptance requires intent_evidence')
  const automatic = matches.filter(match => {
    const rule = enabled.find(rule => rule.id === match.rule_id)!
    return rule.delegation ? rule.delegation.mode === 'auto' : settings.eval.mode === 'auto'
  })
  if (strength === 'inferred' && !automatic.length) {
    const proposal = { title, scope, worktree_name: name }
    return { kind: 'ignore', audit: { ...audit, would_accept: true, proposal }, reason: { code: 'observed', values: { text: assessment.reason } } }
  }
  return { kind: 'accept', title, scope, reason: assessment.reason, ...(assessment.acknowledgement ? { acknowledgement: assessment.acknowledgement } : {}),
    rules: (strength === 'inferred' ? automatic : matches).map(match => match.rule_id), audit, ...(name ? { name } : {}) }
}
const DEFAULT_RULES = [
  { id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Explicit requests to correct a typo, wording, punctuation or existing translation. Preserve product promises and business meaning.' },
  { id: 'visual', name: 'Visual fixes', enabled: true, instruction: 'Explicit implementation requests for local spacing, alignment, overflow or styling, with a specified target or an objectively established existing standard/correct state to restore. Locating an element or calling it inconsistent, unattractive or hard to understand does not establish a target. Do not invent visual style, information hierarchy, rendering or interaction decisions. No redesign, new interaction or behavior. A known spacing defect does not authorize adjacent undefined restyling; assess only a clearly separable authorized scope. If direction or scope is unsettled, observe only: no acknowledgement, worker or unsolicited question.' },
]
export const StandingDelegationSchema = z.object({
  owner: z.string().regex(/^ou_[a-zA-Z0-9]+$/),
  groupSpace: z.uuid().optional(),
  chatIds: z.array(z.string().regex(/^oc_[a-zA-Z0-9]+$/)).max(3).refine(ids => new Set(ids).size === ids.length, 'Duplicate chat IDs'),
  keywords: z.array(z.string().trim().min(1).max(40)).max(12), mode: z.enum(['observe', 'auto']),
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(), since: z.iso.datetime(),
  codex: CodexDailySchema.optional(),
  meeting: MeetingDelegationSchema.optional(),
  requestId: z.uuid(), initialHash: z.string().regex(/^[a-f0-9]{32}$/),
}).strict().refine(value => value.codex ? !value.meeting && !value.chatIds.length && !value.keywords.length : value.chatIds.length > 0, '委托来源范围无效')
export type StandingDelegation = z.infer<typeof StandingDelegationSchema>
/** An assessment rule; optional standing delegation metadata narrows its owner, source, freshness and automation. */
export const RuleSchema = z.object({ id: RuleIdSchema, name: z.string().trim().min(1).max(LIMITS.ruleName), enabled: z.boolean(),
  instruction: z.string().trim().min(1).max(LIMITS.ruleInstruction), delegation: StandingDelegationSchema.optional() }).strict()
export type Rule = z.infer<typeof RuleSchema>
/** A scoped standing instruction never admits another sender, a private chat, historical events or a different source. */
export function delegationMatches(rule: Rule, triggers: readonly Trigger[]): boolean {
  const delegation = rule.delegation
  if (delegation?.meeting && !triggers.every(trigger => typeof trigger.meta.recordingId === 'string')) return false
  if (delegation?.codex) return !!triggers.length && triggers.every(trigger => !trigger.human && trigger.source === 'codex-daily'
    && trigger.actor.source === 'codex-daily' && trigger.actor.id === delegation.owner && trigger.id === trigger.meta.runId
    && trigger.meta.delegationId === rule.id && trigger.meta.owner === delegation.owner
    && trigger.meta.scopeKey === codexScopeKey(delegation.codex!) && trigger.meta.snapshotKey === key('codex-daily-snapshot', trigger.text))
  return !!delegation && !!triggers.length && triggers.every(trigger => trigger.human && trigger.source === 'feishu'
    && trigger.actor.source === 'feishu' && (delegation.groupSpace ? trigger.meta.loomSpace === delegation.groupSpace : !trigger.meta.loomSpace && trigger.actor.id === delegation.owner) && trigger.meta.direct !== true
    && delegation.chatIds.includes(String(trigger.meta.chatId)) && Date.parse(trigger.at) >= Date.parse(delegation.since)
    && (!delegation.keywords.length || delegation.keywords.some(word => trigger.text.toLocaleLowerCase().includes(word.toLocaleLowerCase()))))
}
export const RoleModelSchema = z.object({ provider: z.string().trim().min(1), model: z.string().trim().min(1), reasoningEffort: z.string().trim().min(1).optional() }).strict()
export type RoleModel = z.infer<typeof RoleModelSchema>

export const AllowedSchema = z.object({ id: z.string().trim().min(1).max(200), name: z.string().trim().max(100).optional() }).strict()
const Weak = z.enum(['inferred', 'ignore'])
export const AdmissionRowSchema: z.ZodType<AdmissionRow> = z.object({ listedUnaddressed: Weak.optional(), unlistedAddressed: z.enum(['explicit', 'inferred', 'ignore']).optional(), unlistedUnaddressed: Weak.optional() }).strict()
export const AdmissionTableSchema = z.record(z.string(), AdmissionRowSchema)
export const SourcePolicySchema = z.object({ allowed: z.array(AllowedSchema).default([]), admission: AdmissionTableSchema.default({}) }).catchall(z.unknown())
export type SourcePolicy = z.infer<typeof SourcePolicySchema>
export const PolicyConfigSchema = z.object({
  rules: z.array(RuleSchema).refine(rules => new Set(rules.map(rule => rule.id)).size === rules.length, 'Duplicate rule IDs').default(DEFAULT_RULES),
  sources: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), SourcePolicySchema).default({}),
}).strict()
export const EvalConfigSchema = z.object({
  mode: z.enum(['off', 'observe', 'auto']).default('observe'),
  workFrequency: z.enum(workFrequencies).optional(),
  timeoutSeconds: z.number().int().min(LIMITS.evalTimeoutSeconds.min).max(LIMITS.evalTimeoutSeconds.max).default(120),
  model: RoleModelSchema.nullable().default(null),
}).strict()
const CommandNameSchema = z.string().regex(/^[A-Za-z0-9._-]+$/).refine(name => name !== '.' && name !== '..', 'Not a command name')
  .refine(name => !WORKER_COMMANDS.includes(name), `${WORKER_COMMANDS.join(', ')} cannot be blocked`)
/** Executor settings: worker model, concurrency, ticket directory root (empty defaults to `<stateDir>/work`), `prepare` command, and blocked commands. */
export const ExecutorConfigSchema = z.object({
  model: RoleModelSchema.nullable().default(null),
  maxWorkers: z.number().int().min(LIMITS.maxWorkers.min).max(LIMITS.maxWorkers.max).default(3),
  directory: z.string().trim().refine(path => path === '' || path.startsWith('/'), 'An absolute path, or empty for <stateDir>/work').default(''),
  prepare: z.string().max(LIMITS.prepareCommand).default(''),
  blockedCommands: z.array(CommandNameSchema).default([]),
}).strict()
export const SourceInstanceSchema = z.object({ enabled: z.boolean().default(true), config: z.record(z.string(), z.unknown()).default({}) }).strict()
export const SettingsSchema = z.object({
  paused: z.boolean().default(false),
  sources: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), SourceInstanceSchema).default({}),
  policy: PolicyConfigSchema.default(() => PolicyConfigSchema.parse({})),
  eval: EvalConfigSchema.default(() => EvalConfigSchema.parse({})),
  executor: ExecutorConfigSchema.default(() => ExecutorConfigSchema.parse({})),
}).strict()
export type Settings = z.infer<typeof SettingsSchema>
export type SettingsBlock = 'policy' | 'eval' | 'executor' | `source:${string}`
export type SettingsSave = SettingsBlock | 'pause'
export type SettingsOrigin = 'panel' | 'tool' | 'sync'

export const POLICY_REVISION = 'mandate-v3'
/**
 * Compute a version hash for settings that affect work authorization.
 * Changes to models, concurrency, pause state, or polling intervals do not invalidate existing decisions.
 */
export function policyVersion(settings: Settings): string {
  return key(POLICY_REVISION, JSON.stringify({ rules: settings.policy.rules, mode: settings.eval.mode, sources: settings.policy.sources }))
}
export function allowedSender(settings: Settings, actor: ActorRef): z.infer<typeof AllowedSchema> | undefined {
  const group = groupWorkspace(settings)
  if (actor.source === 'feishu' && group) return group.masters.find(person => person.id === actor.id)
  return settings.policy.sources[actor.source]?.allowed.find(entry => sameName(entry.id, actor.id))
}
/** Look up `actor` in the Source's `bots` policy list (validated by the Source's kind), whose messages are admitted as inferred candidates at most. */
export function listedBot(settings: Settings, actor: ActorRef): z.infer<typeof AllowedSchema> | undefined {
  const bots = z.array(AllowedSchema).catch([]).parse(settings.policy.sources[actor.source]?.bots ?? [])
  return bots.find(entry => sameName(entry.id, actor.id))
}
export const anyoneAllowed = (settings: Settings): boolean => Object.values(settings.policy.sources).some(part => part.allowed.length > 0)
const senderName = (entry: z.infer<typeof AllowedSchema>): string => entry.name || entry.id

/** Check whether a thread has tickets of its own (excluding context-only subscriptions). */
const participating = (thread: Thread, tickets: Ticket[]): boolean =>
  [...thread.subscriptions, ...tickets.map(ticket => ticket.id)].some(id => !thread.context?.includes(id))
const listened = (sources: SourceScope, source: string, meta: Record<string, unknown>) => sources.scope({ source, meta })

function admissionCell(allowed: boolean, addressed: boolean): AdmissionCell | undefined {
  return allowed ? addressed ? undefined : 'listedUnaddressed' : addressed ? 'unlistedAddressed' : 'unlistedUnaddressed'
}
function admissionOf(settings: Settings, source: string, row: string | undefined, cell: AdmissionCell): Admission {
  return (row === undefined ? undefined : settings.policy.sources[source]?.admission[row]?.[cell]) ?? ADMISSION_DEFAULTS[cell]
}
const STRENGTH: Readonly<Record<Admission, number>> = { ignore: 0, inferred: 1, explicit: 2 }

/** Compute how a settings change from `old` to `now` affects the authorization or matched rules of each open ticket. */
export function policyEffects(tickets: readonly Ticket[], old: Settings, now: Settings, scope: (settings: Settings) => SourceScope):
  Map<string, PolicyEffect> {
  const before = settingsPolicy(old, scope(old)), after = settingsPolicy(now, scope(now))
  const effects = new Map<string, PolicyEffect>()
  for (const ticket of tickets) {
    const rules = (ticket.mandate.basis.rules ?? []).flatMap((id): NonNullable<PolicyEffect['rules']> => {
      const was = old.policy.rules.find(rule => rule.id === id), is = now.policy.rules.find(rule => rule.id === id)
      if (!is?.enabled) return was?.enabled ? [{ id, name: was.name, change: 'disabled' }] : []
      return JSON.stringify(was) === JSON.stringify(is) ? [] : [{ id, name: is.name, change: 'changed', instruction: is.instruction }]
    })
    const effect: PolicyEffect = rules.length ? { rules } : {}
    if (before.revalidate(ticket.mandate) && !after.revalidate(ticket.mandate)) {
      // With the previous accept mode and rules, the Mandate holds unless the sender or receiving scope lost authorization.
      const asBefore = { ...now, eval: old.eval, policy: { ...now.policy, rules: old.policy.rules } }
      if (!settingsPolicy(asBefore, scope(now)).revalidate(ticket.mandate)) {
        Object.assign(effect, { requesterAllowed: false, requester: ticket.mandate.actor })
      } else if (ticket.mandate.strength === 'inferred' && old.eval.mode === 'auto' && now.eval.mode !== 'auto') effect.proactive = false
    }
    if (Object.keys(effect).length) effects.set(ticket.id, effect)
  }
  return effects
}
/** Build the active Policy for gating incoming Triggers and revalidating existing Ticket Mandates. */
export function settingsPolicy(settings: Settings, sources: SourceScope): Policy {
  const version = policyVersion(settings)
  const mode = settings.eval.mode
  /** Gate non-human triggers: only listed bots (as inferred candidates) and senderless system/CI events may pass; other bots are rejected. */
  const machineGate = (trigger: Trigger): GateResult => {
    const bot = trigger.actor.id ? listedBot(settings, trigger.actor) : undefined
    if (trigger.actor.id && !bot) return { admissible: false, reason: 'not_human' }
    const scope = listened(sources, trigger.source, trigger.meta)
    if (!scope.listened || !(trigger.addressed || scope.observed)) return { admissible: false, reason: 'not_human' }
    const recorded = { source: trigger.source, scope: trigger.meta, ...scope.row === undefined ? {} : { row: scope.row } }
    const addressed = trigger.addressed ? { addressed: trigger.addressed } : {}
    if (bot) {
      if (mode === 'off') return { admissible: false, reason: 'admission_ignored' }
      const basis = { ...recorded, via: 'bot' as const, sender: senderName(bot), ...addressed, observation: { mode } }
      return { admissible: true, strength: 'inferred', basis }
    }
    const cell = 'unlistedUnaddressed' as const
    if (admissionOf(settings, trigger.source, scope.row, cell) !== 'inferred' || mode === 'off') {
      return { admissible: false, reason: 'admission_ignored' }
    }
    return { admissible: true, strength: 'inferred', basis: { ...recorded, via: 'admission', cell, observation: { mode } } }
  }
  return {
    version, paused: settings.paused, evalTimeoutMs: settings.eval.timeoutSeconds * 1000,
    gate(trigger: Trigger, thread, tickets) {
      if (trigger.source === 'codex-daily') {
        const scope = sources.scope(trigger)
        const rule = settings.policy.rules.find(rule => rule.enabled && rule.delegation?.codex && rule.delegation.mode === 'auto' && delegationMatches(rule, [trigger]))
        return rule && scope.listened && scope.observed ? { admissible: true, strength: 'inferred', basis: { source: trigger.source, scope: trigger.meta,
          via: 'admission', cell: 'unlistedUnaddressed', observation: { mode: 'auto' } } } : { admissible: false, reason: 'admission_ignored' }
      }
      if (!trigger.human) return machineGate(trigger)
      const allowed = allowedSender(settings, trigger.actor)
      const scope = listened(sources, trigger.source, trigger.meta)
      const row = scope.listened ? scope.row : undefined
      const recorded = { source: trigger.source, scope: trigger.meta, ...row === undefined ? {} : { row }, ...allowed ? { sender: senderName(allowed) } : {} }
      if (allowed && trigger.addressed) return { admissible: true, strength: 'explicit', basis: { ...recorded, via: 'addressed', addressed: trigger.addressed } }
      const cell = admissionCell(!!allowed, !!trigger.addressed)!
      // Unaddressed messages only use the admission table when the Source observes all messages in that scope.
      const receivable = !!trigger.addressed || (scope.listened && scope.observed)
      const admission = receivable ? admissionOf(settings, trigger.source, row, cell) : 'ignore'
      const basis = { ...recorded, via: 'admission' as const, cell, ...trigger.addressed ? { addressed: trigger.addressed } : {} }
      // Check explicit admission cells before thread follow-ups so a thread's tickets never weaken an explicit request to a follow-up.
      if (admission === 'explicit') return { admissible: true, strength: 'explicit', basis }
      // Direct-message threads belong to one sender (no follow-up for others), and inferred follow-ups require an accept mode other than off (when off, the table decides).
      if (!trigger.meta.groupSignalSender && !(trigger.addressed === 'direct' && !allowed) && (allowed || mode !== 'off') && participating(thread, tickets)) {
        return { admissible: true, strength: allowed ? 'explicit' : 'inferred', basis: { ...recorded, via: 'followup' } }
      }
      const standing = allowed && scope.listened && scope.observed && settings.policy.rules.some(rule => rule.enabled && delegationMatches(rule, [trigger]))
      if (admission === 'inferred' && (mode !== 'off' || standing)) return { admissible: true, strength: 'inferred', basis: { ...basis, observation: { mode: mode === 'off' ? 'observe' : mode } } }
      return { admissible: false, reason: !allowed ? 'not_a_member' : receivable && admission === 'ignore' ? 'admission_ignored' : 'no_mention' }
    },
    admitsInferred: (rules, triggers = []) => rules.length > 0
      && (!triggers.some(trigger => trigger.source === 'codex-daily') || rules.length === 1 && settings.policy.rules.some(rule => rule.id === rules[0] && rule.delegation?.codex && delegationMatches(rule, triggers)))
      && rules.every(id => settings.policy.rules.some(rule => rule.enabled && rule.id === id
      && (rule.delegation ? rule.delegation.mode === 'auto' && delegationMatches(rule, triggers) && triggers.every(trigger => {
        const scope = sources.scope(trigger)
        return (rule.delegation?.codex || !!allowedSender(settings, trigger.actor)) && scope.listened && scope.observed
      }) : mode === 'auto'))),
    revalidate(mandate: Mandate) {
      // Revalidation rules follow docs/002 (Eval path; Resume revalidates).
      const { basis } = mandate
      const { source } = basis
      const current = source && basis.scope ? sources.scope({ source, meta: basis.scope, actor: mandate.actor }) : undefined
      if (current && !current.listened) return false
      if (basis.scope?.groupAutomaticRecording === true && (mode !== 'auto' || !current?.listened || !current.observed)) return false
      if (source === 'codex-daily') return mandate.strength === 'inferred' && mandate.actor.source === source && basis.rules?.length === 1
        && !!current?.listened && current.observed && settings.policy.rules.some(rule => rule.enabled && rule.id === basis.rules?.[0]
          && rule.delegation?.codex && rule.delegation.mode === 'auto' && rule.delegation.owner === mandate.actor.id
          && basis.scope?.scopeKey === codexScopeKey(rule.delegation.codex))
      const automated = (rules: string[] | undefined) => !rules?.length ? mode === 'auto' : rules.every(id => settings.policy.rules.some(rule => rule.enabled && rule.id === id
        && (rule.delegation ? rule.delegation.mode === 'auto' && !!allowedSender(settings, mandate.actor) && mandate.actor.source === 'feishu'
          && (rule.delegation.groupSpace ? basis.scope?.loomSpace === rule.delegation.groupSpace && !!groupWorkspace(settings)
            && groupMaster(groupWorkspace(settings)!, mandate.actor.id) : !basis.scope?.loomSpace && mandate.actor.id === rule.delegation.owner) && current?.listened && current.observed && basis.scope?.direct !== true
          && rule.delegation.chatIds.includes(String(basis.scope?.chatId)) : mode === 'auto')))
      // Explicit follow-ups remain valid; inferred follow-ups require automatic, enabled matched rules.
      if (basis.via === 'followup') return mandate.strength === 'explicit' || automated(basis.rules)
      // A bot's candidate holds only while the bot remains on its Source's bot list and passes the observation checks below.
      if (basis.via === 'bot' && !listedBot(settings, mandate.actor)) return false
      // An admission-table Mandate holds while the sender's current cell still grants at least the original strength.
      if (basis.via === 'admission') {
        const { cell } = basis
        const listed = !!allowedSender(settings, mandate.actor)
        // A listed sender who addresses the agent is always explicit and uses no table cell.
        if (cell === 'unlistedAddressed' && listed) return true
        // A sender added to the allowed list since acceptance moves to the listed cell, and still undergoes observation checks below.
        const now = cell === 'unlistedUnaddressed' && listed ? 'listedUnaddressed' : cell
        if (now === 'listedUnaddressed' && !listed) return false
        const admission = admissionOf(settings, source ?? '', current?.listened ? current.row : undefined, now)
        if (STRENGTH[admission] < STRENGTH[mandate.strength]) return false
        if (mandate.strength === 'explicit') return true
      } else if (basis.via !== 'bot' && !allowedSender(settings, mandate.actor)) return false
      // Inferred Mandates hold only while their automatic rules and source authorization remain valid.
      if ((basis.via === 'admission' || basis.via === 'listed' || basis.via === 'bot') && basis.observation) return automated(basis.rules)
      return true
    },
  }
}

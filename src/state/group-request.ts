import type { Trigger } from '../core/index.ts'
import type { GroupRequestFeedback } from '../app/loom-types.ts'
import { escapeRegExp } from '../infra/text.ts'
import { z } from 'zod'

export const acceptedRequest: GroupRequestFeedback = { kind: 'accepted', text: '已接单。' }
export const deniedRequest: GroupRequestFeedback = { kind: 'permission', text: '你暂无本群的任务权限，请联系工作空间管理员。' }
export const incompleteRequest: GroupRequestFeedback = { kind: 'incomplete', text: '还没有明确要处理的事项。请在原话题告诉我你希望完成什么。' }
export const unavailableRequest: GroupRequestFeedback = { kind: 'unavailable', text: '暂时无法处理这条请求，请稍后在原话题重试。' }
export const clarificationRequest = (question: string): GroupRequestFeedback => ({ kind: 'clarification', text: `还缺一项信息，请在原话题回复。${question}` })
export const groupRequestFeedbackKey = (triggerId: string) => `group-request/${triggerId}`

const taskEntry = z.object({ workspace: z.uuid(), task: z.string().regex(/^[a-f\d]{32}$/), installation: z.literal('mine').optional() }).strict()
export function taskEntryQuery(params: URLSearchParams): string | undefined {
  if ([...params.keys()].length !== new Set(params.keys()).size) return
  const entry = taskEntry.safeParse(Object.fromEntries(params))
  return entry.success ? new URLSearchParams(entry.data).toString() : undefined
}
export const taskEntryPath = (query: string) => `/orchestrator/loom/?${query}#tasks`

/** Trust the mention resolved by the Feishu event, then exclude bare mentions and synthetic requests. */
export function namedGroupRequest(trigger: Trigger, botName: string): boolean {
  if (trigger.source !== 'feishu' || !trigger.human || trigger.addressed !== 'mention' || trigger.meta.direct !== false
    || trigger.meta.historyImport || trigger.meta.groupSignalSender || trigger.meta.deadlineRequest || trigger.meta.recordingId) return false
  const mention = new RegExp(`@(?:${escapeRegExp(botName)}|Friday|_user_\\d+)(?![a-zA-Z0-9_])`, 'gi')
  return /[\p{L}\p{N}]/u.test(trigger.text.replace(mention, ''))
}

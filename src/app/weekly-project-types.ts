import type { LoomSummaryPeriod } from './loom-types.ts'

export const weeklyWorkStatuses = ['planned', 'ready', 'in_progress', 'ongoing', 'blocked', 'completed'] as const
export type WeeklyWorkStatus = typeof weeklyWorkStatuses[number]
export type WeeklyProjectFields = {
  progress?: string
  blocker?: string
  next?: string
  owner?: string
  participants?: string[]
  target?: string
}
export type WeeklyProjectSource = {
  reportId: string
  sourceId: string
  label: string
  url?: string
  period?: LoomSummaryPeriod
  quotes: string[]
}
type WeeklyEntity = {
  id: string
  name: string
  fields: WeeklyProjectFields
  confirmed: string[]
}
export type WeeklyWork = WeeklyEntity & {
  kind: 'task' | 'milestone'
  status: WeeklyWorkStatus
  dependsOn: string[]
}
export type WeeklyProject = WeeklyEntity & { items: WeeklyWork[] }
export type WeeklyProjectCandidate = {
  id: string
  project: string
  kind: 'project' | 'task' | 'milestone'
  certainty: 'confirmed' | 'discussion' | 'unassigned'
  name: string
  fields: WeeklyProjectFields
  status?: WeeklyWorkStatus
  dependencies?: string[]
  source: WeeklyProjectSource
}
export type WeeklyProjectPending = WeeklyProjectCandidate & {
  reason: 'discussion' | 'unassigned' | 'unverified' | 'undated'
}
export type WeeklyProjectHistory = WeeklyProjectCandidate & {
  at: string
  action: 'updated' | 'historical' | 'pending' | 'confirmed' | 'dismissed' | 'edited'
  projectId?: string
  itemId?: string
} | {
  id: string; at: string; action: 'edited'; projectId: string; itemId?: string
  project: string; name: string; fields: WeeklyProjectFields; status?: WeeklyWorkStatus; dependencies?: string[]
}
export type WeeklyProjectBoard = {
  revision: number
  period?: string
  projects: WeeklyProject[]
  pending: WeeklyProjectPending[]
}
export type WeeklyProjectHistoryPage = { events: WeeklyProjectHistory[]; before?: string }

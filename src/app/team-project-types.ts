export const teamProjectsPath = '/workbench/team-projects'
export const teamProjectAgentPath = '/orchestrator/api/loom/team-project-agent'
export const teamProjectAgentGroupDraftsPath = teamProjectAgentPath + '/group-drafts'
export const teamProjectAgentSetupPath = teamProjectAgentPath + '/setup'
export const teamProjectLocalSetupUrl = 'http://127.0.0.1:40765/connect-project'
export const teamProjectsLanding = '/orchestrator/loom/?team-projects=1'

export const teamProjectKinds = ['progress', 'blocker', 'decision', 'proposal', 'next'] as const
export type TeamProjectKind = typeof teamProjectKinds[number]
export type TeamProjectContent = { kind: TeamProjectKind; text: string }

export interface TeamProject {
  id: string
  name: string
  version: number
  updatedAt: string
}

export type TeamProjectOrigin =
  | { kind: 'feishu'; messageId: string; url?: string }
  | { kind: 'workbench' }
  | { kind: 'agent'; draftId: string }

export type TeamProjectUpdate = TeamProjectContent & {
  id: string
  version: number
  author: string
  at: string
  origin: TeamProjectOrigin
  supersedes?: string
}

export interface TeamProjectSnapshot {
  project: TeamProject
  updates: TeamProjectUpdate[]
}

export type TeamProjectGroupDestination = { group: string; bot: string; reviewer: string }
export type TeamProjectDraft = TeamProjectContent & {
  id: string; digest: string; createdAt: string; groupDestination?: TeamProjectGroupDestination
}
export type TeamProjectDeliveryStatus = 'queued' | 'sending' | 'sent' | 'unknown' | 'cancelled'
export type TeamProjectGroupDelivery = TeamProjectPublished & {
  draftId: string; destination: TeamProjectGroupDestination; status: TeamProjectDeliveryStatus
}
export type TeamProjectDetail = TeamProjectSnapshot & {
  drafts: TeamProjectDraft[]; editable: string[]; groupDeliveries?: TeamProjectGroupDelivery[]
}
export type TeamProjectCatalog = { group: string; canCreate: boolean; projects: TeamProject[] }
export type TeamProjectPublished = { id: string; version: number }
export type TeamProjectStaged = { id: string; reviewUrl: string }
export type TeamProjectSetupPreview = { id: string; name: string; member: string }

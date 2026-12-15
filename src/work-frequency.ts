/** Ordered by the weakest evidence the workspace accepts for a new, unaddressed task. */
export const workFrequencies = ['low', 'medium', 'high', 'very-high'] as const
export type WorkFrequency = typeof workFrequencies[number]
export const defaultWorkFrequency: WorkFrequency = 'medium'
export const frequencyNames: Record<WorkFrequency, string> = { low: '低', medium: '中', high: '高', 'very-high': '极高' }
export const frequencyHints: Record<WorkFrequency, string> = {
  low: '群里有人明确提出要做什么、交付什么时介入。',
  medium: '也会回应值得查证的问题，或精简包含多项进展和决定的长消息。',
  high: '还会结合同一话题的多条发言，主动补上推进工作时缺少的资料或对照。',
  'very-high': '即使还没人提出问题，也会依据具体事实提前指出风险，例如两组数据用了不同口径。',
}
export const signalKinds = ['request', 'question-or-update', 'gap', 'risk'] as const
export const minimumFrequency: Record<typeof signalKinds[number], WorkFrequency> = {
  request: 'low', 'question-or-update': 'medium', gap: 'high', risk: 'very-high',
}
export const includesFrequency = (selected: WorkFrequency, minimum: WorkFrequency): boolean =>
  workFrequencies.indexOf(selected) >= workFrequencies.indexOf(minimum)

export interface WorkSignal {
  kind: typeof signalKinds[number]
  subject: string
  evidence: { id: string; quote: string }[]
}
export interface WorkSignalReview extends WorkSignal {
  frequency: WorkFrequency
  reason: string
}

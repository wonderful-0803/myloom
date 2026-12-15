export const personalAgents = ['codex', 'antigravity', 'gemini'] as const
export type PersonalAgent = typeof personalAgents[number]

export const personalAgentNames: Record<PersonalAgent, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  gemini: 'Gemini',
}

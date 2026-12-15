// Unversioned requests still belong to workbench tabs opened before the sidebar guide.
export const legacyGuideRound = '3'
// Publish the new round with its matching frontend. Existing tabs keep their own round.
export const guideRound = '4'
export const guideRoundQuery = '?round=' + guideRound
export type GuideRound = typeof legacyGuideRound | typeof guideRound

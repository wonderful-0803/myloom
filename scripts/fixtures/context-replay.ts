/** Isolated identities, source configuration and input mapping for the offline replay. */
import type { OpportunityMessage } from '../../src/context-opportunity.ts'
import { SettingsSchema, type Settings } from '../../src/policy.ts'
import { feishuTrigger } from '../../src/sources/feishu-trigger.ts'
import { ProductAccess } from '../../src/state/access.ts'
import { replayResearchRule } from '../../src/state/context-opportunity.ts'

export const installation = { id: 'offline-fixture', appId: 'cli_replay', botId: 'ou_bot', tenantKey: 'synthetic',
  operator: 'ou_alice', name: 'Offline replay', enabled: true, since: '2026-11-18T00:00:00.000Z' }
export const access = new ProductAccess(installation.id)
export function replaySettings(mode: Settings['eval']['mode']) {
  return SettingsSchema.parse({ eval: { mode }, sources: {
    github: { enabled: false }, feishu: { enabled: true, config: { ownerOnly: true, directMessages: false,
      chats: Array.from('abcdefg', suffix => ({ chatId: 'oc_' + suffix, listen: 'all' })) } },
  }, policy: { sources: { feishu: { allowed: ['ou_alice', 'ou_bob', 'ou_carol'].map(id => ({ id })) } }, rules: [replayResearchRule] } })
}
export function replayTrigger(message: OpportunityMessage, rootId?: string) {
  const match = /^feishu:chat-([a-z]+)$/.exec(message.scopeKey)
  if (!match) throw new Error('Unknown synthetic chat')
  return feishuTrigger({ message_id: 'om_' + message.id, chat_id: 'oc_' + match[1], sender_id: 'ou_' + message.authorId,
    chat_type: 'group', sender_type: 'user', content: message.text, create_time: message.at, ...(rootId ? { root_id: rootId } : {}) }, installation.botId, installation.appId)!
}

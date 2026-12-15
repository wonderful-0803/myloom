import { z } from 'zod'
import { personalAgents, type PersonalAgent } from '../personal-agent.ts'

export const codexWorkerPath = '/workbench/team-projects/codex-worker'
export const personalAgentPath = '/personal-agent'
export const codexWorkerDevicePath = '/orchestrator/api/loom/codex-worker/device'
export const codexWorkerSetupPath = '/orchestrator/api/loom/codex-worker/setup'
export const codexWorkerConnectUrl = 'http://127.0.0.1:40765/connect-worker'

export const codexWorkerSecret = z.string().regex(/^[a-f0-9]{64}$/)
export const personalAgentSchema = z.enum(personalAgents)
export const codexWorkerResult = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('ready'), markdown: z.string().trim().min(1).max(18_000)
    .refine(value => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|<at\b/iu.test(value)), format: z.enum(['text', 'docx']) }),
  z.strictObject({ kind: z.literal('blocked'), reason: z.string().trim().min(1).max(400) }),
])
export type CodexWorkerResult = z.infer<typeof codexWorkerResult>

const lease = { id: codexWorkerSecret, attempt: z.uuid() }
export const codexWorkerRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('poll') }),
  z.strictObject({ action: z.literal('start'), ...lease }),
  z.strictObject({ action: z.literal('renew'), ...lease }),
  z.strictObject({ action: z.literal('finish'), ...lease, result: codexWorkerResult }),
  z.strictObject({ action: z.literal('stopped'), ...lease }),
])
export type CodexWorkerRequest = z.infer<typeof codexWorkerRequest>

export const codexWorkerOffer = z.strictObject({
  ...lease,
  agent: personalAgentSchema.optional(),
  validForMs: z.int().min(1).max(45_000),
  prompt: z.string().min(1).max(64 * 1024),
})
export type CodexWorkerOffer = z.infer<typeof codexWorkerOffer>
export const codexWorkerSetup = z.strictObject({
  group: z.string().min(1).max(60),
  member: z.string().min(1).max(200),
  agent: personalAgentSchema.optional(),
})

export interface CodexWorkerSettings {
  group: string
  enabled: boolean
  revision: number
  device?: { name: string; status: 'online' | 'offline' | 'expired'; expiresAt: string; agent?: PersonalAgent }
}

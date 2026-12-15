import { z } from 'zod'
import { localReport, reportUploadBytes } from './report-import.ts'
import { StateConflict } from './ports.ts'

export const taskMaterialBodyBytes = Math.ceil(reportUploadBytes / 3) * 4 + 100_000
const base = { revision: z.number().int().nonnegative(), assignment: z.string().min(1).max(200) }
const content = {
  instruction: z.string().trim().min(1).max(4000).optional(),
  text: z.string().trim().min(1).max(20_000).refine(text => !text.includes('\0')).optional(),
  url: z.url({ protocol: /^https$/ }).max(2000).refine(value => {
    const url = new URL(value)
    return !url.username && !url.password
  }).optional(),
  file: z.object({ name: z.string().min(1).max(240), data: z.string().min(1).max(Math.ceil(reportUploadBytes / 3) * 4) }).strict().optional(),
}
const schema = z.discriminatedUnion('action', [
  z.object({ ...base, ...content, action: z.literal('save') }).strict(),
  z.object({ ...base, ...content, action: z.literal('continue'), useServer: z.boolean().optional() }).strict(),
  z.object({ ...base, action: z.literal('complete') }).strict(),
])

export function parseTaskIntervention(raw: unknown) {
  const input = schema.parse(raw)
  if (input.action === 'complete') return input
  const { file, text, ...rest } = input
  if (file && text) throw new StateConflict('正文和文件任选其一。')
  if (input.action === 'save' && !(file || text || input.instruction || input.url))
    throw new StateConflict('请填写要保存的内容。')
  const uploaded = file && localReport(file.name, file.data).material
  const material = uploaded ? { text: uploaded.text, name: file!.name } : text ? { text } : undefined
  return { ...rest, ...(material && { material }) }
}
export type TaskIntervention = ReturnType<typeof parseTaskIntervention>

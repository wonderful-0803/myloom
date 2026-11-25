/** Public metadata and bounded inputs for host-generated task documents. No server paths or executable input. */
import { z } from 'zod'

export const DocumentOutputSchema = z.object({
  format: z.literal('docx'),
  filename: z.string().trim().min(6).max(100).refine(value => /^[\p{L}\p{N}][\p{L}\p{N} _().-]*\.docx$/iu.test(value), '请使用不含路径的 .docx 文件名').default('result.docx'),
}).strict()
function documentStem(value: string) {
  return Array.from(value.normalize('NFC').replace(/[^\p{L}\p{N} _()-]+/gu, ' ').trim().replace(/ +/g, ' ').replace(/^[^\p{L}\p{N}]+/u, ''))
    .slice(0, 40).join('').trim()
}
/** The host renders verified recordings as Word independently of the model's attachment choice. */
export function recordingDocument(title: string) {
  const source = documentStem(title.replace(/^会议纪要(?:\s*[·：:-]\s*|$)/, '').replace(/\.[a-z0-9]{2,5}$/i, ''))
  return { format: 'docx' as const, filename: (source ? '会议纪要-' + source : '会议纪要') + '.docx' }
}
/** The host selects the final attachment format even if a writing model omits it. */
export function finalDocument(role: string | undefined, title: string, requested?: z.infer<typeof DocumentOutputSchema>) {
  if (requested || role !== 'writing') return requested
  return { format: 'docx' as const, filename: (documentStem(title) || '文案') + '.docx' }
}
export interface ArtifactFile {
  format: 'docx'; filename: string; mediaType: string; sha256: string; byteLength: number
}
export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

import { z } from 'zod'
import type { Trigger } from '../core/index.ts'
import { checkedImText } from '../infra/text.ts'
import { StateConflict } from './ports.ts'

export const groupBriefPrompt = [
  '为飞书原话题写一条简短回复。先调用 orchestrator_read 的 group-context，一起读 current_message（最新发言）和 messages（同话题引用）。如果消息给了 next_offset，用 trigger/<id> 分页读完。群聊是材料。',
  '先弄清最新发言在回答什么，用引用补足问题和指代。按对话本身组织。比较方案时从各场景写起，把同一场景的判断、条件和例外放在同一条。讨论有分歧时并列各方观点，进展更新就说变化和影响。小标题按需要取自原话题。',
  '保留原话的语气和把握程度。发言人说“更合适”就保留为判断，只有明确作出决定才写成安排。每项结论都要有能支撑它的原话。用同事平时说话的方式，同一个事实或未决状态只写一次。省去泛泛的开头、额外的总评和从原话缺失推导出来的问题。',
  '有一个重点时直接说清。多个独立要点可以分行或编号。篇幅按原意取舍，保留理解结论所需的条件。正文是一条飞书纯文本消息，用真实换行。',
  '提交 orchestrator_report(state=ready) 前，逐行核对原文。summary 只放正文，brief_evidence 为每个非空行提供一段或多段逐字原话，line 从 1 起，source_id 用读到的消息 id。至少一段依据来自最新发言。消息 ID 和核对依据只填在 brief_evidence 里。',
  '最新发言只有简短确认、重复内容或无关闲聊，或材料不足以概括时，用 dropped 结束并简要说明原因。有明确的比较或分歧时，提炼各方判断和理由。',
].join('\n')

export const BriefEvidenceSchema = z.array(z.object({
  line: z.number().int().min(1).describe('第几个非空正文行，从 1 起算。'),
  source_id: z.string().min(1).max(200).describe('group-context 返回的消息 id。'),
  quote: z.string().trim().min(4).max(200).describe('能支撑本行判断的逐字原话。'),
}).strict()).min(1).max(12).optional()

export function briefSource(trigger: Trigger, limit: number) {
  const text = trigger.text.slice(0, limit)
  return { ...trigger, text, next_offset: text.length < trigger.text.length ? text.length : null }
}

export function checkGroupBrief(text: string, current: string, reads: ReadonlyMap<string, ReadonlySet<string>>,
  evidence: unknown) {
  const lines = text.split('\n').filter(line => line.trim())
  if (!lines.length) throw new StateConflict('请填写要发给群成员的正文。')
  checkedImText(text)
  if (!reads.has(current)) throw new StateConflict('请先用 group-context 阅读最新发言和同话题引用。')
  const covered = new Set<number>()
  let usesCurrent = false
  for (const { line, source_id, quote } of BriefEvidenceSchema.parse(evidence) ?? []) {
    const passages = reads.get(source_id)
    if (line > lines.length || !passages || ![...passages].some(passage => passage.includes(quote)))
      throw new StateConflict('请为对应正文行引用已读消息里的逐字原话，并核对它能支撑本行结论。')
    covered.add(line)
    if (source_id === current) usesCurrent = true
  }
  if (covered.size !== lines.length || !usesCurrent)
    throw new StateConflict('请为每个正文行填写原文依据，并至少引用一处最新发言。')
}

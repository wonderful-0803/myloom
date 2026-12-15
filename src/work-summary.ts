import type { Ticket } from './core/index.ts'
import { GROUP_BRIEF_RULE } from './group-mode.ts'

export type WorkSummaryMode = 'concise' | 'detailed'

const summaryRequest = /工作(?:总结|小结)|进展(?:总结|小结)|项目周总结|(?:总结|整理|汇总).{0,15}(?:进展|(?:本|上|这)(?:一)?(?:周|月|天)(?:的)?工作)|(?:写|生成|整理|汇总).{0,12}(?:日报|周报)|^(?:日报|周报)$|(?:daily|weekly|progress) (?:work )?(?:summary|report)|summari[sz]e.{0,28}progress/iu
const detailed = /(?:^|[，。；,;\s])(?:请|要|写得|写|需要|整理|保留|汇总|输出|给我|来|一份|一版|一下)*\s*(?:详细|详版|完整版|逐项说明|逐条解释|展开|写长一点)|\b(?:detailed|comprehensive|in detail)\b/iu
const skipDetail = /(?:不用|不要|不必|无需).{0,5}详细|\b(?:no need to go in detail|not too detailed)\b/iu
export const summaryRewrite = /言简意赅|说人话|大白话|更易读|易读性|太复杂|太啰嗦|改.{0,12}(?:简洁|简短|精简|好读|通俗)|\bplain language\b/iu

export function isWorkSummaryRequest(text: string) {
  return summaryRequest.test(text.trim().split('\n', 1)[0]!)
}

export function workSummaryMode(ticket: Pick<Ticket, 'title' | 'mandate' | 'inputs'>, role: string | undefined, source: string, latest?: string): WorkSummaryMode | undefined {
  if ((role !== 'writing' && role !== 'summary') || ticket.mandate.actor.source === 'codex-daily') return
  const rules = ticket.mandate.basis.rules ?? []
  if (rules.includes(GROUP_BRIEF_RULE.id)) return
  const requested = [source, ticket.title, ticket.mandate.scope].some(isWorkSummaryRequest)
  if (!requested && !(rules.includes('office-summary') && summaryRewrite.test(source))) return
  const instruction = ticket.inputs.findLast(input => input.kind === 'material' && input.instruction?.trim())
  const wording = latest ?? (instruction?.kind === 'material' ? instruction.instruction! : source)
  return detailed.test(wording) && !skipDetail.test(wording) ? 'detailed' : 'concise'
}

/** Use a fixed calendar window only for an unqualified request for last week's progress. */
export function asksForLastWeek(text: string) {
  const request = text.trim().replace(/^@\S+\s*/u, '')
  return /^(?:(?:请|麻烦|帮我)\s*)*(?:总结|整理|汇总)(?:一下|下)?\s*上(?:一)?周(?:的)?(?:工作进展|工作|进展)[。！.!\s]*$/u.test(request)
    || /^(?:please\s+)?summari[sz]e\s+last week(?:['’]s)?\s+(?:work|progress)[.!\s]*$/iu.test(request)
}

export function workSummaryInstructions(mode: WorkSummaryMode) {
  return [
    '这是一份给同事快速看的工作总结。起草前按用户指定的群、主题和时间筛材料。上周指北京时间上一个周一至周日。只把本期发生的事当作进展。上期记录用于理解本期，除非用户要求回顾，否则不补进正文。',
    '先找真正做完、发生变化、明确决定、仍影响推进的卡点和已安排的下一步。同一事项合并，采用本期最后一次明确更新。未定的提议只在影响下一步时写一句。略过寒暄、玩笑、私人订阅、与推进无关的工具用法和逐条聊天记录。',
    '用谁做了什么、结果怎样的短句。写清实际状态。比如“现在可以导入周报”“还有两条任务没生成结果”。省略“已落地”“未闭环”等套词和每条重复的状态标签。一个段落或列表项只表达一个要点，保留影响后续的日期、数字和限制。',
    '标题写清主题和日期。开头一句话说本期最重要的变化。后面按项目列要点，按需写进展、卡点和下一步，空项直接省略。多个项目有同样的字段时，用一张简短表格，每格一两句。开头和列表避免重复同一事实。',
    '如果已读取的材料只有提问、闲聊或旧内容，一两句说明本期在这些材料中没有实质进展。资料覆盖不足时只说明具体缺口。明确要求引用时，用短标题或链接列关键依据，原话只摘支撑判断的部分。内部编号留在来源记录里。',
    '写法示例（事实虚构）。“登录通过验收，发布还差一次导出验证。”另起要点写“卡点　测试账号还没开通。”和“下一步　小周周三核对导出结果。”每句话让读者知道一件具体的事。',
    mode === 'detailed' ? '按用户要求展开有据可查的细节。' : '默认写到一屏能扫完。有几件值得说的事就列几条，通常三到五条。改稿时先删无关内容和重复，再重写句子。正文检查发现过长时，缩短后重新提交完整稿。',
  ].join('\n')
}

export function workSummaryLengthIssue(draft: string, mode?: WorkSummaryMode) {
  if (mode !== 'concise') return
  // Measure readable text so long Feishu URLs and Markdown syntax do not consume the writing budget.
  const body = draft.replace(/\[([^\]\n]+)\]\([^\n)]+\)/gu, '$1').replace(/https?:\/\/[^\s)）>]+/gu, '')
  const characters = Array.from(body.replace(/[\s#*|`>-]/gu, '')).length
  const eastAsian = (body.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu) ?? []).length
  if ((eastAsian > 600 && characters > 1100) || (body.match(/[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*/gu) ?? []).length > 420)
    return '这份工作总结正文过长。请删去无关话题、期外资料、长引用和重复说明。用一句结论加少量要点，只保留关键进展、当前卡点和明确的下一步。'
}

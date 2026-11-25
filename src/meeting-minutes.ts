import { marked, type Token } from 'marked'

const sections = ['讨论重点', '明确决定', '待办、负责人、截止时间', '待确认项'] as const
const noActions = '未明确待办。'
const timestamp = /\[S1\s+\d{2,3}:[0-5]\d(?:\s*[-–—]\s*\d{2,3}:[0-5]\d)?\]/

export const recordingMinutesFormat = [
  '以可编辑 Word 会议纪要为交付标准。在 orchestrator_report 的 ready.summary 提交完整 Markdown 正文，Loom 固定生成 DOCX 并发回原话题，无须填写 document。',
  '按以下顺序写二级标题：' + sections.map(name => '## ' + name).join('、') + '。讨论重点写清要点和必要的背景，一项一条；只把已经拍板的事项列为决定。待确认项写清卡点和待核实的内容。无对应信息时写明未提及。',
  '有待办时写清事项、负责人、截止时间和录音依据。单个事项可以用短段落，待办或待确认项较多时优先用 Markdown 表格。录音没有明确的人或时间填“待确认”。没有待办时，这一节写“' + noActions + '”即可。',
  '关键结论、决定和待办引用转写中的 [S1 00:00] 时间。只使用录音，区分提议和已定事项，匿名说话人不能当作真实姓名。用一句话提醒自动转写可能有误。',
].join('\n')

/** Check the report before publishing any immutable artifact or updating the ready state. */
export function checkRecordingMinutes(body: string) {
  const blocks = new Map<string, Token[]>()
  let section: Token[] | undefined
  for (const token of marked.lexer(body, { gfm: true })) {
    if (token.type === 'heading' && token.depth <= 2) {
      section = token.depth === 2 ? [] : undefined
      if (section) blocks.set(token.text.trim(), section)
    } else if (token.type !== 'space') section?.push(token)
  }
  const missing = sections.filter(name => !blocks.get(name)?.length)
  if (missing.length) throw new Error('纪要缺少有正文的二级标题，请补齐：' + missing.join('、') + '。')
  const actions = blocks.get(sections[2])!.map(token => token.raw.trim()).join('\n')
  if (actions !== noActions && !timestamp.test(actions)) throw new Error('有待办时请写出事项及录音时间依据。无待办时写“' + noActions + '”')
  if (!timestamp.test(body)) throw new Error('请为纪要中的关键内容补上来自转写的时间引用，例如 [S1 00:00]。')
}

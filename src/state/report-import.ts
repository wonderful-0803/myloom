import { extname } from 'node:path'
import { z } from 'zod'
import type { LoomSummaryPeriod } from '../app/loom-types.ts'
import { readDocx } from './docx.ts'
import { StateConflict } from './ports.ts'

// Keep base64 plus its JSON envelope below the existing LAN gateway limit.
export const reportUploadBytes = 1_500_000
export const reportImportChars = 48_000
export const maxLinkedReports = 32
const token = z.string().regex(/^[A-Za-z0-9]{6,128}$/)
export type ReportDocument = { kind: 'docx' | 'wiki'; token: string; url: string }
export type ReportProjectFields = { name: string; parent?: string; responsible?: { name: string; text: string }; period?: LoomSummaryPeriod }
export type ImportedReportSource = { title: string; text: string; source: 'file' | 'feishu'; url?: string; documentId?: string; period?: LoomSummaryPeriod; projectFields?: ReportProjectFields[] }
export type ImportedReportMaterial = ImportedReportSource & { linked?: ImportedReportSource[]; linkedReports?: { read: number; date?: string }; unavailableMaterials?: number }
export type ReportLink = { document: ReportDocument; date?: string; period?: LoomSummaryPeriod }
export type ReportReadTarget = { document: ReportDocument } | { material: ImportedReportSource; links: ReportLink[] }

export function reportTitle(value: string) {
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120) || '未命名报告'
}

export function reportText(input: string) {
  const text = input.replace(/\r\n?/g, '\n').trim()
  if (!text || text.includes('\0')) throw new StateConflict('未读取到有效报告正文。')
  if (text.length > reportImportChars) throw new StateConflict(`报告正文超过 ${reportImportChars} 字符，请拆成几份再导入。`)
  return text
}

export function localReport(name: string, data: string, followLinks = false): { material: ImportedReportSource; links: ReportLink[] } {
  const extension = extname(name).toLowerCase()
  if (!['.txt', '.md', '.markdown', '.docx'].includes(extension) || /[/\\\u0000-\u001f]/.test(name))
    throw new StateConflict('请选择 TXT、Markdown 或 DOCX 文件。')
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length > reportUploadBytes || bytes.toString('base64') !== data) throw new StateConflict('文件无效或超过 1.5 MB。')
  let raw: string, targets: { url:string; label:string }[] = []
  try {
    if (extension === '.docx') ({ text:raw,links:targets } = readDocx(bytes,followLinks))
    else raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  }
  catch { throw new StateConflict(extension === '.docx' ? '无法读取此 DOCX，请检查文件格式或导出为文本。' : '请使用 UTF-8 编码的文本文件。') }
  const text = reportText(raw)
  return { material:{ title: reportTitle(name.slice(0, -extension.length)), text, source: 'file' },
    links:followLinks ? [...targets.flatMap(link=>reference(link.url,reportDate(link.label))),...plainReportLinks(text)] : [] }
}

export function reportDocumentLink(value: string): ReportDocument {
  const error = () => new StateConflict('请粘贴飞书新版云文档或知识库链接。')
  let url: URL
  try { url = new URL(value) } catch { throw error() }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !/^(?:[a-z0-9-]+\.)?(?:feishu\.cn)$/.test(url.hostname)) throw error()
  const path = /^\/(docx|wiki)\/([a-z0-9]+)\/?$/i.exec(url.pathname)
  const id = token.safeParse(path?.[2])
  if (!path || !id.success) throw error()
  const kind = path[1]!.toLowerCase() as ReportDocument['kind']
  return { kind, token: id.data, url: url.origin + '/' + kind + '/' + id.data }
}

const fullDate = '20\\d{2}(?:\\d{4}|[-./年]\\d{1,2}[-./月]\\d{1,2}日?)'
const fullDatePattern = new RegExp('(?<!\\d)'+fullDate+'(?!\\d)','u')
const dateRange = new RegExp('(?<!\\d)('+fullDate+')\\s*(?:[-—–－]{1,2}|[~～至到]|\\.\\.)\\s*('+fullDate+'|\\d{1,2}[-./月]\\d{1,2}日?)(?!\\d)','u')
const dateHeading = new RegExp('^[#【（(\\s]*'+fullDate+'(?!\\d)','u')

function dateValue(value: string, year?: string) {
  const parts = /^\d{8}$/.test(value) ? [value.slice(0,4),value.slice(4,6),value.slice(6)] : value.match(/\d+/g) ?? []
  if (parts.length===2 && year) parts.unshift(year)
  if (parts.length!==3) return
  const date = [parts[0],parts[1]!.padStart(2,'0'),parts[2]!.padStart(2,'0')].join('-')
  if (z.iso.date().safeParse(date).success) return date
}
export const reportDate = (label: string) => {
  const value = fullDatePattern.exec(label.normalize('NFKC'))?.[0]
  return value && dateValue(value)
}
export function reportDateRange(label: string): LoomSummaryPeriod | undefined {
  const match = dateRange.exec(label.normalize('NFKC'))
  if (!match) return
  const start = dateValue(match[1]!)
  if (!start) return
  let end = dateValue(match[2]!,start.slice(0,4))
  if (end && end<start && start.slice(5,7)==='12' && end.slice(5,7)==='01' && !fullDatePattern.test(match[2]!))
    end = dateValue(match[2]!,String(Number(start.slice(0,4))+1))
  if (end && end>=start) return {start,end}
}
export function reportCoverage(title: string, text: string) {
  const fromTitle = reportDateRange(title)
  if (fromTitle) return fromTitle
  const headings = text.split('\n').map(line=>line.trim()).filter(Boolean).slice(0,12)
  for (const line of headings) {
    if (!dateHeading.test(line) && !/周报|日报|报告(?:范围|周期)|汇报(?:范围|周期)|统计(?:范围|周期)|本期(?:范围|周期)/u.test(line)) continue
    const period = reportDateRange(line)
    if (period) return period
  }
}
const cloudUrl = /https:\/\/[a-z0-9.\-]+\/(?:docx|wiki)\/[a-z0-9]{6,128}(?![\w/-])/gi

function reference(url: string, date?: string, period?: LoomSummaryPeriod): ReportLink[] {
  try {
    const decoded = /^https%3a/i.test(url) ? decodeURIComponent(url) : url
    return [{ document:reportDocumentLink(decoded), ...(date && { date }), ...(period && {period}) }]
  } catch { return [] }
}
export function plainReportLinks(text: string) {
  let section: string | undefined
  let sectionPeriod: LoomSummaryPeriod | undefined
  return text.split('\n').flatMap(line => {
    const label = line.replace(cloudUrl,'')
    const date = reportDate(label), period = reportDateRange(label)
    if (/^#{1,6}\s/u.test(line)) { section = date; sectionPeriod = period }
    return [...line.matchAll(cloudUrl)].flatMap(([url])=>reference(url,date ?? section,period ?? (!date ? sectionPeriod : undefined)))
  })
}

const urlField = z.string().max(2400).optional()
const element = z.object({
  text_run:z.object({ content:z.string(), text_element_style:z.object({ link:z.object({ url:urlField }).optional() }).optional() }).optional(),
  mention_doc:z.object({ title:z.string().optional(), url:urlField, token:token.optional(), obj_type:z.number().optional() }).optional(),
  link_preview:z.object({ url:urlField }).optional(),
})
const richText = z.object({ elements:z.array(z.unknown()) })
const preview = z.object({ link_preview:z.object({ url:z.string().max(2400) }) })
export function blockReportLinks(blocks: unknown[], origin: string) {
  let section: string | undefined
  let sectionPeriod: LoomSummaryPeriod | undefined
  return blocks.flatMap(block => {
    if (!block || typeof block!=='object') return []
    const linkBlock = preview.safeParse(block)
    if (linkBlock.success) return reference(linkBlock.data.link_preview.url,section,sectionPeriod)
    for (const [key,value] of Object.entries(block)) {
      const rich = richText.safeParse(value)
      if (!rich.success) continue
      const elements = rich.data.elements.flatMap(value=>{ const parsed=element.safeParse(value); return parsed.success ? [parsed.data] : [] })
      const line = elements.map(value=>value.text_run?.content ?? value.mention_doc?.title ?? '').join('')
      const label = line.replace(cloudUrl,'')
      const date = reportDate(label), period = reportDateRange(label)
      if (/^heading[1-9]$/.test(key)) { section = date; sectionPeriod = period }
      return elements.flatMap(({text_run,mention_doc,link_preview})=>{
        const url = text_run?.text_element_style?.link?.url ?? mention_doc?.url ?? link_preview?.url ??
          (mention_doc?.obj_type===22 && mention_doc.token ? origin+'/docx/'+mention_doc.token : undefined)
        const title = mention_doc?.title ?? text_run?.content ?? ''
        const linkDate = reportDate(title)
        return url ? reference(url,linkDate ?? date ?? section,
          reportDateRange(title) ?? (linkDate && linkDate!==date ? undefined : period ?? (!date ? sectionPeriod : undefined))) : []
      }).concat(plainReportLinks(line).map(link=>({...link,date:link.date ?? section,period:link.period ?? (!link.date ? sectionPeriod : undefined)})))
    }
    return []
  })
}

const projectColumn = /^(?:项目(?:名称)?|重点工作|工作事项|工作内容|任务(?:名称)?)$/u
const parentColumn = /^(?:母项目|主项目|父项目|所属项目)(?:名称)?$/u
const childColumn = /^(?:子项目|子任务)(?:名称)?$/u
const responsibleColumn = /^(?:(?:项目|任务)?(?:跟进人|负责人)|主责人|牵头人)$/u
const periodColumn = /^(?:(?:项目|报告|周报|汇报|计划)?(?:周期|时间(?:区间|范围)?)|起止(?:时间|日期))$/u
const compact = (text: string) => text.replace(/\s+/gu,'')
export const reportProjectName = (text: string) => text.trim().replace(/^\s*(?:\d+[、.．)）]|[一二三四五六七八九十]+、)\s*/u,'').trim()
export const hasReportTableFields = (text: string) => text.split('\n').some(line => {
  const label = compact(line)
  return responsibleColumn.test(label) || periodColumn.test(label) || childColumn.test(label)
})
const textCellElement = z.object({ text_run:z.object({ content:z.string() }).optional(), mention_doc:z.object({ title:z.string().optional() }).optional(),
  mention_user:z.object({ user_id:z.string().min(1) }).optional() })
const tableBlock = z.object({
  block_id:z.string(),
  children:z.array(z.string()).optional(),
  table:z.object({ cells:z.array(z.string()), property:z.object({ column_size:z.number().int().min(2).max(50) }) }).optional(),
}).passthrough()
type ReportCell = { text: string; lines: string[]; mentions: number }
const personName = /^(?=.*\p{L})[\p{L}\p{N}\p{M}· ._'’()（）-]{1,80}$/u
const visiblePerson = (name: string) => personName.test(name) && !/^(?:未知用户|已删除用户|待定|暂无|未指定|无|none|n\/?a)$/iu.test(name)

/** Align a cell's @ names to the same row's two adjacent text anchors in the plain-text snapshot. */
function mentionNames(words: string[], before: string | undefined, after: string | undefined, count: number) {
  if (!before || !after || count>8) return
  const prefix = compact(before), suffix = compact(after)
  const matches = new Set<string>()
  for (let i=0;i<words.length;i++) {
    if (compact(words[i]!)!==prefix) continue
    const next = words.slice(i+1,i+count+3)
    const end = next.findIndex(line=>compact(line).startsWith(suffix))
    if (end<1) continue
    const candidate = next.slice(0,end).join(' ').trim()
    if (!candidate.startsWith('@')) continue
    const names = candidate.slice(1).split('@').map(name=>name.trim().replace(/[、,，;；]+$/u,'').trim())
    if (names.length===count && names.every(visiblePerson)) matches.add(names.join('、'))
  }
  if (matches.size===1) return matches.values().next().value
}

/** Preserve row boundaries from the block API and visible names from raw_content. */
export function tableReportFields(blocks: unknown[], text: string): ReportProjectFields[] {
  const words = text.split('\n').map(line=>line.trim()).filter(Boolean)
  const rows = new Map(blocks.flatMap(value=>{
    const parsed=tableBlock.safeParse(value)
    return parsed.success ? [[parsed.data.block_id,parsed.data] as const] : []
  }))
  const textBlocks = (blockId: string, depth=0): ReportCell => {
    const block = rows.get(blockId)
    if (!block || depth>12) return {text:'',lines:[],mentions:0}
    const content = Object.values(block).find(value=>richText.safeParse(value).success)
    const own = richText.safeParse(content)
    const elements = own.success ? own.data.elements.flatMap(value=>{
      const parsed=textCellElement.safeParse(value)
      return parsed.success ? [parsed.data] : []
    }) : []
    const lines = elements.map(item=>item.text_run?.content ?? item.mention_doc?.title ?? '').join('').trim().split('\n').filter(Boolean)
    const children = (block.children ?? []).map(id=>textBlocks(id,depth+1))
    lines.push(...children.flatMap(child=>child.lines))
    return {text:lines.join('\n'),lines,mentions:elements.filter(item=>item.mention_user).length+children.reduce((total,child)=>total+child.mentions,0)}
  }
  const output: ReportProjectFields[] = []
  for (const { table } of rows.values()) {
    if (!table || table.cells.length>1600) continue
    const width = table.property.column_size
    const cells = table.cells.map(id=>textBlocks(id))
    let project=-1, parent=-1, responsible=-1, period=-1
    for (let i=0;i+width<=cells.length;i+=width) {
      const row=cells.slice(i,i+width)
      const labels=row.map(cell=>compact(cell.text))
      const mainHeader=labels.findIndex(label=>parentColumn.test(label) || projectColumn.test(label))
      const childHeader=labels.findIndex(label=>childColumn.test(label))
      const projectHeader=childHeader>=0 ? childHeader : mainHeader
      const responsibleHeader=labels.findIndex(label=>responsibleColumn.test(label))
      const periodHeader=labels.findIndex(label=>periodColumn.test(label))
      if (projectHeader>=0 && (responsibleHeader>=0 || periodHeader>=0 || childHeader>=0 && mainHeader>=0)) {
        project=projectHeader; parent=childHeader>=0 ? mainHeader : -1; responsible=responsibleHeader; period=periodHeader
        continue
      }
      const name=reportProjectName(row[project]?.lines[0] ?? '')
      if (!name || name.length>120) continue
      const parentName=reportProjectName(row[parent]?.lines[0] ?? '')
      const cell=row[responsible], range=reportDateRange(row[period]?.text ?? '')
      let owner: string | undefined
      if (cell?.mentions) {
        const before=row.slice(0,responsible).reverse().find(cell=>cell.lines.length)?.lines.at(-1)
        const after=row.slice(responsible+1).find(cell=>cell.lines.length)?.lines[0] ?? cells[i+width+project]?.lines[0]
        owner=mentionNames(words,before,after,cell.mentions)
      } else if (cell && visiblePerson(cell.text.trim())) owner=cell.text.trim()
      if (owner || range || parentName) output.push({ name, ...(parentName && parentName.length<=120 && {parent:parentName}), ...(range && {period:range}),
        ...(owner && {responsible:{name:owner,text:'项目 '+name+' · 跟进人 '+owner}}) })
    }
  }
  return output
}

export function selectReportLinks(links: ReportLink[], requestedDate?: string) {
  const dated = links.flatMap(link=>link.date ? [link.date] : [])
  const date = requestedDate ?? dated.sort().at(-1)
  const selected = new Map<string,ReportDocument>()
  for (const { document,date:linkDate } of links) {
    if (!date || linkDate===date) selected.set(document.kind+'/'+document.token,document)
  }
  if (requestedDate && !selected.size) throw new StateConflict('这个目录中没有找到该起始日期的周报链接。')
  return { date, links:[...selected.values()].slice(0,maxLinkedReports), omitted:Math.max(0,selected.size-maxLinkedReports) }
}

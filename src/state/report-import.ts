import { extname } from 'node:path'
import { z } from 'zod'
import { readDocxText } from './docx.ts'
import { StateConflict } from './ports.ts'

// Keep base64 plus its JSON envelope below the existing LAN gateway limit.
export const reportUploadBytes = 1_500_000
export const reportImportChars = 48_000
const token = z.string().regex(/^[A-Za-z0-9]{6,128}$/)
export type ReportDocument = { kind: 'docx' | 'wiki'; token: string; url: string }
export type ImportedReportMaterial = { title: string; text: string; source: 'file' | 'feishu'; url?: string }

export function reportTitle(value: string) {
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120) || '未命名报告'
}

export function reportText(input: string) {
  const text = input.replace(/\r\n?/g, '\n').trim()
  if (!text || text.includes('\0')) throw new StateConflict('未读取到有效报告正文。')
  if (text.length > reportImportChars) throw new StateConflict(`报告正文超过 ${reportImportChars} 字符，请拆成几份再导入。`)
  return text
}

export function localReport(name: string, data: string): ImportedReportMaterial {
  const extension = extname(name).toLowerCase()
  if (!['.txt', '.md', '.markdown', '.docx'].includes(extension) || /[/\\\u0000-\u001f]/.test(name))
    throw new StateConflict('请选择 TXT、Markdown 或 DOCX 文件。')
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length > reportUploadBytes || bytes.toString('base64') !== data) throw new StateConflict('文件无效或超过 1.5 MB。')
  let raw: string
  try { raw = extension === '.docx' ? readDocxText(bytes) : new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { throw new StateConflict(extension === '.docx' ? '无法读取此 DOCX，请检查文件格式或导出为文本。' : '请使用 UTF-8 编码的文本文件。') }
  return { title: reportTitle(name.slice(0, -extension.length)), text: reportText(raw), source: 'file' }
}

export function reportDocumentLink(value: string): ReportDocument {
  const error = () => new StateConflict('请粘贴飞书新版云文档或指向新版云文档的知识库链接。')
  let url: URL
  try { url = new URL(value) } catch { throw error() }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !/^(?:[a-z0-9-]+\.)?(?:feishu\.cn)$/.test(url.hostname)) throw error()
  const path = /^\/(docx|wiki)\/([a-z0-9]+)\/?$/i.exec(url.pathname)
  const id = token.safeParse(path?.[2])
  if (!path || !id.success) throw error()
  return { kind: path[1]!.toLowerCase() as ReportDocument['kind'], token: id.data, url: url.origin + url.pathname }
}

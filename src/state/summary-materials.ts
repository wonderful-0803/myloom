/** Reads only materials linked directly by a verified, selected Feishu group message. */
import { execFile } from 'node:child_process'
import { lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { HistoricalMessageSchema } from '../sources/feishu-trigger.ts'
import type { FeishuWire } from './feishu.ts'

const exec = promisify(execFile)
const token = z.string().regex(/^[A-Za-z0-9]{6,128}$/)
const docLink = /https:\/\/(?:[a-z0-9-]+\.)?(?:feishu\.cn|larksuite\.com)\/docx\/[A-Za-z0-9]{6,128}(?![\w/-])/gi
export function linkedDocuments(text: string) {
  const found = new Map<string,string>()
  for (const match of text.matchAll(docLink)) {
    const url = new URL(match[0])
    found.set(token.parse(url.pathname.split('/').at(-1)), url.href)
  }
  return found
}

export async function sharedDocument(wire: FeishuWire, chatId: string, id: string, signal: AbortSignal) {
  try {
    const result = await wire.lark<unknown>(['api', 'GET', '/open-apis/drive/v1/permissions/' + token.parse(id) + '/members',
      '--params', JSON.stringify({ type:'docx' })], AbortSignal.any([signal, AbortSignal.timeout(8000)]))
    const parsed = z.object({ items: z.array(z.object({ member_type:z.string(), member_id:z.string(), perm:z.string() })) }).parse(result)
    return parsed.items.some(member => member.member_type === 'openchat' && member.member_id === chatId && ['view','edit','full_access'].includes(member.perm))
  } catch {
    signal.throwIfAborted()
    return false
  }
}

const excerpt = (value: string) => value.replaceAll('\0','').trim().slice(0,6000)
export async function documentText(wire: FeishuWire, chatId: string, id: string, signal: AbortSignal) {
  if (!await sharedDocument(wire,chatId,id,signal)) return
  const data = await wire.lark<unknown>(['api','GET','/open-apis/docx/v1/documents/' + token.parse(id) + '/raw_content'],
    AbortSignal.any([signal,AbortSignal.timeout(10000)]))
  const text = excerpt(z.object({ content:z.string() }).parse(data).content)
  if (text) return { label:'飞书云文档', text }
}

const resource = z.object({ file_key:z.string().regex(/^file_[A-Za-z0-9_-]{1,200}$/), file_name:z.string().min(1).max(255) })
const formats = new Set(['.txt','.md','.csv','.tsv','.json','.docx','.pdf'])
function wordText(xml: string) {
  return xml.replace(/<w:tab\b[^>]*\/>/g,'\t').replace(/<\/w:p>/g,'\n')
    .replace(/<[^>]*>/g,'').replace(/&(amp|lt|gt|quot|apos);/g, (entity:string) =>
      ({'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'"})[entity] ?? entity)
}

export async function attachmentText(wire: FeishuWire, source: { messageId: string; chatId: string; sender: string }, signal: AbortSignal) {
  if (!wire.download || !/^om_[A-Za-z0-9_-]+$/.test(source.messageId)) return
  const { items } = z.object({items:z.array(HistoricalMessageSchema)}).parse(await wire.lark(
    ['api','GET','/open-apis/im/v1/messages/mget','--params',JSON.stringify({message_ids:[source.messageId]})],
    AbortSignal.any([signal,AbortSignal.timeout(8000)])))
  const message = items.find(item => item.message_id===source.messageId && item.chat_id===source.chatId &&
    item.sender.id===source.sender && item.sender.sender_type==='user' && !item.deleted && item.msg_type==='file')
  if (!message?.body) return
  const { file_key, file_name } = resource.parse(JSON.parse(message.body.content))
  const extension = extname(file_name).toLowerCase()
  if (!formats.has(extension)) return
  const folder = await mkdtemp(join(tmpdir(),'loom-summary-'))
  try {
    const saved = resolve(folder, await wire.download(source.messageId,file_key,folder,AbortSignal.any([signal,AbortSignal.timeout(15000)])))
    // The CLI writes one regular file directly under the private scratch directory.
    const info = await lstat(saved)
    if (!info.isFile() || info.size>10_000_000 || !((await realpath(saved)).startsWith((await realpath(folder)) + '/'))) return
    let raw: string
    if (extension==='.docx') {
      raw = wordText((await exec('unzip',['-p',saved,'word/document.xml'],{ signal,timeout:5000,maxBuffer:1_000_000 })).stdout)
    } else if (extension==='.pdf') {
      raw = (await exec('pdftotext',['-enc','UTF-8','-l','20',saved,'-'],{ signal,timeout:5000,maxBuffer:1_000_000 })).stdout
    } else {
      const bytes = await readFile(saved)
      raw = new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0, Math.min(bytes.length, 80_000)), { stream:bytes.length>80_000 })
      if (raw.includes('\0')) return
    }
    const text = excerpt(raw)
    if (text) return { label:file_name.replace(/[\u0000-\u001f]/g,'').slice(0,120), text }
  } finally {
    await rm(folder,{ recursive:true,force:true })
  }
}

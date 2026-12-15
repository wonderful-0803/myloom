import type { ImportedReportSource } from './report-import.ts'
import { reportProjectName } from './report-import.ts'

/** Only a native finish reason can trigger a smaller request. Never parse model or provider text as control. */
export class ReportOutputLimit extends Error {
  constructor() { super('拾序单次输出达到模型长度上限。') }
}

type Source = Pick<ImportedReportSource, 'title' | 'text'> & Required<Pick<ImportedReportSource, 'projectFields'>> & { id: string }
export type ReportPart = Source & { offset: number; continuation?: string }
const targetChars = 2800
const targetRows = 6
const maxDepth = 3

/** Recover a unique contiguous original excerpt when table line breaks were lost in model output. */
export function reportExcerpt(text: string, quote: string) {
  if (text.includes(quote)) return quote
  if (!text.includes('\n')) return
  // Do not join separate words, numbers or project identifiers across rows.
  const breaks = /(?<=[。！？；：】）])[^\S\n]*\n\s*(?=\p{Script=Han})/gu
  const flat = text.replace(breaks,'')
  const needle = quote.replace(breaks,'')
  const index = flat.indexOf(needle)
  if (index<0 || index!==flat.lastIndexOf(needle)) return
  let start = index, end = index+needle.length
  for (const match of text.matchAll(breaks)) {
    if (match.index<=start) start+=match[0].length
    if (match.index<end) end+=match[0].length
  }
  const original = text.slice(start,end)
  if (original.length<=500 && original.replace(breaks,'')===needle) return original
}

// Prefer exact project rows (including Feishu numbered table cells) to incidental references in prose.
function headings(source: Source) {
  const fields = new Set(source.projectFields.map(field => field.name))
  const offsets: { offset: number; name: string }[] = []
  for (const line of source.text.matchAll(/^.+$/gm)) {
    const name = reportProjectName(line[0]!.replace(/^\s*#{1,6}\s+/, ''))
    if (fields.has(name) || /^\s*(?:#{1,6}\s+|\d+[、.．)）]\s*[^。；]{2,50}项目(?:[：:]|$))/u.test(line[0]!))
      offsets.push({ offset:line.index, name })
  }
  return offsets
}

function cut(text: string, target: number) {
  const start = Math.floor(target * 0.55)
  for (const sep of ['\n\n','\n','。','；','. ',' ']) {
    const pos = text.lastIndexOf(sep,target-sep.length)
    if (pos>=start) return pos+sep.length
  }
  return /[\uDC00-\uDFFF]/.test(text[target]!) ? target-1 : target
}

function fragment(source: ReportPart, markers: ReturnType<typeof headings>, start: number, end: number) {
  const text = source.text.slice(start,end)
  const previous = markers.filter(item=>item.offset<=start).at(-1)
  const continuation = previous ? (previous.offset<start ? previous.name : undefined) : source.continuation
  const projectFields = source.projectFields.filter(field=>{
    let rows = markers.filter(item=>item.name===field.name)
    if (rows.length>1 && field.responsible) {
      const name = field.responsible.name
      const matching = rows.filter(row=>{
        const next = markers[markers.indexOf(row)+1]
        return source.text.slice(row.offset,next?.offset).includes(name)
      })
      if (matching.length) rows = matching
    }
    return continuation===field.name || (rows.length ? rows.some(row=>row.offset>=start && row.offset<end) : text.includes(field.name))
  })
  return { id:source.id,title:source.title,text,offset:source.offset+start,continuation,projectFields }
}

function parts(source: ReportPart, markers: ReturnType<typeof headings>) {
  const result: ReportPart[] = []
  let start = 0
  while (start<source.text.length) {
    const ahead = markers.filter(item=>item.offset>=start)
    let end = ahead[targetRows]?.offset ?? source.text.length
    if (end-start>targetChars) {
      const boundary = ahead.filter(item=>item.offset>start && item.offset<=start+targetChars).at(-1)
      end = boundary && boundary.offset-start>=350 ? boundary.offset : start+cut(source.text.slice(start), targetChars)
    }
    const part = fragment(source,markers,start,end)
    if (part.text.trim()) result.push(part)
    start = end
  }
  return result
}

function subdivide(batch: ReportPart[]) {
  if (batch.length>1) {
    const mid = Math.ceil(batch.length/2)
    return [batch.slice(0,mid),batch.slice(mid)]
  }
  const part = batch[0]!
  if (part.text.trim().length<100) return []
  const markers = headings(part), length = part.text.length, mid = Math.ceil(length/2)
  const boundary = markers.filter(item=>Math.abs(item.offset-mid)<=length/4)
    .sort((a,b)=>Math.abs(a.offset-mid)-Math.abs(b.offset-mid))[0]
  const end = boundary?.offset ?? cut(part.text,mid)
  const pieces = [fragment(part,markers,0,end),fragment(part,markers,end,length)]
  return pieces.every(piece=>piece.text.trim()) ? pieces.map(piece=>[piece]) : []
}

/** Batches run serially in the existing job lane. The caller commits only the complete report. */
export async function reportBatches<T>(sources: Source[], directory: boolean,
  progress: (phase:string)=>Promise<void>, run: (parts:ReportPart[], split:boolean)=>Promise<T>) {
  const documents = directory ? sources.slice(1) : sources
  const marked = documents.map(source=>headings(source))
  const long = sources.reduce((n,s)=>n+s.text.length,0)>targetChars ||
    documents.reduce((n,s,i)=>n+Math.max(s.projectFields.length,marked[i]!.length),0)>targetRows
  const initial = (long ? documents : sources).map(({id,title,text,projectFields})=>({id,title,text,projectFields,offset:0}))
  const groups: ReportPart[][] = []
  if (!long) groups.push(initial)
  else for (const [index,source] of initial.entries()) for (const part of parts(source,marked[index]!)) {
    const last = groups.at(-1)
    if (last && !last.some(p=>p.id===part.id) && last.reduce((n,p)=>n+p.text.length,part.text.length)<=targetChars &&
        last.reduce((n,p)=>n+p.projectFields.length,part.projectFields.length)<=targetRows) last.push(part)
    else groups.push([part])
  }
  const queue = groups.map(batch=>({batch,depth:0}))
  const results:T[] = []
  let recovered = false
  while (queue.length) {
    const {batch,depth} = queue.shift()!
    const split = long || recovered
    if (split) await progress((recovered ? '单次输出超出模型长度限制，已拆小批次继续整理。' : '') +
      `拾序正在整理第 ${results.length+1}/${results.length+queue.length+1} 批`)
    try {
      results.push(await run(batch,split))
    } catch (error) {
      if (!(error instanceof ReportOutputLimit) || depth>=maxDepth) throw error
      const smaller = subdivide(directory && !split ? batch.slice(1) : batch)
      if (!smaller.length) throw error
      recovered = true
      queue.unshift(...smaller.map(batch=>({batch,depth:depth+1})))
    }
  }
  return results
}

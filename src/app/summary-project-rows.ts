import type { LoomSummary, LoomSummaryPeriod, LoomSummaryProgressEdit, LoomSummaryProject, LoomSummaryRowFields, LoomSummaryStatus } from './loom-types.ts'

function shortLines(text: string) {
  return text.trim().split(/(?<=[。！？；!?;]|\.)\s+|(?<=[。！？；])/u,2).map(line => {
    const characters = Array.from(line);
    return characters.length <= 60 ? line : characters.slice(0,59).join('').replace(/[，、；。,.\s]+$/u,'') + '…';
  });
}

export function reportRow(project: LoomSummaryProject, subproject?: string, edit?: LoomSummaryProgressEdit) {
  const items = subproject ? project.items.filter(item=>item.subproject===subproject) : project.items;
  const progress = items.find(item=>item.status==='progress');
  const progressText = shortLines(progress?.text ?? '')[0] ?? '';
  const blocker = items.find(item=>item.status==='blocked'), next = items.find(item=>item.next.trim());
  const [blockerText,blockerDetail] = shortLines(blocker?.text ?? '');
  const [nextText,nextDetail] = shortLines(next?.next ?? '');
  const proof = !subproject ? project.responsibility?.evidence : undefined;
  const originals = [...new Set([...items.flatMap(item=>item.evidence.map(quote=>quote.id)),...(proof ? [proof.id] : [])])];
  const people = [...new Set(items.filter(item=>item.subproject===subproject).flatMap(item=>item.responsible ?? []))];
  const base: LoomSummaryRowFields & { progress:string } = {
    name:subproject ?? project.name, responsible:(!subproject && project.responsibility?.name) || (people.length===1 ? people[0]! : ''),
    progress:edit?.text || (!subproject && progress?.subproject && !progressText.includes(progress.subproject) ? progress.subproject+' · '+progressText : progressText),
    blocker:blockerText ?? '', next:nextText ?? '', evidence:originals, evidenceNote:'',
  };
  const values = edit?.fields ? { ...base,...edit.fields,progress:edit.fields.progress ?? base.progress } : base;
  const status = values.blocker ? 'blocked' : values.progress ? 'progress' : items.some(item=>item.status==='stalled') ? 'stalled' : 'no_update';
  const blockerContext = edit?.fields ? undefined : blockerDetail || (!subproject ? blocker?.subproject : undefined);
  const nextContext = edit?.fields ? undefined : nextDetail || (!subproject ? next?.subproject : undefined);
  return { values, originals, items, status, proof, blockerContext, nextContext } as const;
}

export function placedProjects(edits: LoomSummaryProgressEdit[]) {
  return new Map(edits.flatMap(edit=>!edit.subproject && edit.fields?.parentProjectId ? [[edit.projectId,edit.fields.parentProjectId] as const] : []));
}

export const summaryProjectPriority: LoomSummaryStatus[] = ['blocked', 'progress', 'stalled', 'no_update']
export const summaryProjectStatus: Record<LoomSummaryStatus, string> = {
  blocked: '有卡点', progress: '有进展', stalled: '明确无进展', no_update: '无可核实更新',
}

export function summaryProjectRows(report: LoomSummary) {
  const edits = report.progressEdits ?? []
  const byId = new Map(report.projects.map(project => [project.id, project]))
  const parents = placedProjects(edits)
  const bySource = new Map(report.sources.map(source => [source.id, source.period]))
  const moved = new Map<string, LoomSummaryProject[]>()
  for (const [id, parent] of parents) {
    const child = byId.get(id)
    if (child && byId.has(parent)) moved.set(parent, [...moved.get(parent) ?? [], child])
    else parents.delete(id)
  }
  const row = (entry: LoomSummaryProject, subproject?: string) => {
    const projection = reportRow(entry, subproject, edits.find(edit => edit.projectId === entry.id && edit.subproject === subproject))
    const periods = subproject ? projection.items.flatMap(item => item.period ?? []) : []
    const common = periods[0]
    const projectPeriod = subproject ? common && periods.every(period => period.start === common.start && period.end === common.end) ? common : undefined : entry.period
    const citedPeriods = projection.originals.flatMap(id => bySource.get(id) ?? [])
    const displayPeriods = projectPeriod ? [projectPeriod] : citedPeriods.length ? citedPeriods : report.period ? [report.period] : []
    return { entry, subproject, key: JSON.stringify([entry.id, subproject ?? null]), ...projection, projectPeriod, displayPeriods }
  }
  return report.projects.filter(project => !parents.has(project.id)).map(project => {
    const root = row(project)
    const named = [...new Set(project.items.flatMap(item => item.subproject ? [item.subproject] : []))]
    const children = [...named.map(name => row(project, name)), ...(moved.get(project.id) ?? []).map(child => row(child))]
    const candidates = [root, ...children]
    const blocked = candidates.find(item => item.values.blocker)
    const status = summaryProjectPriority.find(value => candidates.some(item => item.status === value)) ?? root.status
    return { root, children, status, blocker: blocked?.values.blocker, progressing: candidates.some(item => item.values.progress) }
  })
}

export type SummaryProjectGroup = ReturnType<typeof summaryProjectRows>[number]
export type SummaryProjectRow = SummaryProjectGroup['root']

export function summaryPeriodText(period: LoomSummaryPeriod) {
  return [...new Set([period.start, period.end])].map(date => date.replaceAll('-', '')).join('–')
}

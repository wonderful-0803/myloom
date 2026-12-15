import { z } from 'zod'
import { weeklyWorkStatuses, type WeeklyProject, type WeeklyProjectBoard, type WeeklyProjectCandidate,
  type WeeklyProjectHistory, type WeeklyProjectHistoryPage, type WeeklyProjectPending, type WeeklyWork } from '../app/weekly-project-types.ts'
import type { LoomSummary, LoomSummaryPeriod } from '../app/loom-types.ts'
import { KV } from '../kv.ts'
import { hash } from './hash.ts'
import { StateConflict, type StateTransaction } from './ports.ts'

const name = z.string().trim().min(1).max(100).regex(/[\p{L}\p{N}]/u)
const excerpt = z.string().trim().min(2).max(500)
const fields = z.strictObject({
  progress: z.string().trim().max(350).optional(), blocker: z.string().trim().max(350).optional(),
  next: z.string().trim().max(350).optional(), owner: z.string().trim().max(100).optional(),
  participants: z.array(name).max(20).optional(), target: z.string().trim().max(100).optional(),
})
const status = z.enum(weeklyWorkStatuses)
const id = z.string().regex(/^[a-f0-9]{64}$/)
export const weeklyObservation = z.strictObject({
  project: z.string().trim().max(100), anchor: excerpt.nullish(),
  kind: z.enum(['project', 'task', 'milestone']), name, mention: excerpt.nullish(),
  certainty: z.enum(['confirmed', 'discussion', 'unassigned']), newProject: z.boolean().optional(), newItem: z.boolean().optional(),
  fields, status: status.nullish(), dependencies: z.array(name).max(12).nullish(),
  source: z.string().min(1).max(128), quotes: z.array(excerpt).min(1).max(5),
})

type Board = Omit<WeeklyProjectBoard, 'revision'> & { aliases: Record<string, string[]> }
type Source = { id: string; title: string; text: string; url?: string; period?: LoomSummaryPeriod }
type Observation = WeeklyProjectCandidate & {
  newProject?: boolean; newItem?: boolean; mention?: string
}
const editFields = fields.extend({ name: name.optional(), status: status.optional(), dependsOn: z.array(id).max(12).optional() }).strict()
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('edit'), revision: z.number().int().positive(), projectId: id, itemId: id.optional(), fields: editFields }),
  z.strictObject({ action: z.literal('dismiss'), revision: z.number().int().positive(), candidate: id }),
  z.strictObject({ action: z.literal('confirm'), revision: z.number().int().positive(), candidate: id, projectId: id.optional(),
    newProject: name.optional(), itemId: id.optional(), fields: editFields }),
])
const { board: boardKey, history: historyKey } = KV.weeklyProjects
const historyRelation = (board: string) => 'weekly-project-events/' + board
const empty = (): Board => ({ projects: [], pending: [], aliases: {} })
const dateKey = (period?: LoomSummaryPeriod) => period && period.end + '/' + period.start
const statedDate = /\d{8}|\d{4}[-./年]\d{1,2}|\d{1,2}[月./]\d{1,2}|周[一二三四五六日天末]|[今明后]天|月底|月末|年底|季度|\bq[1-4]\b|\b(?:today|tomorrow|next week|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i
const normalized = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '')
const projectTitle = (text: string) => text.replace(/(?:项目|\s+project)$/i, '').trim() || text
const projectKey = (text: string) => normalized(projectTitle(text))
function projectNames(text: string) {
  const bilingual = /^(\p{Script=Han}+)\s+([a-z][a-z\d .-]*)$/iu.exec(projectTitle(text))
  return [...new Set([projectKey(text), ...(bilingual ? bilingual.slice(1).map(projectKey) : [])])].filter(Boolean)
}
function matchProject(board: Board, name: string) {
  const key = projectKey(name)
  if (!key) return []
  const exact = board.projects.filter(project => projectKey(project.name) === key)
  if (exact.length) return exact
  const keys = projectNames(name)
  return board.projects.filter(project => board.aliases[project.id]?.includes(key) || keys.includes(projectKey(project.name)))
}
function matchItems(board: Board, project: WeeklyProject, name: string, mention?: string) {
  const keys = [normalized(name), normalized(mention ?? '')].filter(Boolean)
  return project.items.filter(item => keys.some(key => (board.aliases[item.id] ?? [normalized(item.name)]).includes(key)))
}
function remember(board: Board, entity: WeeklyProject | WeeklyWork, keys: string[]) {
  board.aliases[entity.id] = [...new Set([...(board.aliases[entity.id] ?? []), ...keys.filter(Boolean)])]
}

export const weeklyProjectsGuide = [
  '另填 maintenance，用精确原文依据提交持续项目更新。先看 knownProjects。project 使用明确提到的项目名或可核对的已登记名称，不因有调查条目就另起项目。anchor 用同一来源的正文或标题中包含归属名称的逐字引用。无法归属时 project 留空并用 unassigned。',
  '每个已明确的项目提交 kind=project，填写独立字段 progress、blocker、next、owner、participants、target。新项目仅在原文明示项目归属且核对目录不存在时标记 newProject。讨论、想法、归属有歧义的用 discussion 或 unassigned。',
  '明确的待完成工作逐项提交 kind=task，明确的关键节点用 milestone。每项独立提交 name、包含该工作名称的短原词 mention、状态和原文 quotes。明确的工作进展、卡点和分工放在该事项的 fields。沿用 knownProjects 中的事项名称及类型。只有明确独立的新事项才标 newItem。已经完成的任务用 completed，包括下一期提到原任务通过审核。持续运营用 ongoing，正在处理用 in_progress，明确卡住用 blocked，待开始用 planned。',
  '原文明确「A 完成后做 B」时，为 B 提交 dependencies=[A 的事项名称]，并引用包含条件和两个动作的原文。即使 B 尚未开始也提交。为串联计划分别提交 A、B 和其他已明确列出的工作。不要添加隐含步骤。',
  '每条只用一个 source 的短摘录。owner 和 participants 只填在摘录中原样出现且角色明确的人名。target 保留原文明确的目标日期或时间。明确写出卡点已解除时用 blocker=""。缺失的字段一律省略，不填写猜测或占位值。',
].join('\n')

function observation(candidate: z.infer<typeof weeklyObservation>, sources: Map<string, Source>, reportId: string, period?: LoomSummaryPeriod): Observation | undefined {
  const source = sources.get(candidate.source)
  if (!source || !candidate.quotes.every(quote => source.text.includes(quote))) return
  const { project, kind, name, newProject, newItem, status, dependencies } = candidate
  const quotes = [...new Set(candidate.quotes)]
  const evidence = quotes.join('\n')
  const claims = { ...candidate.fields }
  if (claims.owner && (!evidence.includes(claims.owner) || !/负责人|跟进人|主责|牵头|负责|owner|lead/i.test(evidence))) delete claims.owner
  if (claims.participants) {
    const participants = /参与|协作|配合|成员|participant|collaborat/i.test(evidence)
      ? claims.participants.filter(person => evidence.includes(person)) : []
    if (participants.length) claims.participants = [...new Set(participants)]
    else delete claims.participants
  }
  if (claims.target && (!evidence.includes(claims.target) || !statedDate.test(claims.target))) delete claims.target
  const anchor = candidate.anchor
  const assigned = anchor && (source.text.includes(anchor) || source.title.includes(anchor))
    && projectNames(project).some(key => key.length >= 2 && normalized(anchor).includes(key))
  const mention = candidate.mention && evidence.includes(candidate.mention) ? candidate.mention : undefined
  const linked = dependencies?.every(value => normalized(evidence).includes(normalized(value)))
    && (!dependencies.length || /后|随后|依赖|前置|才能|完成再|after|once|depend/i.test(evidence))
  const tentative = /正在讨论|尚未决定|拟考虑|考虑是否|待评估是否|讨论是否/.test(evidence)
  const certainty = !assigned ? 'unassigned' : candidate.certainty === 'confirmed' && (tentative || kind !== 'project' && !mention || dependencies && !linked)
    ? 'discussion' : candidate.certainty
  const proof = { reportId, sourceId: source.id, label: source.title, url: source.url, period: source.period ?? period,
    quotes: assigned ? [...new Set([anchor, ...quotes])] : quotes }
  const fact = { project, kind, name, fields: claims, ...(status && { status }), ...(dependencies && { dependencies }) }
  return { ...fact, id: hash([source.url ?? source.title, hash(source.text), proof.period ?? null, fact, certainty]), source: proof, certainty, newProject, newItem, mention }
}

export function weeklyObservations(raw: z.infer<typeof weeklyObservation>[] | undefined, sources: Source[], report: LoomSummary, legacy = false) {
  const bySource = new Map(sources.map(source => [source.id, source]))
  const result = (raw ?? []).flatMap(candidate => observation(candidate, bySource, report.id, report.period) ?? [])
  // Reports generated by earlier versions carry verified progress and responsibility but no typed work items.
  for (const project of report.projects) {
    if (project.name === '周报事项') continue
    const observations = result.filter(fact => fact.kind === 'project' && projectNames(project.name).some(key => projectNames(fact.project).includes(key)))
    if (observations.length) {
      const responsibility = project.responsibility
      const source = responsibility && bySource.get(responsibility.evidence.id)
      const matched = source && observations.find(fact => fact.certainty === 'confirmed' && fact.source.sourceId === source.id)
      if (matched && responsibility && !matched.fields.owner) {
        const quote = source.text.includes(responsibility.evidence.text) ? responsibility.evidence.text
          : source.text.split('\n').map(line => line.trim()).find(line => line === responsibility.name || line === '@' + responsibility.name)
        if (quote) {
          matched.fields.owner = responsibility.name
          matched.source.quotes = [...new Set([...matched.source.quotes, quote])]
          matched.id = hash([matched.id, responsibility.name, quote])
        }
      }
      continue
    }
    const items = project.items.filter(item => !item.subproject && item.status !== 'no_update')
    const item = items.find(item => item.status === 'progress') ?? items[0]
    const proof = item?.evidence[0]
    const source = report.sources.find(source => source.id === proof?.id)
    const material = source && bySource.get(source.id)
    if (!item || !proof || !source || !legacy && (!material || !projectNames(project.name).some(key => key.length >= 2
      && normalized(material.title + '\n' + material.text).includes(key)))) continue
    const blocker = items.find(item => item.status === 'blocked' && item.evidence.some(evidence => evidence.id === source.id))
    const fields = {
      ...(item.status === 'progress' && { progress: item.text }),
      ...(blocker && { blocker: blocker.text }),
      ...(item.next && normalized(proof.text).includes(normalized(item.next)) && { next: item.next }),
      ...(project.responsibility?.evidence.id === source.id && { owner: project.responsibility.name }),
    }
    result.push({ id: hash([source.url ?? source.label, material ? hash(material.text) : report.id, project.name, fields]), project: project.name,
      kind: 'project', name: project.name, fields, newProject: legacy, certainty: 'confirmed',
      source: { reportId: report.id, sourceId: source.id, label: source.label ?? report.label, url: source.url, period: source.period ?? report.period,
        quotes: [...new Set([...items.flatMap(item => item.evidence), ...(project.responsibility ? [project.responsibility.evidence] : [])]
          .filter(evidence => evidence.id === source.id).map(evidence => evidence.text))] } })
  }
  return result
}

function applyFields(entity: WeeklyProject | WeeklyWork, values: z.infer<typeof fields>) {
  for (const [key, value] of Object.entries(values)) {
    if (!entity.confirmed.includes(key)) Object.assign(entity.fields, { [key]: value })
  }
}

function dependencyIds(board: Board, project: WeeklyProject, names: string[]) {
  const resolved = names.map(name => matchItems(board, project, name))
  if (resolved.every(matches => matches.length === 1)) return [...new Set(resolved.map(matches => matches[0]!.id))]
}

function validDependencies(project: WeeklyProject, item: string, dependencies: string[]) {
  const links = new Map(project.items.map(item => [item.id, item.dependsOn]))
  const remaining = [...dependencies], visited = new Set<string>()
  while (remaining.length) {
    const next = remaining.pop()!
    if (next === item || !links.has(next)) return false
    if (visited.has(next)) continue
    visited.add(next)
    remaining.push(...links.get(next)!)
  }
  return true
}

function conflictingFacts(board: Board, rows: Observation[]) {
  const targets = new Map<string, Observation[]>()
  for (const fact of rows.filter(row => row.certainty === 'confirmed')) {
    const [project] = matchProject(board, fact.project)
    const item = project && fact.kind !== 'project' ? matchItems(board, project, fact.name, fact.mention)[0] : undefined
    const key = hash([project?.id ?? projectKey(fact.project), fact.kind === 'project' ? '' : item?.id ?? normalized(fact.name)])
    targets.set(key, [...targets.get(key) ?? [], fact])
  }
  const conflicts = new Set<string>()
  for (const facts of targets.values()) {
    const claims = facts.map(fact => ({ ...fact.fields, status: fact.status, dependencies: fact.dependencies?.slice().sort() }))
    for (const [i, claim] of claims.entries()) for (const [j, other] of claims.slice(i + 1).entries()) {
      if (Object.entries(claim).some(([key, value]) => value !== undefined && Object.hasOwn(other, key)
        && other[key as keyof typeof other] !== undefined && hash(value) !== hash(other[key as keyof typeof other]))) {
        conflicts.add(facts[i]!.id)
        conflicts.add(facts[i + j + 1]!.id)
      }
    }
  }
  return conflicts
}

function currentStatus(project: WeeklyProject, item: WeeklyWork) {
  return item.status === 'planned' && !item.confirmed.includes('status') && item.dependsOn.length
    && item.dependsOn.every(id => project.items.some(work => work.id === id && work.status === 'completed')) ? 'ready' : item.status
}

function addProject(board: Board, boardId: string, name: string, existingId?: string) {
  const entity: WeeklyProject = { id: existingId ?? hash([boardId, 'project', projectKey(name)]), name, fields: {}, confirmed: [], items: [] }
  board.projects.push(entity)
  remember(board, entity, projectNames(name))
  return entity
}

function addItem(board: Board, project: WeeklyProject, kind: WeeklyWork['kind'], name: string) {
  const entity: WeeklyWork = { id: hash([project.id, 'work', normalized(name)]), kind, name, status: 'planned', fields: {}, confirmed: [], dependsOn: [] }
  project.items.push(entity)
  remember(board, entity, [normalized(name)])
  return entity
}

function candidate(fact: Observation): WeeklyProjectCandidate {
  const { newProject: _, newItem: __, mention: ___, ...value } = fact
  return value
}

async function saveHistory(tx: StateTransaction, board: string, event: WeeklyProjectHistory) {
  await tx.put('kv', historyKey(board, event.id), event, 0, { relation: historyRelation(board), at: event.at })
}

export async function weeklyBoard(tx: StateTransaction, board: string): Promise<WeeklyProjectBoard> {
  const row = await tx.get<Board>('kv', boardKey(board))
  const { aliases: _, projects, ...state } = row?.value ?? empty()
  return { ...state, revision: row?.revision ?? 0,
    projects: projects.map(project => ({ ...project, items: project.items.map(item => ({ ...item, status: currentStatus(project, item) })) })) }
}

export async function weeklyHistory(tx: StateTransaction, board: string, before?: string, projectId?: string): Promise<WeeklyProjectHistoryPage> {
  const selected = id.optional().parse(projectId)
  const cursor = before && await tx.get<WeeklyProjectHistory>('kv', historyKey(board, id.parse(before)))
  if (before && (!cursor || selected && cursor.value.projectId !== selected)) throw new StateConflict('项目历史已更新，请重新打开。')
  const rows = await tx.scan<WeeklyProjectHistory>('kv', { relation: historyRelation(board), recent: true, limit: 31,
    ...(selected && { textFields: { projectId: selected } }),
    ...(cursor && { before: { id: cursor.id, at: cursor.value.at } }) })
  const events = rows.slice(0, 30).map(row => row.value)
  return { events, ...(rows.length > 30 && { before: events.at(-1)!.id }) }
}

export async function removeWeeklyProjects(tx: StateTransaction, board: string) {
  const key = boardKey(board), row = await tx.get<Board>('kv', key)
  if (!row) return
  for (;;) {
    const history = await tx.scan('kv', { relation: historyRelation(board), limit: 100 })
    if (!history.length) break
    for (const event of history) await tx.remove('kv', event.id, await tx.put('kv', event.id, {}, event.revision))
  }
  await tx.remove('kv', key, await tx.put('kv', key, {}, row.revision))
}

export async function maintainWeeklyProjects(tx: StateTransaction, boardId: string, facts: Observation[], end?: LoomSummaryPeriod, baseline?: LoomSummary) {
  const row = await tx.get<Board>('kv', boardKey(boardId))
  const board = row?.value ?? empty()
  if (!row && baseline) {
    for (const entry of baseline.projects.filter(project => project.name !== '周报事项')) {
      if (matchProject(board, entry.name).length) continue
      const project = addProject(board, boardId, entry.name, entry.id)
      const proof = weeklyObservations(undefined, [], { ...baseline, projects: [entry] }, true)[0]
      if (proof) {
        project.fields = proof.fields
        await saveHistory(tx, boardId, { ...candidate(proof), projectId: project.id, action: 'historical', at: baseline.createdAt })
      }
      const edit = baseline.progressEdits?.find(edit => edit.projectId === entry.id && !edit.subproject)
      if (edit) {
        const edited = edit.fields
        if (edited) applyManual(board, project, undefined, {
          name: edited.name, progress: edited.progress ?? '', blocker: edited.blocker, next: edited.next, owner: edited.responsible,
        })
        else if (edit.text) applyManual(board, project, undefined, { progress: edit.text })
      }
    }
    board.period = dateKey(baseline.period)
  }
  const at = new Date(await tx.now()).toISOString()
  const insights = new Map<string, Observation>()
  const completed = new Map<string, Observation>()
  const before = new Map(board.projects.flatMap(project => project.items.map(item => [item.id, currentStatus(project, item)] as const)))
  for (const fact of facts) insights.set(fact.id, fact)
  const periods = new Map<string, Observation[]>()
  for (const fact of insights.values()) {
    if (await tx.get('kv', historyKey(boardId, fact.id))) continue
    const period = dateKey(fact.source.period) ?? ''
    periods.set(period, [...periods.get(period) ?? [], fact])
  }
  const firstUndated = !row && !baseline && !end && periods.size === 1 && periods.has('')
  for (const [period, rows] of [...periods].sort(([a], [b]) => a.localeCompare(b))) {
    const conflicting = conflictingFacts(board, rows)
    let remaining = rows.sort((a, b) => Number(b.kind === 'project') - Number(a.kind === 'project'))
    while (remaining.length) {
      const waiting: Observation[] = []
      for (const fact of remaining) {
        const matches = matchProject(board, fact.project)
        let project = matches.length === 1 ? matches[0] : undefined
        const old = !!period && !!board.period && period < board.period
        let reason: WeeklyProjectPending['reason'] | undefined
        if (fact.certainty !== 'confirmed') reason = fact.certainty
        else if (!period && !firstUndated) reason = 'undated'
        else if (conflicting.has(fact.id) || matches.length > 1 || !project && !fact.newProject && fact.kind === 'project') reason = 'unverified'
        if (old) {
          const items = project ? matchItems(board, project, fact.name, fact.mention) : []
          await saveHistory(tx, boardId, { ...candidate(fact), at, action: 'historical', projectId: project?.id,
            ...(fact.kind !== 'project' && items.length === 1 && { itemId: items[0]!.id }) })
          continue
        }
        if (!reason && fact.kind !== 'project' && !project) {
          // A work entry can follow a confirmed project observation anywhere in this report.
          waiting.push(fact)
          continue
        }
        if (!reason && fact.kind === 'project') {
          project ??= addProject(board, boardId, fact.project)
          applyFields(project, fact.fields)
          await saveHistory(tx, boardId, { ...candidate(fact), at, action: 'updated', projectId: project.id })
          continue
        }
        if (!reason && project && fact.kind !== 'project') {
          const existing = matchItems(board, project, fact.name, fact.mention)
          let item = existing[0]
          const dependsOn = fact.dependencies && dependencyIds(board, project, fact.dependencies)
          const itemId = item?.id ?? hash([project.id, 'work', normalized(fact.name)])
          const similar = !item && project.items.some(item => {
            const keys = board.aliases[item.id] ?? [normalized(item.name)]
            const title = normalized(fact.name)
            return keys.some(key => Math.min(key.length, title.length) >= 4 && (title.includes(key) || key.includes(title)))
          })
          if (existing.length > 1 || !item && (!fact.newItem || similar)) reason = 'unverified'
          else if (fact.dependencies && !dependsOn) {
            waiting.push(fact)
            continue
          } else if (dependsOn && !validDependencies(project, itemId, dependsOn)) reason = 'unverified'
          else {
            item ??= addItem(board, project, fact.kind, fact.name)
            remember(board, item, [normalized(fact.name), normalized(fact.mention ?? '')])
            applyFields(item, fact.fields)
            if (fact.status && !item.confirmed.includes('status')) {
              if (fact.status === 'completed' && item.status !== 'completed') completed.set(item.id, fact)
              item.status = fact.status
            }
            if (dependsOn && !item.confirmed.includes('dependsOn')) item.dependsOn = dependsOn
            await saveHistory(tx, boardId, { ...candidate(fact), at, action: 'updated', projectId: project.id, itemId })
            continue
          }
        }
        await hold(tx, boardId, board, fact, at, reason ?? 'unverified')
      }
      if (waiting.length === remaining.length) {
        for (const fact of waiting) await hold(tx, boardId, board, fact, at, 'unverified')
        break
      }
      remaining = waiting
    }
  }
  for (const project of board.projects) for (const item of project.items) {
    if (currentStatus(project, item) !== 'ready' || before.get(item.id) !== 'planned') continue
    const source = item.dependsOn.map(id => completed.get(id)).find(Boolean)
    if (source) {
      const eventId = hash([source.id, item.id, 'ready'])
      if (!await tx.get('kv', historyKey(boardId, eventId)))
        await saveHistory(tx, boardId, { ...candidate(source), id: eventId, kind: item.kind, name: item.name, fields: {}, status: 'ready',
          dependencies: undefined, projectId: project.id, itemId: item.id, at, action: 'updated' })
    }
  }
  const newest = [board.period, dateKey(end), ...facts.map(fact => dateKey(fact.source.period))].filter(Boolean).sort().at(-1)
  if (newest) board.period = newest
  await tx.put('kv', boardKey(boardId), board, row?.revision ?? 0)
}

async function hold(tx: StateTransaction, boardId: string, board: Board, fact: Observation, at: string, reason: WeeklyProjectPending['reason']) {
  const entry = candidate(fact)
  board.pending.push({ ...entry, reason })
  await saveHistory(tx, boardId, { ...entry, at, action: 'pending' })
}

function applyManual(board: Board, project: WeeklyProject, item: WeeklyWork | undefined, edit: z.infer<typeof editFields>) {
  const { name, status, dependsOn, ...fields } = edit
  const target = item ?? project
  if (name !== undefined) {
    const matching = item ? matchItems(board, project, name) : matchProject(board, name)
    if (matching.some(entity => entity.id !== target.id)) throw new StateConflict('已有同名记录，请选择已有记录。')
    remember(board, target, item ? [normalized(name)] : projectNames(name))
    target.name = name
  }
  if (dependsOn !== undefined) {
    if (!item || !validDependencies(project, item.id, dependsOn)) throw new StateConflict('请选择本项目中有效且不循环的前置事项。')
    item.dependsOn = [...new Set(dependsOn)]
  }
  if (status !== undefined) {
    if (!item) throw new StateConflict('请选择要更新状态的事项。')
    item.status = status
  }
  target.fields = { ...target.fields, ...fields }
  target.confirmed = [...new Set([...target.confirmed, ...Object.keys(edit)])]
}

export async function writeWeeklyProject(tx: StateTransaction, boardId: string, body: unknown, requestId: string) {
  const input = command.parse(body)
  const fingerprint = hash(input), receipt = boardKey(boardId) + '/request/' + hash(requestId)
  const replay = await tx.get<{ fingerprint: string }>('command', receipt)
  if (replay) {
    if (replay.value.fingerprint !== fingerprint) throw new StateConflict('项目修改请求已变更。')
    return weeklyBoard(tx, boardId)
  }
  const row = await tx.get<Board>('kv', boardKey(boardId))
  if (!row || row.revision !== input.revision) throw new StateConflict('项目已经更新，请刷新后重试。')
  const board = row.value, at = new Date(await tx.now()).toISOString(), eventId = hash([receipt, fingerprint])
  if (input.action === 'edit') {
    const project = board.projects.find(project => project.id === input.projectId)
    const item = project?.items.find(item => item.id === input.itemId)
    if (!project || input.itemId && !item) throw new StateConflict('没有找到要修改的项目或事项。')
    applyManual(board, project, item, input.fields)
    const value = item ?? project
    await saveHistory(tx, boardId, { id: eventId, at, action: 'edited', projectId: project.id, itemId: item?.id,
      project: project.name, name: value.name, fields: value.fields, status: item?.status,
      ...(item && { dependencies: item.dependsOn.map(id => project.items.find(item => item.id === id)!.name) }) })
  } else {
    const pending = board.pending.find(candidate => candidate.id === input.candidate)
    if (!pending) throw new StateConflict('此事项已处理，请刷新。')
    if (input.action === 'dismiss') {
      await saveHistory(tx, boardId, { ...pending, id: eventId, at, action: 'dismissed' })
    } else {
      let project = board.projects.find(project => project.id === input.projectId)
      if (!project && !input.projectId && input.newProject && !matchProject(board, input.newProject).length) project = addProject(board, boardId, input.newProject)
      if (!project) throw new StateConflict('请选择已有项目或填写新项目名称。')
      let item = project.items.find(item => item.id === input.itemId)
      if (pending.kind !== 'project' && !input.itemId) {
        const title = input.fields.name ?? pending.name, matches = matchItems(board, project, title)
        if (matches.length) throw new StateConflict('已有同名事项，请选择已有事项。')
        item = addItem(board, project, pending.kind, title)
      }
      if (input.itemId && (!item || pending.kind !== item.kind)) throw new StateConflict('请选择匹配的事项。')
      const dependsOn = item && pending.dependencies ? dependencyIds(board, project, pending.dependencies) : undefined
      if (item && pending.dependencies?.length && !dependsOn && input.fields.dependsOn === undefined)
        throw new StateConflict('请核对前置事项。')
      applyManual(board, project, item, { ...pending.fields, ...(item && pending.status && { status: pending.status }), ...(dependsOn && { dependsOn }), ...input.fields })
      await saveHistory(tx, boardId, { ...pending, id: eventId, at, action: 'confirmed', certainty: 'confirmed', projectId: project.id, itemId: item?.id,
        project: project.name, name: (item ?? project).name, fields: (item ?? project).fields, status: item?.status })
    }
    board.pending = board.pending.filter(candidate => candidate !== pending)
  }
  await tx.put('kv', boardKey(boardId), board, row.revision)
  await tx.put('command', receipt, { fingerprint }, 0)
  return weeklyBoard(tx, boardId)
}

import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { summaryProjectStatus } from '../app/summary-project-rows.ts'
import { commandArgv } from '../infra/process.ts'
import { StateConflict } from './ports.ts'

export type BaseResource = { token: string; url: string }
export type BaseCell = string | boolean | number | string[] | { id: string }[] | null
export type BaseCells = Record<string, BaseCell>
export type BaseRecord = { id: string; cells: Record<string, unknown> }
type BaseTable = { id: string; fields: Record<string, string> }
export type SummaryBaseTables = { projects: BaseTable; settings: BaseTable }

// The template owns presentation, formulas and any added columns. Only these fields are writable by Loom.
export const projectFields = {
  '项目 / 子项目': 'text', '所属母项目': 'text', '层级': 'select', '状态': 'select', '负责人': 'text',
  '当前卡点': 'text', '本期进展': 'text', '下一步': 'text', '报告周期': 'text', '项目周期': 'text', '来源工作空间': 'text', '依据': 'text',
  'Loom 同步键': 'text', 'Loom 报告 ID': 'text', 'Loom 行版本': 'text', '发布设置': 'link', '有卡点': 'checkbox', '有进展': 'checkbox', '卡点优先级': 'number',
} as const
export const publicationFields = { '名称': 'text', '当前报告': 'text', '当前期排序': 'text' } as const
export const baseScopes = ['base:table:read', 'base:field:read', 'base:record:read', 'base:record:create', 'base:record:update'] as const
export const baseExportScopes = ['base:app:create', 'base:table:create', 'base:table:update', 'base:table:delete',
  'base:table:read', 'base:field:read', 'base:record:read', 'base:record:create'] as const
export const exportRowKey = 'Loom 导出行 ID'
const exportFields = {
  '项目 / 子项目': 'text', '所属母项目': 'text', '层级': 'select', '状态': 'select', '负责人': 'text',
  '本期进展': 'text', '当前卡点': 'text', '下一步': 'text', '报告周期': 'text', '项目周期': 'text', '来源工作空间': 'text',
  '依据': 'text', [exportRowKey]: 'text',
} as const
const selectOptions = { '层级': ['母项目', '子项目'], '状态': Object.values(summaryProjectStatus) }
const exportSchema = Object.entries(exportFields).map(([name, type]) => ({
  name, type,
  ...(type === 'select' && {
    multiple: false,
    options: selectOptions[name as keyof typeof selectOptions].map(option => ({ name: option })),
  }),
  ...(name === '依据' && { style: { type: 'url' } }),
}))

export function feishuBaseResource(input: string): BaseResource {
  try {
    const url = new URL(input)
    const token = /^\/base\/([A-Za-z0-9]{6,128})\/?$/.exec(url.pathname)?.[1]
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      /(^|\.)feishu\.cn$/.test(url.hostname) && token) return { token, url: `${url.origin}/base/${token}` }
  } catch { /* Use the same validation result for malformed links. */ }
  throw new StateConflict('请填写飞书多维表格的 HTTPS 链接。')
}

export interface FeishuBasePort {
  copy(accessToken: string, template: BaseResource, name: string, signal: AbortSignal): Promise<BaseResource>
  createExport(accessToken: string, name: string, signal: AbortSignal): Promise<BaseResource>
  inspectExport(accessToken: string, target: BaseResource, signal: AbortSignal): Promise<BaseTable>
  inspect(accessToken: string, target: BaseResource, signal: AbortSignal): Promise<SummaryBaseTables>
  list(accessToken: string, target: BaseResource, table: BaseTable, filter: readonly [string, string] | undefined, signal: AbortSignal): Promise<BaseRecord[]>
  create(accessToken: string, target: BaseResource, table: BaseTable, records: BaseCells[], signal: AbortSignal): Promise<void>
  update(accessToken: string, target: BaseResource, table: BaseTable, records: Record<string, BaseCells>, signal: AbortSignal): Promise<void>
}

/** A known Feishu API rejection that requires a fresh user grant or a permission change. */
export class FeishuBaseDenied extends Error {
  constructor(readonly issue: 'expired' | 'scope' | 'table-access' = 'expired') { super('Feishu Base access: ' + issue) }
}
const exec = promisify(execFile)
const parseReply = z.object({ ok: z.literal(true), identity: z.literal('user'), data: z.unknown() })
const errorReply = z.object({ ok: z.literal(false), error: z.object({ code: z.number().optional(), subtype: z.string().optional() }) })
const appReply = z.object({ base: z.object({ base_token: z.string().optional(), app_token: z.string().optional(), url: z.string() }) })
const safeId = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{1,127}$/)
const tablesReply = z.object({ tables: z.array(z.object({ id: safeId, name: z.string() })) })
const fieldsReply = z.object({ fields: z.array(z.object({ id: safeId, name: z.string(), type: z.string(),
  multiple: z.boolean().nullish(), options: z.array(z.object({ name: z.string() })).nullish(), link_table: z.string().nullish() })) })
const recordsReply = z.object({ fields: z.array(z.string()), field_id_list: z.array(z.string()).optional(),
  record_id_list: z.array(safeId), data: z.array(z.array(z.unknown())), has_more: z.boolean().optional(), total: z.number().int().optional() })

/** Runs the Base shortcuts with an isolated CLI configuration and an explicit user grant. */
export class CliFeishuBase implements FeishuBasePort {
  constructor(private readonly cli: string, private readonly appId: string) {
    if (!isAbsolute(cli) || !/^cli_[A-Za-z0-9]+$/.test(appId)) throw new Error('Base CLI requires an absolute executable and Feishu app ID')
  }

  private async call(accessToken: string, args: string[], signal: AbortSignal, payload?: unknown) {
    const folder = await mkdtemp(join(tmpdir(), 'loom-feishu-base-'))
    try {
      const config = join(folder, 'config')
      await mkdir(config, { mode: 0o700 })
      if (payload !== undefined) {
        await writeFile(join(folder, 'records.json'), JSON.stringify(payload), { flag: 'wx', mode: 0o600 })
        args = [...args, '--json', '@records.json']
      }
      const [program, ...argv] = commandArgv(this.cli, ['base', ...args, '--as', 'user'])
      const { stdout } = await exec(program!, argv, { cwd: folder, signal, timeout: 30_000, maxBuffer: 4_000_000, windowsHide: true,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME,
          LARKSUITE_CLI_CONFIG_DIR: config, LARKSUITE_CLI_APP_ID: this.appId, LARKSUITE_CLI_USER_ACCESS_TOKEN: accessToken,
          LARKSUITE_CLI_BRAND: 'feishu', LARKSUITE_CLI_STRICT_MODE: 'user', LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' } })
      return parseReply.parse(JSON.parse(stdout)).data
    } catch (error) {
      if (signal.aborted) throw error
      // Forward only known error categories. CLI output can contain private resource data.
      const detail = error as { stdout?: string; stderr?: string }
      for (const output of [detail.stdout, detail.stderr]) {
        if (!output) continue
        const value = parseFailure(output)
        if (!value) continue
        if (value.code === 99991672 || value.code === 99991679 || value.subtype === 'missing_scope') throw new FeishuBaseDenied('scope')
        if (value.code === 1254302) throw new FeishuBaseDenied('table-access')
        if ([99991661, 99991663, 99991668, 99991671, 99991677].includes(value.code ?? 0)) throw new FeishuBaseDenied()
      }
      throw new Error('Feishu Base command did not return a verified result')
    } finally { await rm(folder, { force: true, recursive: true }) }
  }

  async copy(token: string, template: BaseResource, name: string, signal: AbortSignal) {
    const { base } = appReply.parse(await this.call(token,
      ['+base-copy', '--base-token', template.token, '--name', name, '--without-content', '--time-zone', 'Asia/Shanghai'], signal))
    const resource = feishuBaseResource(base.url)
    if (resource.token !== (base.base_token ?? base.app_token) || resource.token === template.token) throw new Error('Unverified Base copy target')
    return resource
  }

  async createExport(token: string, name: string, signal: AbortSignal) {
    // The shortcut replaces only the empty default table that it created in this new Base.
    const { base } = appReply.parse(await this.call(token, ['+base-create', '--name', name, '--time-zone', 'Asia/Shanghai',
      '--table-name', '项目明细', '--fields', JSON.stringify(exportSchema)], signal))
    const resource = feishuBaseResource(base.url)
    if (resource.token !== (base.base_token ?? base.app_token)) throw new Error('Unverified new Base target')
    return resource
  }

  async inspect(token: string, target: BaseResource, signal: AbortSignal) {
    const { tables } = tablesReply.parse(await this.call(token, ['+table-list', '--base-token', target.token], signal))
    const settings = await this.inspectTable(token, target, tables, '同步设置', publicationFields, signal)
    return { settings, projects: await this.inspectTable(token, target, tables, '项目明细', projectFields, signal, settings.id) }
  }

  async inspectExport(token: string, target: BaseResource, signal: AbortSignal) {
    const { tables } = tablesReply.parse(await this.call(token, ['+table-list', '--base-token', target.token], signal))
    return this.inspectTable(token, target, tables, '项目明细', exportFields, signal)
  }

  private async inspectTable(token: string, target: BaseResource, tables: z.infer<typeof tablesReply>['tables'],
    name: string, required: Readonly<Record<string, string>>, signal: AbortSignal, settings?: string) {
    const matches = tables.filter(value => value.name === name)
    if (matches.length !== 1) throw new StateConflict(`多维表格需要一个「${name}」数据表。`)
    const { id } = matches[0]!
    const { fields } = fieldsReply.parse(await this.call(token, ['+field-list', '--base-token', target.token, '--table-id', id], signal))
    if (settings && !fields.some(field => field.name === '是否当前期' && field.type === 'formula'))
      throw new StateConflict('「项目明细」缺少「是否当前期」公式字段。')
    const mapped: Record<string, string> = {}
    for (const [label, type] of Object.entries(required)) {
      const found = fields.filter(value => value.name === label && value.type === type)
      if (found.length !== 1) throw new StateConflict(`「${name}」缺少匹配的「${label}」字段。`)
      const field = found[0]!
      if (label === '发布设置' && field.link_table !== settings && field.link_table !== '同步设置')
        throw new StateConflict('「发布设置」需要关联到「同步设置」。')
      const options = selectOptions[label as keyof typeof selectOptions]
      if (options && (field.multiple || !options.every(option => field.options?.some(item => item.name === option))))
        throw new StateConflict(`「${label}」单选字段缺少 Loom 使用的选项。`)
      mapped[label] = field.id
    }
    return { id, fields: mapped }
  }

  async list(token: string, target: BaseResource, table: BaseTable, filter: readonly [string, string] | undefined, signal: AbortSignal) {
    const args = ['+record-list', '--base-token', target.token, '--table-id', table.id, '--limit', '200', '--format', 'json',
      ...(filter ? ['--filter-json', JSON.stringify({ conditions: [[table.fields[filter[0]], '==', filter[1]]] })] : []),
      ...Object.values(table.fields).flatMap(id => ['--field-id', id])]
    const records: BaseRecord[] = []
    const names = new Map(Object.entries(table.fields).map(([name, id]) => [id, name]))
    for (;;) {
      const page = recordsReply.parse(await this.call(token, [...args, '--offset', String(records.length)], signal))
      if (page.record_id_list.length !== page.data.length) throw new Error('Incomplete Base record page')
      const projection = page.fields.map((name, index) => names.get(page.field_id_list?.[index] ?? name) ?? name)
      records.push(...page.record_id_list.map((id, index) => ({ id, cells: Object.fromEntries(projection.map((name, c) => [name, page.data[index]![c]])) })))
      if (!(page.has_more ?? (page.total ?? records.length) > records.length)) return records
      if (!page.data.length || records.length >= 20_000) throw new StateConflict('该报告的多维表格记录无法完整核对。')
    }
  }

  async create(token: string, target: BaseResource, table: BaseTable, records: BaseCells[], signal: AbortSignal) {
    await this.call(token, ['+record-batch-create', '--base-token', target.token, '--table-id', table.id], signal,
      { create_records: records.map(value => this.cells(table, value)) })
  }

  async update(token: string, target: BaseResource, table: BaseTable, records: Record<string, BaseCells>, signal: AbortSignal) {
    await this.call(token, ['+record-batch-update', '--base-token', target.token, '--table-id', table.id], signal,
      { update_records: Object.fromEntries(Object.entries(records).map(([id, value]) => [id, this.cells(table, value)])) })
  }

  private cells(table: BaseTable, values: BaseCells) {
    return Object.fromEntries(Object.entries(values).map(([name, value]) => {
      const id = table.fields[name]
      if (!id) throw new Error('Unmanaged Feishu Base field')
      return [id, value]
    }))
  }
}

function parseFailure(output: string) {
  try { return errorReply.safeParse(JSON.parse(output)).data?.error } catch { return undefined }
}

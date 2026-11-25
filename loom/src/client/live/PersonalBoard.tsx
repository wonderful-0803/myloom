import React, { useCallback, useEffect, useId, useState } from 'react';
import type { LoomSummary, LoomSummaryBoard, LoomSummaryDelegation, LoomSummaryGroup, LoomSummaryItem, LoomSummaryProgressEdit, LoomSummaryProject, LoomSummaryRun, LoomSummarySource, LoomSummaryStatus } from '../../../../src/app/loom-types';
import { enc, message, when } from './api';
import { Alert, Empty, Panel, Sheet } from './ui';
import { AssignedWorker } from './WorkerTeam';
import { DelegationRow, RemoveDelegationDialog } from './DelegationRows';
import { useWorkspace } from './context';
import { ReportImport } from './ReportImport';

import { summaryApi as api, summaryEnabled, summaryPath, summaryTitles } from './SummaryRuns';
const weekdays = ['一','二','三','四','五','六','日'];
const statuses: Record<LoomSummaryStatus, string> = {
  progress: '有进展', blocked: '有卡点', stalled: '明确无进展', no_update: '无可核实更新',
};
const projectPriority: LoomSummaryStatus[] = ['blocked','progress','stalled','no_update'];
const groupKey = (group: LoomSummaryGroup) => group.installation + '/' + group.workspace;
const summarySchedule = (item: LoomSummaryDelegation) => (item.cadence === 'weekly' ? '每周' + weekdays[item.day - 1] : '每天') + ' ' + item.time;
export type SummaryDraft = Pick<LoomSummaryDelegation,'cadence'|'groups'|'time'|'day'|'enabled'>;

export function defaultSummary(): SummaryDraft {
  const query = new URLSearchParams(location.search), workspace = query.get('workspace');
  return { cadence: 'weekly', day: 1, time: '09:00', groups: workspace ? [{ workspace, installation: query.get('installation') === 'mine' ? 'mine' : 'shared' }] : [], enabled: true };
}
export function useSummaries(enabled = true) {
  const [board, setBoard] = useState<LoomSummaryBoard>();
  const [error, setError] = useState('');
  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!summaryEnabled()) return;
    try {
      const next = await api<LoomSummaryBoard>(summaryPath,'GET',undefined,signal);
      if (!signal?.aborted) { setBoard(next); setError(''); }
    } catch (failure) {
      if (!signal?.aborted) { setBoard(undefined); setError(message(failure)); }
    }
  }, []);
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    void refresh(abort.signal);
    return () => abort.abort();
  }, [enabled, refresh]);
  return { board, refresh, error };
}
export function SummaryFields({ draft, change, board, error, disabled, editing }: {
  draft: SummaryDraft; change(value: SummaryDraft): void; board?: LoomSummaryBoard; error: string; disabled: boolean; editing?: boolean;
}) {
  const schedule = draft.cadence === 'weekly' ? '每周' + weekdays[draft.day-1] : '每天';
  return <>
    <label className="lv-field">总结周期
      <select className="lv-input" value={draft.cadence} disabled={disabled || editing} onChange={event => {
        const cadence = event.target.value as SummaryDraft['cadence'];
        change({ ...draft, cadence, time: cadence === 'weekly' ? '09:00' : '18:00' });
      }}><option value="weekly">每周 · 项目周报</option><option value="daily">每天 · 日报总结</option></select>
    </label>
    <fieldset className="lv-checks lv-summary-groups" disabled={disabled}><legend>关注的群</legend>
      {board?.groups.map(group => <label className="lv-check" key={groupKey(group)}><input type="checkbox"
        checked={draft.groups.some(source => groupKey(source) === groupKey(group))}
        onChange={event => change({ ...draft, groups: event.target.checked ? [...draft.groups, { workspace: group.workspace, installation: group.installation }]
          : draft.groups.filter(source => groupKey(source) !== groupKey(group)) })} />
        <span>{group.name}{group.installation === 'mine' && <small>我的机器人</small>}</span></label>)}
      {board && !board.groups.length && <p className="lv-fine">暂无已授权的群。请先接入工作群。</p>}
      {!board && !error && <p className="lv-fine" role="status">正在读取工作群…</p>}
    </fieldset>
    <details className="lv-details"><summary>{schedule} {draft.time} · {draft.cadence === 'weekly' ? '上一个自然周' : draft.time === '00:00' ? '上一个自然日' : '当日进展'} <span className="lv-fine">修改时间</span></summary>
      <div className="lv-grid2">
        {draft.cadence === 'weekly' && <label className="lv-field">每周生成日<select className="lv-input" value={draft.day} disabled={disabled}
          onChange={event => change({ ...draft, day: Number(event.target.value) })}>
          {weekdays.map((day,i) => <option value={i+1} key={day}>周{day}</option>)}</select></label>}
        <label className="lv-field">生成时间（北京时间）<input className="lv-input" type="time" value={draft.time} disabled={disabled} required
          onChange={event => change({ ...draft,time: event.target.value })} /></label>
      </div>
    </details>
    <div className="lv-summary-destination"><div><strong>显示在个人看板</strong><p className="lv-fine">仅本人可见</p></div>
      <AssignedWorker worker={{ id: 'summary', label: '拾序', assigned: true }} /></div>
    {error && <Alert tone="error">{error}</Alert>}
  </>;
}
export async function saveSummary(draft: SummaryDraft, item?: LoomSummaryDelegation) {
  return api<LoomSummaryDelegation>(summaryPath + (item ? '/' + enc(item.id) : ''), item ? 'PUT' : 'POST',
    { ...draft, ...(item ? { revision: item.revision } : {}) });
}
function SummaryEdit({ item, board, saved, onClose }: { item: LoomSummaryDelegation; board: LoomSummaryBoard; saved(): void; onClose(): void }) {
  const [draft, change] = useState<SummaryDraft>(item), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const id = useId();
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const { cadence, day, time, enabled, groups } = draft;
      await saveSummary({ cadence,day,time,enabled,groups },item); saved(); onClose();
    } catch (failure) { setError(message(failure)); } finally { setBusy(false); }
  };
  return <Sheet kind="dialog" title="编辑群聊总结" onClose={onClose} actions={<button type="submit" form={id} className="lv-btn is-primary"
    disabled={busy || !draft.groups.length || !draft.time}>保存委托</button>}>
    <form id={id} className="lv-form" onSubmit={event => void submit(event)}>
      <SummaryFields draft={draft} change={change} board={board} editing error={error} disabled={busy} />
    </form>
  </Sheet>;
}

export function SummaryDelegations({ disabled, openBoard }: { disabled: boolean; openBoard(id: string): void }) {
  const { notify } = useWorkspace();
  const { board, error, refresh } = useSummaries();
  const [editing, setEditing] = useState<LoomSummaryDelegation>(), [busy, setBusy] = useState(''), [failure, setFailure] = useState('');
  const [deleting, setDeleting] = useState<BoardChoice>();
  const scheduled = board?.delegations.filter(item => !item.imported) ?? [];
  const toggle = async (item: LoomSummaryDelegation) => {
    setBusy(item.id); setFailure('');
    try {
      const { cadence,day,time,groups } = item;
      await saveSummary({ cadence,day,time,groups,enabled:!item.enabled },item);
      await refresh();
    } catch (cause) { setFailure(message(cause)); } finally { setBusy(''); }
  };
  if (!summaryEnabled() || !scheduled.length && !error && !deleting) return null;
  return <section className="lv-delegation-group" aria-label="群聊总结">
    <header><h3>群聊总结 {board && <span className="lv-count">{scheduled.length}</span>}</h3><p className="lv-fine">仅本人可见</p></header>
    {(error || failure) && <Alert tone="error">{error || failure}</Alert>}
    {board && scheduled.length > 0 && <div className="lv-delegation-list">{scheduled.map(item => {
      const title = summaryTitles[item.cadence], schedule = summarySchedule(item);
      const sources = item.groups.map(group => board.groups.find(choice => groupKey(group) === groupKey(choice))?.name ?? '来源不可用').join('、');
      return <DelegationRow key={item.id} title={title} source={schedule} enabled={item.enabled}
        disabled={disabled || !!busy} toggle={() => void toggle(item)} edit={() => setEditing(item)}>
        <p className="lv-fine">{sources}</p>
        <footer className="lv-delegation-entry-actions">
          <button type="button" className="lv-link" onClick={() => openBoard(item.id)}>打开个人看板</button>
          <button type="button" className="lv-link is-danger" disabled={disabled || !!busy} aria-label={'删除' + title}
            onClick={() => setDeleting({ item, title, sources, schedule })}>删除委托</button>
        </footer>
      </DelegationRow>;
    })}</div>}
    {editing && board && <SummaryEdit item={editing} board={board} saved={() => void refresh()} onClose={() => setEditing(undefined)} />}
    {deleting && <RemoveSummaryBoard {...deleting} dialogTitle="删除委托" disabled={disabled || !!busy}
      close={() => setDeleting(undefined)} removed={async () => { await refresh(); notify('委托已删除。'); }} />}
  </section>;
}

type BoardChoice = { item: LoomSummaryDelegation; title: string; sources: string; schedule: string };

export function PersonalBoard({ manage, create, selectedDelegation, reportId, runs }: {
  manage(): void; create(): void; selectedDelegation?: string; reportId?: string; runs: LoomSummaryRun[];
}) {
  const { board, error, refresh } = useSummaries();
  const [selected, setSelected] = useState(() => selectedDelegation ?? new URLSearchParams(location.search).get('reportImport') ?? undefined);
  const [importError, setImportError] = useState(() => new URLSearchParams(location.search).get('reportImportError') ?? '');
  const [importOpen, setImportOpen] = useState(false);
  useEffect(() => {
    const url = new URL(location.href);
    if (!url.searchParams.has('reportImport') && !url.searchParams.has('reportImportError')) return;
    url.searchParams.delete('reportImport'); url.searchParams.delete('reportImportError');
    history.replaceState(history.state,'',url);
  }, []);
  const [reload, setReload] = useState(0);
  const [removed, setRemoved] = useState<string[]>([]);
  const [deleting, setDeleting] = useState<BoardChoice>();
  const items = board?.delegations.filter(item => !removed.includes(item.id)) ?? [];
  const current = items.find(item => item.id === selected) ?? items[0];
  const groups = new Map(board?.groups.map(group => [groupKey(group),group.name]));
  const choices = items.map(item => ({
    item,
    title: item.imported?.title ?? summaryTitles[item.cadence],
    schedule: item.imported ? (item.cadence==='weekly' ? '导入周报' : '导入日报') : summarySchedule(item),
    sources: item.imported ? (item.imported.source==='feishu' ? '飞书云文档' : '本地文件') : item.groups.map(group => groups.get(groupKey(group)) ?? '来源不可用').join('、'),
  }));
  const active = choices.find(choice => choice.item.id===current?.id);
  const labelKey = (choice: BoardChoice) => JSON.stringify([choice.title,choice.schedule,choice.sources]);
  const matching = new Map<string,BoardChoice[]>();
  for (const choice of choices) {
    const key = labelKey(choice);
    const entries = matching.get(key) ?? [];
    entries.push(choice);
    matching.set(key,entries);
  }
  const detail = (choice: BoardChoice) => {
    const same = matching.get(labelKey(choice))!;
    return choice.schedule + (same.length>1 ? ' · 同名 ' + (same.indexOf(choice)+1) : '');
  };
  if (error) return <><Alert tone="error">{error}</Alert><button type="button" className="lv-btn" onClick={() => void refresh()}>重试</button></>;
  if (!board) return <p className="lv-loading" role="status">正在读取个人看板…</p>;
  return <div className="lv-board">
    <div className="lv-summary-header">
      <div className="lv-board-choices" role="group" aria-label="我的看板">
        {choices.map(choice => <button type="button" className="lv-board-choice" aria-pressed={choice===active}
          key={choice.item.id} title={choice.sources} onClick={() => setSelected(choice.item.id)}>
          <strong>{choice.title}</strong><span className="lv-board-choice-source">{choice.sources}</span>
          <small>{detail(choice)}{!choice.item.enabled && !choice.item.imported && ' · 已暂停'}</small>
          {choice===active && <span className="lv-board-selected" aria-hidden="true">✓</span>}
        </button>)}
      </div>
      <div className="lv-actions lv-board-actions">
        {current && <button type="button" className="lv-btn is-primary" onClick={() => { setImportError('');setImportOpen(true); }}>导入周报</button>}
        <button type="button" className="lv-btn" onClick={() => { void refresh(); setReload(value => value + 1); }}>刷新</button>
        <button type="button" className="lv-btn" onClick={manage}>管理委托</button>
        {active && <button type="button" className="lv-btn lv-board-delete" onClick={() => setDeleting({ ...active,schedule:detail(active) })}>删除当前看板</button>}
      </div>
    </div>
    {importError && <Alert tone="error" onClose={() => setImportError('')}>{importError}</Alert>}
    {current ? <SummaryReport key={current.id} item={current} reload={reload} reportId={current.id===selectedDelegation ? reportId : undefined}
      run={runs.find(run => run.delegationId===current.id)} /> : <Empty title="还没有看板" action={<div className="lv-actions lv-board-empty-actions">
        <button type="button" className="lv-btn is-primary" onClick={() => { setImportError('');setImportOpen(true); }}>导入周报</button>
        <button type="button" className="lv-btn" onClick={create}>新建群聊总结</button></div>}>
      导入已有报告，或设置定时生成日报、周报。</Empty>}
    {importOpen && <ReportImport documents={!!board.documentImport} close={() => setImportOpen(false)} accepted={id => {
      setSelected(id); setImportOpen(false); void refresh();
    }} />}
    {deleting && <RemoveSummaryBoard {...deleting}
      close={() => setDeleting(undefined)} removed={() => {
        const index = items.findIndex(item => item.id===deleting.item.id);
        const next = items[index+1] ?? items[index-1];
        setRemoved(ids => [...ids,deleting.item.id]);
        setSelected(next?.id);
      }} />}
  </div>;
}

function RemoveSummaryBoard({ item, title, sources, schedule, dialogTitle = '删除看板', disabled, close, removed }: BoardChoice & {
  dialogTitle?: string; disabled?: boolean; close(): void; removed(): void | Promise<void>;
}) {
  return <RemoveDelegationDialog title={dialogTitle} name={title} context={`${sources} · ${schedule}`} disabled={disabled} close={close}
    consequence={item.imported ? '删除后，这份导入报告及其看板将从工作台移除。' : '删除后将停止这项定时总结。对应的个人看板、历史报告及相关委托任务也会从工作台移除。'}
    remove={async () => {
      await api(summaryPath + '/' + enc(item.id), 'DELETE', { revision: item.revision });
      await removed();
    }} />;
}

type SummaryRow = { projectId: string; subproject?: string };
type SummaryDetail = { kind:'evidence' | 'edit'; row: SummaryRow } | { kind:'unassigned' };

function shortLines(text: string) {
  return text.trim().split(/(?<=[。！？；!?;]|\.)\s+|(?<=[。！？；])/u,2).map(line => {
    const characters = Array.from(line);
    return characters.length <= 60 ? line : characters.slice(0,59).join('').replace(/[，、；。,.\s]+$/u,'') + '…';
  });
}

const progressIconPaths = {
  blocked: 'M12 8v4m0 4h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
  progress: 'm3 17 6-6 4 4 7-8m-5 0h5v5',
  neutral: 'M8 12h8m6 0a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
  total: 'M3 3h7v7H3zm11 0h7v7h-7zM3 14h7v7H3zm11 0h7v7h-7z',
  right: 'm9 6 6 6-6 6',
  down: 'm6 9 6 6 6-6',
  up: 'm6 15 6-6 6 6',
  sort: 'M6 4v16m-3-3 3 3 3-3m3-12h9m-9 5h6m-6 5h3',
};
function ProgressIcon({ name }: { name: keyof typeof progressIconPaths }) {
  return <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d={progressIconPaths[name]} /></svg>;
}

function progressText(items: LoomSummaryItem[], subproject?: string) {
  const lines = items.filter(item => item.status==='progress').map(({text,subproject:child}) =>
    shortLines(!subproject && child && !text.includes(child) ? child + ' · ' + text : text)[0]);
  return [...new Set(lines.filter(Boolean))].slice(0,2).join('\n');
}

function SummaryProjectRows({ project, edits, initiallyExpanded, showGroup, show }: {
  project: LoomSummaryProject; edits: LoomSummaryProgressEdit[]; initiallyExpanded: boolean; showGroup: boolean; show(detail: SummaryDetail): void;
}) {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const children = new Map<string,LoomSummaryItem[]>();
  for (const item of project.items) {
    if (!item.subproject) continue;
    const entries = children.get(item.subproject) ?? [];
    entries.push(item); children.set(item.subproject,entries);
  }
  const row = (label: string, items: LoomSummaryItem[], status: LoomSummaryStatus, subproject?: string, last = false) => {
    const edit = edits.find(value => value.subproject===subproject);
    const text = progressText(items,subproject);
    const blocker = items.find(item => item.status==='blocked');
    const next = items.find(item => item.next.trim());
    const [blockerText,blockerDetail] = shortLines(blocker?.text ?? '');
    const [nextText,nextDetail] = shortLines(next?.next ?? '');
    const blockerContext = blockerDetail || (!subproject ? blocker?.subproject : undefined);
    const nextContext = nextDetail || (!subproject ? next?.subproject : undefined);
    const hasChildren = !subproject && children.size > 0;
    const icon = status==='blocked' || status==='progress' ? status : 'neutral';
    return <tr role="row" key={subproject ?? project.id} className={subproject ? 'lv-summary-child-row' + (last ? ' is-last-child' : '') : undefined}>
      <th scope="row" role="rowheader" className="lv-summary-project-cell">
        {hasChildren ? <button type="button" className="lv-summary-project-toggle" aria-expanded={expanded}
          aria-label={(expanded ? '收起 ' : '展开 ') + label + '的子项目'} onClick={() => setExpanded(value => !value)}>
          <span className="lv-summary-chevron"><ProgressIcon name={expanded ? 'down' : 'right'} /></span>
          <strong>{label}</strong>
        </button> : <strong className="lv-summary-project-label">{label}</strong>}
        <div className="lv-summary-project-meta">
          <span className={'lv-summary-status is-' + status}><ProgressIcon name={icon} />{statuses[status]}</span>
          {hasChildren && <span>{children.size} 个子项目</span>}
          {!subproject && showGroup && <span>{project.group}</span>}
        </div>
      </th>
      <td role="cell" data-label="本期进展">
        {edit?.text ? <p className="lv-summary-progress">{edit.text}</p>
          : text ? <div className="lv-summary-progress">{text.split('\n').map(line => <p key={line}>{line}</p>)}</div> : <span className="lv-fine">—</span>}
        <div className="lv-summary-edit-line"><button type="button" className="lv-link" aria-label={'编辑进展 ' + label}
          onClick={() => show({ kind:'edit',row:{ projectId:project.id,subproject } })}>编辑</button>{edit?.text && <span className="lv-fine">已手动编辑</span>}</div>
      </td>
      <td role="cell" data-label="当前卡点">{blockerText ? <>
        <span className="lv-summary-blocker">{blockerText}</span>
        {blockerContext && !blockerText.includes(blockerContext) && <small>{blockerContext}</small>}
      </> : <span className="lv-fine">—</span>}</td>
      <td role="cell" data-label="下一步">{nextText ? <>
        <span>{nextText}</span>
        {nextContext && !nextText.includes(nextContext) && <small>{nextContext}</small>}
      </> : <span className="lv-fine">—</span>}</td>
      <td role="cell" data-label="依据">{items.length ? <button type="button" className="lv-link lv-summary-evidence" aria-label={'查看依据 ' + label}
        onClick={() => show({ kind:'evidence',row:{ projectId:project.id,subproject } })}>查看 <ProgressIcon name="right" /></button> : <span className="lv-fine">—</span>}</td>
    </tr>;
  };
  return <>
    {row(project.name,project.items,project.status)}
    {expanded && [...children].map(([name,items], index) => {
      const status = projectPriority.find(state => items.some(item => item.status===state)) ?? 'no_update';
      return row(name,items,status,name,index===children.size-1);
    })}
  </>;
}

function ProjectMetric({ icon, label, count }: { icon: 'blocked' | 'progress' | 'total'; label: string; count: number }) {
  return <dl className="lv-summary-metric">
    <dt><ProgressIcon name={icon} />{label}</dt>
    <dd>{count}</dd>
  </dl>;
}

function ReportProjects({ report, show }: { report: LoomSummary; show(detail: SummaryDetail): void }) {
  const [showAll,setShowAll] = useState(false);
  const [order,setOrder] = useState('blockers');
  const title = useId(), tableBody = useId();
  const edits = report.progressEdits ?? [];
  const blocked = report.projects.filter(project => project.status==='blocked');
  const recent = report.projects.filter(project => project.items.some(item => item.status==='progress') ||
    edits.some(edit => edit.projectId===project.id && !!edit.text));
  const firstExpanded = blocked.find(project => project.items.some(item => item.subproject));
  const projects = order==='blockers' ? [...report.projects].sort((a,b) => projectPriority.indexOf(a.status)-projectPriority.indexOf(b.status)) : report.projects;
  const visibleCount = 4, hiddenCount = Math.max(0,projects.length-visibleCount);
  const showGroup = report.groups.length>1;
  return <section className="lv-project-progress" aria-labelledby={title}>
    <h2 id={title}>项目进展</h2>
    <div className="lv-summary-stats">
      <div className={'lv-summary-blocker-metric' + (blocked.length ? ' has-blockers' : '')}>
        <ProjectMetric icon="blocked" label="有卡点" count={blocked.length} />
        {!!blocked.length && <ul className="lv-summary-blocker-preview">
          {blocked.slice(0,2).map(project => <li key={project.id}>
            <strong title={showGroup ? project.name + ' · ' + project.group : project.name}>{project.name}</strong>
            <span>{shortLines(project.items.find(item => item.status==='blocked')?.text ?? '')[0]}</span>
          </li>)}
        </ul>}
      </div>
      <div className="lv-summary-recent"><ProjectMetric icon="progress" label="有进展" count={recent.length} /></div>
      <div className="lv-summary-total"><ProjectMetric icon="total" label="项目总数" count={projects.length} /></div>
    </div>
    <section className="lv-board-projects" aria-label="项目明细">
      <header className="lv-summary-projects-head">
        <h3>项目明细</h3>
        {projects.length>1 && <label className="lv-summary-sort"><ProgressIcon name="sort" />
          <select aria-label="项目排序" value={order} onChange={event => setOrder(event.target.value)}>
            <option value="blockers">卡点优先</option><option value="report">报告顺序</option>
          </select>
        </label>}
      </header>
      {projects.length ? <table className="lv-summary-table" role="table" aria-label="项目明细">
        <colgroup><col className="lv-board-project-col" /><col /><col /><col /><col className="lv-board-source-col" /></colgroup>
        <thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">项目</th><th scope="col" role="columnheader">本期进展</th>
          <th scope="col" role="columnheader">当前卡点</th><th scope="col" role="columnheader">下一步</th><th scope="col" role="columnheader">依据</th></tr></thead>
        <tbody role="rowgroup" id={tableBody}>{(showAll ? projects : projects.slice(0,visibleCount)).map(project =>
          <SummaryProjectRows key={project.id} project={project} show={show} initiallyExpanded={project.id===firstExpanded?.id}
            edits={edits.filter(edit => edit.projectId===project.id)} showGroup={showGroup} />)}</tbody>
      </table> : <Empty title="本期暂无可核实的项目更新" />}
      {!!hiddenCount && <footer className="lv-summary-more">
        <button type="button" className="lv-link" aria-controls={tableBody} aria-expanded={showAll} onClick={() => setShowAll(value => !value)}>
          {showAll ? '收起其余项目' : '显示其余 ' + hiddenCount + ' 个项目'} <ProgressIcon name={showAll ? 'up' : 'down'} />
        </button>
      </footer>}
    </section>
  </section>;
}

function SummaryReport({ item, reload, reportId, run }: { item:LoomSummaryDelegation; reload:number; reportId?: string; run?:LoomSummaryRun }) {
  type Payload = { report?: LoomSummary; hasOlder: boolean; delegation: LoomSummaryDelegation };
  const [value, setValue] = useState<Payload>();
  const [cursor, setCursor] = useState<string[]>([]), [error, setError] = useState('');
  const [pinned, setPinned] = useState(reportId);
  const [detail, setDetail] = useState<SummaryDetail>();
  const before = cursor.at(-1);
  const ready = run?.state==='done' ? run.reportId : undefined;
  useEffect(() => {
    const abort = new AbortController();
    const query = before ? '?before='+enc(before) : pinned ? '?report='+enc(pinned) : '';
    void api<Payload>(summaryPath+'/'+enc(item.id)+query,'GET',undefined,abort.signal).then(next => {
      if (abort.signal.aborted) return;
      setValue(current => {
        if (current?.report && next.report && current.report.id===next.report.id) {
          const fetched = next.report.progressEdits ?? [];
          for (const edit of current.report.progressEdits ?? []) {
            const i = fetched.findIndex(other => other.projectId===edit.projectId && other.subproject===edit.subproject);
            if (i===-1) fetched.push(edit);
            else if (fetched[i]!.revision<edit.revision) fetched[i]=edit;
          }
          next.report.progressEdits=fetched;
        }
        return next;
      });
      setError('');
    }, failure => { if (!abort.signal.aborted) { setValue(undefined); setError(message(failure)); }});
    return () => abort.abort();
  },[item.id,before,pinned,reload,ready]);
  const report = value?.report;
  const working = run?.state==='running' || run?.state==='queued';
  if (error) return <Alert tone="error">{error}</Alert>;
  if (!value) return <p className="lv-loading" role="status">正在读取总结…</p>;
  const state = value.delegation;
  if (!report) return <Panel title={item.imported?.title ?? summaryTitles[item.cadence]} aside={<AssignedWorker worker={{ id:'summary',label:'拾序',assigned:true }} />}>
    <Empty title={working ? run.phase : state.imported ? (state.lastFailure || run?.state==='failed' ? '导入未完成' : '等待拾序整理') : state.enabled ? '等待首次生成' : '委托已暂停'}>{state.enabled && !working && '下次生成 ' + when(state.nextRun)}</Empty>
    {(run?.state==='failed' || state.lastFailure) && <Alert tone="error">{run?.state==='failed' ? run.phase : state.lastFailure}</Alert>}
  </Panel>;
  const entry = detail && detail.kind!=='unassigned' ? report.projects.find(project=>project.id===detail.row.projectId) : undefined;
  const move = (dates: string[]) => { setCursor(dates); setDetail(undefined); setValue(undefined); };
  return <div className="lv-board-flow">
    <div className="lv-summary-time">
      <div className="lv-board-period">
        {!item.imported && <button type="button" className="lv-btn" aria-label="上一期" disabled={!value.hasOlder} onClick={() => move([...cursor,report.start])}>‹</button>}
        <div><strong>{report.label}</strong><span>{when(report.createdAt)} 生成</span></div>
        {!item.imported && <button type="button" className="lv-btn" aria-label={pinned && !cursor.length ? '最新一期' : '下一期'} disabled={!cursor.length && !pinned}
          onClick={() => { if (cursor.length) move(cursor.slice(0,-1)); else { setPinned(undefined); move([]); } }}>›</button>}
      </div>
      <div className="lv-actions"><AssignedWorker worker={{ id:'summary',label:'拾序',assigned:true }} />
        {report.unassigned.length>0 && <button type="button" className="lv-btn lv-board-unassigned"
          onClick={() => setDetail({kind:'unassigned'})}>未核实归属 <strong>{report.unassigned.length}</strong></button>}
      </div>
    </div>
    {working && <Alert>拾序正在处理另一期间的报告 · {run.phase}</Alert>}
    {(run?.state==='failed' || state.lastFailure) && <Alert tone="error">{run?.state==='failed' ? run.phase : state.lastFailure}</Alert>}
    {!!report.unavailableMaterials && <Alert>有 {report.unavailableMaterials} 份材料未读取，可能缺少权限、格式暂未支持或正文超时。</Alert>}
    <ReportProjects key={report.id} report={report} show={setDetail} />
    {detail?.kind==='unassigned' && <Sheet title="未核实归属的消息" eyebrow={report.label} onClose={() => setDetail(undefined)}>
      <p className="lv-fine">拾序已结合原话和相关材料核对。这些消息暂时缺少能确认项目的依据。</p>
      {report.unassigned.map(source => <SourceLine key={source.id} source={source} />)}
    </Sheet>}
    {detail?.kind==='evidence' && entry && <SummarySources report={report} entry={entry} subproject={detail.row.subproject} close={() => setDetail(undefined)} />}
    {detail?.kind==='edit' && entry && <ProgressEdit report={report} row={detail.row} entry={entry} close={() => setDetail(undefined)}
      saved={edit => {
        setValue(current => current?.report?.id === report.id ? { ...current, report:{ ...current.report,
          progressEdits:[...(current.report.progressEdits ?? []).filter(other => other.projectId!==edit.projectId || other.subproject!==edit.subproject),edit] } } : current);
        setDetail(undefined);
      }} />}
  </div>;
}

function ProgressEdit({ report, row, entry, close, saved }: {
  report:LoomSummary; row:SummaryRow; entry:LoomSummaryProject; close():void; saved(edit:LoomSummaryProgressEdit):void;
}) {
  const original = progressText(entry.items.filter(item => !row.subproject || row.subproject===item.subproject),row.subproject);
  const edit = report.progressEdits?.find(item => item.projectId===row.projectId && item.subproject===row.subproject);
  const [text,setText] = useState(edit?.text || original), [busy,setBusy] = useState(false), [error,setError] = useState('');
  const form = useId();
  const save = async (value: string) => {
    setBusy(true); setError('');
    try {
      saved(await api<LoomSummaryProgressEdit>(summaryPath+'/'+enc(report.delegationId)+'/progress','PUT',
        { ...row, reportId:report.id, text:value.trim(), revision:edit?.revision ?? 0 }));
    } catch (failure) { setError(message(failure)); } finally { setBusy(false); }
  };
  return <Sheet kind="dialog" title="编辑进展" eyebrow={row.subproject ? entry.name+' / '+row.subproject : entry.name} onClose={close}
    actions={<>{edit?.text && <button disabled={busy} type="button" className="lv-btn" onClick={() => void save('')}>恢复拾序原文</button>}
    <button type="submit" form={form} className="lv-btn is-primary" disabled={busy || !text.trim() || text.trim()===(edit?.text || original)}>{busy?'保存中…':'保存进展'}</button></>}>
    <form className="lv-form" id={form} onSubmit={event=>{event.preventDefault(); void save(text);}}>
      <label className="lv-field">本期进展<textarea className="lv-input" rows={5} maxLength={250} value={text} disabled={busy} onChange={event=>setText(event.target.value)} /></label>
      <p className="lv-fine">仅更新这期个人看板中的进展。原始消息和依据保留。</p>
      {error && <Alert tone="error">{error}</Alert>}
    </form>
  </Sheet>;
}

function SourceLine({ source, excerpt }: { source: LoomSummarySource; excerpt?: string }) {
  return <div className="lv-summary-source"><strong>{source.label ?? '群消息'}</strong><span>{source.group} · {when(source.at)}</span>
    <p>{excerpt ?? source.text}</p>
    {source.url && /^https:\/\//i.test(source.url) && <a href={source.url} target="_blank" rel="noreferrer" className="lv-link">打开飞书来源</a>}</div>;
}
function SummarySources({ report, entry, subproject, close }: { report:LoomSummary; entry:LoomSummaryProject; subproject?:string; close():void }) {
  const entries = entry.items.filter(item=>!subproject || item.subproject===subproject);
  const sources = new Map(report.sources.map(source=>[source.id,source]));
  return <Sheet title={subproject ?? entry.name} eyebrow={subproject ? entry.name+' · '+report.label : report.label} onClose={close}>
    <div className="lv-stack">{entries.map((item,i)=><article className="lv-board-claim" key={i}>
      <strong>{item.title}</strong><p>{item.text}</p>{item.next && <p className="lv-fine">下一步 · {item.next}</p>}
      {item.evidence.map((proof,n)=>{const source=sources.get(proof.id); return source && <SourceLine source={source} excerpt={proof.text} key={n} />;})}
    </article>)}</div>
  </Sheet>;
}

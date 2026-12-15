import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { LoomSummary, LoomSummaryBoard, LoomSummaryBoardReport, LoomSummaryDelegation, LoomSummaryGroup, LoomSummaryProgressEdit, LoomSummaryProject, LoomSummaryRowFields, LoomSummaryRun, LoomSummarySource, LoomWeeklyReportPeriod, LoomWeeklyReportSubscription } from '../../../../src/app/loom-types';
import { enc, message, openFeishuAuthorization, permissionExpired, when } from './api';
import { placedProjects, reportRow, summaryPeriodText, summaryProjectRows, summaryProjectPriority, summaryProjectStatus, type SummaryProjectGroup, type SummaryProjectRow } from '../../../../src/app/summary-project-rows';
import { Icon } from '../components/Icon';
import { Alert, Empty, Panel, Sheet } from './ui';
import { AssignedWorker } from './WorkerTeam';
import { DelegationRow, RemoveDelegationDialog } from './DelegationRows';
import { useWorkspace } from './context';
import { ReportImport } from './ReportImport';
import { WeeklyProjects } from './WeeklyProjects';
import { SummaryBaseSync } from './SummaryBaseSync';
import { SummaryBaseExport } from './SummaryBaseExport';
import { readBaseAuthorization, SummaryBaseAuthorizationNotice, type SummaryBaseAction } from './SummaryBaseAuthorization';
import { groupSpacesEnabled } from './GroupSpaces';
import { startLiveSync } from '../live-sync';

import { summaryApi as api, summaryEnabled, summaryPath, summaryTitles } from './SummaryRuns';
const weekdays = ['一','二','三','四','五','六','日'];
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
function SummaryEditor({ item, board, saved, onClose }: {
  item?: LoomSummaryDelegation; board: LoomSummaryBoard; saved(item: LoomSummaryDelegation): void; onClose(): void;
}) {
  const [draft, change] = useState<SummaryDraft>(() => {
    if (item) return item;
    const value = defaultSummary();
    const groups = new Set(board.groups.map(groupKey));
    return { ...value, groups: value.groups.filter(group => groups.has(groupKey(group))) };
  });
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const id = useId();
  const ready = draft.groups.length > 0 && !!draft.time;
  const close = () => { if (!busy) onClose(); };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !ready) return;
    setBusy(true); setError('');
    try {
      const { cadence, day, time, enabled, groups } = draft;
      const result = await saveSummary({ cadence, day, time, enabled, groups }, item);
      saved(result); onClose();
    } catch (failure) { setError(message(failure)); } finally { setBusy(false); }
  };
  return <Sheet kind="dialog" title={item ? '编辑群聊总结' : '新建群聊总结'} onClose={close} actions={<>
    <button type="button" className="lv-btn" onClick={close} disabled={busy}>取消</button>
    <button type="submit" form={id} className="lv-btn is-primary" disabled={busy || !ready}>{busy ? '保存中…' : '保存委托'}</button>
  </>}>
    <form id={id} className="lv-form" onSubmit={event => void submit(event)}>
      <SummaryFields draft={draft} change={change} board={board} editing={!!item} error={error} disabled={busy} />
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
        disabled={disabled || !!busy} toggle={() => void toggle(item)} edit={() => setEditing(item)}
        remove={() => setDeleting({ item, title, sources, schedule })}>
        <p className="lv-fine">{sources}</p>
        <footer className="lv-delegation-entry-actions">
          <button type="button" className="lv-link" onClick={() => openBoard(item.id)}>打开个人看板</button>
        </footer>
      </DelegationRow>;
    })}</div>}
    {editing && board && <SummaryEditor item={editing} board={board} saved={() => void refresh()} onClose={() => setEditing(undefined)} />}
    {deleting && <RemoveSummaryBoard {...deleting} dialogTitle="删除委托" disabled={disabled || !!busy}
      close={() => setDeleting(undefined)} removed={async () => { await refresh(); notify('委托已删除。'); }} />}
  </section>;
}

type BoardChoice = { item: LoomSummaryDelegation; title: string; sources: string; schedule: string };
export const reportQuery = ['reportImport','reportImportError','baseBoard','baseReport','baseError','baseIssue','baseAction','baseScopes','baseEvidence','baseChild'] as const;

function BoardActions({ refresh, create, manage, remove }: { refresh(): void; create(): void; manage(): void; remove?(): void }) {
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (menu.current && event.target instanceof Node && !menu.current.contains(event.target)) menu.current.open = false;
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, []);
  const act = (action: () => void) => {
    if (menu.current) { menu.current.open = false; menu.current.querySelector('summary')?.focus(); }
    action();
  };
  return <details ref={menu} className="lv-board-menu" onKeyDown={event => {
    if (event.key === 'Escape' && menu.current?.open) { menu.current.open = false; menu.current.querySelector('summary')?.focus(); }
  }}>
    <summary className="lv-icon-btn" aria-label="看板操作" title="看板操作"><Icon name="more" size={19} /></summary>
    <div className="lv-board-menu-options">
      <button type="button" aria-haspopup="dialog" onClick={() => act(create)}><Icon name="clock" size={16} />群聊总结</button>
      <button type="button" onClick={() => act(refresh)}><Icon name="reset" size={16} />刷新看板</button>
      <button type="button" onClick={() => act(manage)}><Icon name="rules" size={16} />管理委托</button>
      {remove && <button type="button" className="lv-board-delete" onClick={() => act(remove)}>删除当前看板</button>}
    </div>
  </details>;
}

export type ActiveSummaryReport = { delegation: string; report: string };
export type { SummaryBaseAction } from './SummaryBaseAuthorization';

export function PersonalBoard({ manage, notify, selectedDelegation, reportId, project, focusBase, onActiveReport, runs }: {
  manage(): void; notify(text: string): void; selectedDelegation?: string; reportId?: string; project?: SummaryRow; focusBase?: SummaryBaseAction; runs: LoomSummaryRun[];
  onActiveReport?(selection: ActiveSummaryReport | undefined): void;
}) {
  const { board, error, refresh } = useSummaries();
  const [arrival] = useState(() => new URLSearchParams(location.search));
  const initialBoard = selectedDelegation ?? arrival.get('reportImport') ?? arrival.get('baseBoard') ?? undefined;
  const [selected, setSelected] = useState(initialBoard);
  const [importError, setImportError] = useState(arrival.get('reportImportError') ?? '');
  const [baseFailure, setBaseFailure] = useState(() => readBaseAuthorization(arrival));
  const dismissBaseFailure = () => setBaseFailure(undefined);
  const [importOpen, setImportOpen] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  useEffect(() => {
    const url = new URL(location.href);
    if (!reportQuery.some(key => url.searchParams.has(key))) return;
    if (groupSpacesEnabled() && !url.searchParams.has('workspace')) return;
    for (const key of reportQuery) url.searchParams.delete(key);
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
    schedule: item.subscription ? '周报订阅' : item.imported ? (item.cadence==='weekly' ? '导入周报' : '导入日报') : summarySchedule(item),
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
  const reloadBoard = () => { void refresh(); setReload(value => value + 1); };
  const openImport = () => { setImportError(''); setImportOpen(true); };
  const requestedReport = reportId ?? arrival.get('baseReport') ?? undefined;
  const pinned = current?.id === initialBoard ? requestedReport : undefined;
  const evidence = pinned && arrival.get('baseEvidence');
  const missingReport = !!requestedReport && !!board && selected === initialBoard && !items.some(item => item.id === initialBoard);
  const openSummary = () => setSummaryOpen(true);
  const renderHeader = (actions?: React.ReactNode) => <>
    <header className="lv-board-header">
      <div className="lv-board-title">
        <h1>个人看板</h1>
        {current && <label className="lv-board-select"><select aria-label="切换看板" value={current.id} onChange={event => {
          setSelected(event.target.value); dismissBaseFailure();
        }}>
          {choices.map(choice => <option key={choice.item.id} value={choice.item.id}>
            {choice.title} · {choice.item.imported ? detail(choice) : `${choice.sources} · ${detail(choice)}`}{!choice.item.enabled && !choice.item.imported ? ' · 已暂停' : ''}
          </option>)}
        </select><Icon name="down" size={15} /></label>}
      </div>
      <div className="lv-board-controls">
        {current && <button type="button" className="lv-btn lv-board-button" onClick={openImport}>导入周报</button>}
        {actions}
        {board && <BoardActions refresh={reloadBoard} create={openSummary} manage={manage}
          remove={active ? () => setDeleting({ ...active,schedule:detail(active) }) : undefined} />}
      </div>
    </header>
    {importError && <Alert tone="error" onClose={() => setImportError('')}>{importError}</Alert>}
    {baseFailure && <SummaryBaseAuthorizationNotice failure={pinned ? baseFailure : { ...baseFailure, action: undefined }}
      settings={board?.baseSync} close={dismissBaseFailure} />}
    {missingReport && <Alert tone="error">该报告已不可用，或当前飞书账号无权查看。</Alert>}
  </>;
  return <div className="lv-board">
    {(!current || !board || error) && renderHeader()}
    {error ? <Alert tone="error">{error} <button type="button" className="lv-link" onClick={reloadBoard}>重试</button></Alert>
      : !board ? <p className="lv-loading" role="status">正在读取个人看板…</p>
      : current ? <SummaryReport key={current.id} item={current} reload={reload} reportId={pinned} base={board.baseSync} renderHeader={renderHeader}
        initialEvidence={pinned ? project ?? (evidence ? { projectId:evidence, subproject:arrival.get('baseChild') ?? undefined } : undefined) : undefined}
        retryBase={pinned ? baseFailure?.action : undefined} dismissBaseFailure={dismissBaseFailure}
        focusBase={pinned ? focusBase : undefined} onActiveReport={onActiveReport} refreshBoard={refresh}
        run={runs.find(run => run.delegationId===current.id)} /> : <Empty title="还没有看板" action={<div className="lv-actions lv-board-empty-actions">
        <button type="button" className="lv-btn is-primary" onClick={openImport}>导入周报</button>
        <button type="button" className="lv-btn" onClick={openSummary}>新建群聊总结</button></div>}>
      导入已有报告，或设置定时生成日报、周报。</Empty>}
    {summaryOpen && board && <SummaryEditor board={board} onClose={() => setSummaryOpen(false)} saved={item => {
      setSelected(item.id); dismissBaseFailure(); reloadBoard(); notify('群聊总结已保存。');
    }} />}
    {importOpen && board && <ReportImport documents={!!board.documentImport} subscriptions={board.weeklyReportSubscription}
      boards={choices.filter(choice => !!choice.item.imported && !!choice.item.latest && !choice.item.subscription)}
      currentWeekly={current?.imported && !current.subscription && current.cadence === 'weekly' && current.latest ? current.id : undefined}
      close={() => setImportOpen(false)} accepted={id => {
      setSelected(id); setImportOpen(false); reloadBoard();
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

export type SummaryRow = { projectId: string; subproject?: string };
type SummaryDetail = { kind:'evidence' | 'edit'; row: SummaryRow } | { kind:'unassigned' };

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

function SummaryProjectRows({ group, initiallyExpanded, showGroup, show, cadence, readOnly }: {
  group: SummaryProjectGroup; initiallyExpanded: boolean; showGroup: boolean; show(detail: SummaryDetail): void; cadence: LoomSummary['cadence']; readOnly: boolean;
}) {
  const { root, children } = group;
  const [expanded, setExpanded] = useState(initiallyExpanded);
  function render(row: SummaryProjectRow, nested = false) {
    const { entry, subproject, values } = row;
    const status = nested ? row.status : group.status;
    const dates = [...new Set(row.displayPeriods.map(summaryPeriodText))];
    const target = { projectId: entry.id, subproject };
    const label = values.name;
    const headline = values.blocker || (!nested ? group.blocker : undefined);
    return <div key={row.key} className={'lv-project-row' + (nested ? ' is-child' : '')}>
      <div className="lv-project-branch">{nested ? <span aria-hidden="true">└</span> : children.length > 0 &&
        <button type="button" className="lv-icon-btn" aria-expanded={expanded} aria-label={(expanded ? '收起 ' : '展开 ') + label + '的子项目'}
          onClick={() => setExpanded(!expanded)}><ProgressIcon name={expanded ? 'down' : 'right'} /></button>}</div>
      <div className="lv-project-identity">
        <strong>{label}</strong>
        <div className="lv-project-meta">
          <span className={'lv-summary-status is-' + status}><i aria-hidden="true" />{summaryProjectStatus[status]}</span>
          {values.responsible && <span>{values.responsible}</span>}
          {!nested && children.length > 0 && <span>{children.length} 个子项目</span>}
          {showGroup && <span>{entry.group}</span>}
        </div>
        {dates.length > 0 && <p className="lv-summary-project-period">{dates.join('、')} {row.projectPeriod ? '项目周期' : cadence === 'weekly' ? '周报' : '日报'}</p>}
      </div>
      <div className="lv-project-insight">
        {headline && <p className="lv-project-blocker">{headline}</p>}
        {values.progress && <p>{values.progress}</p>}
        {values.next && <p className="lv-fine">下一步 · {values.next}</p>}
      </div>
      <div className="lv-project-actions">
        {(values.evidence.length > 0 || values.evidenceNote) && <button type="button" className="lv-link" aria-label={'查看依据 ' + label}
          onClick={() => show({ kind: 'evidence', row: target })}>依据</button>}
        {!readOnly && <button type="button" className="lv-link" aria-label={'编辑 ' + label} onClick={() => show({ kind: 'edit', row: target })}>编辑</button>}
      </div>
    </div>;
  }
  return <div className="lv-project-group">{render(root)}{expanded && children.map(row => render(row, true))}</div>;
}

function ProjectMetric({ icon, label, count }: { icon: 'blocked' | 'progress' | 'total'; label: string; count: number }) {
  return <dl className={'lv-summary-metric is-' + icon}>
    <dt><i aria-hidden="true" />{label}</dt><dd>{count}</dd>
  </dl>;
}

export function ReportProjects({ report, show, readOnly = false }: { report: LoomSummary; show(detail: SummaryDetail): void; readOnly?: boolean }) {
  const [showAll, setShowAll] = useState(false);
  const [order, setOrder] = useState('blockers');
  const rows = summaryProjectRows(report);
  const blocked = rows.filter(row => row.blocker);
  const active = rows.filter(row => row.progressing);
  const initial = blocked.find(row => row.children.length) ?? rows.find(row => row.children.length);
  const projects = order === 'blockers' ? [...rows].sort((a,b) => summaryProjectPriority.indexOf(a.status) - summaryProjectPriority.indexOf(b.status)) : rows;
  const hidden = Math.max(0, projects.length - 4);
  return <section className="lv-board-project-progress" aria-label="项目明细">
    <div className="lv-project-metrics">
      <div className="lv-project-kpi is-blocked">
        <ProjectMetric icon="blocked" label="有卡点" count={blocked.length} />
        {blocked.length > 0 && <ul className="lv-summary-blocker-preview">{blocked.slice(0, 2).map(({ root, blocker }) => <li key={root.key}>
          <strong>{root.values.name}</strong><span>{blocker}</span>
        </li>)}</ul>}
      </div>
      <div className="lv-project-kpi"><ProjectMetric icon="progress" label="有进展" count={active.length} /></div>
      <div className="lv-project-kpi"><ProjectMetric icon="total" label="项目总数" count={rows.length} /></div>
    </div>
    <div className="lv-project-toolbar"><h2>项目明细</h2>{projects.length > 1 && <label className="lv-summary-sort">
      <ProgressIcon name="sort" /><select aria-label="项目排序" value={order} onChange={event => setOrder(event.target.value)}>
        <option value="blockers">卡点优先</option><option value="report">报告顺序</option>
      </select>
    </label>}</div>
    <div className="lv-project-list">
      {projects.length ? (showAll ? projects : projects.slice(0, 4)).map(group => <SummaryProjectRows key={group.root.key}
        group={group} initiallyExpanded={group.root.key === initial?.root.key} showGroup={report.groups.length > 1} show={show} cadence={report.cadence} readOnly={readOnly} />)
        : <Empty title="本期暂无可核实的项目进展" />}
      {hidden > 0 && <button type="button" className="lv-link lv-project-expand" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
        {showAll ? '收起其他项目' : '显示其余 ' + hidden + ' 个项目'}<ProgressIcon name={showAll ? 'up' : 'down'} />
      </button>}
    </div>
  </section>;
}

function SubscriptionControls({ item, subscription, report, periods, selected, select, refresh, actions, loading }: {
  item: LoomSummaryDelegation; subscription: LoomWeeklyReportSubscription; report?: LoomSummary;
  periods: LoomWeeklyReportPeriod[]; selected?: string; select(id: string): void; refresh(): void; actions: React.ReactNode; loading: boolean;
}) {
  const [settings, setSettings] = useState(false);
  const [time, setTime] = useState(item.time), [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => setTime(item.time), [item.time]);
  const pending = subscription.status === 'queued' || subscription.status === 'syncing';
  const index = periods.findIndex(period=>period.id===selected);
  const period = periods[index];
  const submit = async (action: 'refresh' | 'schedule') => {
    setBusy(true); setError('');
    try {
      if (action==='refresh' && subscription.needsAuthorization) {
        const result = await api<{id:string} | {location:string}>(summaryPath+'/import','POST',
          {source:'feishu',cadence:'weekly',url:subscription.url,subscribe:true});
        if ('location' in result) { openFeishuAuthorization(result.location); return; }
      } else {
        await api(summaryPath+'/'+enc(item.id)+'/subscription','POST',action==='refresh' ? {action} : {action,time,revision:item.revision});
      }
      refresh();
    } catch (failure) { setError(message(failure)); }
    finally { setBusy(false); }
  };
  const phase = subscription.status==='queued' ? '等待同步' : subscription.status==='syncing' ? subscription.phase || '正在检查飞书周报…' : '';
  return <section className="lv-stack" aria-label="周报订阅">
    <div className="lv-summary-time">
      <div className="lv-board-period lv-weekly-period">
        <button type="button" className="lv-icon-btn" aria-label="上一期" disabled={index<0 || index+1>=periods.length}
          onClick={()=>select(periods[index+1]!.id)}>‹</button>
        <div>
          <select aria-label="周报日期" value={selected ?? ''} disabled={!periods.length} onChange={event=>select(event.target.value)}>
            {!periods.length && <option value="">暂无周报</option>}
            {periods.map(value=><option key={value.id} value={value.id}>{value.label}{value.status==='failed' ? ' · 同步失败' : ''}</option>)}
          </select>
          <span role="status">{loading ? '正在读取所选周报…' : phase || (report ? when(report.createdAt) + ' 生成' : '')}</span>
        </div>
        <button type="button" className="lv-icon-btn" aria-label="下一期" disabled={index<1}
          onClick={()=>select(periods[index-1]!.id)}>›</button>
      </div>
      <div className="lv-actions">
        {actions}
        <button type="button" className="lv-btn" disabled={busy || pending} title={item.lastFailure} onClick={()=>void submit('refresh')}>
          {subscription.needsAuthorization ? '重新授权' : subscription.status==='failed' || period?.status==='failed' ? '重试同步' : '立即同步'}
        </button>
        <button type="button" className="lv-btn" onClick={()=>{setError(''); setSettings(true);}}>周报订阅设置</button>
      </div>
    </div>
    {!settings && error && <Alert tone="error">{error}</Alert>}
    {period?.reason && <Alert tone="error">{period.reason}</Alert>}
    {subscription.status==='failed' && item.lastFailure && item.lastFailure!==period?.reason &&
      <Alert tone="error">{item.lastFailure}</Alert>}
    {period?.status==='failed' && <div className="lv-actions">
      {period.urls.map((url,index)=><a key={url} href={url} target="_blank" rel="noreferrer" className="lv-link">打开本期来源 {period.urls.length>1 ? index+1 : ''}</a>)}
    </div>}
    {settings && <Sheet title="周报订阅设置" onClose={()=>{setError(''); setSettings(false);}}>
      <p><a className="lv-link" href={subscription.url} target="_blank" rel="noreferrer">打开飞书周报目录</a></p>
      <form className="lv-form" onSubmit={event=>{event.preventDefault(); void submit('schedule');}}>
        <label className="lv-field">每周一同步（北京时间）
          <input type="time" className="lv-input" value={time} disabled={busy} required onChange={event=>setTime(event.target.value)} />
        </label>
        <div className="lv-actions"><button type="submit" className="lv-btn" disabled={busy || !time || time===item.time}>保存时间</button></div>
      </form>
      {period?.syncedAt && <p className="lv-fine">本期上次同步 {when(period.syncedAt)}</p>}
      {subscription.wikiCounts && <p className="lv-fine">目录子节点 {subscription.wikiCounts.children} 个，成功读取 {subscription.wikiCounts.read}/{subscription.wikiCounts.documents} 份云文档</p>}
      {(error || item.lastFailure) && <Alert tone="error">{error || item.lastFailure}</Alert>}
    </Sheet>}
  </section>;
}

type ReportSelection = { kind: 'latest' } | { kind: 'report'; id: string };

function SummaryReport({ item, reload, reportId, run, initialEvidence, base, focusBase, retryBase, dismissBaseFailure, renderHeader, onActiveReport, refreshBoard }: {
  item:LoomSummaryDelegation; reload:number; reportId?: string; run?:LoomSummaryRun; initialEvidence?: SummaryRow; base?: LoomSummaryBoard['baseSync'];
  focusBase?: SummaryBaseAction; retryBase?: SummaryBaseAction; dismissBaseFailure(): void;
  renderHeader(actions?: React.ReactNode): React.ReactNode; onActiveReport?(selection: ActiveSummaryReport | undefined): void; refreshBoard(): Promise<void>;
}) {
  const [value, setValue] = useState<LoomSummaryBoardReport>();
  const [cursor, setCursor] = useState<string[]>([]), [error, setError] = useState('');
  const [selection, setSelection] = useState<ReportSelection>(() => reportId ? {kind:'report',id:reportId} : {kind:'latest'});
  const [syncReload, setSyncReload] = useState(0);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [detail, setDetail] = useState<SummaryDetail | undefined>(() => initialEvidence && { kind:'evidence', row:initialEvidence });
  const before = cursor.at(-1);
  const pinned = selection.kind==='report' ? selection.id : undefined;
  const ready = run?.state==='done' ? run.reportId : undefined;
  const subscribed = !!item.subscription;
  useEffect(() => {
    const query = before ? '?before='+enc(before) : pinned ? '?report='+enc(pinned) : '';
    const load = (signal: AbortSignal) => api<LoomSummaryBoardReport>(summaryPath+'/'+enc(item.id)+query,'GET',undefined,signal);
    const value = (next: LoomSummaryBoardReport) => {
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
    };
    const fail = (failure: unknown) => {
      if (!subscribed || permissionExpired(failure)) setValue(undefined);
      setError(message(failure));
    };
    if (subscribed) {
      const polling = startLiveSync({ load,value,error:fail,interval:8000 });
      return () => polling.stop();
    }
    const abort = new AbortController();
    void load(abort.signal).then(next=>{if (!abort.signal.aborted) value(next);},failure=>{if (!abort.signal.aborted) fail(failure);});
    return () => abort.abort();
  },[item.id,before,pinned,reload,ready,subscribed,syncReload]);
  const fresh = value?.delegation;
  useEffect(()=>{
    if (subscribed && fresh && (fresh.revision!==item.revision || fresh.imported?.title!==item.imported?.title)) void refreshBoard();
  },[subscribed,fresh?.revision,fresh?.imported?.title,item.revision,item.imported?.title,refreshBoard]);
  const report = value?.report;
  const visibleReportId = report?.id;
  useEffect(() => {
    if (!visibleReportId || !onActiveReport) return;
    onActiveReport({ delegation: item.id, report: visibleReportId });
    return () => onActiveReport(undefined);
  }, [item.id, visibleReportId, onActiveReport]);
  const working = run?.state==='running' || run?.state==='queued';
  const refreshSubscription = () => setSyncReload(version=>version+1);
  const readError = error && <Alert tone="error">{error} {subscribed && <button type="button" className="lv-link"
    onClick={refreshSubscription}>重试读取</button>}</Alert>;
  if (!value) return <>{renderHeader()}{readError || <p className="lv-loading" role="status">正在读取总结…</p>}</>;
  const state = value.delegation;
  const reportActions = <>
    <AssignedWorker worker={{ id:'summary',label:'拾序',assigned:true }} />
    {!!report?.unassigned.length && <button type="button" className="lv-btn lv-board-unassigned"
      onClick={() => setDetail({kind:'unassigned'})}>未核实归属 <strong>{report.unassigned.length}</strong></button>}
    {state.weeklyProjects && <button type="button" className="lv-btn" onClick={()=>setProjectsOpen(true)}>项目与任务</button>}
  </>;
  const weeklyProjects = state.weeklyProjects && projectsOpen && <WeeklyProjects board={item.id} latest={state.latest} reload={reload}
    checkedAt={state.subscription?.checkedAt} close={()=>setProjectsOpen(false)} />;
  const selectedPeriod = value.periods?.find(period=>period.id===value.selectedPeriod);
  const subscriptionControls = state.subscription && <SubscriptionControls item={state} subscription={state.subscription} report={report}
    loading={!!pinned && pinned!==value.selectedPeriod && !error}
    periods={value.periods ?? []} selected={value.selectedPeriod} actions={reportActions} refresh={refreshSubscription} select={id=>{
      if (id===value.selectedPeriod) return;
      setCursor([]); setSelection({kind:'report',id}); setError(''); setDetail(undefined); dismissBaseFailure();
    }} />;
  if (!report && subscriptionControls) return <>{renderHeader()}{subscriptionControls}{readError}
    <Empty title={value.selectedPeriod ? '本期暂无已同步正文' : '等待首次同步'} />{weeklyProjects}</>;
  if (!report) return <>{renderHeader()}<Panel title={item.imported?.title ?? summaryTitles[item.cadence]} aside={<AssignedWorker worker={{ id:'summary',label:'拾序',assigned:true }} />}>
    {working ? <p role="status" className="lv-loading">{run.phase}</p> : <Empty title={state.imported ? (state.lastFailure || run?.state==='failed' ? '导入未完成' : '等待拾序整理') : state.enabled ? '等待首次生成' : '委托已暂停'}>{state.enabled && '下次生成 ' + when(state.nextRun)}</Empty>}
    {(run?.state==='failed' || state.lastFailure) && <Alert tone="error">{run?.state==='failed' ? run.phase : state.lastFailure}</Alert>}
  </Panel></>;
  const entry = detail && detail.kind!=='unassigned' ? report.projects.find(project=>project.id===detail.row.projectId) : undefined;
  const move = (dates: string[]) => { setCursor(dates); setDetail(undefined); setValue(undefined); dismissBaseFailure(); };
  const paging = !item.imported || value.hasOlder || cursor.length > 0 || !!pinned && pinned !== item.latest;
  return <>
    {renderHeader(base && <>
      {report.projects.length > 0 && <SummaryBaseExport
        key={JSON.stringify([report.id, report.progressEdits?.map(edit => [edit.projectId, edit.subproject, edit.revision])])}
        board={item.id} report={report.id} settings={base} focus={focusBase === 'export'}
        retryAuthorization={retryBase === 'export' && report.id === reportId} onSubmitted={dismissBaseFailure} />}
      <SummaryBaseSync key={report.id} board={item.id} report={report.id} config={base} openSettings={focusBase === 'sync'}
        onSubmitted={dismissBaseFailure} />
    </>)}
    {subscriptionControls || <div className="lv-summary-time">
      <div className="lv-board-period">
        {paging && <button type="button" className="lv-icon-btn" aria-label="上一期" disabled={!value.hasOlder} onClick={() => move([...cursor,report.start])}>‹</button>}
        <div><strong>{report.label}</strong><span>{when(report.createdAt)} 生成</span></div>
        {paging && <button type="button" className="lv-icon-btn" aria-label={pinned && !cursor.length ? '最新一期' : '下一期'} disabled={!cursor.length && !pinned}
          onClick={() => { if (cursor.length) move(cursor.slice(0,-1)); else { setSelection({kind:'latest'}); move([]); } }}>›</button>}
      </div>
      <div className="lv-actions">{reportActions}</div>
    </div>}
    {readError}
    {!subscribed && working && <Alert>拾序正在处理另一期间的报告 · {run.phase}</Alert>}
    {!subscribed && (run?.state==='failed' || state.lastFailure) && <Alert tone="error">{run?.state==='failed' ? run.phase : state.lastFailure}</Alert>}
    {!!report.linkedReports?.read && <p className="lv-fine">已读取 {report.linkedReports.read} 份链接周报</p>}
    {!!report.unavailableMaterials && <Alert>有 {report.unavailableMaterials} 份材料未读取，可能缺少权限、格式暂未支持或正文超时。</Alert>}
    {subscribed && !report.projects.length ? (selectedPeriod?.status==='synced' || !!selectedPeriod?.syncedAt) &&
      <Empty title="本期暂无可核实的项目进展" /> : <ReportProjects key={report.id} report={report} show={setDetail} />}
    {subscribed && <details key={'sources/'+report.id} className="lv-details" open={!report.projects.length || undefined}><summary>查看本期原文与来源（{report.sources.length}）</summary>
      {report.sources.map(source=><SourceLine key={source.id} source={source} />)}
    </details>}
    {weeklyProjects}
    {detail?.kind==='unassigned' && <Sheet title="未核实归属的消息" eyebrow={report.label} onClose={() => setDetail(undefined)}>
      <p className="lv-fine">拾序已结合原话和相关材料核对。这些消息暂时缺少能确认项目的依据。</p>
      {report.unassigned.map(source => <SourceLine key={source.id} source={source} />)}
    </Sheet>}
    {detail?.kind==='evidence' && entry && <SummarySources report={report} entry={entry} subproject={detail.row.subproject} close={() => setDetail(undefined)} />}
    {detail?.kind==='edit' && entry && <ProjectRowEdit report={report} row={detail.row} entry={entry} close={() => setDetail(undefined)}
      saved={edit => {
        setValue(current => current?.report?.id === report.id ? { ...current, report:{ ...current.report,
          progressEdits:[...(current.report.progressEdits ?? []).filter(other => other.projectId!==edit.projectId || other.subproject!==edit.subproject),edit] } } : current);
        setDetail(undefined);
      }} />}
  </>;
}

function ProjectRowEdit({ report, row, entry, close, saved }: {
  report:LoomSummary; row:SummaryRow; entry:LoomSummaryProject; close():void; saved(edit:LoomSummaryProgressEdit):void;
}) {
  const [edit] = useState(()=>report.progressEdits?.find(item=>item.projectId===row.projectId && item.subproject===row.subproject));
  const original = reportRow(entry,row.subproject,edit);
  const [draft,setDraft] = useState(original.values), [busy,setBusy] = useState(false), [error,setError] = useState('');
  const form = useId();
  const save = async (fields: typeof draft | null) => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      saved(await api<LoomSummaryProgressEdit>(summaryPath+'/'+enc(report.delegationId)+'/row','PUT',
        { ...row, reportId:report.id, fields, revision:edit?.revision ?? 0 }));
    } catch (failure) { setError(message(failure)); } finally { setBusy(false); }
  };
  const nameLabel = row.subproject ? '子项目名称' : '项目名称';
  const parents = placedProjects(report.progressEdits ?? []);
  const eligibleParents = !row.subproject && !entry.items.some(item=>item.subproject) && ![...parents.values()].includes(entry.id)
    ? report.projects.filter(project=>project.id!==entry.id && !parents.has(project.id)
      && (entry.scope ? !!project.scope && groupKey(project.scope)===groupKey(entry.scope) : !project.scope)) : [];
  const update = (key: 'name'|'responsible'|'progress'|'blocker'|'next'|'evidenceNote', value: string) =>
    setDraft(previous=>({...previous,[key]:value}));
  const sources = report.sources.filter(source=>original.originals.includes(source.id));
  const excerpts = [...original.items.flatMap(item=>item.evidence),...(original.proof ? [original.proof] : [])];
  return <Sheet kind="dialog" title={row.subproject || parents.has(entry.id) ? '编辑子项目' : '编辑项目'} eyebrow={original.values.name} onClose={() => {if (!busy) close();}}
    actions={<>{(edit?.fields || edit?.text) && <button disabled={busy} type="button" className="lv-btn" onClick={() => void save(null)}>恢复拾序原文</button>}
    <button type="submit" form={form} className="lv-btn is-primary"
      disabled={busy || !draft.name.trim() || JSON.stringify(draft)===JSON.stringify(original.values)}>{busy?'保存中…':'保存修改'}</button></>}>
    <form className="lv-form" id={form} onSubmit={event=>{event.preventDefault(); void save(draft);}}>
      <div className="lv-grid2">
        <label className="lv-field">{nameLabel}<input className="lv-input" value={draft.name} required maxLength={100} disabled={busy}
          onChange={event=>update('name',event.target.value)} /></label>
        <label className="lv-field">负责人<input className="lv-input" value={draft.responsible} maxLength={80} disabled={busy}
          onChange={event=>update('responsible',event.target.value)} /></label>
      </div>
      {eligibleParents.length>0 && <label className="lv-field">项目归属
        <select className="lv-input" value={draft.parentProjectId ?? ''} disabled={busy}
          onChange={event=>setDraft(previous=>({...previous,parentProjectId:event.target.value || undefined}))}>
          <option value="">作为一级项目</option>
          {eligibleParents.map(project=><option key={project.id} value={project.id}>
            {report.progressEdits?.find(edit=>edit.projectId===project.id && !edit.subproject)?.fields?.name ?? project.name}</option>)}
        </select>
        {report.groups.length===0 && report.sources[0]?.url && <small>下次导入同一飞书入口时，拾序会沿用这里的归属。</small>}
      </label>}
      {([['progress','本期进展',250],['blocker','当前卡点',250],['next','下一步',200]] as const).map(([key,label,max])=>
        <label className="lv-field" key={key}>{label}<textarea className="lv-input" rows={2} maxLength={max} value={draft[key]} disabled={busy}
          onChange={event=>update(key,event.target.value)} /></label>)}
      {sources.length>0 && <details className="lv-details"><summary>显示的原始依据（{draft.evidence.length}/{sources.length}）</summary>
        <div className="lv-summary-proof-options">{sources.map(source=><label className="lv-check" key={source.id}>
          <input type="checkbox" checked={draft.evidence.includes(source.id)} disabled={busy} onChange={event=>{
            const checked = event.target.checked;
            setDraft(previous=>({...previous,evidence:checked ? [...previous.evidence,source.id] : previous.evidence.filter(id=>id!==source.id)}));
          }} />
          <span><strong>{source.label ?? source.group}</strong><small>{excerpts.find(quote=>quote.id===source.id)?.text}</small></span>
        </label>)}</div>
      </details>}
      <label className="lv-field">补充依据（选填）<textarea className="lv-input" rows={2} maxLength={500} value={draft.evidenceNote}
        disabled={busy} onChange={event=>update('evidenceNote',event.target.value)} /></label>
      {error && <Alert tone="error">{error}</Alert>}
    </form>
  </Sheet>;
}

function SourceLine({ source, excerpt }: { source: LoomSummarySource; excerpt?: string }) {
  return <div className="lv-summary-source"><strong>{source.label ?? '群消息'}</strong><span>{source.group} · {when(source.at)}</span>
    <p>{excerpt ?? source.text}</p>
    {source.url && /^https:\/\//i.test(source.url) && <a href={source.url} target="_blank" rel="noreferrer" className="lv-link">打开飞书来源</a>}</div>;
}
export function SummarySources({ report, entry, subproject, close }: { report:LoomSummary; entry:LoomSummaryProject; subproject?:string; close():void }) {
  const edit = report.progressEdits?.find(item=>item.projectId===entry.id && item.subproject===subproject);
  const { values,items,proof } = reportRow(entry,subproject,edit);
  const selected = new Set(values.evidence);
  const sources = new Map(report.sources.map(source=>[source.id,source]));
  const responsibleSource = proof && selected.has(proof.id) ? sources.get(proof.id) : undefined;
  return <Sheet title={values.name} eyebrow={report.label} onClose={close}>
    <div className="lv-stack">
      {values.evidenceNote && <article className="lv-board-claim"><strong>手动补充的依据</strong><p className="lv-summary-progress">{values.evidenceNote}</p></article>}
      {responsibleSource && <SourceLine source={responsibleSource} excerpt={proof!.text} />}
      {items.map((item,i)=>{
        const evidence=item.evidence.filter(proof=>selected.has(proof.id));
        return evidence.length>0 && <article className="lv-board-claim" key={i}>
          <strong>{item.title}</strong><p>{item.text}</p>{item.next && <p className="lv-fine">下一步 · {item.next}</p>}
          {evidence.map((proof,n)=>{const source=sources.get(proof.id); return source && <SourceLine source={source} excerpt={proof.text} key={n} />;})}
        </article>;
      })}
    </div>
  </Sheet>;
}

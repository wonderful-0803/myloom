import React, { useEffect, useState } from 'react';
import { weeklyWorkStatuses, type WeeklyProject, type WeeklyProjectBoard, type WeeklyProjectFields, type WeeklyProjectHistoryPage,
  type WeeklyProjectPending, type WeeklyProjectSource, type WeeklyWork, type WeeklyWorkStatus } from '../../../../src/app/weekly-project-types';
import { enc, message, when } from './api';
import { summaryApi, summaryPath } from './SummaryRuns';
import { Alert, Pill, Sheet } from './ui';
import './weekly-projects.css';

const labels = { progress: '最新进展', blocker: '风险与卡点', next: '下一步', owner: '负责人', participants: '参与人员', target: '目标完成时间' } as const;
const fieldNames = Object.keys(labels) as (keyof WeeklyProjectFields)[];
const statuses: Record<WeeklyWorkStatus, string> = {
  planned: '待开始', ready: '待推进', in_progress: '进行中', ongoing: '持续进行', blocked: '有卡点', completed: '已完成',
};
const reasons: Record<WeeklyProjectPending['reason'], string> = {
  discussion: '讨论中', unassigned: '归属不明', unverified: '需要核对', undated: '周期未明确',
};
const actions = { updated: '周报更新', historical: '历史补录', pending: '待确认', confirmed: '人工确认', dismissed: '已忽略', edited: '人工修改' };
type Selection = { project: WeeklyProject; item?: WeeklyWork } | { pending: WeeklyProjectPending };

function Fields({ fields }: { fields: WeeklyProjectFields }) {
  const entries = fieldNames.flatMap(key => {
    const value = fields[key];
    const text = Array.isArray(value) ? value.join('、') : value;
    return text ? [[key, text] as const] : [];
  });
  return entries.length ? <dl className="lv-weekly-fields">{entries.map(([key, text]) =>
    <React.Fragment key={key}><dt>{labels[key]}</dt><dd>{text}</dd></React.Fragment>)}</dl> : null;
}

function Source({ source, board }: { source: WeeklyProjectSource; board: string }) {
  const query = new URLSearchParams(location.search);
  for (const key of ['baseEvidence', 'baseChild', 'baseAction', 'reportImport']) query.delete(key);
  query.set('baseBoard', board);
  query.set('baseReport', source.reportId);
  return <div className="lv-weekly-source">
    <p><a href={'?' + query.toString() + '#board'}>{source.label}</a>
      {' · '}{source.period ? `${source.period.start} 至 ${source.period.end}` : '周期未明确'}
      {source.url && <> · <a href={source.url} target="_blank" rel="noreferrer">飞书原文</a></>}</p>
    {source.quotes.map(quote => <blockquote key={quote}>{quote}</blockquote>)}
  </div>;
}

export function WeeklyProjects({ board, latest, checkedAt, reload, close }: {
  board: string; latest?: string; checkedAt?: string; reload: number; close(): void;
}) {
  const path = summaryPath + '/' + enc(board) + '/weekly-projects';
  const [value, setValue] = useState<WeeklyProjectBoard>();
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<Selection>();
  const [history, setHistory] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void summaryApi<WeeklyProjectBoard>(path, 'GET', undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) {
        setValue(current => current && current.revision > result.revision ? current : result);
        setError('');
      }
    }, failure => {
      if (!controller.signal.aborted) { setValue(undefined); setError(message(failure)); }
    });
    return () => controller.abort();
  }, [path, latest, checkedAt, reload, retry]);
  return <Sheet title="项目与任务" onClose={close}>
    {error ? <Alert tone="error">{error} <button type="button" className="lv-link" onClick={() => setRetry(value => value + 1)}>重试</button></Alert>
      : !value ? <p role="status" className="lv-loading">正在读取项目与任务…</p>
      : <div className="lv-weekly-projects">
      <div className="lv-actions"><button type="button" className="lv-btn" onClick={() => setHistory(true)}>项目历史</button></div>
      {!value.projects.length && <p>{value.pending.length ? '确认待处理事项后可在这里跟进项目。' : '等待周报提供可识别的项目信息。'}</p>}
      {value.projects.map(project => <article className="lv-weekly-project" key={project.id}>
        <div className="lv-weekly-heading"><h3>{project.name}</h3>
          <button type="button" className="lv-link" onClick={() => setEditing({ project })}>编辑或确认项目</button></div>
        <Fields fields={project.fields} />
        {project.items.length > 0 && <ul className="lv-weekly-work">{project.items.map(item => <li key={item.id}>
          <div className="lv-weekly-heading"><strong>{item.name}</strong>
            <Pill tone={item.status === 'completed' ? 'done' : item.status === 'blocked' ? 'attn' : 'wait'}>{statuses[item.status]}</Pill>
            <span className="lv-fine">{item.kind === 'milestone' ? '里程碑' : '任务'}</span>
            <button type="button" className="lv-link" onClick={() => setEditing({ project, item })}>编辑或确认</button>
          </div>
          {item.dependsOn.length > 0 && <p className="lv-fine">前置事项 · {item.dependsOn.map(id => project.items.find(item => item.id === id)?.name).filter(Boolean).join('、')}</p>}
          <Fields fields={item.fields} />
        </li>)}</ul>}
      </article>)}
      {value.pending.length > 0 && <details className="lv-weekly-pending">
        <summary>待确认 · {value.pending.length}</summary>
        <ul className="lv-weekly-work">{value.pending.map(pending => <li key={pending.id}>
          <div className="lv-weekly-heading"><strong>{pending.name}</strong>
            <Pill tone="wait">{reasons[pending.reason]}</Pill>
            <button type="button" className="lv-link" onClick={() => setEditing({ pending })}>核对</button>
          </div>
          <p className="lv-fine">{pending.project || '待选择项目'} · {pending.source.label}</p>
        </li>)}</ul>
      </details>}
      {editing && <Edit selection={editing} value={value} board={board} path={path} close={() => setEditing(undefined)}
        saved={next => { setValue(next); setEditing(undefined); }} refresh={() => setRetry(value => value + 1)} />}
      {history && <History board={board} path={path} projects={value.projects} close={() => setHistory(false)} />}
    </div>}
  </Sheet>;
}

function History({ board, path, projects, close }: { board: string; path: string; projects: WeeklyProject[]; close(): void }) {
  const [projectId, setProjectId] = useState('');
  return <Sheet title="项目历史" onClose={close}>
    <label className="lv-field">项目
      <select className="lv-input" value={projectId} onChange={event => setProjectId(event.target.value)}>
        <option value="">全部项目</option>
        {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select>
    </label>
    <HistoryEvents key={projectId} board={board} path={path} projectId={projectId} />
  </Sheet>;
}

function HistoryEvents({ board, path, projectId }: { board: string; path: string; projectId: string }) {
  const [page, setPage] = useState<WeeklyProjectHistoryPage>({ events: [] });
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [before, setBefore] = useState<string>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true); setError('');
    const query = new URLSearchParams();
    if (projectId) query.set('projectId', projectId);
    if (before) query.set('before', before);
    void summaryApi<WeeklyProjectHistoryPage>(path + '/history' + (query.size ? '?' + query : ''), 'GET', undefined, controller.signal).then(next => {
      if (controller.signal.aborted) return;
      setPage(page => ({ ...next, events: before ? [...page.events, ...next.events] : next.events }));
      setBusy(false);
    }, failure => {
      if (!controller.signal.aborted) { setBusy(false); setError(message(failure)); }
    });
    return () => controller.abort();
  }, [path, projectId, before, retry]);
  return <>
    <ul className="lv-weekly-work">{page.events.map(event => <li key={event.id}>
      <details>
        <summary>{event.project && event.project !== event.name ? event.project + ' · ' : ''}{event.name}
          {' · '}{actions[event.action]}{event.status && ' · ' + statuses[event.status]}</summary>
        <p className="lv-fine">{when(event.at)}
          {'certainty' in event && event.certainty !== 'confirmed' && ' · ' + (event.certainty === 'discussion' ? '讨论中' : '归属不明')}</p>
        <Fields fields={event.fields} />
        {!!event.dependencies?.length && <p>前置事项 · {event.dependencies.join('、')}</p>}
        {'source' in event && <Source source={event.source} board={board} />}
      </details>
    </li>)}</ul>
    {busy ? <p role="status">正在读取历史…</p> : error ? <Alert tone="error">{error}
      <button type="button" className="lv-link" onClick={() => setRetry(value => value + 1)}>重试</button></Alert>
      : page.before ? <button type="button" className="lv-btn" onClick={() => setBefore(page.before)}>更多历史</button>
        : !page.events.length && <p>{projectId ? '该项目暂无历史' : '暂无历史记录。'}</p>}
  </>;
}

function Edit({ selection, value, board, path, close, saved, refresh }: {
  selection: Selection; value: WeeklyProjectBoard; board: string; path: string; close(): void; saved(board: WeeklyProjectBoard): void; refresh(): void;
}) {
  const pending = 'pending' in selection ? selection.pending : undefined;
  const fixed = 'project' in selection ? selection : undefined;
  const [revision] = useState(value.revision);
  const [projectId, setProjectId] = useState(fixed?.project.id ?? value.projects.find(project => project.name === pending?.project)?.id ?? '');
  const [projectName, setProjectName] = useState(pending?.project ?? '');
  const [itemId, setItemId] = useState(fixed?.item?.id ?? '');
  const project = value.projects.find(project => project.id === projectId);
  const item = project?.items.find(item => item.id === itemId);
  const work = !!fixed?.item || !!pending && pending.kind !== 'project';
  const seed = pending ?? fixed?.item ?? fixed?.project;
  const [title, setTitle] = useState(seed?.name ?? '');
  const [fields, setFields] = useState(seed?.fields ?? {});
  const [status, setStatus] = useState<WeeklyWorkStatus | ''>(pending?.status ?? fixed?.item?.status ?? '');
  const [dependencies, setDependencies] = useState<string[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const selected = dependencies ?? (pending ? project?.items.filter(item => pending.dependencies?.includes(item.name)).map(item => item.id) : fixed?.item?.dependsOn) ?? [];
  const unresolved = pending && dependencies === undefined ? pending.dependencies?.filter(name => !project?.items.some(item => item.name === name)) ?? [] : [];
  const choices = project?.items.filter(item => item.id !== itemId) ?? [];
  async function save(dismiss = false, confirmAll = false) {
    setBusy(true); setError('');
    const editedFields = { ...fields, ...(fields.participants && { participants: fields.participants.map(name => name.trim()).filter(Boolean) }) };
    const edited = { ...editedFields, ...(title.trim() && (!pending || work && !itemId || title !== pending.name) && { name: title.trim() }),
      ...(status && { status }), ...(work && !unresolved.length && (selected.length > 0 || dependencies !== undefined) && { dependsOn: selected }) };
    const original = { ...seed?.fields, name: seed?.name, status: fixed?.item?.status, dependsOn: fixed?.item?.dependsOn };
    const changes = Object.fromEntries(Object.entries(edited).filter(([key, value]) =>
      JSON.stringify(value) !== JSON.stringify(original[key as keyof typeof original])));
    if (!pending && !confirmAll && !Object.keys(changes).length) { close(); return; }
    const input = pending ? dismiss ? { action: 'dismiss', revision, candidate: pending.id }
      : { action: 'confirm', revision, candidate: pending.id, fields: edited,
        ...(projectId ? { projectId } : { newProject: projectName.trim() }), ...(itemId && { itemId }) }
      : { action: 'edit', revision, projectId, ...(itemId && { itemId }), fields: confirmAll ? edited : changes };
    try {
      saved(await summaryApi<WeeklyProjectBoard>(path, 'PUT', input));
    } catch (error) { setError(message(error)); setBusy(false); }
  }
  const stale = revision !== value.revision;
  return <Sheet title={pending ? '核对周报事项' : '编辑或确认'} onClose={() => { if (!busy) close(); }}>
    {pending && <Source source={pending.source} board={board} />}
    <form className="lv-weekly-edit" onSubmit={event => { event.preventDefault(); void save(); }}>
      {pending && <>
        <label>归属项目<select className="lv-input" value={projectId} onChange={event => {
          setProjectId(event.target.value); setItemId(''); setDependencies(undefined);
        }}>
          <option value="">新建项目</option>{value.projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></label>
        {!projectId && <label>新项目名称<input className="lv-input" value={projectName} required maxLength={100} onChange={event => setProjectName(event.target.value)} /></label>}
        {work && project && <label>对应事项<select className="lv-input" value={itemId} onChange={event => setItemId(event.target.value)}>
          <option value="">新建事项</option>
          {project.items.filter(item => item.kind === pending.kind).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>}
      </>}
      {(!pending || work && !itemId) && <label>名称<input className="lv-input" value={title} required maxLength={100}
        onChange={event => setTitle(event.target.value)} /></label>}
      {work && <label>状态<select className="lv-input" value={status} onChange={event => setStatus(event.target.value as WeeklyWorkStatus | '')}>
        {pending && <option value="">沿用当前状态</option>}
        {weeklyWorkStatuses.map(status => <option value={status} key={status}>{statuses[status]}</option>)}
      </select></label>}
      {fieldNames.map(key => <label key={key}>{labels[key]}
        <input className="lv-input" maxLength={key === 'participants' ? 2019 : key === 'owner' || key === 'target' ? 100 : 350}
          value={key === 'participants' ? fields.participants?.join('、') ?? '' : fields[key] ?? ''}
          onChange={event => {
            const text = event.target.value;
            setFields(fields => ({ ...fields, [key]: key === 'participants' ? text.split('、') : text }));
          }} />
      </label>)}
      {work && (choices.length > 0 || unresolved.length > 0) && <fieldset>
        <legend>前置事项</legend>
        {choices.map(item => <label key={item.id}><input type="checkbox" checked={selected.includes(item.id)}
          onChange={event => setDependencies(event.target.checked ? [...selected, item.id] : selected.filter(id => id !== item.id))} /> {item.name}</label>)}
        {unresolved.length > 0 && <p>待核对 · {unresolved.join('、')} <button type="button" className="lv-link" onClick={() => setDependencies(selected)}>采用所选前置事项</button></p>}
      </fieldset>}
      <p className="lv-fine">保存的字段会标记为人工确认。后续周报更新会保留这些字段。</p>
      {error && <Alert tone="error">{error} <button type="button" className="lv-link" onClick={refresh}>刷新项目</button></Alert>}
      {stale && <Alert tone="error">项目有新版本，请关闭后重新打开修改。</Alert>}
      <div className="lv-actions">
        {pending && <button type="button" className="lv-btn" disabled={busy || stale} onClick={() => void save(true)}>忽略</button>}
        {!pending && <button type="button" className="lv-btn" disabled={busy || stale} onClick={() => void save(false, true)}>确认全部当前字段</button>}
        <button type="submit" className="lv-btn is-primary" disabled={busy || stale || unresolved.length > 0}>{pending ? '确认归属' : '保存修改'}</button>
      </div>
    </form>
  </Sheet>;
}

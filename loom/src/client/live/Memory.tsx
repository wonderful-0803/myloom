import React, { useEffect, useId, useRef, useState } from 'react';
import { message, scopedApi, taskState, when } from './api';
import { Alert, Empty, Facts, Pill, Sheet } from './ui';
import type { LoomArtifact, LoomTask } from '../../../../src/app/loom-types';
import { startLiveSync } from '../live-sync';
import './memory.css';

const base = '/workbench/memory';
const directTasks = base + '/direct-tasks';
const request = scopedApi({ installation: 'shared' });
const roles = { writing: '文案写作', meeting: '纪要整理', research: '资料整理', data: '数据整理', general: '通用' };
type Role = keyof typeof roles;
const scopes = { all: '所有任务类型', ...roles };
type Habit = { title: string; guidance: string; scope: keyof typeof scopes; match: string };
type Memory = Habit & { id: string; revision: number; state: 'active' | 'disabled'; room?: string;
  evidence: { quote: string; at: string; source?: string; title?: string; version?: string }[];
  uses?: { taskId: string; label: string; title?: string; at: string; spaceId?: string }[]; lastUsedAt?: string };
type Task = { id: string; request: string; role: Role; status: 'queued' | 'ready' | 'failed'; at: string };
type TaskDetail = Task & { result?: string; memories: { id: string; revision: number; title?: string }[] };
type Snapshot = { memories: Memory[]; tasks: Task[]; direct?: boolean };
type View = { kind: 'clue'; text: string } | { kind: 'entry'; id: string } | { kind: 'tasks'; id?: string } | { kind: 'direct' };
const taskStatus = { ready: '已完成', queued: '处理中', failed: '处理失败' };
const examples = [
  ['工作总结', '以后写工作总结时，按已完成、阻碍、下一步三部分整理。'],
  ['会议纪要', '以后整理会议纪要时，先写决策，再列负责人和截止时间。'],
  ['方案比较', '以后比较方案时，把优缺点放在一张表里。'],
] as const;
export const memoryEnabled = () => !!document.querySelector('meta[name="loom-personal-memory"]');

const iconPaths = {
  memory: 'M7 3.5h10a2 2 0 0 1 2 2v15l-7-4-7 4v-15a2 2 0 0 1 2-2Z M9 8h6m-6 4h4',
  lock: 'M7 11V8a5 5 0 0 1 10 0v3 M5 11h14v10H5z M12 15v2',
  search: 'M20 20l-4-4 M17.5 11a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0Z',
  plus: 'M12 5v14M5 12h14',
  next: 'm9 6 6 6-6 6',
  back: 'm14 6-6 6 6 6',
  task: 'M7 5H5v15h14V5h-2M9 3h6v4H9z M9 13l2 2 4-4',
  chat: 'M20 11a8 8 0 0 1-8 8H4l1.7-4A8 8 0 1 1 20 11Z M8.5 11h7',
};

function Icon({ name, size = 18 }: { name: keyof typeof iconPaths; size?: number }) {
  return <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true"><path d={iconPaths[name]} /></svg>;
}

function roomName(entry: Memory) {
  return entry.room ? entry.evidence[0]?.source?.split(' · ')[0] || '本群' : '个人空间与私聊';
}

function useAction() {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  async function run(work: () => Promise<void>) {
    setBusy(true); setError('');
    try { await work(); } catch (cause) { setError(message(cause)); } finally { setBusy(false); }
  }
  return { busy, error, run, setError };
}

async function observe(text: string, taskId?: string) {
  const { recorded } = await request<{ recorded: boolean }>(base + '/observations', 'POST', { text, ...(taskId ? { taskId } : {}) });
  return recorded ? '线索已登记，Loom 会在空闲时整理。' : '没有新增可用线索。';
}

export function PersonalMemoryPanel() {
  const [data, setData] = useState<Snapshot>();
  const [loadError, setLoadError] = useState(''), [notice, setNotice] = useState('');
  const [view, setView] = useState<View>();
  const [query, setQuery] = useState(''), [filter, setFilter] = useState<'all' | Memory['state']>('all');
  const sync = useRef<ReturnType<typeof startLiveSync> | null>(null);
  const titleId = useId(), recordsId = useId();
  const close = () => setView(undefined);
  const refresh = () => sync.current?.refresh() ?? Promise.resolve();

  useEffect(() => {
    const live = startLiveSync({
      interval: 3500,
      load: signal => request<Snapshot>(base, 'GET', undefined, signal),
      value: next => { setData(next); setLoadError(''); },
      error: cause => setLoadError(message(cause)),
    });
    sync.current = live;
    return () => { sync.current = null; live.stop(); };
  }, []);

  function addClue(text = '') { setNotice(''); setView({ kind: 'clue', text }); }
  function saved(text: string) { setNotice(text); close(); void refresh(); }
  const memories = data?.memories ?? [];
  const search = query.trim().toLowerCase();
  const results = memories.filter(entry => (filter === 'all' || entry.state === filter)
    && (!search || [entry.title, entry.guidance, roomName(entry), scopes[entry.scope], entry.match].join(' ').toLowerCase().includes(search)));
  const selected = view?.kind === 'entry' ? memories.find(entry => entry.id === view.id) : undefined;

  return <section className="lv-memory" aria-labelledby={titleId}>
    <header className="lv-memory-head">
      <div className="lv-memory-intro">
        <div className="lv-memory-emblem"><Icon name="memory" size={25} /></div>
        <div>
          <div className="lv-memory-title"><h2 id={titleId}>个人记忆</h2><span className="lv-memory-private"><Icon name="lock" size={14} />仅本人可见</span></div>
          <p>Loom 在空闲时从你的任务和改稿中整理偏好，并在以后的相关任务中沿用。</p>
        </div>
      </div>
      <button type="button" className="lv-btn is-primary lv-memory-cta" onClick={() => addClue()}><Icon name="plus" size={17} />添加线索</button>
    </header>

    {loadError && <Alert tone="error">{loadError} <button type="button" className="lv-link" onClick={() => void refresh()}>重试</button></Alert>}
    {notice && <Alert onClose={() => setNotice('')}>{notice}</Alert>}

    <div className="lv-memory-layout">
      <section className="lv-memory-records" aria-labelledby={recordsId}>
        <header className="lv-memory-records-head">
          <h3 id={recordsId}>已保存的记忆 {data && <span>{memories.length}</span>}</h3>
          {memories.length > 0 && <div className="lv-memory-filters">
            <label className="lv-memory-search"><Icon name="search" size={16} />
              <input type="search" className="lv-input" aria-label="搜索个人记忆" placeholder="搜索偏好或场景" value={query} onChange={event => setQuery(event.target.value)} />
            </label>
            <select className="lv-input" aria-label="按记忆状态筛选" value={filter} onChange={event => setFilter(event.target.value as typeof filter)}>
              <option value="all">全部状态</option><option value="active">使用中</option><option value="disabled">已停用</option>
            </select>
          </div>}
        </header>
        {!data ? <div className="lv-memory-empty" role="status"><strong>{loadError ? '暂时无法读取记忆' : '正在读取记忆…'}</strong></div>
          : !memories.length ? <div className="lv-memory-empty">
            <div className="lv-memory-empty-mark"><Icon name="memory" size={24} /></div>
            <strong>还没有形成记忆</strong>
            <p>可以先告诉 Loom 一个你希望以后沿用的做法。</p>
            <div className="lv-memory-examples" aria-label="线索示例">
              {examples.map(([label, example]) => <button key={label} type="button" className="lv-btn" aria-label={'使用示例：' + label} onClick={() => addClue(example)}>
                {label}<Icon name="next" size={14} />
              </button>)}
            </div>
          </div>
          : results.length ? <ul className="lv-memory-list">
            {results.map(entry => <li key={entry.id}>
              <button type="button" className="lv-memory-item" onClick={() => setView({ kind: 'entry', id: entry.id })}>
                <span className="lv-memory-item-main">
                  <strong>{entry.title}</strong><span className="lv-memory-guidance">{entry.guidance}</span>
                  <span className="lv-memory-meta"><span>{roomName(entry)}</span><span>{scopes[entry.scope]}</span>
                    {entry.lastUsedAt && <span>最近引用 {when(entry.lastUsedAt)}</span>}</span>
                </span>
                <span className="lv-memory-item-end"><MemoryStatus state={entry.state} /><Icon name="next" size={16} /></span>
              </button>
            </li>)}
          </ul> : <Empty title="没有符合条件的记忆" action={<button type="button" className="lv-btn" onClick={() => { setQuery(''); setFilter('all'); }}>清除筛选</button>} />}
      </section>

      <aside className="lv-memory-tools" aria-label="个人工作入口">
        <button type="button" className="lv-memory-tool" onClick={() => setView({ kind: 'tasks' })}>
          <span className="lv-memory-tool-mark"><Icon name="task" size={20} /></span>
          <span className="lv-memory-tool-copy"><strong>个人任务</strong><span>{data?.tasks.length ? `${data.tasks.length} 项最近任务` : '发起任务、查看结果'}</span></span><Icon name="next" size={16} />
        </button>
        {typeof data?.direct === 'boolean' && <button type="button" className="lv-memory-tool" onClick={() => setView({ kind: 'direct' })}>
          <span className="lv-memory-tool-mark"><Icon name="chat" size={20} /></span>
          <span className="lv-memory-tool-copy"><strong>飞书私聊</strong><span className={data.direct ? 'is-connected' : undefined}>{data.direct ? '已开启' : '未开启'}</span></span><Icon name="next" size={16} />
        </button>}
      </aside>
    </div>

    {view?.kind === 'clue' && <ClueDialog initial={view.text} onClose={close} onSave={saved} />}
    {view?.kind === 'entry' && (selected ? <MemoryDrawer key={selected.id} memory={selected} onClose={close} onSave={saved}
      onTask={id => setView({ kind: 'tasks', id })} />
      : <Sheet className="lv-memory-sheet" title="记忆已不可用" onClose={close}><Empty title="这条记忆已失效或被移除" /></Sheet>)}
    {view?.kind === 'tasks' && <PersonalTasks tasks={data?.tasks ?? []} initialId={view.id} onClose={close} refresh={refresh} />}
    {view?.kind === 'direct' && <FeishuPersonalTasks enabled={data?.direct === true} onClose={close} refresh={refresh} />}
  </section>;
}

function MemoryStatus({ state }: { state: Memory['state'] }) {
  return <Pill tone={state === 'active' ? 'done' : 'off'}>{state === 'active' ? '使用中' : '已停用'}</Pill>;
}

function ClueDialog({ initial, onClose, onSave }: { initial: string; onClose(): void; onSave(text: string): void }) {
  const [text, setText] = useState(initial), formId = useId();
  const { busy, error, run } = useAction();
  return <Sheet className="lv-memory-sheet" kind="dialog" title="添加线索" onClose={busy ? () => {} : onClose}
    actions={<><button type="button" className="lv-btn" onClick={onClose} disabled={busy}>取消</button>
      <button type="submit" className="lv-btn is-primary" form={formId} disabled={busy || !text.trim()}>{busy ? '正在登记…' : '登记线索'}</button></>}>
    {error && <Alert tone="error">{error}</Alert>}
    <form id={formId} className="lv-form lv-memory-form" onSubmit={event => {
      event.preventDefault();
      if (text.trim()) void run(async () => onSave(await observe(text)));
    }}>
      <label className="lv-field">你希望 Loom 以后怎么做
        <textarea className="lv-input" required rows={4} maxLength={2000} value={text} onChange={event => setText(event.target.value)}
          placeholder="例如，以后比较方案时，把优缺点放在一张表里。" />
      </label>
      <p className="lv-memory-help">线索会在 Loom 空闲时整理成可复用的记忆。</p>
    </form>
  </Sheet>;
}

function MemoryDrawer({ memory, onClose, onSave, onTask }: { memory: Memory; onClose(): void; onSave(text: string): void; onTask(id: string): void }) {
  const [edit, setEdit] = useState<{ habit: Habit; revision: number }>(), [forget, setForget] = useState(false);
  const { busy, error, run, setError } = useAction();
  const formId = useId();
  function change(action: 'enable' | 'disable' | 'forget' | 'edit') {
    const revision = action === 'edit' ? edit?.revision : memory.revision;
    void run(async () => {
      await request(base + '/entries/' + memory.id, 'POST', { action, revision, ...(action === 'edit' ? { habit: edit?.habit } : {}) });
      onSave({ enable: '记忆已启用。', disable: '记忆已停用。', forget: '已忘记这条记忆。', edit: '修改已保存。' }[action]);
    });
  }
  const reset = () => { setEdit(undefined); setForget(false); setError(''); };
  const startEdit = () => {
    const { title, guidance, scope, match, revision } = memory;
    setError(''); setEdit({ revision, habit: { title, guidance, scope, match } });
  };
  const update = (habit: Partial<Habit>) => setEdit(current => current && ({ ...current, habit: { ...current.habit, ...habit } }));

  return <Sheet className="lv-memory-sheet" title={forget ? '忘记这条记忆？' : edit ? '编辑记忆' : memory.title} onClose={busy ? () => {} : onClose}
    actions={forget ? <><button type="button" className="lv-btn" onClick={reset} disabled={busy}>返回</button>
      <button type="button" className="lv-btn is-danger" disabled={busy} onClick={() => change('forget')}>确认忘记</button></>
      : edit ? <><button type="button" className="lv-btn" onClick={reset} disabled={busy}>取消编辑</button>
        <button type="submit" className="lv-btn is-primary" form={formId} disabled={busy || !edit.habit.title.trim() || !edit.habit.guidance.trim()}>保存修改</button></>
      : <><button type="button" className="lv-btn is-primary" onClick={startEdit}>编辑</button>
        <button type="button" className="lv-btn" disabled={busy} onClick={() => change(memory.state === 'active' ? 'disable' : 'enable')}>
          {memory.state === 'active' ? '停用' : '启用'}
        </button>
        <button type="button" className="lv-link lv-memory-forget" disabled={busy} onClick={() => { setError(''); setForget(true); }}>忘记</button></>}>
    {error && <Alert tone="error">{error}</Alert>}
    {forget ? <p className="lv-memory-help">这条偏好和它的形成依据将从个人记忆中移除，今后的任务将停止使用它。</p>
      : edit ? <form id={formId} className="lv-form lv-memory-form" onSubmit={event => { event.preventDefault(); change('edit'); }}>
        <label className="lv-field">名称<input className="lv-input" required value={edit.habit.title} maxLength={80} onChange={event => update({ title: event.target.value })} /></label>
        <label className="lv-field">偏好<textarea className="lv-input" required value={edit.habit.guidance} maxLength={280} onChange={event => update({ guidance: event.target.value })} /></label>
        <label className="lv-field">任务类型<select className="lv-input" value={edit.habit.scope} onChange={event => update({ scope: event.target.value as Habit['scope'] })}>
          {Object.entries(scopes).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></label>
        <label className="lv-field">主题词（选填）<input className="lv-input" value={edit.habit.match} maxLength={60} onChange={event => update({ match: event.target.value })} /></label>
      </form> : <>
        <div className="lv-memory-preference"><MemoryStatus state={memory.state} /><p>{memory.guidance}</p></div>
        <Facts items={[[ '使用场景', roomName(memory) ], [ '任务类型', scopes[memory.scope] ], [ '主题', memory.match || '所有主题' ]]} />
        <section className="lv-memory-detail-block"><h3>形成依据</h3>
          {memory.evidence.length ? <ul className="lv-memory-timeline">{memory.evidence.map((item, index) => <li key={index}>
            <blockquote>{item.quote}</blockquote><small>{[item.source, item.title, item.version && `版本 ${item.version}`, when(item.at)].filter(Boolean).join(' · ')}</small>
          </li>)}</ul> : <p>暂无依据记录</p>}
        </section>
        <section className="lv-memory-detail-block"><h3>引用记录</h3>{memory.uses?.length ? <ul className="lv-memory-timeline">
          {memory.uses.map((item, index) => <li key={item.taskId + '/' + index}>
            {item.spaceId ? <strong>{item.title ?? item.label}</strong> : <button type="button" className="lv-link" onClick={() => onTask(item.taskId)}>{item.label}</button>}
            <small>{when(item.at)}</small>
          </li>)}
        </ul> : <p>尚未用于任务</p>}</section>
      </>}
  </Sheet>;
}

function PersonalTasks({ tasks, initialId, onClose, refresh }: { tasks: Task[]; initialId?: string; onClose(): void; refresh(): Promise<void> }) {
  const [page, setPage] = useState<'list' | 'new' | 'detail'>(initialId ? 'detail' : 'list'), [id, setId] = useState(initialId);
  const [task, setTask] = useState<TaskDetail>(), [taskError, setTaskError] = useState('');
  const [instruction, setInstruction] = useState(''), [material, setMaterial] = useState(''), [role, setRole] = useState<Role>('writing');
  const [feedback, setFeedback] = useState(''), [notice, setNotice] = useState('');
  const { busy, error, run, setError } = useAction();
  const formId = useId();

  useEffect(() => {
    if (!id || page !== 'detail') return;
    return startLiveSync({
      interval: 2500,
      load: signal => request<TaskDetail>(base + '/tasks/' + id, 'GET', undefined, signal),
      value: task => { setTask(task); setTaskError(''); },
      error: cause => setTaskError(message(cause)),
    }).stop;
  }, [id, page]);

  const select = (id: string) => { setTask(undefined); setTaskError(''); setFeedback(''); setNotice(''); setError(''); setId(id); setPage('detail'); };
  const goBack = () => { setError(''); setPage('list'); };
  const back = <button type="button" className="lv-btn lv-memory-back" disabled={busy} onClick={goBack}><Icon name="back" size={15} />返回任务</button>;
  return <Sheet className="lv-memory-sheet" title={page === 'list' ? '个人任务' : page === 'new' ? '新建个人任务' : '任务详情'} onClose={busy ? () => {} : onClose}
    actions={page === 'list' ? <button type="button" className="lv-btn is-primary" onClick={() => setPage('new')}>新建任务</button>
      : page === 'new' ? <>{back}<button type="submit" className="lv-btn is-primary" form={formId} disabled={busy || !instruction.trim()}>开始个人任务</button></>
        : <>{back}{task?.status === 'ready' && <a className="lv-btn" href={'/orchestrator/api/loom' + base + '/tasks/' + task.id + '/download'}>下载 Word</a>}</>}>
    {(error || taskError && page === 'detail') && <Alert tone="error">{error || taskError}</Alert>}
    {page === 'list' && (tasks.length ? <div className="lv-list">
      {tasks.map(item => <button type="button" key={item.id} className="lv-row" onClick={() => select(item.id)}>
        <span className="lv-row-main"><strong>{item.request}</strong><span>{roles[item.role]}</span></span>
        <Pill tone={item.status === 'ready' ? 'done' : 'off'}>{taskStatus[item.status]}</Pill><time>{when(item.at)}</time>
      </button>)}
    </div> : <Empty title="暂无个人任务">发起一项任务，在结果里查看它参考了哪些记忆。</Empty>)}
    {page === 'new' && <form id={formId} className="lv-form lv-memory-form" onSubmit={event => {
      event.preventDefault();
      if (!instruction.trim()) return;
      void run(async () => {
        const next = await request<{ id: string }>(base + '/tasks', 'POST', { role, request: instruction, material });
        select(next.id); setInstruction(''); setMaterial(''); void refresh();
      });
    }}>
      <label className="lv-field">任务类型<select className="lv-input" value={role} onChange={event => setRole(event.target.value as Role)}>
        {Object.entries(roles).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      <label className="lv-field">任务要求<textarea className="lv-input" required rows={3} maxLength={2000} value={instruction} onChange={event => setInstruction(event.target.value)} /></label>
      <label className="lv-field">材料（选填）<textarea className="lv-input" rows={4} maxLength={12000} value={material} onChange={event => setMaterial(event.target.value)} /></label>
    </form>}
    {page === 'detail' && <>
      {task && <div className="lv-memory-task-request"><Pill tone={task.status === 'ready' ? 'done' : 'off'}>{taskStatus[task.status]}</Pill><p>{task.request}</p></div>}
      {task?.status === 'ready' ? <>
        <section className="lv-memory-detail-block"><h3>结果</h3><p className="lv-memory-result">{task.result}</p></section>
        <section className="lv-memory-detail-block"><h3>本次参考的记忆</h3><p>{task.memories.map(item => item.title ?? '已忘记的记忆').join('、') || '无'}</p></section>
        <details className="lv-memory-feedback"><summary>告诉 Loom 以后怎么做</summary>
          <form className="lv-form lv-memory-form" onSubmit={event => {
            event.preventDefault();
            if (feedback.trim()) void run(async () => { setNotice(await observe(feedback, task.id)); setFeedback(''); });
          }}>
            <label className="lv-field">反馈<textarea className="lv-input" rows={3} value={feedback} maxLength={2000} onChange={event => setFeedback(event.target.value)} /></label>
            <button className="lv-btn" disabled={busy || !feedback.trim()}>登记反馈</button>
            {notice && <p role="status">{notice}</p>}
          </form>
        </details>
      </> : !taskError && <p role="status" className="lv-memory-help">{task ? taskStatus[task.status] : '正在读取任务…'}</p>}
    </>}
  </Sheet>;
}

function FeishuPersonalTasks({ enabled, onClose, refresh }: { enabled: boolean; onClose(): void; refresh(): Promise<void> }) {
  const [tasks, setTasks] = useState<LoomTask[]>([]), [selected, setSelected] = useState<string>();
  const [artifact, setArtifact] = useState<LoomArtifact>(), [draft, setDraft] = useState<string>(), [loaded, setLoaded] = useState(false);
  const { error, busy, run, setError } = useAction();
  const task = tasks.find(item => item.id === selected);
  useEffect(() => {
    if (!enabled) return;
    return startLiveSync({
      interval: 3500,
      load: signal => request<{ tasks: LoomTask[] }>(directTasks, 'GET', undefined, signal),
      value: value => { setTasks(value.tasks); setLoaded(true); },
      error: cause => setError(message(cause)),
    }).stop;
  }, [enabled, setError]);

  useEffect(() => {
    if (!selected || !enabled) return;
    const life = new AbortController();
    void request<{ artifact: LoomArtifact }>(directTasks + '/' + selected + '/artifact', 'GET', undefined, life.signal)
      .then(value => { if (!life.signal.aborted) setArtifact(value.artifact); }, cause => { if (!life.signal.aborted && task?.completed) setError(message(cause)); });
    return () => life.abort();
  }, [selected, enabled, task?.completed, setError]);

  function select(id?: string) { setSelected(id); setArtifact(undefined); setDraft(undefined); setError(''); }
  const toggle = () => void run(async () => {
    await request(base + '/direct', 'POST', { enabled: !enabled });
    if (enabled) { select(); setTasks([]); setLoaded(false); }
    await refresh();
  });

  return <Sheet className="lv-memory-sheet" title={task?.title ?? '飞书私聊'} onClose={busy ? () => {} : onClose}
    actions={task ? <><button type="button" className="lv-btn lv-memory-back" disabled={busy} onClick={() => select()}><Icon name="back" size={15} />返回私聊任务</button>
      {artifact && draft === undefined && <>
        <a className="lv-btn" href={'/orchestrator/api/loom' + directTasks + '/' + task.id + '/artifact-file'}>下载</a>
        {task.control.mode === 'human' ? <button type="button" className="lv-btn is-primary" onClick={() => setDraft(artifact.body)}>编辑报告</button>
          : <button type="button" className="lv-btn" disabled={busy || task.control.mode === 'taking_over'} onClick={() => void run(async () => {
            await request(directTasks + '/' + task.id + '/control', 'POST', { action: 'takeover', revision: task.control.revision });
          })}>{task.control.mode === 'taking_over' ? '正在接管…' : '接管后编辑'}</button>}
      </>}</> : <button type="button" className={'lv-btn' + (enabled ? '' : ' is-primary')} onClick={toggle} disabled={busy}>
        {enabled ? '关闭私聊接入' : '开启私聊接入'}
      </button>}>
    {error && <Alert tone="error" onClose={() => setError('')}>{error}</Alert>}
    {task ? (artifact ? draft === undefined ? <p className="lv-memory-result">{artifact.body}</p>
      : <form className="lv-form lv-memory-form" onSubmit={event => {
        event.preventDefault();
        if (!draft.trim()) return;
        void run(async () => {
          const updated = await request<LoomArtifact>(directTasks + '/' + task.id + '/artifact', 'PUT', { version: artifact.version, body: draft });
          setArtifact(updated); setDraft(undefined);
        });
      }}>
        <label className="lv-field">报告正文<textarea className="lv-input" value={draft} required rows={10} onChange={event => setDraft(event.target.value)} /></label>
        <div className="lv-actions"><button className="lv-btn is-primary" disabled={busy || !draft.trim()}>保存版本</button>
          <button type="button" className="lv-btn" disabled={busy} onClick={() => setDraft(undefined)}>取消</button></div>
      </form> : <p>{task.summary || '任务正在处理。'}</p>) : <>
      <div className="lv-memory-preference"><Pill tone={enabled ? 'done' : 'off'}>{enabled ? '已开启' : '未开启'}</Pill>
        <p>{enabled ? '在飞书私聊 Friday 提交任务，结果会回到那条私聊。' : '开启后，可以在飞书通过与 Friday 的私聊委托个人任务。'}</p>
      </div>
      {enabled && (tasks.length ? <div className="lv-list">{tasks.map(item => {
        const state = taskState(item, false);
        return <button key={item.id} className="lv-row" type="button" onClick={() => select(item.id)}>
          <span className="lv-row-main"><strong>{item.title}</strong></span><Pill tone={state.tone}>{state.label}</Pill>
        </button>;
      })}</div> : <Empty title={loaded ? '暂无私聊任务' : '正在读取私聊任务…'} />)}
    </>}
  </Sheet>;
}

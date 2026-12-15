import React, { useEffect, useId, useRef, useState } from 'react';
import { message, scopedApi, taskState, when } from './api';
import { Alert, Empty, Facts, Pill, Sheet } from './ui';
import { Icon } from '../components/Icon';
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
type MemoryAction = 'view' | 'edit' | 'forget';
type View = { kind: 'clue' } | { kind: 'entry'; id: string; action: MemoryAction } | { kind: 'tasks'; id?: string } | { kind: 'direct' };
const taskStatus = { ready: '已完成', queued: '处理中', failed: '处理失败' };
const examples = [
  ['工作总结', '以后写工作总结时，按已完成、阻碍、下一步三部分整理。'],
  ['会议纪要', '以后整理会议纪要时，先写决策，再列负责人和截止时间。'],
  ['方案比较', '以后比较方案时，把优缺点放在一张表里。'],
] as const;
export const memoryEnabled = () => !!document.querySelector('meta[name="loom-personal-memory"]');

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

export function MemoryListRow({ title, category, version, state, active, date, dateLabel, text, disabled, onOpen, onCorrect, onDelete }: {
  title: string; category: string; version: number; state?: string; active: boolean; date?: string; dateLabel?: string; text: string;
  disabled?: boolean; onOpen(): void; onCorrect?: () => void; onDelete?: () => void;
}) {
  return <li className="lv-memory-row">
    <div className="lv-memory-row-head">
      <div className="lv-memory-row-name">
        <button type="button" className="lv-memory-row-title" onClick={onOpen}>{title}</button>
        <Pill tone={active ? 'done' : 'off'}>{category}</Pill>
        <small className="lv-memory-version"><code>v{version}</code>{state && <> · {state}</>}</small>
      </div>
      <div className="lv-memory-row-actions">
        {date && <time dateTime={date}>{dateLabel}{when(date)}</time>}
        {onCorrect && <button type="button" aria-label={'纠正记忆：' + title} disabled={disabled} onClick={onCorrect}>纠正</button>}
        {onDelete && <button type="button" className="is-danger" aria-label={'删除记忆：' + title} disabled={disabled} onClick={onDelete}>删除</button>}
      </div>
    </div>
    <p className="lv-memory-quote">{text}</p>
  </li>;
}

export function PersonalMemoryPanel({ query }: { query?: string } = {}) {
  const [data, setData] = useState<Snapshot>();
  const [loadError, setLoadError] = useState(''), [notice, setNotice] = useState('');
  const [view, setView] = useState<View>();
  const [localQuery, setLocalQuery] = useState(''), [filter, setFilter] = useState<'all' | Memory['state']>('all');
  const sync = useRef<ReturnType<typeof startLiveSync> | null>(null);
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

  function addClue() { setNotice(''); setView({ kind: 'clue' }); }
  function saved(text: string) { setNotice(text); close(); void refresh(); }
  const memories = data?.memories ?? [];
  const search = (query ?? localQuery).trim().toLowerCase();
  const results = memories.filter(entry => (filter === 'all' || entry.state === filter)
    && (!search || [entry.title, entry.guidance, roomName(entry), scopes[entry.scope], entry.match, ...entry.evidence.map(item => item.quote)].join(' ').toLowerCase().includes(search)));
  const selected = view?.kind === 'entry' ? memories.find(entry => entry.id === view.id) : undefined;

  return <section className="lv-memory" aria-label="个人私有记忆">
    <div className="lv-memory-controls">
      <div className="lv-memory-tools">
        {query === undefined && <>
          <small>仅本人可见</small><input type="search" className="lv-input" aria-label="搜索个人记忆" placeholder="搜索记忆…" value={localQuery} onChange={event => setLocalQuery(event.target.value)} />
        </>}
        <button type="button" className="lv-btn" aria-haspopup="dialog" onClick={() => setView({ kind: 'tasks' })}>个人任务</button>
        {typeof data?.direct === 'boolean' && <button type="button" className="lv-btn" aria-haspopup="dialog" onClick={() => setView({ kind: 'direct' })}>
          飞书私聊<small>{data.direct ? '已开启' : '未开启'}</small>
        </button>}
      </div>
      <div className="lv-memory-tools">
        {memories.length > 0 && <select className="lv-input" aria-label="按记忆状态筛选" value={filter} onChange={event => setFilter(event.target.value as typeof filter)}>
          <option value="all">全部状态</option><option value="active">已生效</option><option value="disabled">已停用</option>
        </select>}
        <button type="button" className="lv-btn is-primary" aria-haspopup="dialog" onClick={addClue}><Icon name="plus" size={15} />添加线索</button>
      </div>
    </div>
    {loadError && <Alert tone="error">{loadError} <button type="button" className="lv-link" onClick={() => void refresh()}>重试</button></Alert>}
    {notice && <Alert onClose={() => setNotice('')}>{notice}</Alert>}
    <div className="lv-memory-surface">
      {!data ? <p className="lv-memory-loading" role="status">{loadError ? '暂时无法读取记忆' : '正在读取记忆…'}</p>
        : !memories.length ? <Empty title="还没有个人记忆">添加线索后，Loom 会在空闲时整理你的偏好。</Empty>
        : results.length ? <ul className="lv-memory-list">{results.map(entry => {
          const open = (action: MemoryAction) => setView({ kind: 'entry', id: entry.id, action });
          return <MemoryListRow key={entry.id} title={entry.title} category={scopes[entry.scope]} text={entry.guidance}
            version={entry.revision} active={entry.state === 'active'} state={entry.state === 'active' ? '已生效' : '已停用'}
            date={entry.lastUsedAt ?? entry.evidence[0]?.at} dateLabel={entry.lastUsedAt ? '最近引用 ' : undefined}
            onOpen={() => open('view')} onCorrect={() => open('edit')} onDelete={() => open('forget')} />;
        })}</ul> : <Empty title="没有符合条件的记忆" action={filter !== 'all'
          ? <button type="button" className="lv-btn" onClick={() => setFilter('all')}>清除状态筛选</button> : undefined} />}
    </div>
    {view?.kind === 'clue' && <ClueDialog onClose={close} onSave={saved} />}
    {view?.kind === 'entry' && (selected ? <MemoryDrawer key={selected.id} memory={selected} action={view.action} onClose={close} onSave={saved}
      onTask={id => setView({ kind: 'tasks', id })} />
      : <Sheet className="lv-memory-sheet" title="记忆已不可用" onClose={close}><Empty title="这条记忆已失效或被移除" /></Sheet>)}
    {view?.kind === 'tasks' && <PersonalTasks tasks={data?.tasks ?? []} initialId={view.id} onClose={close} refresh={refresh} />}
    {view?.kind === 'direct' && <FeishuPersonalTasks enabled={data?.direct === true} onClose={close} refresh={refresh} />}
  </section>;
}

function MemoryStatus({ state }: { state: Memory['state'] }) {
  return <Pill tone={state === 'active' ? 'done' : 'off'}>{state === 'active' ? '使用中' : '已停用'}</Pill>;
}

function ClueDialog({ onClose, onSave }: { onClose(): void; onSave(text: string): void }) {
  const [text, setText] = useState(''), formId = useId();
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
      <div className="lv-memory-tools" aria-label="线索示例">{examples.map(([label, example]) =>
        <button key={label} type="button" className="lv-btn" disabled={busy} aria-label={'使用示例：' + label} onClick={() => setText(example)}>{label}</button>)}</div>
      <p className="lv-memory-help">线索会在 Loom 空闲时整理成可复用的记忆。</p>
    </form>
  </Sheet>;
}

function editMemory({ title, guidance, scope, match, revision }: Memory) {
  return { revision, habit: { title, guidance, scope, match } };
}

function MemoryDrawer({ memory, action, onClose, onSave, onTask }: {
  memory: Memory; action: MemoryAction; onClose(): void; onSave(text: string): void; onTask(id: string): void;
}) {
  const [edit, setEdit] = useState(() => action === 'edit' ? editMemory(memory) : undefined);
  const [forget, setForget] = useState(action === 'forget');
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
    setError(''); setEdit(editMemory(memory));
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
  const back = <button type="button" className="lv-btn lv-memory-back" disabled={busy} onClick={goBack}><Icon name="chevron" size={15} />返回任务</button>;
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
    actions={task ? <><button type="button" className="lv-btn lv-memory-back" disabled={busy} onClick={() => select()}><Icon name="chevron" size={15} />返回私聊任务</button>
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

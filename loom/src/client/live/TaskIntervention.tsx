import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { LoomTask, LoomTaskMaterial } from '../../../../src/app/loom-types';
import { enc, encodeFile, message, when } from './api';
import { useRecordWorkspace, useWorkspaceRequest } from './context';
import { Alert } from './ui';

type MaterialSource = 'text' | 'url' | 'file';
type InterventionView = 'material' | 'answer' | 'report' | 'complete';
const sources = { text: '粘贴正文', url: '粘贴链接', file: '上传文件' } as const;
const reviewInstruction = '先核对当前任务和已经能读取的资料。确实缺资料或需要确认时，只写清需要补充的一项内容。资料齐全时，继续完成原任务。';

export function TaskInterventionPanel({ task, savedReport, onReturn }: { task: LoomTask; savedReport: boolean; onReturn: () => void }) {
  const { locked, run, openDoc } = useRecordWorkspace();
  const request = useWorkspaceRequest(), intervention = task.intervention;
  const [view, setView] = useState<InterventionView>();
  const [source, setSource] = useState<MaterialSource>('text');
  const [instruction, setInstruction] = useState(''), [text, setText] = useState(''), [url, setUrl] = useState('');
  const [file, setFile] = useState<File>(), [report, setReport] = useState('');
  const [useServer, setUseServer] = useState(!!intervention?.useServerByDefault);
  const [error, setError] = useState('');
  const form = useRef<HTMLFormElement>(null), opener = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (view) form.current?.querySelector<HTMLElement>('[data-task-input]')?.focus(); }, [view]);
  const open = task.status !== 'ended';
  const human = task.control.mode === 'human' && task.control.pending === 0;
  const waiting = task.control.mode === 'agent' && intervention?.waiting && !intervention.recoveryRequired;
  if (!open || !intervention || !(human || waiting)) return null;
  const step = human ? undefined : intervention.nextStep;
  const title = human ? '由你处理' : step?.kind === 'continue' ? '还差最终结果' : step?.kind === 'retry' ? '这次没有生成结果'
    : step?.kind === 'material' ? '需要补充资料' : step?.kind === 'answer' ? '需要你确认' : '请 Friday 检查任务';
  const hint = human ? undefined : intervention.codexWorker && task.summary ? task.summary : step && 'prompt' in step ? step.prompt : step
    ? 'Friday 会沿用已有资料继续处理。' : 'Friday 会检查还缺什么，资料齐全就继续。';
  const show = (next: InterventionView) => { setError(''); setView(next); };
  const close = () => { setError(''); setView(undefined); requestAnimationFrame(() => opener.current?.focus()); };
  const submit = (action: 'save' | 'continue' | 'complete', review = false, codexFallback = false) => {
    setError('');
    void run(async () => {
      try {
        const fromForm = view === 'answer' || view === 'material';
        const note = review ? reviewInstruction : fromForm ? instruction.trim() : '';
        const details = action === 'complete' ? {} : {
          ...(note && { instruction: note }),
          ...(view === 'material' && source === 'text' && text.trim() && { text: text.trim() }),
          ...(view === 'material' && source === 'url' && url.trim() && { url: url.trim() }),
          ...(view === 'material' && source === 'file' && file && { file: { name: file.name, data: await encodeFile(file) } }),
          ...(action === 'continue' && intervention.runner && { useServer }),
          ...(action === 'continue' && codexFallback && { useServer: true }),
        };
        await request(`/tasks/${enc(task.id)}/intervention`, 'POST', { action, revision: task.control.revision, assignment: intervention.assignment, ...details });
        setView(undefined); setInstruction(''); setText(''); setUrl(''); setFile(undefined);
        return action === 'continue' ? '已交给 Friday 继续处理。' : action === 'save' ? '已保存，你仍可编辑任务。' : '任务已手动完成。';
      } catch (cause) { setError(message(cause)); }
    });
  };
  const saveReport = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      try {
        await request(`/artifacts/${enc(task.id)}`, 'PUT', { version: 0, body: report.trim() });
        setView(undefined); setReport('');
        return '已保存报告。';
      } catch (cause) { setError(message(cause)); }
    });
  };
  const supplied = source === 'file' ? !!file : source === 'url' ? /^https:\/\//i.test(url.trim()) : !!text.trim();
  const valid = view === 'answer' ? !!instruction.trim() : supplied || !!instruction.trim() && step?.kind !== 'material';
  const continueForm = (event: FormEvent) => { event.preventDefault(); if (valid) submit('continue'); };
  return <section className="lv-task-intervention" aria-label="下一步">
    <h3>{title}</h3>
    {hint && <p className="lv-task-hint">{hint}</p>}
    {!view && <div className="lv-actions">
      {step?.kind === 'continue' || step?.kind === 'retry'
        ? <button className="lv-btn is-primary" type="button" disabled={locked} onClick={() => submit('continue')}>{step.kind === 'continue' ? '继续完成' : '重试任务'}</button>
        : step?.kind === 'answer'
          ? <button ref={opener} type="button" className="lv-btn is-primary" disabled={locked} onClick={() => show('answer')}>回答问题</button>
          : <>
            {!step && !human && <button type="button" className="lv-btn is-primary" disabled={locked} onClick={() => submit('continue', true)}>请 Friday 检查</button>}
            <button ref={opener} type="button" className={'lv-btn' + (step ? ' is-primary' : '')} disabled={locked} onClick={() => show('material')}>
              {human ? '补充资料或要求' : step ? '补充资料' : '我有补充'}
            </button>
          </>}
      {human && <>
        <button type="button" className="lv-btn is-primary" disabled={locked} onClick={onReturn}>交回 Friday</button>
        <button type="button" className="lv-btn" disabled={locked} onClick={() => { if (savedReport) openDoc(task.id); else show('report'); }}>
          {savedReport ? '编辑报告' : '撰写报告'}
        </button>
        <button type="button" className="lv-btn" disabled={locked} onClick={() => show('complete')}>标记完成</button>
      </>}
      {intervention.codexWorker && <button type="button" className="lv-btn" disabled={locked}
        onClick={() => submit('continue', false, true)}>改用默认 Worker</button>}
    </div>}
    {(view === 'material' || view === 'answer') && <form className="lv-form" ref={form} onSubmit={continueForm}>
      {view === 'answer' ? <label className="lv-field">你的回答
        <textarea data-task-input rows={3} required maxLength={4000} value={instruction} onChange={event => setInstruction(event.target.value)} />
      </label> : <>
        <div className="lv-seg lv-task-source" role="group" aria-label="补充方式">
          {(Object.keys(sources) as MaterialSource[]).map(kind => <button key={kind} type="button" aria-pressed={kind === source}
            onClick={() => { setSource(kind); setError(''); }}>{sources[kind]}</button>)}
        </div>
        {source === 'text' && <label className="lv-field">资料正文
          <textarea data-task-input rows={4} maxLength={20000} value={text} onChange={event => setText(event.target.value)} />
        </label>}
        {source === 'url' && <label className="lv-field">可打开的 HTTPS 链接
          <input data-task-input className="lv-input" type="url" maxLength={2000} value={url} placeholder="https://" onChange={event => setUrl(event.target.value)} />
        </label>}
        {source === 'file' && <label className="lv-field">资料文件
          <input data-task-input className="lv-input" type="file" accept=".txt,.md,.markdown,.docx" onChange={event => {
            const selected = event.target.files?.[0];
            const invalid = selected && (selected.size > 1500000 || !/\.(?:txt|md|markdown|docx)$/i.test(selected.name));
            if (invalid) event.target.value = '';
            setError(invalid ? '请选择 1.5 MB 以内的 TXT、Markdown 或 DOCX 文件。' : '');
            setFile(invalid ? undefined : selected);
          }} />
          <small>{file?.name ?? 'TXT、Markdown 或 DOCX，最大 1.5 MB'}</small>
        </label>}
        <details className="lv-task-extra"><summary>补充说明（选填）</summary>
          <label className="lv-field">给 Friday 的说明
            <textarea rows={2} maxLength={4000} value={instruction} onChange={event => setInstruction(event.target.value)} />
          </label>
        </details>
      </>}
      {intervention.runner && !intervention.useServerByDefault && <label className="lv-check">
        <input type="checkbox" checked={useServer} onChange={event => setUseServer(event.target.checked)} />改用服务器处理
      </label>}
      <div className="lv-actions">
        <button type="submit" className="lv-btn is-primary" disabled={locked || !valid}>{view === 'answer' ? '回答并继续' : '提交并继续'}</button>
        {human && <button type="button" className="lv-btn" disabled={locked || !valid} onClick={() => submit('save')}>只保存</button>}
        <button type="button" className="lv-btn" onClick={close}>取消</button>
      </div>
    </form>}
    {view === 'report' && human && <form className="lv-form" ref={form} onSubmit={saveReport}>
      <label className="lv-field">报告正文<textarea data-task-input rows={8} maxLength={40000} value={report} onChange={event => setReport(event.target.value)} /></label>
      <div className="lv-actions"><button className="lv-btn is-primary" type="submit" disabled={locked || !report.trim()}>保存报告</button>
        <button type="button" className="lv-btn" onClick={close}>取消</button></div>
    </form>}
    {view === 'complete' && human && <div className="lv-stack">
      <p>标记完成后会保留已有报告。</p>
      <div className="lv-actions">
        <button type="button" className="lv-btn is-primary" disabled={locked} onClick={() => submit('complete')}>确认手动完成</button>
        <button type="button" className="lv-btn" onClick={close}>取消</button>
      </div>
    </div>}
    {error && <Alert tone="error">{error}</Alert>}
  </section>;
}

export function TaskMaterialHistory({ task }: { task: LoomTask }) {
  const request = useWorkspaceRequest();
  const count = task.intervention?.materialCount ?? 0;
  const [history, setHistory] = useState<LoomTaskMaterial[]>(), [error, setError] = useState('');
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!expanded || !count) return;
    const abort = new AbortController();
    void request<LoomTaskMaterial[]>(`/tasks/${enc(task.id)}/intervention`, 'GET', undefined, abort.signal).then(result => {
      if (!abort.signal.aborted) { setHistory(result); setError(''); }
    }, cause => { if (!abort.signal.aborted) setError(message(cause)); });
    return () => abort.abort();
  }, [task.id, count, expanded, request]);
  if (!count) return null;
  return <details className="lv-more" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>补充记录（{count}）</summary>
    {error ? <Alert tone="error">{error}</Alert> : !history ? <p role="status">正在读取补充资料…</p> : history.map(item =>
      <article className="lv-task-material" key={item.id}>
        <strong>{item.name ?? '补充资料'} · {when(item.at)}</strong>
        {item.instruction && <p>{item.instruction}</p>}
        {item.text && <p>{item.text}</p>}
        {item.url && <a href={item.url} target="_blank" rel="noreferrer">{item.url}</a>}
      </article>)}
  </details>;
}

import { AssignedWorker } from './WorkerTeam';
import React, { useEffect, useRef, useState } from 'react';
import type { LoomArtifact, LoomMail, LoomTask } from '../../../../src/app/loom-types';
import { Markdown } from '../components/Markdown';
import { controlName, enc, mailName, message, taskState, when } from './api';
import { useTaskDelivery, useRecordWorkspace, useWorkspaceRequest, type TaskDelivery } from './context';
import { Delivery, deliveryStatus } from './Delivery';
import { Progress } from './Progress';
import { TaskInterventionPanel, TaskMaterialHistory } from './TaskIntervention';
import { SharedContextGrant } from './SharedContextGrant';
import { Alert, Facts, Pill, Sheet } from './ui';

type Control = 'pause' | 'resume' | 'takeover' | 'return';
type Version = Pick<LoomArtifact, 'version' | 'author' | 'hash' | 'at' | 'editedVia'>;
type Doc = { artifact: LoomArtifact; versions: Version[] };
export type MailResult = { message: string; proposal?: LoomMail };
const deadlineTime = (value: string) => new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23',
}).format(new Date(value)) + '（北京时间）';

export function DeadlineSheet({ task, onClose }: { task: LoomTask; onClose: () => void }) {
  const { run, locked, originLabel } = useRecordWorkspace();
  const request = useWorkspaceRequest();
  const [date, setDate] = useState('');
  const deadline = task.deadline!;
  const start = deadline.scheduledAt ?? deadline.dueAt;
  const confirm = (event: React.FormEvent) => {
    event.preventDefault();
    void run(async () => {
      await request(`/deadlines/${enc(task.id)}`, 'POST', { scheduledAt: new Date(date + '+08:00').toISOString() });
      return '已安排开工时间。';
    });
  };
  return <Sheet title={task.title} eyebrow={<>{originLabel && <span className="lv-origin">{originLabel}</span>} <Pill tone={start ? 'wait' : 'attn'}>{start ? '待定时执行' : '待确认时间'}</Pill></>} onClose={onClose}>
    <section className="lv-block"><h3>飞书原消息</h3>
      <p className="lv-quote">{deadline.original}</p>
      {deadline.url && /^https:\/\//i.test(deadline.url) && <a className="lv-link" href={deadline.url} target="_blank" rel="noreferrer">打开飞书原消息</a>}
    </section>
    <section className="lv-block"><h3>开工时间</h3>
      {start ? <p>{deadlineTime(start)}{deadline.confirmedVia === 'request' ? ' · 原消息指定' : deadline.confirmedVia === 'feishu' ? ' · 在飞书确认' : ' · 在工作台确认'}</p>
        : <><p>已收到需求。请补充具体的开工日期和时间。</p>
        {deadline.prompt === 'sent' && <p className="lv-fine">可以直接在飞书原话题回复，例如「周五 17:00」。</p>}
        <form className="lv-form" onSubmit={confirm}>
          <label className="lv-field">开工日期与时间（北京时间）<input className="lv-input" value={date} required type="datetime-local" disabled={locked} onChange={event => setDate(event.target.value)} /></label>
          <button type="submit" className="lv-btn is-primary" disabled={locked || !date}>确认开工时间</button>
        </form></>}
      {start && <p className="lv-fine">到点后，Loom 会在自动执行开启且工作空间未暂停时开始处理。</p>}
    </section>
  </Sheet>;
}

function TaskDeliveryBlock({ task, version }: { task: LoomTask; version?: number }) {
  const { data, locked, refresh } = useRecordWorkspace();
  const requestApi = useWorkspaceRequest();
  const shared = data.workspace?.mode === 'group';
  const [delivery, setDelivery] = useTaskDelivery(task.id);
  if (shared) return <section className="lv-block"><h3>交付方式</h3><p>报告定稿自动回到本群原线程。</p>
    <ul className="lv-receipts">{delivery?.receipts.map(receipt => <li key={receipt.id}>v{receipt.version} · {deliveryStatus(receipt.status)} · {receipt.destination}</li>)}</ul></section>;
  if (!delivery) return null;
  const update = async (path: string, method: string, body: unknown, done: (next: TaskDelivery) => void) => {
    const next = await requestApi<TaskDelivery>(path, method, body);
    setDelivery(next); done(next); await refresh();
  };
  return <section className="lv-block">
    <h3>交付方式</h3>
    <Delivery task setting={delivery.setting} receipts={delivery.receipts} version={version} disabled={locked}
      save={(mode, revision, mailboxKey) => update(`/tasks/${enc(task.id)}/delivery`, 'PUT', { mode, revision, ...(mailboxKey ? { mailboxKey } : {}) }, () => {})}
      sendNow={version ? () => update(`/tasks/${enc(task.id)}/delivery`, 'POST', { version }, () => {}) : undefined} />
  </section>;
}

/** Waiting tasks lead with the next action; active work shows its live progress. */
export function TaskSheet({ task, onClose }: { task: LoomTask; onClose: () => void }) {
  const { data, locked, run, openDoc, originLabel } = useRecordWorkspace();
  const requestApi = useWorkspaceRequest();
  const [showDetails, setShowDetails] = useState(false);
  const state = taskState(task, data.paused);
  const report = data.artifacts?.find(a => a.subject === task.id);
  const mode = task.control.mode;
  const readyToIntervene = !!task.intervention && (mode === 'human' && !task.control.pending ||
    mode === 'agent' && task.intervention.waiting && !task.intervention.recoveryRequired);
  const focused = task.status !== 'ended' && (readyToIntervene || task.status === 'blocked' || mode !== 'agent');
  const control = (action: Control) => run(async () => {
    await requestApi(`/tasks/${enc(task.id)}/control`, 'POST', { action, revision: task.control.revision });
    return '操作已记录，请以当前控制状态为准。';
  });
  const controls = mode === 'agent' && task.status !== 'ended' && <>
    <button type="button" className="lv-btn" disabled={locked} onClick={() => void control('pause')}>暂停</button>
    <button type="button" className="lv-btn" disabled={locked} onClick={() => void control('takeover')}>接管</button>
  </>;
  const recovery = task.status === 'blocked' && data.workspace?.scopeFixed && data.workspace.canManage &&
    <button type="button" className={'lv-btn' + (!readyToIntervene ? ' is-primary' : '')} disabled={locked}
      onClick={() => void run(async () => {
        await requestApi(`/tasks/${enc(task.id)}/recovery`, 'POST', {});
        return '已检查恢复状态。';
      })}>{mode === 'taking_over' ? '核查移交状态' : '检查是否可以恢复'}</button>;
  const openReport = report && <button type="button" className="lv-btn" onClick={() => openDoc(task.id)}>打开报告</button>;
  const records = <>
    {task.specialist && <AssignedWorker worker={task.specialist} />}
    {task.description && task.description !== task.title && <p className="lv-lede">{task.description}</p>}
    <Facts items={[['控制', controlName[mode]], ['在途操作', task.control.pending], ['创建', when(task.createdAt)], ['更新', when(task.updatedAt)]]} />
    {task.deadline?.scheduledAt ? <p className="lv-fine">计划开工 {deadlineTime(task.deadline.scheduledAt)}</p>
      : task.deadline?.dueAt && <p className="lv-fine">原确认交付时间 {deadlineTime(task.deadline.dueAt)}</p>}
    <SharedContextGrant task={task} />
    <section className="lv-block"><h3>执行进展</h3><Progress task={task} /></section>
    {task.summary && <section className="lv-block"><h3>最近报告</h3>
      <article className="lv-doc"><Markdown content={task.summary} /></article>
    </section>}
    <TaskMaterialHistory key={task.id} task={task} />
    <TaskDeliveryBlock key={'delivery:' + task.id} task={task} version={task.completed ? report?.version : undefined} />
  </>;
  return <Sheet title={task.title} eyebrow={<>{originLabel && <span className="lv-origin">{originLabel}</span>} <Pill tone={state.tone}>{state.label}</Pill></>} onClose={onClose}
    actions={focused ? undefined : <>{controls}<span className="lv-grow" />{openReport}</>}>
    {focused ? <>
      {readyToIntervene ? <TaskInterventionPanel key={task.id + '/' + task.intervention?.assignment} task={task} savedReport={!!report} onReturn={() => void control('return')} />
        : <section className="lv-task-intervention" aria-label="下一步">
          <h3>{mode === 'agent' ? '等待恢复' : controlName[mode]}</h3>
          {mode === 'taking_over' || mode === 'pausing' ? <p className="lv-task-hint">等正在执行的操作结束后，就可以继续处理。</p>
            : mode === 'agent' && <p className="lv-task-hint">{recovery ? '请先检查这项任务能否恢复。' : '任务暂时无法继续，请联系工作空间管理员。'}</p>}
          <div className="lv-actions">
            {mode === 'paused' && <button type="button" className="lv-btn is-primary" disabled={locked} onClick={() => void control('resume')}>继续任务</button>}
            {mode === 'human' && <button type="button" className="lv-btn is-primary" disabled={locked} onClick={() => void control('return')}>交回 Friday</button>}
            {recovery}
          </div>
        </section>}
      <details className="lv-task-details" onToggle={event => setShowDetails(event.currentTarget.open)}>
        <summary>任务详情</summary>
        {showDetails && <div className="lv-task-records">
          {records}
          <div className="lv-actions">{controls}{readyToIntervene && recovery}{openReport}</div>
        </div>}
      </details>
    </> : records}
  </Sheet>;
}

/** Document drawer for a task report or quiet draft: read, edit as a new version, export, confirm, mail. */
export function DocSheet({ subject, version, onClose, onMail }: { subject: string; version?: number; onClose: () => void; onMail: (result: MailResult) => void }) {
  const { data, locked, run, openDoc, originLabel } = useRecordWorkspace();
  const requestApi = useWorkspaceRequest();
  const [doc, setDoc] = useState<Doc | null>(null), [error, setError] = useState('');
  const [draft, setDraft] = useState<string | null>(null), [file, setFile] = useState('');
  const request = useRef(0);
  const load = async (at?: number) => {
    const id = ++request.current;
    try {
      const value = await requestApi<Doc>(`/artifacts/${enc(subject)}${at ? `?version=${at}` : ''}`);
      if (id === request.current) { setDoc(value); setError(''); }
    } catch (value) { if (id === request.current) setError(message(value)); }
  };
  useEffect(() => { setDoc(null); setDraft(null); void load(version); return () => { request.current++; }; }, [subject, version]);

  const latest = data.artifacts?.find(a => a.subject === subject);
  const task = data.tasks?.find(t => t.id === subject);
  if (error) return <Sheet title="无法打开" onClose={onClose}><Alert tone="error">{error}</Alert></Sheet>;
  if (!doc) return <Sheet title="正在打开…" onClose={onClose}><p className="lv-muted">正在读取正文与版本记录…</p></Sheet>;

  const a = doc.artifact, current = latest?.version === a.version;
  const editable = current && (a.kind === 'draft' || (task?.control.mode === 'human' && !task.control.pending));
  const author = a.author === 'human' ? (a.editedVia === 'loom' ? '本人在 Loom 编辑' : '本人编辑') : '助手生成';
  const exportText = () => run(async () => {
    const value = await requestApi<{ filename: string; content: string; encoding?: 'base64'; mediaType?: string }>(`/artifacts/${enc(subject)}/export?version=${a.version}`);
    const bytes = value.encoding === 'base64' ? Uint8Array.from(atob(value.content), ch => ch.charCodeAt(0)) : value.content;
    const url = URL.createObjectURL(new Blob([bytes], { type: value.mediaType || 'text/plain;charset=utf-8' }));
    const link = document.createElement('a'); link.href = url; link.download = value.filename; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  const save = () => run(async () => {
    const value = await requestApi<LoomArtifact>(`/artifacts/${enc(subject)}`, 'PUT', { version: a.version, body: draft });
    setDraft(null); await load();
    return `已保存为 v${value.version}，旧版本保留。`;
  });
  const decide = (action: 'confirm' | 'discard') => run(async () => {
    const value = await requestApi<{ message: string }>(`/drafts/${enc(subject)}`, 'POST', { action, version: a.version });
    if (action === 'discard') onClose(); else await load();
    return value.message;
  });
  const mail = () => run(async () => { onMail(await requestApi<MailResult>(`/tasks/${enc(subject)}/mail`, 'POST', {})); });
  const register = () => run(async () => {
    await requestApi<LoomArtifact>(`/tasks/${enc(subject)}/report-file`, 'POST', { version: a.version, filename: file });
    setFile(''); await load();
    return '完整报告已登记为新版本，可按交付方式立即投递。';
  });

  return <Sheet className="lv-library-sheet" title={a.title} eyebrow={[originLabel, `v${a.version}`, a.hash && `#${a.hash.slice(0, 8)}`, author].filter(Boolean).join(' · ')} onClose={onClose}
    actions={draft !== null ? <>
      <button type="button" className="lv-btn" onClick={() => setDraft(null)}>取消编辑</button>
      <span className="lv-grow" />
      <button type="button" className="lv-btn is-primary" disabled={locked || !draft.trim()} onClick={() => void save()}>保存为新版本</button>
    </> : <>
      <button type="button" className="lv-btn" disabled={locked} onClick={() => void exportText()}>{a.file ? '下载 Word' : '导出 TXT'}</button>
      {editable && <button type="button" className="lv-btn" disabled={locked} onClick={() => setDraft(a.body)}>编辑正文</button>}
      <span className="lv-grow" />
      {a.kind === 'draft' && <>
        <button type="button" className="lv-btn" disabled={locked} onClick={() => void decide('discard')}>忽略</button>
        <button type="button" className="lv-btn is-primary" disabled={locked || !current} onClick={() => void decide('confirm')}>确认草稿</button>
      </>}
      {data.workspace?.mode !== 'group' && task?.completed && task.control.mode === 'agent' && current && <button type="button" className="lv-btn is-primary" disabled={locked} onClick={() => void mail()}>邮件预览</button>}
    </>}>
    <p className="lv-fine">{a.kind === 'draft' ? '草稿只保存在这里，确认后也不会自动发到群或邮箱。' : '查看报告不会暂停任务；编辑前需要先接管任务。'}</p>
    {!current && latest && <Alert>正在查看旧版 v{a.version}，最新是 v{latest.version}。<button type="button" className="lv-link" onClick={() => openDoc(subject)}>看最新版</button></Alert>}
    {draft !== null
      ? <label className="lv-field"><span>新版正文，保存后旧版保留</span><textarea rows={18} maxLength={40000} value={draft} onChange={event => setDraft(event.target.value)} /></label>
      : <article className="lv-doc"><Markdown content={a.body} /></article>}
    {draft === null && task && current && <TaskDeliveryBlock task={task} version={task.completed ? a.version : undefined} />}
    {data.workspace?.mode !== 'group' && draft === null && task?.completed && task.control.mode === 'agent' && a.author === 'agent' && !a.filename && <details className="lv-more">
      <summary>登记任务目录里的完整报告</summary>
      <p className="lv-fine">旧任务可能只存了摘要。填写任务目录里已生成的 .md 或 .txt 文件，登记为新版本，不会重新执行或自动补发。</p>
      <div className="lv-inline"><input className="lv-input" value={file} maxLength={240} placeholder="例如 summary.md" onChange={event => setFile(event.target.value)} />
        <button type="button" className="lv-btn" disabled={locked || !file.trim()} onClick={() => void register()}>登记</button></div>
    </details>}
    {draft === null && <details className="lv-more">
      <summary>版本与来源</summary>
      <label className="lv-field"><span>查看版本</span>
        <select className="lv-input" value={a.version} onChange={event => openDoc(subject, Number(event.target.value))}>
          {doc.versions.map(v => <option key={v.version} value={v.version}>v{v.version} · {v.author === 'human' ? '本人编辑' : '助手生成'} · {when(v.at)}</option>)}
        </select>
      </label>
      <p className="lv-hash">SHA256 <code>{a.hash}</code></p>
      {a.sources.map(s => <p className="lv-hash" key={s.triggerId}>消息 {s.triggerId} <code>{s.hash}</code></p>)}
    </details>}
  </Sheet>;
}

/** Mail goes out only after the person confirms this exact preview. */
export function MailSheet({ result, onChange, onClose }: { result: MailResult; onChange: (result: MailResult) => void; onClose: () => void }) {
  const { locked, run } = useRecordWorkspace();
  const requestApi = useWorkspaceRequest();
  const p = result.proposal;
  const act = (action: 'confirm' | 'cancel' | 'status') => run(async () => { if (p) onChange(await requestApi<MailResult>(`/mail/${enc(p.token)}`, 'POST', { action })); });
  return <Sheet kind="dialog" title={p?.subject ?? '邮件预览'} eyebrow={p ? mailName[p.status] ?? p.status : undefined} onClose={onClose}
    actions={<>
      {p && ['preview', 'draft'].includes(p.status) && <>
        <button type="button" className="lv-btn" disabled={locked} onClick={() => void act('cancel')}>取消发送</button>
        <span className="lv-grow" />
        <button type="button" className="lv-btn is-primary" disabled={locked} onClick={() => void act('confirm')}>确认发送这一版</button>
      </>}
      {p && !['preview', 'cancelled'].includes(p.status) && <button type="button" className="lv-btn" disabled={locked} onClick={() => void act('status')}>查询投递状态</button>}
    </>}>
    {p && <><Facts items={[['收件人', p.to], ['固定版本', `v${p.artifactVersion ?? '-'}`]]} /><article className="lv-doc"><Markdown content={p.body} /></article></>}
    <Alert>{result.message}</Alert>
  </Sheet>;
}

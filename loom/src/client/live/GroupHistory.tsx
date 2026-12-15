import React, { useEffect, useId, useState } from 'react';
import type { LoomGroupHistory, LoomGroupHistoryPage } from '../../../../src/app/loom-types';
import { Icon } from '../components/Icon';
import { enc, message } from './api';
import { useRecordWorkspace, useWorkspaceRequest } from './context';
import { Alert, Empty, Sheet } from './ui';

const path = '/group-history';
const toShanghai = (value: string) => new Date(Date.parse(value) + 8 * 3_600_000).toISOString().slice(0, 19);
const shanghaiTime = (value: string) => Date.parse(value + '+08:00');

export function GroupHistoryButton() {
  const { data } = useRecordWorkspace();
  const [openChat, setOpenChat] = useState<string>();
  const group = data.workspace?.group;
  if (!data.workspace?.historyAvailable || !group) return null;
  return <>
    <button type="button" className="lv-btn lv-action-control" aria-haspopup="dialog" onClick={() => setOpenChat(group.chatId)}>
      <Icon name="history" size={16} />补读历史
    </button>
    {openChat === group.chatId && <GroupHistoryDialog onClose={() => setOpenChat(undefined)} />}
  </>;
}

export function GroupHistoryDialog({ onClose, centered = false }: { onClose(): void; centered?: boolean }) {
  const { data, go } = useRecordWorkspace();
  const workspace = data.workspace;
  if (!workspace?.historyAvailable || !workspace.group) return null;
  const { group } = workspace;
  const manager = group.masters.find(member => member.id === workspace.operator)?.name;
  const viewHistory = () => { onClose(); go('inbox', { view: 'history' }); };
  const title = centered ? '补读入群前历史' : '补读群聊历史';
  return workspace.canManage
    ? <GroupHistoryForm key={group.chatId} name={group.name} title={title} centered={centered} onClose={onClose} onView={viewHistory} />
    : <Sheet title={title} eyebrow={group.name} kind="dialog" onClose={onClose}
      actions={<button type="button" className="lv-btn is-primary" onClick={viewHistory}>查看历史消息</button>}>
      <p>请联系{manager ? <>工作空间管理员 <strong>{manager}</strong></> : '本群工作空间管理员'}选择时间范围并开始补读。</p>
    </Sheet>;
}

function GroupHistoryForm({ name, title, centered, onClose, onView }: {
  name: string; title: string; centered: boolean; onClose(): void; onView(): void;
}) {
  const request = useWorkspaceRequest();
  const { locked, refresh } = useRecordWorkspace();
  const [view, setView] = useState<LoomGroupHistory>();
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const formId = useId();
  const latest = view?.run;
  const running = latest?.state === 'running';
  const max = view ? toShanghai(view.before) : '';
  const valid = !!view && shanghaiTime(start) < shanghaiTime(end) && shanghaiTime(end) <= Date.parse(view.before);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const next = await request<LoomGroupHistory>(path, 'GET', undefined, controller.signal);
        if (controller.signal.aborted) return;
        setView(next);
        if (next.run) setStart(value => value || toShanghai(next.run!.start));
        setEnd(value => value || toShanghai(next.run?.end ?? next.before));
        setError('');
        if (next.run?.state === 'running') timer = setTimeout(load, 1800);
        else if (running) void refresh();
      } catch (failure) {
        if (controller.signal.aborted) return;
        setError(message(failure));
        if (running) timer = setTimeout(load, 3000);
      }
    };
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [request, running, refresh]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!valid || locked || submitting || running) return;
    setSubmitting(true);
    setError('');
    try {
      setView(await request<LoomGroupHistory>(path, 'POST', { start: new Date(shanghaiTime(start)).toISOString(), end: new Date(shanghaiTime(end)).toISOString() }));
    } catch (failure) { setError(message(failure)); }
    finally { setSubmitting(false); }
  }

  return <Sheet title={title} eyebrow={name} kind={centered ? 'dialog' : 'drawer'} className={centered ? 'lv-history-dialog' : ''} onClose={onClose}
    actions={<>{centered && <button type="button" className="lv-btn" onClick={onClose}>取消</button>}
    {latest && latest.state !== 'running' && <button type="button" className="lv-btn" onClick={onView}>查看历史消息</button>}
    <button type="submit" form={formId} className="lv-btn is-primary" disabled={!valid || locked || submitting || running}>
      {submitting ? '正在提交…' : running ? '正在补读…' : '开始补读'}
    </button></>}>
    <form id={formId} className="lv-stack" onSubmit={submit}>
      <p>选择接入 Loom 前的时间段（北京时间）。如果飞书向 Friday 开放了入群前的消息，也可补读其中的文字和富文本。</p>
      <p className="lv-fine">补读的消息供本群新任务和记忆引用。历史消息不会触发旧任务。</p>
      <div className="lv-history-dates">
        <label className="lv-field">开始时间<input className="lv-input" type="datetime-local" step="1" required max={max || undefined}
          value={start} onChange={event => setStart(event.target.value)} disabled={!view || running || submitting} /></label>
        <label className="lv-field">结束时间<input className="lv-input" type="datetime-local" step="1" required max={max || undefined}
          value={end} onChange={event => setEnd(event.target.value)} disabled={!view || running || submitting} /></label>
      </div>
      {start && end && !valid && <Alert tone="error">开始时间须早于结束时间，且结束时间须在 Loom 接入时间以内。</Alert>}
      {!view && !error && <p role="status">正在读取群配置…</p>}
      {error && <Alert tone="error">{error}</Alert>}
      {latest && <Alert tone={latest.state === 'failed' ? 'error' : 'info'}>
        {latest.state === 'running' ? '正在补读' : latest.state === 'done' ? '补读完成' : '补读未完成'} · 已保存 {latest.added} 条，已有 {latest.duplicate} 条。
        {latest.detail && <> {latest.detail}</>}
        {latest.state === 'done' && !latest.added && !latest.duplicate && <> 所选时间段内没有 Friday 可读取的文字消息。</>}
      </Alert>}
    </form>
  </Sheet>;
}

type HistoryMessage = LoomGroupHistoryPage['messages'][number];
export function GroupHistoryMessages({ render }: { render(event: HistoryMessage): React.ReactNode }) {
  const request = useWorkspaceRequest();
  const [page, setPage] = useState<LoomGroupHistoryPage>();
  const [cursor, setCursor] = useState<string>();
  const [retry, setRetry] = useState(0), [loading, setLoading] = useState(true), [error, setError] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    setLoading(true); setError('');
    const suffix = cursor ? '?before=' + enc(cursor) : '';
    void request<LoomGroupHistoryPage>(path + '/messages' + suffix, 'GET', undefined, abort.signal).then(value => {
      if (!abort.signal.aborted) setPage(current => ({ ...value, messages: cursor ? [...(current?.messages ?? []), ...value.messages] : value.messages }));
    }, cause => { if (!abort.signal.aborted) { setPage(undefined); setError(message(cause)); } })
      .finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [request, cursor, retry]);
  return <>
    {page?.messages.length ? <div className="lv-events">{page.messages.map(render)}</div>
      : !loading && !error && !page?.next && <Empty title="还没有可查看的历史消息">工作空间管理员可按时间范围补读。</Empty>}
    {loading && <p role="status">正在读取历史消息…</p>}
    {error && <Alert tone="error">{error} <button type="button" className="lv-link" onClick={() => { setCursor(undefined); setRetry(value => value + 1); }}>重试</button></Alert>}
    <div className="lv-actions">
      {page?.next && <button type="button" className="lv-btn" disabled={loading} onClick={() => setCursor(page.next)}>加载更早记录</button>}
      {page && <button type="button" className="lv-btn" disabled={loading} onClick={() => {
        setPage(undefined); setCursor(undefined); setRetry(value => value + 1);
      }}>刷新历史消息</button>}
    </div>
  </>;
}

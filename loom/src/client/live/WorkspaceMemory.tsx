import React, { useEffect, useId, useRef, useState } from 'react';
import type { LoomWorkspaceMemory, LoomWorkspaceMemoryDetail, LoomWorkspaceMemoryPage } from '../../../../src/app/loom-types';
import { enc, message, when } from './api';
import { useRecordWorkspace, useWorkspaceRequest } from './context';
import { MemoryListRow } from './Memory';
import { Alert, Empty, Facts, Pill, Sheet } from './ui';

const base = '/workspace-memory';
const kinds: Record<LoomWorkspaceMemory['kind'], string> = { decision: '决定', constraint: '约束', question: '未决问题', action: '待办' };

export function WorkspaceMemoryPanel({ compact = false }: { compact?: boolean } = {}) {
  const { data, go } = useRecordWorkspace();
  const [open, setOpen] = useState(false);
  if (!data.workspace?.memoryAvailable) return null;
  if (compact) return <button type="button" className="lv-link" onClick={() => go('library', { view: 'memory' })}>工作空间记忆 ›</button>;
  return <section className="lv-workspace-tool">
    <div><h2>工作空间记忆</h2><p className="lv-fine">本群的决定、约束和待办</p></div>
    <button type="button" className="lv-link" aria-haspopup="dialog" onClick={() => setOpen(true)}>查看记忆</button>
    {open && <WorkspaceMemories onClose={() => setOpen(false)} />}
  </section>;
}

type View = 'list' | 'detail' | 'correct' | 'delete';
export function WorkspaceMemories({ onClose, query = '' }: { onClose?: () => void; query?: string }) {
  const request = useWorkspaceRequest();
  const { data, locked, notify } = useRecordWorkspace();
  const canManage = data.workspace?.canManage === true;
  const [view, setView] = useState<View>('list');
  const [rows, setRows] = useState<LoomWorkspaceMemoryPage>();
  const [selected, setSelected] = useState<LoomWorkspaceMemoryDetail>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState('');
  const controller = useRef<AbortController>();
  const formId = useId();

  async function read<T>(path: string, commit: (value: T) => void) {
    controller.current?.abort();
    const pending = new AbortController();
    controller.current = pending;
    setLoading(true);
    setError('');
    try {
      const value = await request<T>(path, 'GET', undefined, pending.signal);
      if (!pending.signal.aborted) commit(value);
    } catch (failure) { if (!pending.signal.aborted) setError(message(failure)); }
    finally { if (!pending.signal.aborted) setLoading(false); }
  }

  function list(after?: string) {
    return read<LoomWorkspaceMemoryPage>(base + (after ? '?after=' + enc(after) : ''), page =>
      setRows(old => after && old ? { ...page, entries: [...new Map([...old.entries, ...page.entries].map(row => [row.id, row])).values()] } : page));
  }

  useEffect(() => {
    void list();
    return () => controller.current?.abort();
  }, [request]);

  function details(id: string, next: Exclude<View, 'list'> = 'detail') {
    setSelected(undefined);
    setView(next);
    void read<LoomWorkspaceMemoryDetail>(base + '/' + enc(id), value => {
      setSelected(value);
      if (next === 'correct') setDraft(value.text);
    });
  }

  function back(refresh = false) {
    controller.current?.abort();
    setLoading(false);
    setError('');
    setView('list');
    if (refresh || !rows) void list();
  }

  async function change(action: 'correct' | 'delete') {
    if (!selected || busy || locked || !canManage) return;
    setBusy(true);
    setError('');
    try {
      await request(base + '/' + enc(selected.id), 'POST', { action, revision: selected.revision, ...(action === 'correct' ? { text: draft.trim() } : {}) });
      notify(action === 'correct' ? '记忆已纠正' : '记忆已删除');
      back(true);
    } catch (failure) { setError(message(failure)); }
    finally { setBusy(false); }
  }

  const buttons = view === 'list' ? undefined
    : view === 'correct' ? <>
      <button type="button" className="lv-btn" disabled={busy} onClick={() => { setView('detail'); setError(''); }}>取消</button>
      <button type="submit" form={formId} className="lv-btn is-primary" disabled={busy || locked || !canManage || !selected || !draft.trim() || draft.trim() === selected.text}>{busy ? '正在保存…' : '保存纠正'}</button>
    </> : view === 'delete' ? <>
      <button type="button" className="lv-btn" autoFocus disabled={busy} onClick={() => { setView('detail'); setError(''); }}>取消</button>
      <button type="button" className="lv-btn is-danger" disabled={busy || locked || !canManage || !selected} onClick={() => void change('delete')}>{busy ? '正在删除…' : '确认删除'}</button>
    </> : <>
      <button type="button" className="lv-btn" onClick={() => back()}>返回列表</button>
      {selected && canManage && <>
        <button type="button" className="lv-btn" disabled={locked} onClick={() => { setDraft(selected.text); setView('correct'); }}>纠正记忆</button>
        <button type="button" className="lv-btn is-danger" disabled={locked} onClick={() => setView('delete')}>删除记忆</button>
      </>}
    </>;

  const search = query.trim().toLowerCase();
  const visible = rows?.entries.filter(row => [row.subject, row.topic, row.text, kinds[row.kind]].join(' ').toLowerCase().includes(search)) ?? [];
  const listing = <>
    {view === 'list' && error && <Alert tone="error">{error} <button type="button" className="lv-link" onClick={() => void list()}>重试</button></Alert>}
    <div className="lv-memory-surface">
      {!rows ? <p className="lv-memory-loading" role="status">{error ? '暂时无法读取记忆' : '正在读取记忆…'}</p>
        : visible.length ? <ul className="lv-memory-list">{visible.map(row =>
          <MemoryListRow key={row.id} title={row.subject} category={kinds[row.kind]} version={row.revision}
            active={row.status === 'active'} state={row.status === 'closed' ? '已结束' : undefined} date={row.correctedAt ?? row.at}
            text={row.text} disabled={locked} onOpen={() => details(row.id)}
            onCorrect={canManage ? () => details(row.id, 'correct') : undefined} onDelete={canManage ? () => details(row.id, 'delete') : undefined} />
        )}</ul> : <Empty title={search ? (rows.next ? '已加载的记忆中没有匹配结果' : '没有符合条件的记忆') : '还没有工作空间记忆'} />}
      {rows?.next && <div className="lv-memory-more">
        <button type="button" className="lv-btn" disabled={loading || view !== 'list'} onClick={() => void list(rows.next)}>{loading && view === 'list' ? '正在读取…' : '加载更多'}</button>
      </div>}
    </div>
  </>;

  const drawer = (onClose || view !== 'list') && <Sheet className="lv-memory-sheet lv-workspace-memory-sheet" eyebrow={data.workspace?.group?.name}
    title={view === 'list' ? '工作空间记忆' : view === 'correct' ? '纠正记忆' : view === 'delete' ? '删除这条记忆？' : selected?.subject ?? '记忆详情'}
    onClose={busy ? () => {} : onClose ?? (() => back())} actions={buttons}>
    {view === 'list' && listing}
    {view !== 'list' && error && <Alert tone="error">{error}</Alert>}
    {view !== 'list' && loading && <p className="lv-memory-help" role="status">正在读取记忆…</p>}
    {view === 'detail' && selected && <>
      <div className="lv-memory-preference"><Pill tone={selected.status === 'active' ? 'done' : 'off'}>{selected.status === 'active' ? kinds[selected.kind] : '已结束'}</Pill><p>{selected.text}</p></div>
      <Facts items={[['主题', selected.topic], ['记录时间', when(selected.at)], ['当前版本', `v${selected.revision}`],
        ...(selected.correctedAt ? [['人工纠正于', when(selected.correctedAt)] as [string, string]] : [])]} />
      <section className="lv-memory-detail-block"><h3>原始依据</h3>
        <ul className="lv-memory-timeline">{selected.sources.map((source, index) => <li key={source.id + ':' + index}>
          <blockquote>{source.quote}</blockquote>
          {source.url ? <a href={source.url} target="_blank" rel="noreferrer">查看飞书原消息</a> : <small>{when(source.at)}</small>}
        </li>)}</ul>
      </section>
    </>}
    {view === 'correct' && selected && <form id={formId} className="lv-form lv-memory-form" onSubmit={event => { event.preventDefault(); void change('correct'); }}>
      <label className="lv-field" htmlFor={formId + '-text'}>记忆内容</label>
      <textarea className="lv-input" id={formId + '-text'} autoFocus rows={5} maxLength={2500} required disabled={busy} value={draft} onChange={event => setDraft(event.target.value)} />
      <p className="lv-memory-help">{selected.status === 'active' ? '保存后，同群的相关新任务会使用这个版本。' : '保存后，详情会显示修改后的内容。'}</p>
    </form>}
    {view === 'delete' && selected && <><p className="lv-memory-help">删除后，后续任务将停止使用这条记忆。飞书原消息仍可查看。</p>
      <div className="lv-memory-preference"><p>{selected.text}</p></div></>}
  </Sheet>;
  return onClose ? drawer : <section className="lv-memory" aria-label="群工作空间记忆">{listing}{drawer}</section>;
}

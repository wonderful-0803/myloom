import { summaryEnabled } from './SummaryRuns';
import { requestId as newRequestId } from './request-id';
import React, { useEffect, useRef, useState } from 'react';
import type { LoomCodexSessions, LoomDelegation } from '../../../../src/app/loom-types';
import { api, enc, message } from './api';
import { useWorkspace } from './context';
import { DelegationRow, RemoveDelegationDialog } from './DelegationRows';
import { Panel, Pill, Sheet } from './ui';
import { defaultSummary, saveSummary, SummaryDelegations, SummaryFields, type SummaryDraft, useSummaries } from './PersonalBoard';
import './delegations.css';

type Codex = NonNullable<LoomDelegation['codex']>;
interface Form {
  title: string; description?: string; codex?: Codex; codexConsent?: boolean; meeting?: LoomDelegation['meeting']; meetingConsent?: boolean; chatIds: string[]; keywords: string[];
  enabled: boolean; mode: 'auto' | 'observe'; revision: number; requestId?: string;
}
const runStatus: Record<string, string> = {
  queued: '等待读取', reading: '正在读取', started: '任务已创建', empty: '当天无记录', observed: '已观察 · 未执行', failed: '读取失败', cancelled: '授权变化，已取消',
};

function CodexFields({ value, change, consent, setConsent, disabled }: {
  value: Codex; change: (value: Codex) => void; consent: boolean; setConsent: (value: boolean) => void; disabled: boolean;
}) {
  const [options, setOptions] = useState<LoomCodexSessions | null>(null), [loading, setLoading] = useState(false), [error, setError] = useState('');
  const [scope, setScope] = useState<'projects' | 'sessions'>(value.sessions.length ? 'sessions' : 'projects');
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  const load = async () => {
    const id = ++generation.current; setLoading(true); setError('');
    try { const result = await api<LoomCodexSessions>('/delegations/codex-options'); if (id === generation.current) setOptions(result); }
    catch (value) { if (id === generation.current) setError(message(value)); }
    finally { if (id === generation.current) setLoading(false); }
  };
  const choose = (id: string, on: boolean) => { const list = value[scope]; change({ ...value, [scope]: on ? [...list, id] : list.filter(item => item !== id) }); setConsent(false); };
  const projects = [...new Set([...(options?.sessions.map(s => s.cwd) ?? []), ...value.projects])].sort();
  return <>
    <p className="lv-note">读取所选范围当天的对话文字，由 Loom 当前模型汇总成日报，不启动 Codex 执行</p>
    <label className="lv-field"><span>资料范围</span>
      <select className="lv-input" value={scope} disabled={disabled} onChange={event => { setScope(event.target.value as typeof scope); change({ ...value, projects: [], sessions: [] }); setConsent(false); }}>
        <option value="projects">指定项目（含之后的新会话）</option><option value="sessions">指定会话</option>
      </select><small>项目路径精确匹配，最多 10 个项目或 20 个会话</small></label>
    <div className="lv-actions"><button type="button" className="lv-btn" disabled={disabled || loading} onClick={() => void load()}>{loading ? '读取中…' : '读取今天的会话列表'}</button>
      <span className="lv-fine">只读名称和路径，保存授权后才读正文</span></div>
    {error && <p className="lv-error" role="alert">{error}</p>}
    <fieldset className="lv-checks"><legend>{scope === 'projects' ? '选择项目' : '选择会话'}</legend>
      {scope === 'projects' ? projects.map(p => <label key={p} className="lv-check"><input type="checkbox" disabled={disabled} checked={value.projects.includes(p)} onChange={event => choose(p, event.target.checked)} /><code>{p}</code></label>)
        : <>{(options?.sessions ?? []).map(s => <label key={s.id} className="lv-check"><input type="checkbox" disabled={disabled} checked={value.sessions.includes(s.id)} onChange={event => choose(s.id, event.target.checked)} /><span>{s.title}<small>{s.cwd}</small></span></label>)}
          {value.sessions.filter(id => !options?.sessions.some(s => s.id === id)).map(id => <label key={id} className="lv-check"><input type="checkbox" checked disabled={disabled} onChange={() => choose(id, false)} /><span>{id}<small>已保存的会话</small></span></label>)}</>}
      {!options && !value[scope].length && <p className="lv-fine">先读取列表，再勾选范围</p>}
      {options && !options.sessions.length && <p className="lv-fine">今天没有本机会话</p>}
      {options?.truncated && <p className="lv-fine">列表已达扫描上限，部分会话未列出</p>}
    </fieldset>
    <div className="lv-grid2">
      <label className="lv-field"><span>每天运行（北京时间）</span><input className="lv-input" type="time" required disabled={disabled} value={value.time} onChange={event => change({ ...value, time: event.target.value })} /></label>
      <label className="lv-field"><span>日报交付</span>
        <select className="lv-input" disabled={disabled} value={value.delivery} onChange={event => { change({ ...value, delivery: event.target.value as Codex['delivery'] }); setConsent(false); }}>
          <option value="none">只留在 Loom</option><option value="feishu">发到机器人私聊</option><option value="default">沿用产物交付设置</option>
        </select></label>
    </div>
    <p className="lv-fine">电脑和助手需要保持运行；当天错过的时间恢复后补跑一次，更早的日期不补跑</p>
    <label className="lv-check is-consent"><input type="checkbox" required disabled={disabled} checked={consent} onChange={event => setConsent(event.target.checked)} />
      <span>授权每天读取所选范围的当天对话，用于生成日报<small>文字会交给当前模型，并作为来源快照保存在本机；内部推理、工具输出和附件正文会被过滤</small></span></label>
  </>;
}

type DelegationKind = 'feishu' | 'codex' | 'summary';
const delegationKindName: Record<DelegationKind, string> = {
  feishu:'飞书群消息', codex:'Codex 日报', summary:'群聊总结',
};
export function DelegationKindPicker({ kinds, selected, choose, summaryOnly = false }: {
  kinds: DelegationKind[]; selected?: DelegationKind; choose(kind: DelegationKind): void; summaryOnly?: boolean;
}) {
  return <div className="lv-seg is-wide" role="radiogroup" aria-label="委托类型">{kinds.map(kind =>
    <button key={kind} type="button" role="radio" aria-checked={selected === kind} disabled={summaryOnly && kind !== 'summary'}
      onClick={() => choose(kind)}>{delegationKindName[kind]}</button>)}</div>;
}

function DelegationForm({ item, initialSummary, onClose }: { item?: LoomDelegation; initialSummary?: boolean; onClose: () => void }) {
  const { data, locked, refresh, notify, go } = useWorkspace();
  const mayEditGroup = data.workspace?.canManage !== false;
  const [summary, setSummary] = useState<SummaryDraft | null>(() => !item && (initialSummary || !mayEditGroup) && summaryEnabled() ? defaultSummary() : null);
  const summaries = useSummaries(!!summary);
  const chats = data.connection.chats.filter(chat => chat.listen === 'all');
  const [form, setForm] = useState<Form>(() => ({
    title: item?.title ?? '', description: item?.description ?? '', ...(item?.codex ? { codex: item.codex } : {}), ...(item?.meeting ? { meeting: item.meeting } : {}),
    chatIds: item?.chatIds ?? chats.slice(0, 1).map(chat => chat.chatId), keywords: item?.keywords ?? [],
    enabled: item?.enabled ?? true, mode: item?.mode ?? 'auto', revision: data.policyRevision, ...(!item ? { requestId: newRequestId() } : {}),
  }));
  const [keywords, setKeywords] = useState(item?.keywords.join('，') ?? ''), [consent, setConsent] = useState(false), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const ready = summary ? !!summaries.board && !!summary.time && summary.groups.length > 0 : mayEditGroup && form.title.trim() && (form.codex ? (form.codex.projects.length || form.codex.sessions.length) && consent : form.chatIds.length && (!form.meeting || consent));
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); if (busy || !ready) return;
    setBusy(true); setError('');
    if (summary) {
      try { await saveSummary(summary); notify('群聊总结已保存。'); onClose(); go('board'); }
      catch (value) { setError(message(value)); } finally { setBusy(false); }
      return;
    }
    const words = form.codex || form.meeting ? [] : [...new Set(keywords.split(/[,，、\n]/).map(word => word.trim()).filter(Boolean))];
    const body = { ...form, title: form.title.trim(), description: form.description?.trim() || undefined, keywords: words, ...(form.codex ? { codexConsent: consent } : {}), ...(form.meeting ? { meetingConsent: consent } : {}) };
    try {
      await api('/delegations' + (item ? '/' + enc(item.id) : ''), item ? 'PUT' : 'POST', body);
      notify('委托已保存，之后匹配的新消息才会创建任务。');
      await refresh();
      onClose();
    } catch (value) { setError(message(value)); } finally { setBusy(false); }
  };
  const setKind = (kind: 'feishu' | 'codex') => {
    setSummary(null); setConsent(false); setKeywords('');
    const { codex: _old, meeting: _meeting, ...rest } = form;
    setForm(kind === 'codex' ? { ...rest, chatIds: [], keywords: [], codex: { projects: [], sessions: [], time: '18:00', timezone: 'Asia/Shanghai', delivery: 'none' } }
      : { ...rest, chatIds: chats.slice(0, 1).map(chat => chat.chatId), keywords: [] });
  };
  return <Sheet kind="dialog" title={item ? '编辑委托' : '新建委托'} onClose={() => { if (!busy) onClose(); }}
    actions={<><button type="button" className="lv-btn" disabled={busy} onClick={onClose}>取消</button><span className="lv-grow" />
      <button type="submit" form="lv-delegation" className="lv-btn is-primary" disabled={busy || locked || !ready}>{busy ? '保存中…' : '保存委托'}</button></>}>
    <form id="lv-delegation" className="lv-form" onSubmit={event => void submit(event)}>
      {!item && <DelegationKindPicker kinds={['feishu', ...(data.workspace?.mode === 'group' ? [] : ['codex' as const]), ...(summaryEnabled() ? ['summary' as const] : [])]}
        selected={summary ? 'summary' : form.codex ? 'codex' : 'feishu'} summaryOnly={!mayEditGroup}
        choose={kind => { if (kind === 'summary') { setError(''); setSummary(summary ?? defaultSummary()); } else setKind(kind); }} />}
      {summary ? <SummaryFields draft={summary} change={setSummary} board={summaries.board} error={summaries.error} disabled={busy} /> : <>
      <label className="lv-field"><span>名称</span><input className="lv-input" required maxLength={100} value={form.title} placeholder="例如：整理我的工作记录" onChange={event => setForm({ ...form, title: event.target.value })} /></label>
      <label className="lv-field"><span>目标与边界</span><textarea className="lv-input" rows={3} maxLength={2000} value={form.description ?? ''} placeholder="何时介入、用哪些资料、交付什么" onChange={event => setForm({ ...form, description: event.target.value })} /><small>留空时用名称作为目标，不会因此扩大工具或资料权限</small></label>
      {form.codex ? <CodexFields value={form.codex} change={codex => setForm({ ...form, codex })} consent={consent} setConsent={setConsent} disabled={busy} /> : <>
        <fieldset className="lv-checks"><legend>关注的群</legend>
          {chats.length ? chats.map(chat => <label key={chat.chatId} className="lv-check"><input type="checkbox" checked={form.chatIds.includes(chat.chatId)}
            onChange={event => setForm({ ...form, chatIds: event.target.checked ? [...form.chatIds, chat.chatId] : form.chatIds.filter(id => id !== chat.chatId) })} /><span>{chat.name}</span></label>)
            : <p className="lv-fine">还没有接收全部消息的群，先在本机配置监听范围</p>}
        </fieldset>
        {!form.meeting && <details className="lv-details lv-delegation-optional" open={!!item?.keywords.length}>
          <summary>触发关键词（选填）</summary>
          <label className="lv-field"><span>关键词</span><input className="lv-input" maxLength={500} value={keywords} placeholder="工作记录，日报" onChange={event => setKeywords(event.target.value)} /><small>出现任意一个就进入评估；留空则按目标判断</small></label>
        </details>}
        {form.meeting && <>
          <p className="lv-note">仅录音：在原线程询问一次；任务授权成员回复“需要”才创建任务并转写。回复“取消”可终止；确认 24 小时有效。单份上限 80 MB / 2 小时，本群 24 小时最多 6 份。匿名说话人编号不代表真实身份。</p>
          <p className="lv-fine">转写服务：{data.recordings?.provider === 'local' ? '本机 SenseVoice' : `百炼 ${data.recordings?.model || 'qwen-audio-3.1-asr-flash-filetrans'}`}</p>
          {!data.recordings?.available && <p className="lv-note">本机转写组件尚未就绪，当前无法转写录音。</p>}
          <label className="lv-check is-consent"><input type="checkbox" required checked={consent} onChange={event => setConsent(event.target.checked)} />
            <span>授权在所选群询问任务授权成员，确认后{data.recordings?.provider === 'local' ? '本机转写' : '提交录音至百炼转写'}并交付原线程<small>本机临时音频处理后删除；{data.recordings?.provider !== 'local' ? '试点使用百炼私有临时上传空间，服务端临时文件按其 48 小时有效期管理。' : ''}转写文字保存在服务器，并交给当前模型整理纪要。暂停委托或撤销任务授权成员权限会阻止后续处理及交付；已提交的云端任务可能继续计算。</small></span></label>
        </>}
      </>}
      <div className="lv-grid2">
        <label className="lv-field"><span>匹配后</span><select className="lv-input" value={form.mode} onChange={event => setForm({ ...form, mode: event.target.value as Form['mode'] })}>
          <option value="auto">自动执行</option><option value="observe">仅观察</option></select></label>
        <label className="lv-check is-pad"><input type="checkbox" checked={form.enabled} onChange={event => setForm({ ...form, enabled: event.target.checked })} /><span>保存后立即启用</span></label>
      </div>
      </>}
      {error && <p className="lv-error" role="alert">{error}</p>}
    </form>
  </Sheet>;
}

export function Delegations({ create = false }: { create?: boolean | 'summary' } = {}) {
  const { data, locked, run, go, refresh, notify } = useWorkspace();
  const [editing, setEditing] = useState<LoomDelegation | 'new' | 'summary' | null>(create === 'summary' ? 'summary' : create ? 'new' : null);
  const [deleting, setDeleting] = useState<{ item: LoomDelegation; source: string; revision: number }>();
  const toggle = (item: LoomDelegation) => run(async () => (await api<{ message: string }>('/delegations/' + enc(item.id), 'PATCH', { enabled: !item.enabled, revision: data.policyRevision })).message);
  const runNow = (item: LoomDelegation) => run(async () => (await api<{ message: string }>(`/delegations/${enc(item.id)}/run`, 'POST', { revision: data.policyRevision })).message);
  const group = data.workspace?.group;
  const names = new Map(data.connection.chats.map(chat => [chat.chatId, chat.name]));
  if (group) names.set(group.chatId, group.name);
  const mayEdit = !locked && data.workspace?.canManage !== false;
  return <>
    <Panel className="lv-delegation-panel" title="已发布的委托">
      <section className="lv-delegation-group" aria-label="持续委托">
        <header><h3>持续委托 <span className="lv-count">{data.delegations.length}</span></h3>
          {group && <p className="lv-fine">{group.name}</p>}
        </header>
        {data.delegations.length ? <div className="lv-delegation-list">{data.delegations.map(item => {
          const last = item.runs?.[0];
          const source = item.codex ? 'Codex 日报 · 每天 ' + item.codex.time
            : item.scopes.map(scope => names.get(scope.chatId) ?? scope.name).join('、');
          return <DelegationRow key={item.id} title={item.title} source={source} enabled={item.enabled} unavailable={!item.available} disabled={!mayEdit}
            toggle={() => void toggle(item)} edit={() => setEditing(item)}>
            {item.description && <p>{item.description}</p>}
            <div className="lv-tags">
              <Pill>{item.mode === 'observe' ? '匹配后仅观察' : item.meeting ? '录音先询问 · 确认后执行' : '匹配后自动执行'}</Pill>
              {!item.codex && item.keywords.length > 0 && <Pill>关键词 {item.keywords.join(' / ')}</Pill>}
            </div>
            {last && <p className="lv-fine">{last.date} · {runStatus[last.status] ?? last.status}{last.messages !== undefined ? ` · ${last.sessions} 个会话 / ${last.messages} 条消息` : ''}{last.detail ? ` · ${last.detail}` : ''}</p>}
            <footer className="lv-delegation-entry-actions">
              <button type="button" className="lv-link" onClick={() => go('tasks', { delegation: item.id })}>任务 {item.taskIds.length}</button>
              <button type="button" className="lv-link" onClick={() => go('library', { delegation: item.id })}>交付物</button>
              {item.codex && <button type="button" className="lv-link" disabled={!mayEdit || !item.enabled || !item.available} onClick={() => void runNow(item)}>立即运行</button>}
              {data.workspace?.canManage !== false && <button type="button" className="lv-link is-danger" disabled={locked} aria-label={'删除' + item.title}
                onClick={() => setDeleting({ item, source, revision: data.policyRevision })}>删除委托</button>}
            </footer>
          </DelegationRow>;
        })}</div> : <p className="lv-fine">当前工作空间暂无持续委托。</p>}
      </section>
      <SummaryDelegations disabled={locked} openBoard={id => go('board', { delegation: id })} />
    </Panel>
    {editing && <DelegationForm item={typeof editing === 'string' ? undefined : editing} initialSummary={editing === 'summary'} onClose={() => setEditing(null)} />}
    {deleting && <RemoveDelegationDialog title="删除委托" name={deleting.item.title} context={deleting.source} disabled={!mayEdit}
      consequence="删除后，这条委托停止触发新任务。依赖它继续执行的任务会暂停，已有任务和交付物记录会保留。"
      close={() => setDeleting(undefined)} remove={async () => {
        const result = await api<{ message: string }>('/delegations/' + enc(deleting.item.id), 'DELETE', { revision: deleting.revision });
        await refresh(); notify(result.message);
      }} />}
  </>;
}

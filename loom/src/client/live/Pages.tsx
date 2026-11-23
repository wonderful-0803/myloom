import React, { useEffect, useState } from 'react';
import type { LoomSnapshot, LoomTask } from '../../../../src/app/loom-types';
import { api, decisionName, draftName, enc, modeName, needsYou, taskState, when } from './api';
import { WorkspaceContext, useWorkspace, type PageSpace, type LibraryView, type TaskView } from './context';
import { AssignedWorker, WorkerTeam } from './WorkerTeam';
import { Delivery } from './Delivery';
import { Empty, Facts, Panel, Pill } from './ui';
import { WorkspaceMode } from './WorkspaceMode';
import { GuideLauncher } from './UsageGuide';
import { employeeEnabled } from './EmployeeSetup';
import { memoryEnabled, PersonalMemoryPanel } from './Memory';
import { WorkbenchSetup, type WorkbenchStatus } from './WorkbenchSetup';

type Event = LoomSnapshot['events'][number];

function TaskRow({ task, origin }: { task: LoomTask; origin?: string }) {
  const { data, openTask } = useWorkspace();
  const state = taskState(task, data.paused);
  return <button type="button" className={'lv-row lv-task-row is-' + state.tone} onClick={() => openTask(task.id)}>
    <span className="lv-row-main"><strong>{task.title}</strong><Origin name={origin} />{task.specialist && <AssignedWorker worker={task.specialist} />}{task.summary && <span>{task.summary}</span>}</span>
    <Pill tone={state.tone}>{state.label}</Pill>
    <time>{when(task.updatedAt)}</time>
  </button>;
}

function Origin({ name }: { name?: string }) {
  return name ? <small className="lv-origin" aria-label={'来源群：' + name}>{name}</small> : null;
}

function eventLabel(event: Event, linked: boolean) {
  if (event.contextOnly) return '群讨论 · 仅作上下文';
  if (event.system) return '委托回执';
  if (event.action) return `助手指令 · ${event.action}`;
  if (linked) return '已关联任务';
  if (event.processing === 'evaluating') return '正在评估';
  if (event.processing === 'queued') return '等待评估';
  if (event.observed) return '仅观察 · 未执行';
  return event.decision ? decisionName[event.decision] ?? event.decision : '已接收';
}

function eventHeading(event: Event, data: LoomSnapshot) {
  const group = data.workspace?.group;
  const groupName = group?.chatId === event.chat ? group.name : data.connection.chats.find(chat => chat.chatId === event.chat)?.name;
  const chat = event.direct ? '机器人私聊' : groupName || event.chat;
  const name = event.actorName || (group && group.chatId === event.chat && !event.direct ? group.masters.find(person => person.id === event.actor)?.name : undefined) || event.actor;
  const sender = name && (/^ou_|^on_/.test(name) ? '姓名暂不可用' : name.startsWith('cli_') ? '机器人' : name);
  return [chat.startsWith('oc_') ? '飞书群聊' : chat, sender].filter(Boolean).join(' · ');
}

function EventRow({ event, origin }: { event: Event; origin?: string }) {
  const { data, openTask } = useWorkspace();
  const linked = (event.taskIds ?? []).flatMap(id => data.tasks.find(task => task.id === id) ?? []);
  const typeLabel = event.inputKind === 'attachment' ? '包含附件' : event.inputKind === 'thread-reply' ? '话题回复' : '';
  return <article className="lv-event">
    <header><strong>{eventHeading(event, data)}</strong><Pill tone={linked.length || event.decision === 'accept' ? 'run' : event.processing ? 'wait' : 'off'}>{eventLabel(event, linked.length > 0)}</Pill>
      {typeLabel && <Pill tone="off">{typeLabel}</Pill>}{event.batched && <Pill tone="off">同话题合并评估</Pill>}<time>{when(event.at)}</time></header>
    <Origin name={origin} /><p>{event.text}</p>
    {linked.map(task => <button type="button" key={task.id} className="lv-chip-link" onClick={() => openTask(task.id)}>
      {task.title} · {taskState(task, data.paused).label}<span aria-hidden="true">→</span>
    </button>)}
  </article>;
}

export function Overview() {
  const { data, go, openDoc } = useWorkspace();
  const open = data.tasks.filter(t => t.status === 'open' && !t.completed);
  const attention = data.tasks.filter(needsYou);
  const drafts = data.drafts.filter(d => d.status === 'ready');
  return <div className="lv-split lv-overview">
      <div className="lv-stack">
        <WorkerTeam />
        <Panel title="后台正在进行" aside={<button type="button" className="lv-link" onClick={() => go('tasks')}>全部任务 →</button>}>
          {open.length ? <div className="lv-list">{[...open].sort((a,b) => b.updatedAt-a.updatedAt).slice(0,8).map(task => <TaskRow key={task.id} task={task} />)}</div>
            : <Empty title="当前没有进行中的任务" />}
        </Panel>
        {(attention.length > 0 || drafts.length > 0) && <Panel title="需要你处理">
          <div className="lv-list">
            {attention.map(task => <TaskRow key={task.id} task={task} />)}
            {drafts.map(d => <button type="button" key={d.id} className="lv-row" onClick={() => openDoc(d.id)}>
              <span className="lv-row-main"><strong>{d.title}</strong><span>静默草稿，等你查看</span></span><Pill tone="accent">待查看</Pill><time>{when(d.at)}</time>
            </button>)}
          </div>
        </Panel>}
      </div>
      <div className="lv-stack">
        <Panel title="最近消息" aside={<button type="button" className="lv-link" onClick={() => go('inbox')}>全部消息</button>}>
          {data.events.length ? <div className="lv-events">{data.events.slice(0, 5).map(event => <EventRow key={event.id} event={event} />)}</div>
            : <Empty title="还没有收到消息" />}
        </Panel>
        <section className="lv-compact-mode" aria-label="自主处理"><strong>自主处理</strong>
          <span className="lv-fine">{modeName[data.mode]} · 已启用 {data.rules.filter(r => r.enabled).length} 条规则、{data.delegations.filter(d => d.enabled).length} 条委托</span>
          <button className="lv-link" onClick={() => go('delegations')}>调整</button>
        </section>
      </div>
    </div>;
}

const taskFilters: Record<TaskView, string> = { all: '全部', active: '进行中', attention: '需要处理', done: '已完成' };

type ListProps = { spaces: PageSpace[]; delegation: string | null; clearDelegation: () => void };
function DelegationFilter({ spaces, delegation, clearDelegation }: ListProps) {
  const rule = spaces[0]?.workspace.data.delegations.find(d => d.id === delegation);
  return delegation ? <p className="lv-filter">来自委托：{rule?.title ?? '当前委托'} <button type="button" className="lv-link" onClick={clearDelegation}>显示全部</button></p> : null;
}

export function Tasks({ view = 'all', ...list }: ListProps & { view?: TaskView }) {
  const [filter, setFilter] = useState<TaskView>(view), [query, setQuery] = useState('');
  const search = query.trim().toLowerCase();
  const tasks = list.spaces.flatMap(space => space.workspace.data.tasks.map(task => ({space, task})))
    .filter(({task}) => !list.delegation || task.ruleIds.includes(list.delegation))
    .filter(({task, space}) => (task.title + ' ' + task.description + ' ' + (space.label ?? '')).toLowerCase().includes(search))
    .filter(({task}) => filter === 'all' || (filter === 'active' && task.status === 'open' && !task.completed && !needsYou(task)) || (filter === 'attention' && needsYou(task)) || (filter === 'done' && (task.completed || task.status === 'ended')))
    .sort((a,b) => b.task.updatedAt - a.task.updatedAt);
  return <Panel>
    <div className="lv-toolbar">
      <div className="lv-seg" role="tablist">{(Object.keys(taskFilters) as TaskView[]).map(key =>
        <button type="button" role="tab" key={key} aria-selected={filter === key} onClick={() => setFilter(key)}>{taskFilters[key]}</button>)}</div>
      <input className="lv-input lv-search" type="search" aria-label="搜索任务" placeholder="搜索任务或群名" value={query} onChange={event => setQuery(event.target.value)} />
    </div>
    <DelegationFilter {...list} />
    {tasks.length ? <div className="lv-list">{tasks.map(({task, space}) =>
      <WorkspaceContext.Provider key={space.key + '/' + task.id} value={space.workspace}><TaskRow task={task} origin={space.label} /></WorkspaceContext.Provider>)}</div> : <Empty title="没有符合条件的任务" />}
  </Panel>;
}

export function Library({ view = 'reports', ...list }: ListProps & { view?: LibraryView }) {
  const [tab, setTab] = useState<LibraryView>(view), [query, setQuery] = useState('');
  const matches = (text: string, space: PageSpace) => (text + ' ' + (space.label ?? '')).toLowerCase().includes(query.trim().toLowerCase());
  const reports = list.spaces.flatMap(space => {
    const {tasks, artifacts} = space.workspace.data;
    return artifacts.filter(a => a.kind === 'task' && (!list.delegation || tasks.some(t => t.id === a.subject && t.ruleIds.includes(list.delegation!))))
      .map(report => ({space,report}));
  }).sort((a,b)=>Date.parse(b.report.at)-Date.parse(a.report.at));
  const drafts = list.spaces.flatMap(space => space.workspace.data.drafts.map(draft => ({space,draft})))
    .sort((a,b)=>Date.parse(b.draft.at)-Date.parse(a.draft.at));
  const sources = tab === 'sources' ? list.spaces.flatMap(space => {
    const {events, artifacts} = space.workspace.data;
    const linked = new Set(artifacts.flatMap(a => a.sources.map(s => s.triggerId)));
    return events.filter(e => (e.inputKind === 'attachment' || linked.has(e.id)) && matches(e.text,space)).map(event => ({event,space}));
  }).sort((a,b)=>Date.parse(b.event.at)-Date.parse(a.event.at)) : [];
  const visibleReports = reports.filter(({report,space})=>matches(report.title,space));
  const visibleDrafts = drafts.filter(({draft,space})=>matches(draft.title,space));
  return <Panel>
    <div className="lv-toolbar">
      <div className="lv-seg" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'sources'} onClick={() => setTab('sources')}>来源资料</button>
        <button type="button" role="tab" aria-selected={tab === 'reports'} onClick={() => setTab('reports')}>交付物 {reports.length}</button>
        <button type="button" role="tab" aria-selected={tab === 'drafts'} onClick={() => setTab('drafts')}>草稿 {drafts.length}</button>
        <button type="button" role="tab" aria-selected={tab === 'memory'} onClick={() => setTab('memory')}>个人记忆</button>
      </div>{tab !== 'memory' && <input type="search" className="lv-input lv-search" aria-label="搜索资料库" placeholder="搜索资料或群名" value={query} onChange={e => setQuery(e.target.value)} />}
    </div>
    {tab === 'reports' && <DelegationFilter {...list} />}
    {tab === 'sources' && (sources.length ? <div className="lv-events">{sources.map(({event,space}) =>
      <WorkspaceContext.Provider key={space.key+'/'+event.id} value={space.workspace}><EventRow event={event} origin={space.label} /></WorkspaceContext.Provider>)}</div> : <Empty title="没有符合条件的来源资料" />)}
    {tab === 'memory' && (memoryEnabled() ? <PersonalMemoryPanel /> : <Empty title="个人记忆待接入">此入口预留给本人长期记忆。</Empty>)}
    {tab === 'reports' && (visibleReports.length ? <div className="lv-list">{visibleReports.map(({report,space}) =>
      <button type="button" key={space.key+'/'+report.subject} className="lv-row" onClick={() => space.workspace.openDoc(report.subject)}>
        <span className="lv-row-main"><strong>{report.title}</strong><Origin name={space.label} /><span>v{report.version} · {report.author === 'human' ? '本人编辑' : '助手生成'}{report.filename ? ' · '+report.filename : ''}</span></span>
        <time>{when(report.at)}</time>
      </button>)}</div> : <Empty title={query ? '没有符合条件的报告' : '还没有报告'} />)}
    {tab === 'drafts' && (visibleDrafts.length ? <div className="lv-list">{visibleDrafts.map(({draft,space}) => {
      const {data, locked, run, openDoc, request = api} = space.workspace;
      const ready = data.artifacts.some(a => a.subject === draft.id);
      const discard = () => run(async () => (await request<{message:string}>(`/drafts/${enc(draft.id)}`, 'POST', {action:'discard'})).message);
      return <div className="lv-row is-static" key={space.key+'/'+draft.id}>
        <span className="lv-row-main"><strong>{draft.title}</strong><Origin name={space.label} /><span>{draftName[draft.status] ?? draft.status}</span></span>
        {ready ? <button type="button" className="lv-btn" onClick={() => openDoc(draft.id)}>查看</button>
          : <button type="button" className="lv-btn" disabled={locked} onClick={() => void discard()}>{['queued','running'].includes(draft.status) ? '取消起草' : '忽略'}</button>}
        <time>{when(draft.at)}</time>
      </div>;
    })}</div> : <Empty title="没有符合条件的草稿" />)}
  </Panel>;
}

export function Inbox() {
  const { data, go } = useWorkspace();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('全部');
  const events = data.events.filter(e => (filter === '全部' || (filter === '仅观察' ? e.observed : !!e.taskIds?.length)) && (e.text + ' ' + eventHeading(e, data)).toLowerCase().includes(query.trim().toLowerCase()));
  return <Panel note={<>当前自主处理：{modeName[data.mode]}。查看消息不会启动模型或任务。<button type="button" className="lv-link" onClick={() => go('delegations')}>调整</button></>}
    aside={<input className="lv-input lv-search" type="search" aria-label="搜索消息" placeholder="搜索消息" value={query} onChange={event => setQuery(event.target.value)} />}>
    <div role="tablist" className="lv-seg">{['全部','已关联任务','仅观察'].map(f => <button role="tab" aria-selected={filter === f} key={f} onClick={() => setFilter(f)}>{f}</button>)}</div>
    {events.length ? <div className="lv-events">{events.map(event => <EventRow key={event.id} event={event} />)}</div> : <Empty title="没有消息" />}
  </Panel>;
}

const settingsSections = ['通用', '运行模式', '机器人与连接', '产物交付', '监听与服务'] as const;
type SettingsSection = typeof settingsSections[number];

export function Settings() {
  const { data, locked, run, refresh, go } = useWorkspace();
  const [section, setSection] = useState<SettingsSection>('通用');
  const [mailbox, setMailbox] = useState('');
  const [workbench, setWorkbench] = useState<WorkbenchStatus | null>(null);
  useEffect(() => {
    if (employeeEnabled() || section !== '机器人与连接') return;
    const abort = new AbortController();
    void api<WorkbenchStatus>('/workbench/status', 'GET', undefined, abort.signal)
      .then(value => { if (!abort.signal.aborted) setWorkbench(value); }, () => {});
    return () => abort.abort();
  }, [section]);
  const group = data.workspace?.mode === 'group', c = data.connection;
  return <div className="lv-settings">
    <nav className="lv-settings-nav" aria-label="设置分类">
      {settingsSections.map(name => <button key={name} type="button" aria-current={name === section ? 'page' : undefined}
        onClick={() => setSection(name)}>{name}</button>)}
    </nav>
    <label className="lv-settings-picker">设置分类
      <select className="lv-input" value={section} onChange={e => setSection(e.target.value as SettingsSection)}>
        {settingsSections.map(name => <option key={name}>{name}</option>)}
      </select>
    </label>
    <section className="lv-settings-detail" aria-label={section}>
      {section === '通用' && <Panel title={section}>
        <Facts items={[[group ? '当前工作群' : '工作空间', group ? data.workspace?.group?.name || c.chats[0]?.name : '个人工作空间'],
          ['自主处理', <button key="policy" className="lv-link" onClick={() => go('delegations')}>{modeName[data.mode]} · 调整</button>]]} />
        {employeeEnabled() && <div className="lv-setting-row"><strong>首次使用引导</strong><GuideLauncher /></div>}
        {!group && <div className="lv-setting-row"><strong>个人设备</strong><div className="lv-actions">
          <button className="lv-btn" onClick={() => go('codex')}>Codex 历史</button>
          <button className="lv-btn" onClick={() => go('sync')}>跨设备接续</button></div></div>}
      </Panel>}
      {section === '运行模式' && <WorkspaceMode key={data.workspace?.mode ?? 'personal'} />}
      {section === '机器人与连接' && <>
        <Panel title={section}>
          <Facts items={[[ '飞书机器人', c.name ], ['执行模型', data.model], ['邮件服务', group ? '仅个人模式可用' : c.mailProvider === '163' ? '163 邮箱' : '飞书企业邮箱']]} />
          {employeeEnabled() && <a className="lv-link" href="?setup=1">查看机器人绑定 →</a>}
          {!group && <div className="lv-actions"><button className="lv-btn" disabled={locked} onClick={() => void run(async () => {
            setMailbox((await api<{ message: string }>('/mail/connection', 'POST', {})).message);
          })}>验证邮箱连接</button>{mailbox && <span role="status">{mailbox}</span>}</div>}
          <details className="lv-details"><summary>技术详情</summary>
            <Facts items={[[data.identity ? '当前飞书 UID' : '当前管理员', data.identity?.uid ?? data.workspace?.operator ?? ''],
              ['App ID', <code key="id">{c.appId}</code>], ['受控起草', group ? '使用共享任务与报告' : c.draftsEnabled ? '已启用' : '未启用'],
              ['卡片按钮', c.cardsEnabled ? '已启用' : '未启用，文字入口可用']]} />
          </details>
        </Panel>
        {workbench && <WorkbenchSetup initial={workbench} />}
      </>}
      {section === '产物交付' && <Panel title={section}>
        {group ? <p>报告定稿发回原群话题，版本和投递记录保存在工作空间。</p> : <Delivery setting={data.delivery} disabled={locked} save={async (mode, revision, mailboxKey) => {
          await api('/delivery', 'PUT', { mode, revision, ...(mailboxKey ? { mailboxKey } : {}) }); await refresh();
        }} />}
        <details className="lv-details"><summary>最近飞书回执</summary>
          {data.deliveries.length ? <ul className="lv-receipts">{data.deliveries.slice(0,10).map(d =>
            <li key={d.id}><strong>{d.action}</strong><span>{d.status === 'sent' ? '已发送' : d.status} · {when(d.at)}</span></li>)}</ul> : <p>暂无回执</p>}
        </details>
      </Panel>}
      {section === '监听与服务' && <Panel title={section}>
        <ul className="lv-receipts">
          <li><strong>机器人私聊</strong><span>{group ? '仅个人模式可用' : '本人消息'}</span></li>
          {c.chats.map(chat => <li key={chat.chatId}><strong>{chat.name}</strong><span>{chat.listen === 'all' ? '接收全部消息' : '仅处理 @ 机器人'}</span></li>)}
        </ul>
        <div className="lv-health">{c.health.map(h => <Pill key={h.id} tone={h.state === 'ready' ? 'done' : h.state === 'error' ? 'attn' : 'off'}>{h.id} · {h.state}</Pill>)}</div>
      </Panel>}
    </section>
  </div>;
}

import React, { useEffect, useId, useRef, useState } from 'react';
import type { LoomCatalogSource, LoomSnapshot, LoomTask, LoomTaskRow } from '../../../../src/app/loom-types';
import { Icon } from '../components/Icon';
import { api, decisionName, draftName, enc, modeName, needsYou, taskState, when } from './api';
import { RecordWorkspaceContext, useWorkspace, type PageSpace, type LibraryView, type TaskView } from './context';
import { readPage } from './catalog';
import { AssignedWorker } from './WorkerTeam';
import { Delivery, deliveryStatus } from './Delivery';
import { Alert, Empty, Facts, Panel, Pill, Sheet } from './ui';
import { WorkspaceMode } from './WorkspaceMode';
import { AutomationSettings } from './AutomationSettings';
import { PersonalAgentSettings, isPersonalAgentSettingsHash, personalAgentSettingsHash, personalAgentSettingsTitle } from './PersonalAgentSettings';
import type { ApiScope } from './api';
import { GuideLauncher } from './UsageGuide';
import { ReleaseAbout } from './Releases';
import { employeeEnabled } from './EmployeeSetup';
import { memoryEnabled, PersonalMemoryPanel } from './Memory';
import { WorkspaceMemories, WorkspaceMemoryPanel } from './WorkspaceMemory';
import { GroupHistoryButton, GroupHistoryMessages } from './GroupHistory';
import { WorkbenchSetup, type WorkbenchStatus } from './WorkbenchSetup';
import { summaryEnabled } from './SummaryRuns';
import './workspace.css';
import './library.css';
import { frequencyNames } from '../../../../src/work-frequency';

type Event = LoomSnapshot['events'][number];

function TaskRow({ task, origin, paused = false, compact = false, open }: { task: LoomTaskRow; origin?: string; paused?: boolean; compact?: boolean; open(): void }) {
  const state = taskState(task, paused);
  const step = task.intervention?.nextStep;
  const next = task.awaitingDeadline ? '请确认开工时间' : step && 'prompt' in step ? step.prompt : step?.kind === 'continue' ? '还差最终结果' : step?.kind === 'retry' ? '可以用已有资料重试' : undefined;
  const excerpt = needsYou(task) ? next : task.summary;
  return <button type="button" className={'lv-row lv-task-row is-' + state.tone} onClick={open}>
    <span className="lv-row-main">
      <strong>{task.title}</strong>
      <Origin name={origin} />
      {!compact && task.summaryRun && <Pill>定时委托</Pill>}
      {task.specialist && (!compact || (!task.summary && !task.summaryRun)) && <AssignedWorker worker={task.specialist} />}
      {compact && task.summaryRun ? <span>{['定时委托', excerpt].filter(Boolean).join(' · ')}</span> : excerpt && <span>{excerpt}</span>}
    </span>
    <Pill tone={state.tone}>{state.label}</Pill>
    <time>{when(task.updatedAt)}</time>
  </button>;
}

function Origin({ name }: { name?: string }) {
  return name ? <small className="lv-origin" aria-label={'来源群：' + name}>{name}</small> : null;
}

function eventLabel(event: Event, linked: boolean) {
  if (event.requestFeedback) return ({ accepted: '已接单', clarification: '待补充', permission: '权限不足', incomplete: '待明确需求', unavailable: '暂时无法处理' })[event.requestFeedback.kind];
  if (event.receivedDeadline) return '已收到';
  if (event.importedHistory) return '历史补读 · 仅作上下文';
  if (event.contextOnly) return '群讨论 · 仅作上下文';
  if (event.system) return '委托回执';
  if (event.action) return `助手指令 · ${event.action}`;
  if (linked) return '已关联任务';
  if (event.workSignal && event.decision === 'ignore') return '工作信号 · 待授权';
  if (event.explicitRequest && event.decision === 'ignore') return '明确请求 · 未接单';
  if (event.processing === 'evaluating') return '正在评估';
  if (event.processing === 'queued') return '等待评估';
  if (event.observed) return '仅观察 · 未执行';
  return event.decision ? decisionName[event.decision] ?? event.decision : '已接收';
}

type EventWorkspace = Pick<PageSpace['workspace'], 'openTask'> & { data: Pick<LoomSnapshot, 'workspace' | 'paused'> & {
  tasks: LoomTaskRow[]; connection?: LoomSnapshot['connection'];
} };
function eventHeading(event: Event, data: Pick<EventWorkspace['data'], 'workspace' | 'connection'>, compact = false) {
  const group = data.workspace?.group;
  const groupName = group?.chatId === event.chat ? group.name : data.connection?.chats.find(chat => chat.chatId === event.chat)?.name;
  const chat = event.direct ? '机器人私聊' : groupName || event.chat;
  const name = event.actorName || (group && group.chatId === event.chat && !event.direct ? group.masters.find(person => person.id === event.actor)?.name : undefined) || event.actor;
  const sender = name && (/^ou_|^on_/.test(name) ? '姓名暂不可用' : name.startsWith('cli_') ? '机器人' : name);
  if (compact && !event.direct && group?.chatId === event.chat && sender) return sender;
  return [chat.startsWith('oc_') ? '飞书群聊' : chat, sender].filter(Boolean).join(' · ');
}

function EventRow({ event, origin, compact = false }: { event: Event; origin?: string; compact?: boolean }) {
  return <EventContent event={event} origin={origin} compact={compact} workspace={useWorkspace()} />;
}
function EventContent({ event, origin, compact = false, workspace: { data, openTask } }: {
  event: Event; origin?: string; compact?: boolean; workspace: EventWorkspace;
}) {
  const linked = (event.taskIds ?? []).flatMap(id => data.tasks.find(task => task.id === id) ?? []);
  const typeLabel = event.inputKind === 'attachment' ? '包含附件' : event.inputKind === 'thread-reply' ? '话题回复' : '';
  return <article className="lv-event">
    <header>
      <div className="lv-event-byline"><strong>{eventHeading(event, data, compact)}</strong><Pill tone={event.requestFeedback?.kind === 'clarification' ? 'wait' : linked.length || event.decision === 'accept' ? 'run' : event.processing || event.workSignal ? 'wait' : 'off'}>{eventLabel(event, linked.length > 0)}</Pill>
        {!compact && typeLabel && <Pill tone="off">{typeLabel}</Pill>}{!compact && event.batched && <Pill tone="off">同话题合并评估</Pill>}
      </div>
      <time dateTime={event.at}>{when(event.at)}</time>
    </header>
    <Origin name={origin} /><p>{event.text}</p>
    {event.requestFeedback && event.requestFeedback.kind !== 'accepted' && <p>{event.requestFeedback.text}</p>}
    {(compact ? linked.slice(0, 1) : linked).map(task => <button type="button" key={task.id} className="lv-chip-link" onClick={() => openTask(task.id)}>
      {task.title} · {taskState(task, data.paused).label}<span aria-hidden="true">→</span>
    </button>)}
  </article>;
}

function WorkspaceTasks() {
  const { data, go, openDoc, openTask } = useWorkspace();
  const [expanded, setExpanded] = useState<'attention' | 'running'>();
  const tasks = [...data.tasks].sort((a, b) => b.updatedAt - a.updatedAt);
  const attention = tasks.filter(needsYou);
  const active = tasks.filter(task => task.status === 'open' && !task.completed && !task.deadlinePending && !needsYou(task));
  const drafts = data.drafts.filter(draft => draft.status === 'ready').sort((a, b) => b.at.localeCompare(a.at));
  const rows = (items: LoomTask[]) => items.map(task =>
    <TaskRow key={'task:' + task.id} task={task} paused={data.paused} compact open={() => openTask(task.id)} />);
  const pending = [...rows(attention), ...drafts.map(draft =>
    <button type="button" key={'draft:' + draft.id} className="lv-row lv-task-row is-attn" onClick={() => openDoc(draft.id)}>
      <span className="lv-row-main"><strong>{draft.title}</strong><span>静默草稿</span></span><Pill tone="accent">待查看</Pill><time>{when(draft.at)}</time>
    </button>)];
  function list(items: React.ReactNode[], section: NonNullable<typeof expanded>) {
    const open = expanded === section;
    return <><div className="lv-list">{open ? items : items.slice(0, 5)}</div>
      {items.length > 5 && <button type="button" className="lv-link lv-workspace-show-tasks" aria-expanded={open}
        onClick={() => setExpanded(open ? undefined : section)}>{open ? '收起' : '显示其余 ' + (items.length - 5) + ' 项'}</button>}</>;
  }
  return <>
    {pending.length ? <Panel title={<>需要你处理 <span className="lv-count">{pending.length}</span></>} className="lv-focus-attention">{list(pending, 'attention')}</Panel>
      : <p className="lv-focus-clear"><span aria-hidden="true" /> 暂时没有需要你处理的事项</p>}
    <section className="lv-focus-section">
      <div className="lv-focus-heading"><h2>后台推进中</h2><button type="button" className="lv-link" onClick={() => go('tasks')}>全部任务 ›</button></div>
      <Panel className="lv-focus-running">{active.length ? list(rows(active), 'running') : <Empty title="现在没有进行中的任务" />}</Panel>
    </section>
  </>;
}

export function Overview() {
  const { data, go } = useWorkspace();
  return <div className="lv-focus">
    <WorkspaceTasks />
    <div className="lv-focus-shortcuts">
      {summaryEnabled() && <button type="button" className="lv-link" onClick={() => go('board')}>打开个人看板 ›</button>}
      <WorkspaceMemoryPanel compact />
      <button type="button" className="lv-link" onClick={() => go('settings', { view: 'automation' })}>
        {data.paused ? '后台已暂停' : modeName[data.mode]}{data.mode !== 'off' && data.automation.workFrequency && ' · 工作频率 ' + frequencyNames[data.automation.workFrequency]} ›
      </button>
      <button type="button" className="lv-link" onClick={() => go('delegations')}>持续委托 ›</button>
      {data.workspace?.historyAvailable && data.workspace.group && <GroupHistoryButton />}
    </div>
    <details className="lv-focus-messages">
      <summary>最近消息</summary>
      <Panel className="lv-workspace-messages">
        {data.events.length ? <div className="lv-events">{data.events.slice(0, 3).map(event => <EventRow key={event.id} event={event} compact />)}</div>
          : <Empty title="还没有收到消息" />}
        <button type="button" className="lv-link" onClick={() => go('inbox')}>全部消息 ›</button>
      </Panel>
    </details>
  </div>;
}

const taskFilters: Record<TaskView, string> = { all: '全部', active: '进行中', attention: '需要处理', done: '已完成' };
function inTaskView(task: LoomTaskRow, view: TaskView) {
  if (view === 'all') return true;
  if (view === 'attention') return needsYou(task);
  if (view === 'done') return task.completed || task.status === 'ended';
  return task.status === 'open' && !task.completed && !task.deadlinePending && !needsYou(task);
}

type ListProps = { spaces: PageSpace[]; delegation: string | null; clearDelegation: () => void; more?: { loading: boolean; load(): void } };
function MoreRecords({ more }: Pick<ListProps, 'more'>) {
  return more ? <div className="lv-actions"><button type="button" className="lv-btn" disabled={more.loading}
    onClick={more.load}>加载更多记录</button></div> : null;
}
function DelegationFilter({ spaces, delegation, clearDelegation }: ListProps) {
  const rule = spaces[0]?.workspace.data.delegations.find(d => d.id === delegation);
  return delegation ? <p className="lv-filter">来自委托：{rule?.title ?? '当前委托'} <button type="button" className="lv-link" onClick={clearDelegation}>显示全部</button></p> : null;
}

export function Tasks({ view = 'all', summary = [], openSummary, ...list }: ListProps & { view?: TaskView; summary?: LoomTask[]; openSummary?(id: string): void }) {
  const [filter, setFilter] = useState<TaskView>(view), [query, setQuery] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const keyword = query.trim();
  const search = keyword.toLowerCase();
  const tasks = [...list.spaces.flatMap(space => space.workspace.data.tasks.map(task => ({
    task, key:space.key + '/' + task.id, label:space.label, paused:space.workspace.data.paused, open:() => space.workspace.openTask(task.id),
  }))), ...summary.map(task => ({ task,key:task.id,label:task.summaryRun!.groups.map(group => group.name).join('、'),
    paused:false,open:() => openSummary?.(task.summaryRun!.id) }))]
    .filter(({task}) => !list.delegation || task.ruleIds.includes(list.delegation))
    .filter(({task, label}) => (task.title + ' ' + task.description + ' ' + (label ?? '')).toLowerCase().includes(search))
    .sort((a,b) => b.task.updatedAt - a.task.updatedAt);
  const current = tasks.filter(({task}) => inTaskView(task,filter));
  return <section className="lv-record-view">
    <div className="lv-toolbar">
      <div className="lv-seg" role="tablist" aria-label="任务状态">{(Object.keys(taskFilters) as TaskView[]).map(key =>
        <button type="button" role="tab" key={key} aria-selected={filter === key} onClick={() => setFilter(key)}>{taskFilters[key]}
          <small>{tasks.filter(({task}) => inTaskView(task,key)).length}</small></button>)}</div>
      <input ref={searchInput} className="lv-input lv-search" type="search" aria-label="搜索任务" placeholder="搜索任务或群名" value={query} onChange={event => setQuery(event.target.value)} />
    </div>
    <DelegationFilter {...list} />
    <Panel className="lv-list-surface">{current.length ? <div className="lv-list">{current.map(({task,key,label,paused,open}) =>
      <TaskRow key={key} task={task} origin={label} paused={paused} open={open} />)}</div> :
      <Empty title="没有符合条件的任务" action={keyword && <button type="button" className="lv-btn" onClick={() => {
        setQuery('');
        searchInput.current?.focus();
      }}>清空搜索</button>}>
        {keyword && <>搜索关键词「<bdi className="lv-task-search-keyword">{keyword}</bdi>」</>}
      </Empty>}</Panel>
    <MoreRecords more={list.more} />
  </section>;
}

function LibraryTabs<T extends string>({ label, tabs, active, panel, select }: {
  label: string; tabs: { id: T; label: string; count?: number; disabled?: boolean }[]; active: T; panel: string; select(id: T): void;
}) {
  return <div className="lv-library-segments" role="tablist" aria-label={label} onKeyDown={event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const available = tabs.filter(tab => !tab.disabled);
    const current = available.findIndex(tab => tab.id === active);
    const step = event.key === 'ArrowLeft' ? -1 : 1;
    const next = available[event.key === 'Home' ? 0 : event.key === 'End' ? available.length - 1
      : (current + step + available.length) % available.length];
    if (!next) return;
    event.preventDefault();
    select(next.id);
    document.getElementById(panel + '-' + next.id)?.focus();
  }}>
    {tabs.map(tab => <button key={tab.id} type="button" role="tab" id={panel + '-' + tab.id} aria-controls={panel}
      aria-selected={active === tab.id} tabIndex={active === tab.id ? 0 : -1} disabled={tab.disabled} onClick={() => select(tab.id)}>
      {tab.label}{tab.count !== undefined && <small>{tab.count}</small>}
    </button>)}
  </div>;
}

function LibraryRow({ title, version, origin, status, hash, at, pending, open, action }: {
  title: string; version?: string; origin?: string; status?: string; hash?: string; at: string;
  pending?: boolean; open?: () => void; action?: React.ReactNode;
}) {
  const content = <>
    <span className={'lv-library-dot' + (pending ? ' is-pending' : '')} aria-hidden="true" />
    <span className="lv-library-record">
      <span className="lv-library-record-title"><span>{title}</span>{version && <Pill>{version}</Pill>}</span>
      <span className="lv-library-record-meta">
        <Origin name={origin} />{status && <span>{status}</span>}{hash && <code>#{hash.slice(0, 8)}</code>}
      </span>
    </span>
    <span className="lv-library-record-end">
      <time dateTime={at}>{when(at)}</time>{open && <Icon name="chevron" size={14} />}
    </span>
  </>;
  return open
    ? <button type="button" className="lv-row lv-library-row" onClick={open}>{content}</button>
    : <div className="lv-row lv-library-row is-static">{content}{action}</div>;
}

type MemoryScope = 'workspace' | 'personal';

type SourceState = { checkedAt: number; rows: LoomCatalogSource[]; failed?: boolean };
function CatalogSources({ space, save }: { space: PageSpace; save: React.Dispatch<React.SetStateAction<Record<string, SourceState>>> }) {
  const { key, checkedAt, workspace: { request } } = space;
  useEffect(() => {
    if (!request || checkedAt === undefined) return;
    const controller = new AbortController();
    const update = (rows: LoomCatalogSource[], failed = false) => {
      if (!controller.signal.aborted) save(previous => ({ ...previous, [key]: { checkedAt, rows, failed } }));
    };
    void readPage<LoomCatalogSource[]>(request, '/catalog/sources', controller.signal).then(rows => update(rows), () => update([], true));
    return () => controller.abort();
  }, [key, request, checkedAt, save]);
  useEffect(() => () => save(previous => {
    const next = { ...previous }; delete next[key]; return next;
  }), [key, save]);
  return null;
}

export function Library({ view = 'reports', workspaceKey, renderMemoryExample, ...list }: ListProps & {
  view?: LibraryView; workspaceKey: string; renderMemoryExample?: (scope: MemoryScope, query: string) => React.ReactNode;
}) {
  const [tab, setTab] = useState<LibraryView>(view), [query, setQuery] = useState('');
  const [memoryScope, setMemoryScope] = useState<MemoryScope>('workspace');
  const [sourceKey, setSourceKey] = useState<string>();
  const [groupSources, setGroupSources] = useState<Record<string, SourceState>>({});
  const panelId = useId(), memoryId = useId();
  const search = query.trim().toLowerCase();
  const matches = (text: string, space: PageSpace) => (text + ' ' + (space.label ?? '')).toLowerCase().includes(search);
  const activeSpace = list.spaces.find(space => space.key === workspaceKey || space.key === 'current');
  const workspaceAvailable = activeSpace?.workspace.data.workspace?.memoryAvailable === true;
  const personalAvailable = !!renderMemoryExample || memoryEnabled();
  const activeMemory = workspaceAvailable && (!personalAvailable || memoryScope === 'workspace') ? 'workspace' : 'personal';
  const reports = list.spaces.flatMap(space => {
    const { tasks, artifacts } = space.workspace.data;
    return artifacts.filter(a => a.kind === 'task' && (!list.delegation || tasks.some(t => t.id === a.subject && t.ruleIds.includes(list.delegation!))))
      .map(report => ({ space, report }));
  }).sort((a, b) => Date.parse(b.report.at) - Date.parse(a.report.at));
  const drafts = list.spaces.flatMap(space => space.workspace.data.drafts.map(draft => ({ space, draft, artifact: space.workspace.data.artifacts.find(a => a.subject === draft.id) })))
    .sort((a, b) => Date.parse(b.draft.at) - Date.parse(a.draft.at));
  const legacySources = (data: LoomSnapshot) => {
    const linked = new Map(data.artifacts.flatMap(a => a.sources.map(s => [s.triggerId, s.hash] as const)));
    return data.events.filter(event => event.inputKind === 'attachment' || linked.has(event.id))
      .map(event => ({ event, hash: linked.get(event.id) }));
  };
  const sourceSpaces = list.spaces.filter(space => space.checkedAt !== undefined);
  const sources = list.spaces.flatMap(space => {
    const data = space.workspace.data;
    const group = groupSources[space.key];
    const rows = 'events' in data ? legacySources(data) : group?.checkedAt === space.checkedAt ? group?.rows ?? [] : [];
    return rows.map(row => ({ ...row, space, key: space.key + '/' + row.event.id }));
  }).sort((a, b) => Date.parse(b.event.at) - Date.parse(a.event.at));
  const sourcesPending = sourceSpaces.some(space => groupSources[space.key]?.checkedAt !== space.checkedAt);
  const sourcesFailed = sourceSpaces.some(space => groupSources[space.key]?.checkedAt === space.checkedAt && groupSources[space.key]?.failed);
  const visibleReports = search ? reports.filter(({ report, space }) => matches([report.title, report.filename].join(' '), space)) : reports;
  const visibleDrafts = search ? drafts.filter(({ draft, artifact, space }) => matches([draft.title, artifact?.filename].join(' '), space)) : drafts;
  const visibleSources = search ? sources.filter(({ event, space }) => matches(event.text + ' ' + eventHeading(event, space.workspace.data), space)) : sources;
  const selectedSource = sources.find(source => source.key === sourceKey);
  const tabs: { id: LibraryView; label: string; count?: number }[] = [
    { id: 'reports', label: '交付物', count: reports.length }, { id: 'sources', label: '来源原件', count: !sourceSpaces.length || (tab === 'sources' && !sourcesPending) ? sources.length : undefined },
    { id: 'drafts', label: '草稿', count: drafts.length }, { id: 'memory', label: '记忆' },
  ];
  return <section className="lv-record-view lv-library">
    {tab === 'sources' && sourceSpaces.map(space => <CatalogSources key={space.key} space={space} save={setGroupSources} />)}
    <div className="lv-library-toolbar">
      <LibraryTabs<LibraryView> label="资料类型" tabs={tabs} active={tab} panel={panelId} select={setTab} />
      <label className="lv-library-search"><Icon name="search" size={15} />
        <input type="search" aria-label="搜索资料库" placeholder={tab === 'memory' ? '搜索记忆…' : tab === 'sources' ? '搜索来源或群名…' : '搜索文件名或群名…'}
          value={query} onChange={event => setQuery(event.target.value)} />
      </label>
    </div>
    {tab === 'reports' && <DelegationFilter {...list} />}
    <div role="tabpanel" id={panelId} aria-labelledby={panelId + '-' + tab} className="lv-library-pane">
      {tab === 'memory' ? <>
        <div className="lv-library-toolbar lv-library-memory-toolbar">
          <LibraryTabs<MemoryScope> label="记忆范围" tabs={[
            { id: 'workspace', label: '群工作空间记忆', disabled: !workspaceAvailable },
            { id: 'personal', label: '个人私有记忆', disabled: !personalAvailable },
          ]} active={activeMemory} panel={memoryId} select={setMemoryScope} />
          <span className="lv-library-context">{activeMemory === 'workspace' ? activeSpace?.label : personalAvailable ? '仅本人可见' : ''}</span>
        </div>
        <div role="tabpanel" id={memoryId} aria-labelledby={memoryId + '-' + activeMemory}>
          {renderMemoryExample ? renderMemoryExample(activeMemory, search) : activeMemory === 'workspace' && activeSpace ? <RecordWorkspaceContext.Provider key={activeSpace.key} value={{ ...activeSpace.workspace, data: { workspace: activeSpace.workspace.data.workspace, paused: activeSpace.workspace.data.paused } }}>
            <WorkspaceMemories query={query} />
          </RecordWorkspaceContext.Provider> : personalAvailable ? <PersonalMemoryPanel query={query} /> : <Panel className="lv-list-surface"><Empty title="当前工作空间暂无可用记忆" /></Panel>}
        </div>
      </> : <Panel className="lv-list-surface">
        {tab === 'sources' && sourcesPending && <p role="status">正在读取来源原件…</p>}
        {tab === 'sources' && sourcesFailed && <Alert tone="error">部分来源原件暂时无法读取。</Alert>}
        {tab === 'sources' && (visibleSources.length ? <div className="lv-list">{visibleSources.map(({ event, space, key, hash }) =>
          <LibraryRow key={key} title={event.text.trim().split('\n', 1)[0] || '飞书消息'} version="原件" origin={space.label}
            status={hash ? '已被引用' : event.inputKind === 'attachment' ? '附件' : undefined} hash={hash} at={event.at} open={() => setSourceKey(key)} />
        )}</div> : !sourcesPending && <Empty title={search ? '没有符合条件的来源原件' : '还没有来源原件'} />)}
        {tab === 'reports' && (visibleReports.length ? <div className="lv-list">{visibleReports.map(({ report, space }) => {
          const receipt = space.workspace.data.resultDeliveries.find(row => row.ticketId === report.subject && row.version === report.version);
          const title = report.filename && !/^result\.(txt|md|docx)$/i.test(report.filename) ? report.filename : report.title;
          return <LibraryRow key={space.key + '/' + report.subject} title={title} version={`v${report.version}`}
            origin={space.label} status={receipt ? deliveryStatus(receipt.status) : report.author === 'human' ? '本人编辑' : '助手生成'}
            pending={receipt && ['queued', 'sending', 'unknown', 'blocked'].includes(receipt.status)}
            hash={report.hash} at={report.at} open={() => space.workspace.openDoc(report.subject)} />;
        })}</div> : <Empty title={search ? '没有符合条件的交付物' : '还没有交付物'} />)}
        {tab === 'drafts' && (visibleDrafts.length ? <div className="lv-list">{visibleDrafts.map(({ draft, artifact, space }) => {
          const { locked, run, openDoc, request = api } = space.workspace;
          const running = ['queued', 'running'].includes(draft.status);
          const discard = () => run(async () => (await request<{ message: string }>(`/drafts/${enc(draft.id)}`, 'POST', { action: 'discard' })).message);
          return <LibraryRow key={space.key + '/' + draft.id} title={draft.title} version={artifact ? `v${artifact.version}` : '草稿'}
            origin={space.label} status={draftName[draft.status] ?? draft.status} pending={running || draft.status === 'ready'}
            hash={artifact?.hash} at={draft.at} open={artifact ? () => openDoc(draft.id) : undefined}
            action={!artifact && <button type="button" className="lv-btn" disabled={locked} onClick={() => void discard()}>{running ? '取消起草' : '忽略'}</button>} />;
        })}</div> : <Empty title={search ? '没有符合条件的草稿' : '还没有草稿'} />)}
      </Panel>}
    </div>
    {(tab === 'reports' || tab === 'drafts') && <MoreRecords more={list.more} />}
    {tab === 'sources' && selectedSource && (
      <Sheet className="lv-library-sheet" title="来源原件" eyebrow={selectedSource.space.label} onClose={() => setSourceKey(undefined)}>
        <EventContent event={selectedSource.event} workspace={{ ...selectedSource.space.workspace, openTask: id => {
          setSourceKey(undefined); selectedSource.space.workspace.openTask(id);
        } }} />
        {selectedSource.hash && <Facts items={[[ '内容校验', <code>sha256:{selectedSource.hash}</code> ]]} />}
      </Sheet>
    )}
  </section>;
}

export function Inbox({ view }: { view?: 'history' } = {}) {
  const { data, go } = useWorkspace();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState(view === 'history' ? '历史消息' : '全部');
  const historyAvailable = !!data.workspace?.historyAvailable;
  const filters = ['全部', '已关联任务', ...(data.workspace?.mode === 'group' ? ['工作信号'] : []), '仅观察', ...(historyAvailable ? ['历史消息'] : [])];
  const selected = filters.includes(filter) ? filter : '全部';
  const history = selected === '历史消息';
  const events = data.events.filter(event => {
    const matches = selected === '全部' || (selected === '工作信号' && event.workSignal)
      || (selected === '仅观察' && event.observed && !event.importedHistory) || (selected === '已关联任务' && !!event.taskIds?.length);
    return matches && (event.text + ' ' + eventHeading(event, data)).toLowerCase().includes(query.trim().toLowerCase());
  });
  return <Panel note={<>当前自主处理：{modeName[data.mode]}。查看消息不会启动模型或任务。<button type="button" className="lv-link" onClick={() => go('settings', { view: 'automation' })}>调整</button></>}
    aside={<div className="lv-actions"><GroupHistoryButton />
      {!history && <input className="lv-input lv-search" type="search" aria-label="搜索消息" placeholder="搜索消息" value={query} onChange={event => setQuery(event.target.value)} />}
    </div>}>
    <div role="tablist" className="lv-seg">{filters.map(f => <button role="tab" aria-selected={selected === f} key={f} onClick={() => setFilter(f)}>{f}</button>)}</div>
    {selected === '工作信号' && <p className="lv-fine">这些需求已有清楚的目标，可以在飞书原话题明确 @ Friday，或为同类需求开启持续委托。</p>}
    {history ? <GroupHistoryMessages render={event => <EventRow key={event.id} event={event} />} />
      : events.length ? <div className="lv-events">{events.map(event => <EventRow key={event.id} event={event} />)}</div> : <Empty title="没有消息" />}
  </Panel>;
}

const settingsSections = ['通用', '自主处理', personalAgentSettingsTitle, '运行模式', '机器人与连接', '产物交付', '监听与服务', '关于'] as const;
type SettingsSection = typeof settingsSections[number];

const recordingStatus: Record<string, string> = {
  checking: '核验来源', observed: '仅观察', started: '已创建纪要任务', transcribing: '正在转写',
  ready: '转写完成', cancelled: '已取消', failed: '处理受阻', revoked: '来源不可用', ignored: '非录音文件',
};

export function Settings({ initialAutomation = false, initialAbout = false, scope = { installation: 'shared' } }:
  { initialAutomation?: boolean; initialAbout?: boolean; scope?: ApiScope }) {
  const { data, locked, run, refresh, go, openTask } = useWorkspace();
  const openAutomation = initialAutomation || data.automation.workFrequency !== undefined;
  const workerAvailable = data.workspace?.codexWorkerAvailable === true;
  const defaults = initialAbout ? '关于' : openAutomation ? '自主处理' : '通用';
  const [selectedSection, setSelectedSection] = useState<SettingsSection>(
    workerAvailable && isPersonalAgentSettingsHash(location.hash) ? personalAgentSettingsTitle : defaults,
  );
  const section = selectedSection === personalAgentSettingsTitle && !workerAvailable ? defaults : selectedSection;
  const sections = settingsSections.filter(name => name !== personalAgentSettingsTitle || workerAvailable);
  function setSection(name: SettingsSection) {
    if (name === personalAgentSettingsTitle || isPersonalAgentSettingsHash(location.hash)) {
      history.replaceState(history.state, '', name === personalAgentSettingsTitle ? personalAgentSettingsHash : '#settings');
    }
    setSelectedSection(name);
  }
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
      {sections.map(name => <button key={name} type="button" aria-current={name === section ? 'page' : undefined}
        onClick={() => setSection(name)}>{name}</button>)}
    </nav>
    <label className="lv-settings-picker">设置分类
      <select className="lv-input" value={section} onChange={e => setSection(e.target.value as SettingsSection)}>
        {sections.map(name => <option key={name}>{name}</option>)}
      </select>
    </label>
    <section className="lv-settings-detail" aria-label={section}>
      {section === '关于' && <ReleaseAbout />}
      {section === '通用' && <Panel title={section}>
        <Facts items={[[group ? '当前工作群' : '工作空间', group ? data.workspace?.group?.name || c.chats[0]?.name : '个人工作空间'],
          ['自主处理', <button key="policy" className="lv-link" onClick={() => setSection('自主处理')}>{modeName[data.mode]} · 调整</button>]]} />
        {employeeEnabled() && <div className="lv-setting-row"><strong>首次使用引导</strong><GuideLauncher /></div>}
        {!group && <div className="lv-setting-row"><strong>个人设备</strong><div className="lv-actions">
          <button className="lv-btn" onClick={() => go('codex')}>Codex 历史</button>
          <button className="lv-btn" onClick={() => go('sync')}>跨设备接续</button></div></div>}
      </Panel>}
      {section === '自主处理' && <AutomationSettings key={data.workspace?.group?.chatId} />}
      {section === personalAgentSettingsTitle && (data.workspace?.codexWorkerCanManage === false
        ? <Panel title={personalAgentSettingsTitle}><p>工作空间负责人可以连接本机 Agent，并启用本群任务派发。</p></Panel>
        : <PersonalAgentSettings key={scope.installation + '/' + (scope.workspace ?? '')} scope={scope} />)}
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
        {group && data.recordings && <details className="lv-details">
          <summary>群录音纪要</summary>
          <p className="lv-fine">{data.recordings.available ? (data.recordings.provider === 'local' ? '本机' : '百炼') + '转写已配置' : '转写服务尚未就绪'}</p>
          {data.recordings.items.length ? <ul className="lv-receipts">{data.recordings.items.map(record => {
            const { ticketId, status } = record;
            const label = status === 'awaiting' ? record.automatic ? '等待创建纪要任务' : '等待原话题确认' : recordingStatus[status] ?? status;
            return <li key={record.id}>
              <div><strong>{record.title}</strong>{record.detail && <p className="lv-fine">{record.detail}</p>}</div>
              <span>{label}{record.processedSeconds !== undefined && ` · 已处理 ${Math.floor(record.processedSeconds)} 秒`}</span>
              {ticketId && <button type="button" className="lv-link" onClick={() => openTask(ticketId)}>查看任务</button>}
            </li>;
          })}</ul> : <p className="lv-fine">暂无录音处理记录。</p>}
        </details>}
      </Panel>}
    </section>
  </div>;
}

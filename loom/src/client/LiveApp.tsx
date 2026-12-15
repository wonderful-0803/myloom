import React, { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { LoomCatalogPage, LoomSnapshot, LoomSummaryRun, LoomTaskDetail } from '../../../src/app/loom-types';
import { teamProjectsLanding } from '../../../src/app/team-project-types';
import { startLiveSync } from './live-sync';
import { api, enc, message, needsYou, permissionExpired, scopedApi, type Request } from './live/api';
import { RecordWorkspaceContext, WorkspaceContext, type LibraryView, type Page, type PageSpace, type TaskView, type View, type Workspace } from './live/context';
import { Codex } from './live/Codex';
import { DeviceSync } from './live/DeviceSync';
import { Delegations } from './live/Delegations';
import { DeadlineSheet, DocSheet, MailSheet, TaskSheet, type MailResult } from './live/Details';
import { Inbox, Library, Overview, Settings, Tasks } from './live/Pages';
import { Alert, Sheet } from './live/ui';
import { GroupSpaces, groupSpacesEnabled } from './live/GroupSpaces';
import { GroupHistoryDialog } from './live/GroupHistory';
import { WorkbenchSetup, type WorkbenchStatus } from './live/WorkbenchSetup';
import { EmployeeEntry, employeeEnabled, HasPersonalWorkspace } from './live/EmployeeSetup';
import { GuidePractice } from './live/GuidePractice';
import { GuidePracticeContext } from './live/UsageGuide';
import { ReleaseAbout } from './live/Releases';
import { WorkbenchShell, workbenchPages as pages } from './live/WorkbenchShell';
import { PersonalBoard, reportQuery, type ActiveSummaryReport, type SummaryBaseAction, type SummaryRow } from './live/PersonalBoard';
import { summaryEnabled, summaryTask, SummaryRunSheet, useSummaryRuns } from './live/SummaryRuns';
import { catalogReader, originKey, readWorkspace, type Catalog, type CatalogIndex } from './live/catalog';
import { WorkerTeam } from './live/WorkerTeam';
import { SearchButton, WorkbenchSearch, type SearchRecord } from './live/WorkbenchSearch';
import { isPersonalAgentSettingsHash } from './live/PersonalAgentSettings';
import { TeamProjects } from './live/TeamProjects';
import { teamProjectsEnabled } from './live/team-project-requests';
import { Icon } from './components/Icon';
import './live/live.css';
import './live/workbench-layout.css';
/** Old hash names keep working for existing bookmarks. */
const legacy: Record<string, Page> = { overview: 'workspaces', drafts: 'library', deliverables: 'library', events: 'inbox', rules: 'delegations', connection: 'settings', about: 'settings' };
const pageFromHash = (): Page => {
  if (isPersonalAgentSettingsHash(location.hash)) return 'settings';
  const hash = location.hash.slice(1);
  return pages.some(p => p.id === hash) ? hash as Page : legacy[hash] ?? 'workspaces';
};
const staleNotice = '同步中断，正在显示上次的数据并自动重试';
const noRuns: LoomSummaryRun[] = [];

type Theme = 'system' | 'light' | 'dark';
function readTheme(): Theme { try { const v = localStorage.getItem('loom-live-theme'); return v === 'light' || v === 'dark' ? v : 'system'; } catch { return 'system'; } }

function subscribeToWorkspace(change: () => void) {
  window.addEventListener('popstate', change);
  return () => window.removeEventListener('popstate', change);
}
const currentScope = () => {
  const params = new URLSearchParams(location.search);
  for (const key of reportQuery) params.delete(key);
  return params.toString();
};

export function LiveApp() {
  // Reset snapshot, pending requests and task dialogs together when switching groups or going back.
  const scope = useSyncExternalStore(subscribeToWorkspace, currentScope);
  const projects = teamProjectsEnabled() && new URLSearchParams(scope).get('team-projects') === '1';
  useEffect(() => {
    if (!projects) return;
    const theme = readTheme();
    if (theme === 'system') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.dataset.theme = theme;
  }, [projects]);
  if (projects) {
    const navigate = (page: Page) => {
      const url = new URL(location.href);
      url.searchParams.delete('team-projects');
      url.hash = page;
      location.assign(url);
    };
    return <WorkbenchShell page="library" navigate={navigate}
      actions={<button type="button" className="lv-btn" onClick={() => navigate('library')}>返回资料库</button>}>
      <TeamProjects />
    </WorkbenchShell>;
  }
  return <EmployeeEntry><LiveWorkspace key={scope} /></EmployeeEntry>;
}

type Detail =
  | { key: string; kind: 'task'; id: string }
  | { key: string; kind: 'doc'; id: string; version?: number }
  | { key: string; kind: 'mail'; id: string; result: MailResult };
type Navigation = { view?: View; delegation?: string; report?: string; project?: SummaryRow; base?: SummaryBaseAction };
function taskFromLocation(multiple: boolean): Detail | null {
  const params = new URLSearchParams(location.search), id = params.get('task'), workspace = params.get('workspace');
  if (location.hash !== '#tasks' || !id || !/^[a-f\d]{32}$/.test(id) || !workspace) return null;
  const key = multiple ? originKey(params.get('installation') === 'mine' ? 'mine' : 'shared', workspace) : 'current';
  return { key, kind: 'task', id };
}

function LiveWorkspace() {
  const practice = useContext(GuidePracticeContext);
  return practice ? <GuidePractice /> : <LiveWorkspaceContent />;
}

function LiveWorkspaceContent() {
  const [newDelegation, setNewDelegation] = useState(false);
  const [page, setPage] = useState<Page>(pageFromHash);
  const [data, setData] = useState<(LoomSnapshot & { next?: string }) | null>(null), [online, setOnline] = useState(false), [loadError, setLoadError] = useState('');
  const [attempted, setAttempted] = useState(false);
  const [onboarding, setOnboarding] = useState<WorkbenchStatus | null>(null);
  const [busy, setBusy] = useState(false), [toast, setToast] = useState<{ text: string; error: boolean } | null>(null);
  const [delegation, setDelegation] = useState<string | null>(null);
  const [boardReport, setBoardReport] = useState<string>();
  const [activeReport, setActiveReport] = useState<ActiveSummaryReport>();
  const [selectedRun, setSelectedRun] = useState<string>();
  const [searchOpen, setSearchOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  // `nav` changes on every navigation so the target page remounts with the requested tab or filter.
  const [nav, setNav] = useState<Pick<Navigation, 'view' | 'project' | 'base'> & { key: number }>({ key: 0 });
  const multiple = groupSpacesEnabled(), showList = page === 'tasks' || page === 'library';
  const [detail, setDetail] = useState<Detail | null>(() => taskFromLocation(multiple)), [theme, setTheme] = useState<Theme>(readTheme);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [record, setRecord] = useState<{ key: string; id: string; version?: number; value?: LoomTaskDetail; error?: string }>();
  const [index, setIndex] = useState<CatalogIndex | null>(null);
  const globalList = multiple && showList, localList = !multiple && showList;
  const wantsRuns = summaryEnabled() && (page === 'tasks' || page === 'workspaces' || page === 'board' || searchOpen);
  const watchRuns = useRef(wantsRuns);
  const summary = useSummaryRuns(wantsRuns && (!globalList || !!index && index.runs === undefined));
  const refreshSummaries = summary.refresh;
  const combinedRuns = globalList ? index?.runs : undefined;
  const runs = wantsRuns ? combinedRuns === null ? noRuns : combinedRuns ?? summary.runs : noRuns;
  const runsUnavailable = wantsRuns && (combinedRuns === null || combinedRuns === undefined && summary.unavailable);
  const summaryTasks = useMemo(() => runs.map(summaryTask), [runs]);
  const selectedSummary = runs.find(run => run.id === selectedRun);
  const params = new URLSearchParams(location.search);
  const installation = params.get('installation') === 'mine' ? 'mine' : 'shared';
  const selectedKey = originKey(installation, params.get('workspace') ?? '');
  const includePersonal = useContext(HasPersonalWorkspace);
  const sync = useRef<ReturnType<typeof startLiveSync> | null>(null), toastTimer = useRef<number>();
  const recordSync = useRef<ReturnType<typeof startLiveSync> | null>(null);
  const loadCatalog = useMemo(() => catalogReader(includePersonal, scopedApi, {
    runs: () => watchRuns.current,
    index: setIndex,
  }), [includePersonal]);
  const catalogDepth = useRef(1);
  const writing = useRef(false);

  useEffect(() => {
    if (!employeeEnabled()) void api<WorkbenchStatus>('/workbench/status').then(value => { if (!value.authorized) setOnboarding(value); }, () => undefined);
  }, []);
  useEffect(() => {
    const changed = wantsRuns !== watchRuns.current;
    watchRuns.current = wantsRuns;
    if (globalList && changed && wantsRuns) void sync.current?.refresh(true);
  }, [globalList, wantsRuns]);
  useEffect(() => {
    setOnline(false); setAttempted(false); setLoadError(''); setData(null); setIndex(null);
    const error = (cause: unknown) => {
      setAttempted(true); setOnline(false);
      const text = message(cause);
      setLoadError(/[一-鿿]/.test(text) ? text : '读取失败，请刷新重试。');
      if (globalList) setIndex(null);
      if (globalList || permissionExpired(cause)) { setCatalog(null); setDetail(null); setData(null); }
      else if (localList) setDetail(null);
    };
    const received = (online: boolean) => { setAttempted(true); setOnline(online); setLoadError(''); };
    if (!globalList && multiple && !new URLSearchParams(location.search).has('workspace')) return;
    const publish = (value: Catalog) => {
      if (value.spaces.length || !value.pending) received(value.spaces.length > 0 || !value.failed);
      setCatalog(value);
    };
    const live = globalList ? startLiveSync({
      load: signal => loadCatalog(signal, publish, catalogDepth.current), interval: 4000, timeout: 240000,
      value: publish, error,
    }) : startLiveSync({
      load: signal => localList ? readWorkspace(api, signal) : api<LoomSnapshot>('', 'GET', undefined, signal),
      value: value => { received(true); setData(value); }, error,
    });
    sync.current = live;
    return () => { sync.current = null; live.stop(); };
  }, [globalList, localList, multiple, loadCatalog]);
  useEffect(() => {
    // Back/forward and manually edited hashes; in-app navigation uses pushState and never fires these twice.
    const change = () => {
      const next = pageFromHash();
      if (!showList && (next === 'tasks' || next === 'library')) setCatalog(null);
      setPage(next); setDetail(taskFromLocation(multiple)); setSearchOpen(false); setHistoryOpen(false);
      setSelectedRun(undefined); setBoardReport(undefined); setDelegation(null); setNav(n => ({ key: n.key + 1 }));
    };
    window.addEventListener('popstate', change);
    window.addEventListener('hashchange', change);
    return () => { window.removeEventListener('popstate', change); window.removeEventListener('hashchange', change); };
  }, [multiple, showList]);
  const navigate = useCallback((next: Page, options: Navigation = {}) => {
    if (!showList && (next === 'tasks' || next === 'library')) setCatalog(null);
    if (location.hash.slice(1) !== next) history.pushState(null, '', '#' + next);
    setNewDelegation(false); setPage(next); setDelegation(options.delegation ?? null);
    setNav(n => ({ key: n.key + 1, view: options.view, project: options.project, base: options.base }));
    setDetail(null); setHistoryOpen(false); setSelectedRun(undefined); setBoardReport(options.report);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [showList]);
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') root.removeAttribute('data-theme'); else root.dataset.theme = theme;
    try { localStorage.setItem('loom-live-theme', theme === 'system' ? '' : theme); } catch { /* per-viewer convenience only */ }
  }, [theme]);
  const notify = useCallback((text: string, error = false) => {
    setToast({ text, error }); window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), error ? 8000 : 4000);
  }, []);
  const refresh = useCallback(async (afterPending = false) => {
    await Promise.all([sync.current?.refresh(afterPending), recordSync.current?.refresh(afterPending), refreshSummaries()]);
  }, [refreshSummaries]);

  const run = useCallback<Workspace['run']>(async work => {
    if (writing.current) return false;
    writing.current = true; setBusy(true);
    try { const done = await work(); if (done) notify(done); return true; }
    catch (error) { notify(message(error), true); return false; }
    finally {
      try { await refresh(true); }
      finally { writing.current = false; setBusy(false); }
    }
  }, [notify, refresh]);
  const bind = useCallback(<Data extends LoomCatalogPage | LoomSnapshot | Pick<LoomSnapshot, 'workspace' | 'paused'>,>(
    key: string, data: Data, label?: string, request?: Request,
  ): Workspace<Data> => ({
        data, originLabel: label, request, locked: busy || !online, refresh, notify, run, go: navigate,
        openTask: id => {
          if (id.startsWith('summary:')) { setDetail(null); setSelectedRun(id.slice('summary:'.length)); }
          else setDetail({ key, kind: 'task', id });
        },
        openDoc: (id, version) => setDetail({ key, kind: 'doc', id, version }),
  }), [busy, online, refresh, notify, run, navigate]);
  const workspace = useMemo(() => {
    const active = page === 'workspaces' ? summaryTasks.filter(task => task.status==='open' &&
      task.summaryRun!.groups.some(group => originKey(group.installation,group.workspace)===selectedKey)) : [];
    return !globalList && data ? bind('current', active.length ? { ...data, tasks:[...data.tasks,...active] } : data, data.workspace?.group?.name) : null;
  }, [globalList, data, bind, selectedKey, summaryTasks, page]);
  const spaces = useMemo<PageSpace[]>(() => globalList ? catalog?.spaces.map(space => ({
    key: space.key, label: space.label, checkedAt: space.checkedAt, workspace: bind(space.key, space.data, space.label, space.request),
  })) ?? [] : workspace ? [{ key: 'current', label: workspace.originLabel, workspace }] : [], [globalList, catalog, bind, workspace]);
  const selectedWorkspace = workspace ?? spaces.find(space => space.key === selectedKey)?.workspace;
  const historyWorkspace = selectedWorkspace?.data.workspace?.historyAvailable && selectedWorkspace.data.workspace.group ? selectedWorkspace : undefined;
  const canReadHistory = !!historyWorkspace;
  useEffect(() => { if (!canReadHistory) setHistoryOpen(false); }, [canReadHistory]);
  const detailKey = detail?.key, detailId = detail?.id;
  const detailVersion = detail?.kind === 'doc' ? detail.version : undefined;
  const scopedDetail = !!detailKey && detailKey !== 'current';
  const unavailableRecordScope = !!(scopedDetail && globalList && catalog &&
    (!catalog.origins.some(origin => origin.key === detailKey) || catalog.unavailable.includes(detailKey)));
  const detailRequest = useMemo(() => {
    if (!detailKey || detailKey === 'current') return;
    const separator = detailKey.indexOf('/');
    return scopedApi({ installation: detailKey.slice(0, separator) === 'mine' ? 'mine' : 'shared', workspace: detailKey.slice(separator + 1) });
  }, [detailKey]);
  const closeUnavailable = useCallback(() => {
    setDetail(null);
    notify('这条记录已不可用，请核对工作空间权限后重试。', true);
  }, [notify]);
  const forgetSearchScope = useCallback((key: string) => {
    loadCatalog.forget(key);
    setCatalog(value => value && !value.unavailable.includes(key) && value.origins.some(origin => origin.key === key) ? {
      ...value, failed: value.failed + 1, unavailable: [...value.unavailable, key], spaces: value.spaces.filter(space => space.key !== key),
    } : value);
    if (key === selectedKey) setData(null);
  }, [loadCatalog, selectedKey]);
  useEffect(() => {
    setRecord(undefined);
    if (!detailKey || !detailId || !detailRequest || unavailableRecordScope) return;
    const identity = { key: detailKey, id: detailId, version: detailVersion };
    const live = startLiveSync({
      load: signal => detailRequest<LoomTaskDetail>('/tasks/' + enc(detailId) + (detailVersion ? '?artifactVersion=' + detailVersion : ''), 'GET', undefined, signal),
      value: value => setRecord({ ...identity, value }),
      error: error => {
        if (permissionExpired(error)) { closeUnavailable(); void sync.current?.refresh(true); }
        else setRecord({ ...identity, error: message(error) });
      },
    });
    recordSync.current = live;
    return () => { recordSync.current = null; live.stop(); };
  }, [detailKey, detailId, detailVersion, detailRequest, unavailableRecordScope, closeUnavailable]);
  const currentRecord = record?.key === detailKey && record?.id === detailId && record?.version === detailVersion ? record : undefined;
  const task = scopedDetail ? currentRecord?.value?.task : workspace?.data.tasks.find(task => task.id === detailId || task.deadline?.id === detailId);
  const detailsData = currentRecord?.value;
  const unavailableArtifact = scopedDetail && detail?.kind === 'doc' && !!detailsData && !detailsData.artifact;
  const source = scopedDetail ? detailsData && !unavailableRecordScope && bind(detailKey, {
    workspace: detailsData.workspace, paused: detailsData.paused, tasks: [detailsData.task], artifacts: detailsData.artifact ? [detailsData.artifact] : [],
  }, catalog?.origins.find(origin => origin.key === detailKey)?.label ?? detailsData.workspace?.group?.name, detailRequest) : workspace;
  const visibleDetail = detail && source && !unavailableArtifact && (scopedDetail || (detail.kind === 'doc' ? source.data.artifacts?.some(a => a.subject === detail.id) : !!task));
  useEffect(() => {
    if (unavailableRecordScope || unavailableArtifact || detail && !scopedDetail && data && !visibleDetail) closeUnavailable();
  }, [unavailableRecordScope, unavailableArtifact, detail, scopedDetail, data, visibleDetail, closeUnavailable]);
  const openSearchRecord = ({ key, id, kind, draft }: SearchRecord) => {
    // Keep the hit's origin even when the sidebar shows a different workspace.
    if (!showList && !multiple) setData(null);
    navigate(kind === 'task' ? 'tasks' : 'library', { view: draft ? 'drafts' : undefined });
    setDetail({ key, kind, id });
  };
  const listProps = { spaces: globalList && delegation ? spaces.filter(space => space.key === selectedKey) : spaces,
    delegation, clearDelegation: () => setDelegation(null),
    more: globalList && catalog?.spaces.some(space => space.data.next && (!delegation || space.key === selectedKey)) ? {
      loading: catalog.pending || loadingMore, load: () => {
        setLoadingMore(true);
        catalogDepth.current++;
        void refresh(true).finally(() => setLoadingMore(false));
      },
    } : undefined };
  const viewingSpaces = page === 'workspaces';
  const viewingAbout = page==='settings' && location.hash==='#about';
  const heading = pages.find(p => p.id === page)!;
  const currentData = workspace?.data ?? data;
  const label = currentData?.workspace?.group?.name ?? catalog?.spaces.find(space => space.key === selectedKey)?.label;
  const attention = currentData ? currentData.tasks.filter(needsYou).length + currentData.drafts.filter(d => d.status === 'ready').length : 0;
  const nextTheme: Record<Theme, Theme> = { system: 'light', light: 'dark', dark: 'system' };

  let content: React.ReactNode;
  if (page === 'board' && summaryEnabled()) {
    content = <PersonalBoard key={nav.key} selectedDelegation={delegation ?? undefined} reportId={boardReport} runs={runs}
      project={nav.project} focusBase={nav.base} onActiveReport={setActiveReport}
      manage={() => navigate('delegations')} notify={notify} />;
  } else if ((showList && (globalList ? !!catalog && (spaces.length > 0 || !catalog.pending) : !!workspace)) || page==='tasks' && summaryTasks.length) {
    if (!globalList || spaces.length || !catalog?.failed || page==='tasks' && summaryTasks.length) {
      content = page === 'tasks' ? <Tasks key={nav.key} view={nav.view as TaskView | undefined} summary={summaryTasks}
        openSummary={id => { setDetail(null); setSelectedRun(id); }} {...listProps} />
        : <Library key={nav.key} view={nav.view as LibraryView | undefined} workspaceKey={selectedKey} {...listProps} />;
    }
  } else if (workspace) {
    content = <WorkspaceContext.Provider value={workspace}>
      {viewingSpaces && <Overview key={selectedKey} />}
      {page === 'inbox' && <Inbox key={nav.key} view={nav.view === 'history' ? 'history' : undefined} />}
      {page === 'delegations' && <Delegations key={nav.key} create={newDelegation} />}
      {page === 'codex' && (data?.workspace?.mode === 'group' ? <Alert>私人记录仅在个人模式中提供</Alert> : <Codex />)}
      {page === 'sync' && (data?.workspace?.mode === 'group' ? <Alert>私人设备同步仅在个人模式中提供</Alert> : <DeviceSync />)}
      {page === 'settings' && <Settings key={nav.key} scope={{ installation, workspace: params.get('workspace') ?? undefined }} initialAutomation={nav.view === 'automation'} initialAbout={viewingAbout} />}
    </WorkspaceContext.Provider>;
  } else if (viewingAbout) {
    content = <ReleaseAbout />;
  } else if (!globalList && onboarding) {
    content = <WorkbenchSetup initial={onboarding} full onReady={() => { void api<WorkbenchStatus>('/workbench/status').then(value => setOnboarding(value.authorized ? null : value), () => undefined); }} />;
  } else {
    content = <div className="lv-loading" role="status">{loadError || (globalList ? '正在读取各工作空间…' : '正在连接本机助手…')}</div>;
  }

  return <WorkbenchShell page={page} navigate={navigate} label={label} attention={attention}
    picker={multiple ? <GroupSpaces rail source={globalList ? {
      directory: index?.directories[installation], error: loadError || (index && !index.directories[installation] ? '暂时无法读取工作空间列表。' : ''),
      refresh: () => refresh(true),
    } : undefined} /> : <div className="lv-rail-local"><span className="lv-rail-initial" aria-hidden="true">{Array.from(label ?? '个')[0]}</span><span>{label ?? '个人工作空间'}</span></div>}
    openHistory={canReadHistory ? () => setHistoryOpen(true) : undefined}
    system={<><span className={'lv-sync' + (online || !attempted ? '' : ' is-off')} title={data ? '上次同步 ' + new Date(data.at).toLocaleTimeString('zh-CN', { hour12: false }) : ''}>
      <i />{online ? '已连接' : attempted ? '连接中断' : '正在连接'}</span>
      <button type="button" onClick={() => setTheme(nextTheme[theme])}><Icon name="appearance" size={16} />外观 · {{ system: '跟随系统', light: '浅色', dark: '深色' }[theme]}</button>
      <button type="button" onClick={() => void refresh()}><Icon name="reset" size={16} />刷新</button></>}
    actions={<SearchButton open={searchOpen} change={setSearchOpen} />}>
      {page !== 'board' && <div className="lv-head">
        <h1>{viewingSpaces && label ? label : heading.title}</h1>
        <div className="lv-actions">
          {page === 'library' && teamProjectsEnabled() && <a className="lv-btn" href={teamProjectsLanding}>共享项目</a>}
          {viewingSpaces && workspace && <WorkspaceContext.Provider value={workspace}><WorkerTeam /></WorkspaceContext.Provider>}
          {workspace && page === 'delegations' && <button type="button" className="lv-btn is-primary" disabled={workspace.locked || data?.workspace?.canManage === false && !summaryEnabled()} onClick={() => { navigate('delegations'); setNewDelegation(true); }}>＋ 新建委托</button>}
        </div>
      </div>}
      {globalList && page === 'tasks' && !delegation && <p className="lv-scope-caption">所有已授权工作空间</p>}
      {globalList && catalog?.pending && spaces.length > 0 && <p className="lv-fine" role="status">正在读取其余工作空间…</p>}
      {globalList && !!catalog?.failed && <Alert tone="error">部分工作空间暂时无法读取，刷新后将重新检查。</Alert>}
      {runsUnavailable && (viewingSpaces || page === 'tasks') && <Alert tone="error">暂时无法读取群聊总结委托的运行状态。</Alert>}
      {!globalList && !online && data && <Alert tone="error">{staleNotice}</Alert>}
      {!globalList && page !== 'delegations' && data?.paused && <Alert>当前工作空间的后台执行已暂停，查看结果不会启动任务</Alert>}
      {content}
      {historyOpen && historyWorkspace && <RecordWorkspaceContext.Provider value={{ ...historyWorkspace, data: { workspace: historyWorkspace.data.workspace, paused: historyWorkspace.data.paused } }}>
        <GroupHistoryDialog centered onClose={() => setHistoryOpen(false)} />
      </RecordWorkspaceContext.Provider>}
      {searchOpen && <WorkbenchSearch pages={pages} listing={showList} listingFailed={!!loadError} catalog={catalog} current={online ? data : null} currentKey={selectedKey}
        multiple={multiple} includePersonal={includePersonal} activeReport={page === 'board' ? activeReport : undefined} runs={runs}
        close={() => setSearchOpen(false)} go={navigate} openRecord={openSearchRecord} forgetScope={forgetSearchScope}
        openRun={id => { navigate('tasks'); setSelectedRun(id); }}
        openBoard={(id, report, options) => navigate('board', { delegation: id, report, ...options })}
        automation={() => navigate('settings', { view: 'automation' })} />}
      {selectedSummary && <SummaryRunSheet run={selectedSummary} close={() => setSelectedRun(undefined)}
        open={() => navigate('board',{ delegation:selectedSummary.delegationId,report:selectedSummary.reportId })} />}
      {detail && scopedDetail && !unavailableRecordScope && !source &&
        <Sheet title={currentRecord?.error ? '无法打开' : '正在打开…'} onClose={() => setDetail(null)}>
          {currentRecord?.error ? <Alert tone="error">{currentRecord.error}</Alert> : <p role="status">正在读取详情…</p>}
        </Sheet>}
      {visibleDetail && <RecordWorkspaceContext.Provider key={detail.key + '/' + detail.kind + '/' + detail.id} value={source || null}>
        {detail.kind === 'task' && task && (task.deadlinePending ? <DeadlineSheet task={task} onClose={() => setDetail(null)} /> : <TaskSheet task={task} onClose={() => setDetail(null)} />)}
        {detail.kind === 'doc' && <DocSheet subject={detail.id} version={detail.version} onClose={() => setDetail(null)}
          onMail={result => setDetail({ key: detail.key, kind: 'mail', id: detail.id, result })} />}
        {detail.kind === 'mail' && <MailSheet result={detail.result} onChange={result => setDetail({ ...detail, result })} onClose={() => setDetail(null)} />}
      </RecordWorkspaceContext.Provider>}
      {toast && <div className={'lv-toast' + (toast.error ? ' is-error' : '')} role={toast.error ? 'alert' : 'status'}>
      <span>{toast.text}</span><button type="button" className="lv-link" onClick={() => setToast(null)}>关闭</button></div>}
  </WorkbenchShell>;
}

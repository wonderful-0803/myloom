import React, { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { LoomSnapshot } from '../../../src/app/loom-types';
import { startLiveSync } from './live-sync';
import { api, message, needsYou, type Request } from './live/api';
import { WorkspaceContext, type LibraryView, type Page, type PageSpace, type TaskView, type View, type Workspace } from './live/context';
import { Codex } from './live/Codex';
import { DeviceSync } from './live/DeviceSync';
import { Delegations } from './live/Delegations';
import { DocSheet, MailSheet, TaskSheet, type MailResult } from './live/Details';
import { Inbox, Library, Overview, Settings, Tasks } from './live/Pages';
import { Alert } from './live/ui';
import { GroupSpaces, groupSpacesEnabled } from './live/GroupSpaces';
import { WorkbenchSetup, type WorkbenchStatus } from './live/WorkbenchSetup';
import { EmployeeEntry, employeeEnabled, HasPersonalWorkspace } from './live/EmployeeSetup';

import { catalogReader, originKey, type Catalog } from './live/catalog';
import './live/live.css';
const logo = new URL('./live/loom-mark.png', import.meta.url).href;


const pages: { id: Page; label: string; title: string; note: string }[] = [
  { id: 'workspaces', label: '工作空间', title: '工作空间', note: '切换工作群和管理群接入' },
  { id: 'tasks', label: '任务', title: '任务', note: '和飞书共用同一份任务与控制状态' },
  { id: 'library', label: '资料库', title: '资料库', note: '报告与草稿，带版本和来源' },
  { id: 'inbox', label: '消息', title: '消息', note: '收到的本人消息和处理决定' },
  { id: 'delegations', label: '委托', title: '委托与自主处理', note: '交代一次，在授权范围内持续关注' },
  { id: 'codex', label: 'Codex', title: 'Codex 历史', note: '按日期查看本机 Codex 对话' },
  { id: 'sync', label: '跨设备', title: '跨设备接续', note: '让授权项目的讨论与依据跟随你' },
  { id: 'settings', label: '设置', title: '设置', note: '复用本机飞书、模型与邮箱配置' },
];
/** Old hash names keep working for existing bookmarks. */
const legacy: Record<string, Page> = { overview: 'workspaces', drafts: 'library', deliverables: 'library', events: 'inbox', rules: 'delegations', connection: 'settings' };
const pageFromHash = (): Page => {
  const hash = location.hash.slice(1);
  return pages.some(p => p.id === hash) ? hash as Page : legacy[hash] ?? 'workspaces';
};
const staleNotice = '同步中断，正在显示上次的数据并自动重试';

type Theme = 'system' | 'light' | 'dark';
function readTheme(): Theme { try { const v = localStorage.getItem('loom-live-theme'); return v === 'light' || v === 'dark' ? v : 'system'; } catch { return 'system'; } }

function subscribeToWorkspace(change: () => void) {
  window.addEventListener('popstate', change);
  return () => window.removeEventListener('popstate', change);
}
const currentScope = () => location.search;

export function LiveApp() {
  // Reset snapshot, pending requests and task dialogs together when switching groups or going back.
  const scope = useSyncExternalStore(subscribeToWorkspace, currentScope);
  return <EmployeeEntry><LiveWorkspace key={scope} /></EmployeeEntry>;
}

type Detail =
  | { key: string; kind: 'task'; id: string }
  | { key: string; kind: 'doc'; id: string; version?: number }
  | { key: string; kind: 'mail'; id: string; result: MailResult };

function LiveWorkspace() {
  const [newDelegation, setNewDelegation] = useState(false);
  const [page, setPage] = useState<Page>(pageFromHash);
  const [data, setData] = useState<LoomSnapshot | null>(null), [online, setOnline] = useState(false), [loadError, setLoadError] = useState('');
  const [attempted, setAttempted] = useState(false);
  const [onboarding, setOnboarding] = useState<WorkbenchStatus | null>(null);
  const [busy, setBusy] = useState(false), [toast, setToast] = useState<{ text: string; error: boolean } | null>(null);
  const [delegation, setDelegation] = useState<string | null>(null);
  // `nav` changes on every navigation so the target page remounts with the requested tab or filter.
  const [nav, setNav] = useState<{ view?: View; key: number }>({ key: 0 });
  const [detail, setDetail] = useState<Detail | null>(null), [theme, setTheme] = useState<Theme>(readTheme);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const globalList = groupSpacesEnabled() && (page === 'tasks' || page === 'library');
  const includePersonal = useContext(HasPersonalWorkspace);
  const sync = useRef<ReturnType<typeof startLiveSync> | null>(null), toastTimer = useRef<number>();
  const writing = useRef(false);

  useEffect(() => {
    if (!employeeEnabled()) void api<WorkbenchStatus>('/workbench/status').then(value => { if (!value.authorized) setOnboarding(value); }, () => undefined);
  }, []);
  useEffect(() => {
    setOnline(false); setAttempted(false); setLoadError(''); setCatalog(null); setData(null);
    const error = (cause: unknown) => {
      setAttempted(true); setOnline(false);
      const text = message(cause);
      setLoadError(/[一-鿿]/.test(text) ? text : '读取失败，请刷新重试。');
      if (globalList) { setCatalog(null); setDetail(null); }
    };
    const received = (online: boolean) => { setAttempted(true); setOnline(online); setLoadError(''); };
    if (!globalList && groupSpacesEnabled() && !new URLSearchParams(location.search).has('workspace')) return;
    const live = globalList ? startLiveSync({
      load: catalogReader(includePersonal), interval: 15000, timeout: 240000,
      value: catalog => { received(catalog.spaces.length > 0 || !catalog.failed); setCatalog(catalog); }, error,
    }) : startLiveSync({
      load: signal => api<LoomSnapshot>('', 'GET', undefined, signal),
      value: value => { received(true); setData(value); }, error,
    });
    sync.current = live;
    return () => { sync.current = null; live.stop(); };
  }, [globalList, includePersonal]);
  useEffect(() => {
    // Back/forward and manually edited hashes; in-app navigation uses pushState and never fires these twice.
    const change = () => { setPage(pageFromHash()); setDetail(null); setDelegation(null); setNav(n => ({ key: n.key + 1 })); };
    window.addEventListener('popstate', change);
    window.addEventListener('hashchange', change);
    return () => { window.removeEventListener('popstate', change); window.removeEventListener('hashchange', change); };
  }, []);
  const navigate = useCallback((next: Page, options: { view?: View; delegation?: string } = {}) => {
    if (location.hash.slice(1) !== next) history.pushState(null, '', '#' + next);
    setNewDelegation(false); setPage(next); setDelegation(options.delegation ?? null); setNav(n => ({ view: options.view, key: n.key + 1 }));
    setDetail(null);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, []);
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') root.removeAttribute('data-theme'); else root.dataset.theme = theme;
    try { localStorage.setItem('loom-live-theme', theme === 'system' ? '' : theme); } catch { /* per-viewer convenience only */ }
  }, [theme]);
  const notify = useCallback((text: string, error = false) => {
    setToast({ text, error }); window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), error ? 8000 : 4000);
  }, []);
  const refresh = useCallback(async () => { await sync.current?.refresh(); }, []);

  const run = useCallback<Workspace['run']>(async work => {
    if (writing.current) return false;
    writing.current = true; setBusy(true);
    try { const done = await work(); if (done) notify(done); return true; }
    catch (error) { notify(message(error), true); return false; }
    finally { writing.current = false; setBusy(false); await refresh(); }
  }, [notify, refresh]);
  const spaces = useMemo<PageSpace[]>(() => {
    const bind = (key: string, data: LoomSnapshot, label?: string, request?: Request): PageSpace => ({
      key, label, workspace: {
        data, originLabel: label, request, locked: busy || !online, refresh, notify, run, go: navigate,
        openTask: id => setDetail({ key, kind: 'task', id }),
        openDoc: (id, version) => setDetail({ key, kind: 'doc', id, version }),
      },
    });
    if (globalList) return catalog?.spaces.map(space => bind(space.key, space.data, space.label, space.request)) ?? [];
    return data ? [bind('current', data, data.workspace?.group?.name)] : [];
  }, [globalList, catalog, data, busy, online, refresh, notify, run, navigate]);
  const workspace = globalList ? null : spaces[0]?.workspace;
  const source = detail && spaces.find(space => space.key === detail.key)?.workspace;
  const task = detail && source?.data.tasks.find(task => task.id === detail.id);
  const visibleDetail = detail && source && (detail.kind === 'doc' ? source.data.artifacts.some(a => a.subject === detail.id) : !!task);
  useEffect(() => { if (detail && !visibleDetail) setDetail(null); }, [detail, visibleDetail]);
  const params = new URLSearchParams(location.search);
  const selectedKey = originKey(params.get('installation') === 'mine' ? 'mine' : 'shared', params.get('workspace') ?? '');
  const listProps = { spaces: globalList && delegation ? spaces.filter(space => space.key === selectedKey) : spaces,
    delegation, clearDelegation: () => setDelegation(null) };
  const showList = page === 'tasks' || page === 'library';
  const viewingSpaces = page === 'workspaces';
  const heading = pages.find(p => p.id === page)!;
  const attention = data ? data.tasks.filter(needsYou).length + data.drafts.filter(d => d.status === 'ready').length : 0;
  const nextTheme: Record<Theme, Theme> = { system: 'light', light: 'dark', dark: 'system' };

  let content: React.ReactNode;
  if (showList && (globalList ? !!catalog : !!workspace)) {
    if (!globalList || spaces.length || !catalog?.failed) {
      content = page === 'tasks' ? <Tasks key={nav.key} view={nav.view as TaskView | undefined} {...listProps} />
        : <Library key={nav.key} view={nav.view as LibraryView | undefined} {...listProps} />;
    }
  } else if (workspace) {
    content = <WorkspaceContext.Provider value={workspace}>
      {viewingSpaces && <Overview />}
      {page === 'inbox' && <Inbox />}
      {page === 'delegations' && <Delegations key={nav.key} create={newDelegation} />}
      {page === 'codex' && (data?.workspace?.mode === 'group' ? <Alert>私人记录仅在个人模式中提供</Alert> : <Codex />)}
      {page === 'sync' && (data?.workspace?.mode === 'group' ? <Alert>私人设备同步仅在个人模式中提供</Alert> : <DeviceSync />)}
      {page === 'settings' && <Settings />}
    </WorkspaceContext.Provider>;
  } else if (!globalList && onboarding) {
    content = <WorkbenchSetup initial={onboarding} full onReady={() => { void api<WorkbenchStatus>('/workbench/status').then(value => setOnboarding(value.authorized ? null : value), () => undefined); }} />;
  } else {
    content = <div className="lv-loading" role="status">{loadError || (globalList ? '正在读取各工作空间…' : '正在连接本机助手…')}</div>;
  }

  return <div className="lv-app">
    <header className="lv-top">
      <div className="lv-top-in">
        <button type="button" className="lv-brand" onClick={() => navigate('workspaces')} aria-label="Loom 工作空间"><img src={logo} width="30" height="30" alt="" />Loom<i>.</i></button>
        <nav className="lv-nav" aria-label="主导航">{pages.filter(p => !['codex','sync'].includes(p.id)).map(p =>
          <button type="button" key={p.id} aria-current={(page === p.id || p.id === 'settings' && ['codex','sync'].includes(page)) ? 'page' : undefined} onClick={() => navigate(p.id)}>
            {p.label}{p.id === 'workspaces' && attention > 0 && <b>{attention}</b>}
          </button>)}</nav>
        <span className={'lv-sync' + (online ? '' : ' is-off')} title={data ? '上次同步 ' + new Date(data.at).toLocaleTimeString('zh-CN', { hour12: false }) : ''}>
          <i />{online ? '已连接' : attempted ? '连接中断' : '正在连接'}</span>
        <button type="button" className="lv-icon-btn" aria-label={'外观：' + { system: '跟随系统', light: '浅色', dark: '深色' }[theme]} onClick={() => setTheme(nextTheme[theme])}>
          <svg viewBox="0 0 24 24" width="18" height="18">{theme === 'light' ? <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>
            : theme === 'dark' ? <path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z" /> : <><circle cx="12" cy="12" r="8.5" /><path d="M12 3.5v17a8.5 8.5 0 0 0 0-17Z" fill="currentColor" /></>}</svg>
        </button>
      </div>
    </header>
    <main className="lv-main" id="main">
      <div className="lv-head">
        <h1>{heading.title}</h1>
        <div className="lv-actions">
          <button type="button" className="lv-btn" onClick={() => void refresh()}>刷新</button>
          {workspace && ['workspaces','delegations'].includes(page) && <button type="button" className="lv-btn is-primary" disabled={workspace.locked || data?.workspace?.canManage === false} onClick={() => { navigate('delegations'); setNewDelegation(true); }}>＋ 新建委托</button>}
        </div>
      </div>
      {!globalList && <GroupSpaces visible={viewingSpaces} />}
      {globalList && !delegation && <p className="lv-scope-caption">所有已授权工作空间</p>}
      {globalList && !!catalog?.failed && <Alert tone="error">部分工作空间暂时无法读取，刷新后将重新检查。</Alert>}
      {!globalList && !online && data && <Alert tone="error">{staleNotice}</Alert>}
      {!globalList && data?.paused && <Alert>当前工作空间的后台执行已暂停，查看结果不会启动任务</Alert>}
      {content}
      {visibleDetail && <WorkspaceContext.Provider key={detail.key + '/' + detail.kind + '/' + detail.id} value={source}>
        {detail.kind === 'task' && task && <TaskSheet task={task} onClose={() => setDetail(null)} />}
        {detail.kind === 'doc' && <DocSheet subject={detail.id} version={detail.version} onClose={() => setDetail(null)}
          onMail={result => setDetail({ key: detail.key, kind: 'mail', id: detail.id, result })} />}
        {detail.kind === 'mail' && <MailSheet result={detail.result} onChange={result => setDetail({ ...detail, result })} onClose={() => setDetail(null)} />}
      </WorkspaceContext.Provider>}
    </main>
    {toast && <div className={'lv-toast' + (toast.error ? ' is-error' : '')} role={toast.error ? 'alert' : 'status'}>
      <span>{toast.text}</span><button type="button" className="lv-link" onClick={() => setToast(null)}>关闭</button></div>}
  </div>;
}

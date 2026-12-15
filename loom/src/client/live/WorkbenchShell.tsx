import React, { useEffect, useRef, useState } from 'react';
import { Icon, type IconName } from '../components/Icon';
import type { Page } from './context';
import { summaryEnabled } from './SummaryRuns';

const logo = new URL('./loom-mark.png', import.meta.url).href;

export const workbenchPages: { id: Page; label: string; title: string; note: string }[] = [
  { id: 'workspaces', label: '今日聚焦', title: '今日聚焦', note: '切换工作群和管理群接入' },
  { id: 'tasks', label: '任务', title: '任务', note: '和飞书共用同一份任务与控制状态' },
  { id: 'library', label: '资料库', title: '资料库', note: '报告与草稿，带版本和来源' },
  { id: 'board', label: '个人看板', title: '个人看板', note: '按我的总结委托展示' },
  { id: 'inbox', label: '消息', title: '消息', note: '收到的本人消息和处理决定' },
  { id: 'delegations', label: '委托', title: '委托', note: '交代一次，在授权范围内持续关注' },
  { id: 'codex', label: 'Codex', title: 'Codex 历史', note: '按日期查看本机 Codex 对话' },
  { id: 'sync', label: '跨设备', title: '跨设备接续', note: '让授权项目的讨论与依据跟随你' },
  { id: 'settings', label: '偏好设置', title: '偏好设置', note: '复用本机飞书、模型与邮箱配置' },
];

function WorkspaceNavigation({ page, navigate, attention = 0, showBoard }: {
  page: Page; navigate(page: Page): void; attention?: number; showBoard: boolean;
}) {
  const primary: Page[] = ['workspaces', 'board', 'tasks', 'library'];
  const icons: Partial<Record<Page, IconName>> = { workspaces: 'focus', board: 'board', tasks: 'tasks', library: 'file' };
  const visible = primary.flatMap(id => workbenchPages.filter(p => p.id === id && (id !== 'board' || showBoard)));
  return <nav className="lv-nav" aria-label="主导航">{visible.map(p =>
    <button type="button" key={p.id} aria-current={page === p.id ? 'page' : undefined}
      onClick={() => navigate(p.id)}>
      <Icon name={icons[p.id] ?? 'overview'} size={17} /><span>{p.label}</span>{p.id === 'workspaces' && attention > 0 && <b>{attention}</b>}
    </button>)}</nav>;
}

export function WorkbenchShell({ page, navigate, attention = 0, label, picker, system, openHistory, actions, children, practice = false }: {
  page: Page; navigate(page: Page): void; attention?: number; label?: string; picker?: React.ReactNode; system?: React.ReactNode;
  openHistory?(): void; actions?: React.ReactNode; children: React.ReactNode; practice?: boolean;
}) {
  const narrowRail = () => window.matchMedia?.('(max-width: 720px)');
  const [collapsed, setCollapsed] = useState(() => !!narrowRail()?.matches);
  const toggle = useRef<HTMLButtonElement>(null), expand = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const query = narrowRail();
    const resize = (event: MediaQueryListEvent) => setCollapsed(event.matches);
    query?.addEventListener('change', resize);
    return () => query?.removeEventListener('change', resize);
  }, []);
  useEffect(() => { if (menu.current) menu.current.open = false; }, [page]);
  function showRail(value: boolean) {
    setCollapsed(!value);
    requestAnimationFrame(() => (value ? toggle : expand).current?.focus());
  }
  function choose(next: Page) {
    if (narrowRail()?.matches) setCollapsed(true);
    if (menu.current) menu.current.open = false;
    navigate(next);
  }
  function dismissMenu() {
    if (!menu.current) return;
    menu.current.open = false;
    menu.current.querySelector('summary')?.focus();
  }
  const heading = workbenchPages.find(item => item.id === page)!;
  return <div className={'lv-app lv-shell' + (collapsed ? ' is-collapsed' : '')} data-guide-step={practice ? page : undefined}>
    <aside id="loom-sidebar" className="lv-rail" aria-label="工作台侧边栏">
      <div className="lv-rail-top">
        <button type="button" className="lv-brand" onClick={() => choose('workspaces')} aria-label="Loom 工作空间"><img src={logo} width="24" height="24" alt="" />Loom</button>
        <button ref={toggle} type="button" className="lv-icon-btn lv-rail-toggle" aria-label="收起侧边栏" aria-expanded={!collapsed}
          aria-controls="loom-sidebar" onClick={() => showRail(false)}><Icon name="sidebar" size={17} /></button>
      </div>
      {picker}
      <WorkspaceNavigation page={page} navigate={choose} attention={attention} showBoard={practice || summaryEnabled()} />
      <div className="lv-rail-foot">
        <button type="button" className="lv-rail-settings" aria-current={['settings','codex','sync'].includes(page) ? 'page' : undefined}
          onClick={() => choose('settings')}><Icon name="settings" size={17} />偏好设置</button>
        <details className="lv-system-menu" ref={menu}>
          <summary><span className="lv-rail-initial" aria-hidden="true">F</span><span>Friday 工作台</span><Icon name="more" size={16} /></summary>
          <div className="lv-system-options" onKeyDown={event => {
            if (event.key === 'Escape') { event.preventDefault(); dismissMenu(); }
          }}>
            {system}
            <button type="button" onClick={() => choose('inbox')}><Icon name="message" size={16} />群消息</button>
            <button type="button" onClick={() => choose('delegations')}><Icon name="clock" size={16} />管理持续委托</button>
            <button type="button" aria-haspopup="dialog" disabled={!openHistory} title={openHistory ? undefined : '请选择支持补读的群工作空间'}
              onClick={() => { dismissMenu(); openHistory?.(); }}><Icon name="history" size={16} />补读入群前历史</button>
          </div>
        </details>
      </div>
    </aside>
    {!collapsed && <button type="button" className="lv-rail-scrim" aria-label="关闭侧边栏" tabIndex={-1} onClick={() => showRail(false)} />}
    <div className="lv-shell-main">
      <header className="lv-top lv-shell-bar">
        {collapsed && <button ref={expand} type="button" className="lv-icon-btn lv-rail-toggle" aria-label="展开侧边栏" aria-expanded={false}
          aria-controls="loom-sidebar" onClick={() => showRail(true)}><Icon name="sidebar" size={17} /></button>}
        <span className="lv-breadcrumb">{label && label !== heading.label && <><span>{label}</span><i aria-hidden="true">·</i></>}{heading.label}</span>
        <div className="lv-shell-actions">{actions}</div>
      </header>
      <main className="lv-main" id="main">{children}</main>
    </div>
  </div>;
}


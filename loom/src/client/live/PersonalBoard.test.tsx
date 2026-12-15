// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { LoomSummary, LoomSummaryBoard } from '../../../../src/app/loom-types';
import { PersonalBoard } from './PersonalBoard';

it.each([false, true])('exports the visible report as a new Base and keeps the binding form (authorization retry: %s)', async recovery => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div'), root = createRoot(container);
  const meta = document.createElement('meta');
  meta.name = 'loom-group-summaries'; meta.content = '1';
  document.head.append(meta);
  document.body.append(container);
  const board = 'report-board', selected = 'selected-week', latest = 'latest-week';
  const config: LoomSummaryBoard = {
    groups: [], baseSync: { template: false, permissionsUrl: 'https://open.feishu.cn/app/cli_test/auth',
      exportScopes: ['base:app:create', 'base:table:create'], syncScopes: ['base:record:read'] }, delegations: [{
      id: board, revision: 1, cadence: 'weekly', groups: [], day: 1, time: '09:00',
      enabled: false, nextRun: '', latest, imported: { title: '研发周报', source: 'feishu' },
    }],
  };
  const previousPage = location.href;
  if (recovery) history.replaceState(null, '', '?' + new URLSearchParams({
    baseBoard: board, baseReport: selected, baseAction: 'export', baseIssue: 'scope', baseScopes: 'base:app:create',
  }) + '#board');
  const report: LoomSummary = {
    id: selected, delegationId: board, cadence: 'weekly', groups: [], start: '2026-11-16', end: '2026-11-22',
    createdAt: '2026-11-23T01:00:00.000Z', label: '11/16 – 11/22', sources: [], unassigned: [],
    projects: [{ id: 'project', name: '灯塔项目', group: '研发', status: 'progress',
      items: [{ title: '联调', status: 'progress', text: '已完成联调', next: '安排验收', evidence: [] }] }],
  };
  const url = 'https://company.feishu.cn/base/basExport1?table=tblExport1';
  const summary = '/orchestrator/api/loom/workbench/summaries';
  const path = summary + '/' + board;
  let exported = false;
  const fetch = vi.fn(async (input: string, options: RequestInit) => {
    if (input === summary) return Response.json(config);
    if (input === path + '?report=' + selected) return Response.json({ delegation: config.delegations[0], report, hasOlder: true });
    if (input === path + '/base?report=' + selected) return Response.json({ state: 'unbound', automatic: false });
    if (input === path + '/base-export?report=' + selected) return Response.json(exported ? { state: 'done', url } : { state: 'ready' });
    if (input === path + '/base' && options.method === 'POST') {
      expect(JSON.parse(String(options.body))).toEqual({ action: 'export', reportId: selected });
      exported = true;
      return Response.json({});
    }
    throw new Error('Unexpected summary endpoint');
  });
  vi.stubGlobal('fetch', fetch);
  const button = (label: string) => [...document.querySelectorAll('button')].find(node => node.textContent === label)!;
  try {
    await act(async () => root.render(<PersonalBoard selectedDelegation={recovery ? undefined : board} reportId={recovery ? undefined : selected}
      runs={[]} manage={vi.fn()} notify={vi.fn()} />));
    expect(document.querySelector('.lv-project-list')?.textContent).toContain('灯塔项目');
    if (recovery) {
      const alert = document.querySelector('[role=alert]')!;
      expect(alert.textContent).toContain('飞书未授予本次操作所需的多维表格权限');
      expect(alert.querySelector('a')?.getAttribute('href')).toBe(config.baseSync!.permissionsUrl);
      expect([...alert.querySelectorAll('code')].map(element => element.textContent)).toEqual(['base:app:create']);
      expect(location.search).toBe('');
    }
    const toolbar = document.querySelector('.lv-board-controls')!;
    expect(toolbar.contains(button('导入周报'))).toBe(true);
    expect(toolbar.contains(button('同步飞书多维表格'))).toBe(true);
    await act(async () => button('同步飞书多维表格').click());
    expect(document.querySelector('[role=dialog]')?.textContent).toContain('绑定飞书多维表格');
    expect(document.querySelector('[role=dialog] input[type=url]')).not.toBeNull();
    await act(async () => button('取消').click());
    const exportLabel = recovery ? '重新授权并导出' : '导出为飞书多维表格';
    expect(button(exportLabel).disabled).toBe(false);
    expect(toolbar.contains(button(exportLabel))).toBe(true);
    expect(button(exportLabel).querySelector('svg + span')?.textContent).toBe(exportLabel);
    await act(async () => button(exportLabel).click());
    expect(document.querySelector('.lv-base-authorization')).toBeNull();
    expect(document.querySelector('.lv-base-export a')?.getAttribute('href')).toBe(url);
    expect(fetch.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1);
    expect(document.querySelector('.lv-project-list')?.textContent).toContain('已完成联调');
  } finally {
    await act(async () => root.unmount());
    container.remove(); meta.remove(); vi.unstubAllGlobals();
    history.replaceState(null, '', previousPage);
  }
});

it('creates a group summary in the board menu and opens its new board', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div'), root = createRoot(container);
  const meta = document.createElement('meta');
  meta.name = 'loom-group-summaries'; meta.content = '1';
  document.head.append(meta); document.body.append(container);
  const path = '/orchestrator/api/loom/workbench/summaries', notify = vi.fn();
  const group = { workspace: 'group-one', installation: 'shared' as const, name: '研发群' };
  const next = { id: 'weekly', cadence: 'weekly', groups: [{ workspace: group.workspace, installation: group.installation }],
    nextRun: '2026-11-30T01:00:00Z', enabled: true, day: 1, time: '09:00', revision: 1 };
  let saved = false;
  const fetch = vi.fn(async (input: string, options: RequestInit) => {
    if (input === path && options.method === 'POST') {
      expect(JSON.parse(String(options.body))).toEqual({ cadence: 'weekly', groups: next.groups, enabled: true, day: 1, time: '09:00' });
      saved = true;
      return Response.json(next);
    }
    if (input === path) return Response.json({ groups: [group], delegations: saved ? [next] : [] });
    if (input === path + '/weekly' && saved) return Response.json({ delegation: next, hasOlder: false });
    throw new Error('Unexpected summary endpoint');
  });
  vi.stubGlobal('fetch', fetch);
  try {
    await act(async () => root.render(<PersonalBoard runs={[]} manage={vi.fn()} notify={notify} />));
    const menu = document.querySelector<HTMLDetailsElement>('.lv-board-menu')!;
    const summary = menu.querySelector('summary')!;
    await act(async () => summary.click());
    const entry = [...menu.querySelectorAll('button')].find(node => node.textContent === '群聊总结')!;
    await act(async () => entry.click());
    expect(menu.open).toBe(false);
    const dialog = document.querySelector('[role=dialog]')!;
    expect(dialog.querySelector('h2')?.textContent).toBe('新建群聊总结');
    const save = dialog.querySelector<HTMLButtonElement>('button[type=submit]')!;
    expect(save.disabled).toBe(true);
    expect(fetch.mock.calls.some(([, options]) => options.method === 'POST')).toBe(false);
    await act(async () => dialog.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    expect(save.disabled).toBe(false);
    const form = dialog.querySelector('form')!;
    await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(notify).toHaveBeenCalledWith('群聊总结已保存。');
    expect(document.querySelector('[role=dialog]')).toBeNull();
    expect(document.querySelector<HTMLSelectElement>('[aria-label="切换看板"]')?.value).toBe('weekly');
    expect(location.hash).toBe('');
  } finally {
    await act(async () => root.unmount());
    container.remove(); meta.remove(); vi.unstubAllGlobals();
  }
});

it('weekly-board acceptance keeps the report in focus while navigating periods, retrying sync, and opening project history', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div'), root = createRoot(container);
  const meta = document.createElement('meta');
  meta.name = 'loom-group-summaries'; meta.content = '1';
  document.head.append(meta); document.body.append(container);
  const id = 'weekly-source', latest = 'latest', older = 'older', failed = 'failed';
  const link = 'https://example.feishu.cn/docx/WeeklySource';
  const reason = '拾序整理超时（单次上限 360 秒）。请重试同步。';
  const config: LoomSummaryBoard = {
    groups: [], weeklyReportSubscription: true, delegations: [{
      id, latest, revision: 1, cadence: 'weekly', groups: [], time: '15:00', day: 1, nextRun: '2026-12-14T07:00:00Z',
      enabled: true, imported: { title: '产品部周报', source: 'feishu' }, weeklyProjects: true,
      subscription: { url: link, status: 'failed', wikiCounts: { children: 3, documents: 3, read: 2 } }, lastFailure: reason,
    }],
  };
  const periods = [
    { id: failed, reportId: failed, label: '2026-12-07', status: 'failed', urls: [link], reason },
    { id: latest, reportId: latest, label: '2026-11-30', status: 'synced', urls: [link] },
    { id: older, reportId: older, label: '2026-11-23', status: 'synced', urls: [link] },
  ];
  const path = '/orchestrator/api/loom/workbench/summaries';
  const boardPath = path + '/' + id;
  let interruptSelectedRead = false;
  const fetch = vi.fn(async (input: string, options: RequestInit) => {
    const board = config.delegations[0]!;
    if (input === path) return Response.json(config);
    if (input === boardPath + '/subscription' && options.method === 'POST') {
      const body = JSON.parse(String(options.body));
      if (body.action==='refresh') {
        expect(body).toEqual({action:'refresh'});
        board.subscription!.status = 'queued';
        interruptSelectedRead = true;
      } else {
        expect(body).toEqual({action:'schedule',time:'16:30',revision:1});
        board.time = body.time;
        board.revision++;
      }
      return Response.json(board);
    }
    if (input === boardPath + '/weekly-projects') return Response.json({revision:1,pending:[],projects:[{
      id:'lighthouse',name:'灯塔项目',fields:{},confirmed:[],items:[
        {id:'handover',name:'准备交接材料',kind:'task',status:'in_progress',fields:{},confirmed:[],dependsOn:[]},
      ],
    }]});
    if (input === boardPath + '/weekly-projects/history') return Response.json({events:[{
      id:'history',at:'2026-12-01T07:00:00Z',action:'edited',projectId:'lighthouse',project:'灯塔项目',name:'准备交接材料',fields:{},
    }]});
    const requested = new URL(input, location.origin);
    const period = requested.pathname === boardPath && periods.find(item => item.id === (requested.searchParams.get('report') ?? latest));
    if (!period) throw new Error('Unexpected endpoint');
    if (interruptSelectedRead) {
      interruptSelectedRead = false;
      return Response.json({error:'看板连接暂时中断'}, {status:503});
    }
    const report: LoomSummary = {
      id: period.id, delegationId: id, cadence: 'weekly', groups: [], start: period.label, end: period.label,
      label: period.label, createdAt: '2026-12-07T07:00:00Z', unassigned: [],
      projects: period.id === latest ? [{id:'project',name:'灯塔项目',group:'研发',status:'progress',
        items:[{title:'联调',status:'progress',text:'已完成联调',next:'安排验收',evidence:[]}]}] : [],
      sources: [{ id: period.id, group: '飞书云文档', text: period.id === failed ? '保留的周报原文' : '已读取周报正文', url: link, at: period.label }],
    };
    return Response.json({ delegation: board, report, periods, selectedPeriod: period.id, hasOlder: period.id === latest });
  });
  vi.stubGlobal('fetch', fetch);
  const selector = () => container.querySelector<HTMLSelectElement>('[aria-label="周报日期"]')!;
  const button = (label: string, scope: ParentNode = container) => [...scope.querySelectorAll<HTMLButtonElement>('button')]
    .find(node => node.textContent === label || node.getAttribute('aria-label') === label)!;
  try {
    await act(async () => root.render(<PersonalBoard runs={[]} manage={vi.fn()} notify={vi.fn()} />));
    expect(container.querySelector('h1')?.textContent).toBe('个人看板');
    expect(container.querySelector('.lv-board-controls')?.contains(button('导入周报'))).toBe(true);
    expect(selector().value).toBe(latest);
    expect(container.querySelector('.lv-project-list')?.textContent).toContain('已完成联调');
    expect(container.querySelector('[role=alert]')?.textContent).toContain(reason);
    expect(container.textContent).not.toContain('准备交接材料');
    const focus = button('项目与任务');
    focus.focus();
    await act(async () => focus.click());
    const drawer = document.querySelector('[role=dialog]')!;
    expect(drawer.textContent).toContain('准备交接材料');
    expect(container.querySelector('.lv-project-list')?.textContent).toContain('已完成联调');
    await act(async () => button('项目历史', drawer).click());
    expect([...document.querySelectorAll('[role=dialog]')].at(-1)?.textContent).toContain('准备交接材料 · 人工修改');
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape'})));
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape'})));
    expect(document.activeElement).toBe(focus);
    await act(async () => button('周报订阅设置').click());
    const settings = document.querySelector('[role=dialog]')!;
    expect(settings.textContent).toContain('目录子节点 3 个，成功读取 2/3 份云文档');
    expect(settings.querySelector('a')?.getAttribute('href')).toBe(link);
    const time = settings.querySelector<HTMLInputElement>('input[type=time]')!;
    expect(time.value).toBe('15:00');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(time, '16:30');
      time.dispatchEvent(new Event('input', {bubbles:true}));
    });
    const save = button('保存时间', settings);
    expect(save.disabled).toBe(false);
    await act(async () => save.click());
    expect(save.disabled).toBe(true);
    expect(time.value).toBe('16:30');
    await act(async () => button('关闭', settings).click());

    await act(async () => button('上一期').click());
    expect(selector().value).toBe(older);
    expect(container.textContent).toContain('本期暂无可核实的项目进展');
    await act(async () => button('下一期').click());
    expect(selector().value).toBe(latest);
    await act(async () => {
      selector().value = failed;
      selector().dispatchEvent(new Event('change', {bubbles:true}));
    });
    expect(selector().value).toBe(failed);
    expect(container.textContent).toContain('保留的周报原文');
    expect(container.textContent).toContain(reason);
    expect(container.querySelector('.lv-summary-source a')?.getAttribute('href')).toBe(link);
    await act(async () => button('重试同步').click());
    expect(container.textContent).toContain('看板连接暂时中断');
    expect(container.textContent).toContain('保留的周报原文');
    expect(selector().value).toBe(failed);
    await act(async () => button('重试读取').click());
    expect(container.textContent).toContain('等待同步');
    expect(selector().value).toBe(failed);
    expect(container.querySelector<HTMLSelectElement>('[aria-label="切换看板"]')?.value).toBe(id);
  } finally {
    await act(async () => root.unmount());
    container.remove(); meta.remove(); vi.unstubAllGlobals();
  }
});

it.each([true, false])('shows the current batch while recovering a report (subscription: %s)', async subscribed => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div'), root = createRoot(container);
  const meta = document.createElement('meta');
  meta.name = 'loom-group-summaries'; meta.content = '1';
  document.head.append(meta); document.body.append(container);
  const phase = '单次输出超出模型长度限制，已拆小批次继续整理。拾序正在整理第 3/7 批';
  const board: LoomSummaryBoard = { groups: [], delegations: [{
    id: 'batch', revision: 1, cadence: 'weekly', groups: [], day: 1, time: '15:00', enabled: subscribed,
    nextRun: '', imported: { title: '产品部周报', source: 'feishu' },
    ...(subscribed && { subscription: { url: 'https://example.feishu.cn/wiki/Weekly', status: 'syncing', phase } }),
  }] };
  vi.stubGlobal('fetch', vi.fn(async (input: string) => Response.json(input.endsWith('/batch')
    ? { delegation: board.delegations[0], hasOlder: false, periods: [] } : board)));
  try {
    await act(async () => root.render(<PersonalBoard manage={vi.fn()} notify={vi.fn()} runs={subscribed ? [] : [{
      id: 'run', delegationId: 'batch', cadence: 'weekly', groups: [], label: '周报', state: 'running', phase,
      updatedAt: '2026-12-14T07:00:00Z',
    }]} />));
    expect([...container.querySelectorAll('[role=status]')].some(n => n.textContent === phase)).toBe(true);
  } finally {
    await act(async () => root.unmount());
    container.remove(); meta.remove(); vi.unstubAllGlobals();
  }
});

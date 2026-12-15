// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LiveApp } from '../LiveApp';
import { catalogReader } from './catalog';
import { currentLoomRelease } from '../../../../src/app/loom-releases';
import { guideRoundQuery } from '../../../../src/app/loom-guide';
import { searchRank, recordSearchLabel } from '../../../../src/app/loom-search';

const shared = '公司群', personal = '个人群';
const group = (name: string, spaceId = 'same-space') => ({ spaceId, name, chatId: 'oc_' + name });
let root: Root;
let revoked = false, blockSecondPage = false;
const reads: string[] = [];
const writes: { path: string; body: unknown }[] = [];
type TaskControl = { mode: 'agent' | 'paused'; revision: number; pending: number };
function setup(employee: boolean, groupHistory = false, memory = false, control?: (kind: 'read' | 'write') => Promise<TaskControl>, taskId = 'same-task') {
  document.head.innerHTML = '<meta name="loom-product-server"><meta name="loom-multiple-groups">' + (employee ? '<meta name="loom-employee-setup">' : '');
  if (memory) document.head.insertAdjacentHTML('beforeend', '<meta name="loom-personal-memory">');
  // The selected space uses the personal installation; opening a company task must explicitly override it.
  history.replaceState(null, '', '/orchestrator/loom/?installation=mine&workspace=same-space#tasks');
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const u = new URL(url, location.href), mine = u.searchParams.get('installation') === 'mine';
    const name = mine ? personal : shared, scope = u.searchParams.get('workspace');
    const path = u.pathname.replace('/orchestrator/api/loom', '');
    const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    if (init.method && init.method !== 'GET') writes.push({ path: url, body: JSON.parse(String(init.body)) });
    else reads.push(url);
    if (path === '/auth/session') return response({ csrf: 'test' });
    if (path.endsWith('/personal/guide')) {
      expect(u.search).toBe(guideRoundQuery);
      return response({ guideSeen:true, guideKey:'test-round' });
    }
    if (path.endsWith('/personal/release')) return response({ version: currentLoomRelease.version, receiptKey: 'test-round', seen: true });
    if (path.endsWith('/personal/status')) return response({ phase: 'workspace', spaceId: 'same-space', sharedSpaceId: 'same-space', admissionRole: 'member' });
    if (memory && path === '/workbench/memory') {
      expect(u.search).toBe('');
      return response({ memories: [{ id: 'private', title: '个人表达偏好', guidance: '结论放第一段', state: 'active', revision: 1,
        scope: 'writing', match: '', evidence: [] }], tasks: [] });
    }
    if (path === '/workbench/summaries/runs') return response([]);
    if (path === '/workbench/summaries' || path.startsWith('/workbench/summaries/')) {
      expect(mine).toBe(false);
      expect(scope).toBeNull();
      const delegation = { id: 'board-one', cadence: 'weekly', groups: [], latest: 'report-one', enabled: true, day: 5, time: '17:00' };
      if (path === '/workbench/summaries') return response({ groups: [], delegations: [delegation], baseSync: { template: true } });
      expect(u.searchParams.get('report')).toBe('report-one');
      if (path.endsWith('/base')) return response({ state: 'unbound', automatic: false });
      return response({ delegation, report: {
        id: 'report-one', delegationId: delegation.id, cadence: 'weekly', label: '本期周报', groups: [], sources: [], unassigned: [],
        start: '2026-11-16', end: '2026-11-22', createdAt: '2026-11-23T01:00:00.000Z',
        projects: [{ id: 'glasses', name: '智能眼镜项目', group: '研发群', items: [{
          title: '完成联调', status: 'progress', text: '完成联调', next: '', subproject: '语音联调', evidence: [],
        }] }],
      } });
    }
    if (path === '/workspaces') {
      expect(scope).toBeNull();
      return response({ groups: !mine && revoked ? [] : [group(name)] });
    }
    expect(scope).toBe('same-space');
    if (!mine && revoked) return response({error:'已撤销授权'},403);
    const older = u.searchParams.has('after'), id = older ? 'old' : taskId, at = mine ? 1000 : 2000;
    if (older && blockSecondPage && !mine) return response({ error: '来源不可用' }, 403);
    const report = { subject: id, kind: 'task', title: name + '报告' + (older ? '历史' : ''), body: name+'正文', sources: [], at: new Date(at).toISOString(), version: 1, author: 'agent' };
    const workspace = { mode: 'group', group: { name, chatId: 'oc_' + name, masters: [{ id: 'owner', name: '群管理员' }] },
        ...(memory && { memoryAvailable: true }),
        ...(groupHistory && { historyAvailable: true, canManage: mine, operator: 'owner' }) };
    const task = { id, title: name + (older ? '历史' : '任务'), ruleIds: ['daily'], description: mine ? 'Local task' : 'Loom task', updatedAt: older ? 0 : at,
      createdAt: at, status: 'open', control: { mode: 'agent', revision: 3, pending: 0 } };
    if (path === '' || path === '/catalog') return response({
      workspace, paused: false, tasks: [task],
      artifacts: [{ ...report, body: '' }], drafts: [], ...(path === '' && { mode: 'auto', model:'synthetic', rules:[], automation:{maxWorkers:2}, connection:{chats:[]}, events: [] }),
      delegations: [{id:'daily',title:name+'委托',taskIds:['same-task'],scopes:[],keywords:[],available:true}], resultDeliveries: [],
      ...(!mine && !older ? { next:'page/2+' } : {}),
    });
    if (path === '/catalog/search') {
      const q = u.searchParams.get('q')!, label = u.searchParams.get('label')!;
      const records = [{ kind: 'task' as const, id, title: task.title }, { kind: 'doc' as const, id, title: report.title }];
      return response({ hits: records.flatMap(record => {
        const rank = searchRank(q, record.title, recordSearchLabel(record.kind, label), record.kind === 'task' ? task.description : undefined);
        return rank === undefined ? [] : [{ ...record, rank }];
      }), ...(!mine && !older ? { next: 'page/2+' } : {}) });
    }
    if (path === `/tasks/${taskId}` || path === '/tasks/old') return response({
      workspace, paused: false, artifact: report, task: { ...task, id: path.split('/').at(-1),
        control: control && !mine ? await control('read') : task.control },
    });
    if (path === '/catalog/sources') return response([]);
    if (path === `/tasks/${taskId}/progress`) return response({label:name+'进展',events:[],control:{mode:'agent',pending:[]}});
    if (path === '/group-history') return response({ before: '2026-11-26T09:00:00.000Z' });
    if (memory && path === '/workspace-memory') return response({ entries: [
      { id: 'same-memory', subject: name + '发布决定', topic: '发布', kind: 'decision', status: 'active', revision: 1,
        text: '周一上午发布', at: new Date(at).toISOString() },
    ] });
    if (path === '/tasks/same-task/control') { await control?.('write'); return response({}); }
    if (path === `/tasks/${taskId}/delivery`) return response({ setting: { mode: 'feishu', effectiveMode: 'feishu', revision: 0 },
      receipts: [{ id: 'old-receipt', ticketId: 'same-task', version: 1, status: 'sent', destination: name + '原线程' }] });
    if (path === '/artifacts/same-task') return response({ artifact: report, versions:[report] });
    if (path === '/artifacts/same-task/export') return response({filename:'result.txt',content:name+'文件'});
    throw new Error('Unexpected URL: ' + url);
  });
}
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  revoked = false; blockSecondPage = false; reads.length = 0; writes.length = 0;
  vi.spyOn(window,'scrollTo').mockImplementation(()=>{});
});
afterEach(async () => {
  await act(async () => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  document.head.innerHTML = ''; document.body.innerHTML = ''; history.replaceState(null,'','/');
});
function button(label: string, parent: ParentNode = document) {
  const item = [...parent.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === label);
  expect(item, label).toBeDefined(); return item!;
}
const click = async (element: HTMLElement) => { await act(async () => element.click()); };
const press = (el: EventTarget, key: string, options: KeyboardEventInit = {}) =>
  act(async () => el.dispatchEvent(new KeyboardEvent('keydown', { ...options, key, bubbles: true, cancelable: true })));
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const searchReads = () => reads.filter(path => path.includes('/catalog/search?')).map(path => new URL(path, location.href));
const searchTitles = () => [...document.querySelectorAll('.lv-search-results [role=option] > span')].map(row => row.textContent);
const typeSearch = async (query: string) => {
  const input = document.querySelector<HTMLInputElement>('.lv-search-field input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, query);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return input;
};
it('opens the task from the Feishu link in its own installation when both installations have the same task ID', async () => {
  const id = 'a'.repeat(32);
  setup(true, false, false, undefined, id);
  history.replaceState(null, '', `/orchestrator/loom/?workspace=same-space&task=${id}#tasks`);
  await act(async () => root.render(<LiveApp />));
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('公司群进展');
  expect(reads).toContain(`/orchestrator/api/loom/tasks/${id}/progress?workspace=same-space`);
});
it('unifies both installations, preserves colliding IDs, and binds control, progress, report and export to the origin', async () => {
  setup(true);
  await act(async () => root.render(<LiveApp />));
  await click(button('加载更多记录'));
  const rows = [...document.querySelectorAll<HTMLButtonElement>('.lv-task-row')];
  expect(rows.map(row => row.querySelector('strong')?.textContent)).toEqual(['公司群任务','个人群任务','公司群历史']);
  expect(rows.map(row => row.querySelector('.lv-origin')?.textContent)).toEqual([shared,personal,shared]);
  await click(rows[0]!);
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('公司群进展');
  await click(button('接管'));
  expect(writes).toEqual([{path:'/orchestrator/api/loom/tasks/same-task/control?workspace=same-space',body:{action:'takeover',revision:3}}]);
  await click(button('打开报告'));
  expect(document.querySelector('article.lv-doc')?.textContent).toContain('公司群正文');
  vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>{});
  Object.defineProperty(URL,'createObjectURL',{configurable:true,value:()=> 'blob:test'});
  Object.defineProperty(URL,'revokeObjectURL',{configurable:true,value:()=>{}});
  await click(button('导出 TXT'));
  expect(reads).toContain('/orchestrator/api/loom/artifacts/same-task/export?version=1&workspace=same-space');
  expect(location.search).toBe('?installation=mine&workspace=same-space');
  // Losing membership removes the open report and all of the group's cached rows.
  revoked = true;
  document.querySelector<HTMLDetailsElement>('.lv-system-menu')!.open = true;
  await click(button('刷新'));
  expect(document.querySelector('[role=dialog]')).toBeNull();
  expect(document.body.textContent).not.toContain('公司群任务');
  await click(button('资料库',document.querySelector('nav')!));
  await click(document.querySelector<HTMLButtonElement>('.lv-row')!);
  expect(document.querySelector('article.lv-doc')?.textContent).toContain('个人群正文');
  expect(reads).toContain('/orchestrator/api/loom/artifacts/same-task?installation=mine&workspace=same-space');
});
it('drops every row of a group whose later page fails, and keeps other authorized groups', async () => {
  setup(true);
  const read = catalogReader(true);
  const first = await read(new AbortController().signal);
  expect(first.spaces.flatMap(s => s.data.tasks).length).toBe(2);
  expect(first.spaces.find(s => s.label === shared)?.data.next).toBe('page/2+');
  blockSecondPage = true;
  const partial = await read(new AbortController().signal, undefined, 2);
  expect(partial.failed).toBe(1); expect(partial.spaces.map(s=>s.label)).toEqual([personal]);
  expect(reads).toContain('/orchestrator/api/loom/catalog?after=page%2F2%2B&workspace=same-space');
  expect(partial.spaces[0]?.request).toBe(first.spaces.find(s=>s.label===personal)?.request);
});

it.each(['tasks', 'library'])('renders six groups in %s before the last group takes 350ms, then clears failed and expired data', async page => {
  setup(false);
  history.replaceState(null, '', '/orchestrator/loom/?workspace=group-0#' + page);
  const fixtureFetch = globalThis.fetch;
  const groups = Array.from({ length: 7 }, (_, index) => group('合成群' + index, 'group-' + index));
  let fail = false, expire = false;
  vi.useFakeTimers();
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(url, location.href);
    if (pathname === '/orchestrator/api/loom/workspaces') return Response.json({ groups });
    if (pathname !== '/orchestrator/api/loom/catalog') return fixtureFetch(url, init);
    const origin = groups.find(group => group.spaceId === searchParams.get('workspace'))!;
    reads.push(url);
    if (origin === groups[6]) await new Promise(resolve => setTimeout(resolve, 350));
    if (fail && origin === groups[1]) return Response.json({ error: '读取失败' }, { status: 503 });
    if (expire && origin === groups[3]) return Response.json({ error: '授权过期' }, { status: 403 });
    const tasks = Array.from({ length: 8 }, (_, index) => ({
      id: 'task-' + index, title: origin.name + '任务' + index, description: '', updatedAt: index, summary: '',
      status: 'open', completed: false, ruleIds: [], control: { mode: 'agent' },
    }));
    return Response.json({ paused: false, tasks, drafts: [], delegations: [], resultDeliveries: [],
      artifacts: tasks.map(task => ({ subject: task.id, title: task.title + '报告', kind: 'task', version: 1, author: 'agent', at: '2026-12-01T00:00:00Z' })) });
  });
  try {
    await act(async () => root.render(<LiveApp />));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(document.querySelectorAll('.lv-row')).toHaveLength(48);
    expect(document.body.textContent).toContain('正在读取其余工作空间');
    expect(reads.filter(path => /\/(?:catalog\/sources|tasks\/|artifacts\/)|\/loom\?/.test(path))).toEqual([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(349); });
    expect(document.querySelectorAll('.lv-row')).toHaveLength(48);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(document.querySelectorAll('.lv-row')).toHaveLength(56);
    expect(document.body.textContent).not.toContain('正在读取其余工作空间');

    fail = expire = true;
    document.querySelector<HTMLDetailsElement>('.lv-system-menu')!.open = true;
    await click(button('刷新'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(document.querySelectorAll('.lv-row')).toHaveLength(40);
    expect(document.body.textContent).toContain('部分工作空间暂时无法读取');
    expect(document.body.textContent).not.toContain('合成群3任务');
    await act(async () => { await vi.advanceTimersByTimeAsync(350); });
  } finally {
    vi.useRealTimers();
  }
});

it('reuses the home workspace and finds authorized older records with targeted search', async () => {
  vi.useFakeTimers();
  setup(true);
  history.replaceState(null, '', '/orchestrator/loom/?workspace=same-space#workspaces');
  await act(async () => root.render(<LiveApp />));
  expect(document.body.textContent, reads.join('\n')).toContain('公司群任务');
  reads.length = 0;
  await click(document.querySelector<HTMLButtonElement>('.lv-search-trigger')!);
  await typeSearch('公司群任务');
  expect(document.querySelector('.lv-search-results')?.textContent, reads.join('\n')).toContain('公司群任务');
  await advance(250);
  expect(reads.some(path => path.includes('/catalog/search') && path.includes('after=page%2F2%2B') && !path.includes('installation=mine'))).toBe(true);
  expect(reads.some(path => path.includes('/catalog/search') && !path.includes('after=') && !path.includes('installation=mine'))).toBe(false);
  expect(reads.some(path => /\/loom\?/.test(path) || /\/catalog\?/.test(path))).toBe(false);
  await typeSearch('公司群历史');
  await advance(250);
  const hit = [...document.querySelectorAll<HTMLElement>('[role=option]')].find(row => row.textContent?.includes('公司群历史'))!;
  expect(hit).toBeDefined();
  await click(hit);
  expect(reads).toContain('/orchestrator/api/loom/tasks/old?workspace=same-space');
  expect(document.querySelector('.lv-task-row')?.textContent).not.toContain('历史');
});

it('filters loaded tasks while typing and searches authorized history only for the final keyword', async () => {
  vi.useFakeTimers();
  setup(true);
  await act(async () => root.render(<LiveApp />));
  await click(document.querySelector<HTMLButtonElement>('.lv-search-trigger')!);

  for (const query of ['l', 'lo', 'loo', 'loom']) {
    await typeSearch(query);
    expect(searchReads()).toEqual([]);
    const titles = searchTitles();
    expect(titles).toContain('公司群任务');
    expect(titles.includes('个人群任务')).toBe(query.length <= 2);
    expect(titles).not.toContain('公司群历史');
    if (query !== 'loom') await advance(100);
  }
  await advance(249);
  expect(searchReads()).toEqual([]);
  await advance(1);
  expect(searchReads().map(url => Object.fromEntries(url.searchParams))).toEqual([
    { q: 'loom', label: shared, after: 'page/2+', workspace: 'same-space' },
  ]);
  expect(searchTitles()).toContain('公司群历史');
});

it.each(['clearing', 'closing'])('cancels the queued history search when %s global search', async action => {
  vi.useFakeTimers();
  setup(true);
  await act(async () => root.render(<LiveApp />));
  await click(document.querySelector<HTMLButtonElement>('.lv-search-trigger')!);
  await typeSearch('loom');
  await advance(100);
  if (action === 'clearing') await click(document.querySelector<HTMLButtonElement>('button[aria-label="清空搜索"]')!);
  else await click(document.querySelector<HTMLButtonElement>('button[aria-label="关闭搜索"]')!);
  await advance(250);
  expect(searchReads()).toEqual([]);
});

it('clears global search, restores shortcuts and focus, and discards the in-flight response', async () => {
  vi.useFakeTimers();
  setup(true);
  const fixtureFetch = globalThis.fetch;
  let staleSignal: AbortSignal | undefined;
  let finishStale!: (response: Response) => void;
  const stale = new Promise<Response>(resolve => { finishStale = resolve; });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.includes('/catalog/search?') && new URL(url, location.href).searchParams.get('q') === 'loom') {
      staleSignal = init?.signal ?? undefined;
      return stale;
    }
    return fixtureFetch(url, init);
  });
  await act(async () => root.render(<LiveApp />));
  await click(document.querySelector<HTMLButtonElement>('.lv-search-trigger')!);
  const dialog = document.querySelector('.lv-sheet.is-search')!;
  const clearSearch = () => dialog.querySelector<HTMLButtonElement>('button[aria-label="清空搜索"]');
  const shortcuts = searchTitles();
  expect(shortcuts).toContain('前往任务');
  expect(clearSearch()).toBeNull();

  const input = await typeSearch('loom');
  await advance(250);
  expect(staleSignal?.aborted).toBe(false);
  expect(searchTitles()).toContain('公司群任务');
  const clear = clearSearch();
  expect(clear).not.toBeNull();
  await act(async () => { clear!.focus(); clear!.click(); });
  expect(input.value).toBe('');
  expect(document.activeElement).toBe(input);
  expect(document.querySelector('.lv-sheet.is-search')).toBe(dialog);
  expect(clearSearch()).toBeNull();
  expect(searchTitles()).toEqual(shortcuts);
  expect(dialog.querySelector('.lv-search-status')).toBeNull();
  expect(staleSignal?.aborted).toBe(true);

  await typeSearch('公司群历史');
  await advance(250);
  const fresh = searchTitles();
  expect(fresh).toContain('公司群历史');
  await act(async () => finishStale(new Response(JSON.stringify({
    hits: [{ id: 'stale', kind: 'task', title: '公司群历史（过期结果）', rank: 0 }],
  }))));
  expect(searchTitles()).toEqual(fresh);
  expect(document.activeElement).toBe(input);
});

it('ignores a late history response after returning to the same keyword', async () => {
  vi.useFakeTimers();
  setup(true);
  const fixtureFetch = globalThis.fetch;
  let staleSignal: AbortSignal | undefined;
  let finishStale!: (response: Response) => void;
  const stale = new Promise<Response>(resolve => { finishStale = resolve; });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.includes('/catalog/search?') && !staleSignal) {
      staleSignal = init?.signal ?? undefined;
      return stale;
    }
    return fixtureFetch(url, init);
  });
  await act(async () => root.render(<LiveApp />));
  await click(document.querySelector<HTMLButtonElement>('.lv-search-trigger')!);
  await typeSearch('loom');
  await advance(250);
  expect(staleSignal?.aborted).toBe(false);

  await typeSearch('loo');
  expect(staleSignal?.aborted).toBe(true);
  await typeSearch('loom');
  await advance(250);
  expect(searchTitles()).toContain('公司群历史');
  await act(async () => finishStale(new Response(JSON.stringify({ hits: [{ id: 'stale', kind: 'task', title: 'Loom 过期历史', rank: 0 }] }))));
  expect(searchTitles()).toContain('公司群历史');
  expect(searchTitles()).not.toContain('Loom 过期历史');
});

it('keeps task controls locked until a snapshot started after the pause returns', async () => {
  let releaseStale!: () => void, releaseFresh!: () => void;
  const stale = new Promise<void>(resolve => { releaseStale = resolve; });
  const fresh = new Promise<void>(resolve => { releaseFresh = resolve; });
  let reads = 0;
  let control: TaskControl = { mode: 'agent', revision: 3, pending: 0 };
  setup(true, false, false, async kind => {
    if (kind === 'write') control = { mode: 'paused', revision: 4, pending: 0 };
    else {
      const snapshot = control;
      const read = ++reads;
      if (read === 2) await stale;
      if (read === 3) await fresh;
      return snapshot;
    }
    return control;
  });
  await act(async () => root.render(<LiveApp />));
  await click(document.querySelector<HTMLButtonElement>('.lv-task-row')!);
  const dialog = document.querySelector('[role=dialog]')!;
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(reads).toBe(2);
  try {
    await click(button('暂停', dialog));
    expect(writes).toHaveLength(1);
    expect(button('暂停', dialog).disabled).toBe(true);
    await act(async () => releaseStale());
    expect(reads).toBe(3);
    expect(button('接管', dialog).disabled).toBe(true);
    await act(async () => releaseFresh());
    expect(button('继续任务', dialog).disabled).toBe(false);
  } finally {
    await act(async () => { releaseStale(); releaseFresh(); });
  }
});

it('loads the shared task receipt from its originating workspace even when it is absent from the snapshot', async () => {
  setup(true);
  await act(async () => root.render(<LiveApp />));
  await click(document.querySelector<HTMLButtonElement>('.lv-task-row')!);
  expect(document.querySelector('[role=dialog] .lv-receipts')?.textContent).toContain('公司群原线程');
  expect(reads).toContain('/orchestrator/api/loom/tasks/same-task/delivery?workspace=same-space');
});

it('uses four lightweight checks across seven idle groups and refreshes only changed work when visible', async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  document.head.innerHTML = '<meta name="loom-product-server"><meta name="loom-multiple-groups"><meta name="loom-group-summaries" content="1">';
  history.replaceState(null, '', '/orchestrator/loom/?workspace=group-1#tasks');
  const groups = Array.from({ length: 7 }, (_, i) => ({ ...group(`演示群 ${i + 1}`, `group-${i + 1}`), snapshotVersion: '1' }));
  const calls: { kind: string; workspace: string | null; unchanged?: boolean }[] = [];
  let finished = false, summaryDone = false;
  vi.stubGlobal('fetch', async (url: string) => {
    const path = new URL(url, location.href), workspace = path.searchParams.get('workspace');
    const route = path.pathname.replace('/orchestrator/api/loom', '');
    const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
    const at = new Date(1000).toISOString();
    if (route === '/workbench/status') return response({ authorized: true });
    if (route === '/workspaces') {
      expect(path.searchParams.get('updates')).toBe('1');
      expect(path.searchParams.get('runs')).toBe('1');
      expect(workspace).toBeNull();
      const runs = summaryDone ? [{ id: 'summary-run', delegationId: 'board', cadence: 'weekly', label: '本周汇总',
        groups: [], state: 'done', phase: '已生成', updatedAt: at }] : [];
      const version = groups.map(item => item.spaceId + ':' + item.snapshotVersion).join(',') + ':' + summaryDone;
      const unchanged = version === path.searchParams.get('since');
      calls.push({ kind: 'check', workspace, unchanged });
      return response(unchanged ? { version } : { version, data: { directory: { groups }, runs } });
    }
    if (route === '/catalog' || /^\/tasks\/task-group-\d+$/.test(route)) {
      calls.push({ kind: route, workspace });
      const found = groups.find(item => item.spaceId === workspace);
      if (!found) return response({ error: '权限已撤销' }, 403);
      const done = workspace === 'group-1' && finished;
      const base = { workspace: { mode: 'group', group: { name: found.name, masters: [] } }, paused: false };
      const task = { id: 'task-' + workspace, title: found.name + '的任务', ruleIds: [], description: '', updatedAt: 1000, createdAt: 1000,
        status: done ? 'ended' : 'open', completed: done, control: { mode: 'agent', revision: 1, pending: 0 } };
      return response(route === '/catalog' ? { ...base, tasks: [task], artifacts: [], drafts: [], delegations: [], resultDeliveries: [] } : { ...base, task });
    }
    calls.push({ kind: route, workspace });
    if (route.endsWith('/progress')) return response({ label: finished ? '已生成报告' : '正在整理任务', phase: finished ? 'completed' : 'model',
      elapsedMs: 0, events: [], control: { mode: 'agent', pending: [] } });
    if (route.endsWith('/delivery')) return response({ receipts: [{ id: 'receipt', version: 1, status: finished ? 'sent' : 'queued', destination: '飞书原线程' }] });
    throw new Error('Unexpected fixture route');
  });

  await act(async () => root.render(<LiveApp />));
  expect(calls.filter(call => call.kind === '/catalog')).toHaveLength(7);
  expect(calls.filter(call => call.kind === 'check')).toHaveLength(1);
  expect(document.querySelector('.lv-workspace-name')?.textContent).toBe('演示群 1');
  calls.length = 0;
  await act(async () => vi.advanceTimersByTimeAsync(17_000));
  expect(calls).toEqual(Array.from({ length: 4 }, () => ({ kind: 'check', workspace: null, unchanged: true })));

  const row = [...document.querySelectorAll<HTMLButtonElement>('.lv-task-row')].find(button => button.textContent?.includes('演示群 1的任务'))!;
  await click(row);
  expect(document.querySelector('.lv-now')?.textContent).toContain('正在整理任务');
  expect(document.querySelector('.lv-receipts')?.textContent).toContain('等待投递');
  calls.length = 0;
  hidden.mockReturnValue(true);
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  await act(async () => vi.advanceTimersByTimeAsync(17_000));
  expect(calls).toEqual([]);

  finished = true;
  groups[0].snapshotVersion = '2';
  hidden.mockReturnValue(false);
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(calls.filter(call => call.kind === 'check')).toHaveLength(1);
  expect(calls.filter(call => call.kind === '/catalog').map(call => call.workspace)).toEqual(['group-1']);
  expect(calls.filter(call => call.kind === '/tasks/task-group-1')).toHaveLength(1);
  expect(calls.filter(call => call.kind.endsWith('/progress') || call.kind.endsWith('/delivery')).map(call => call.workspace)).toEqual(['group-1', 'group-1']);
  expect(document.querySelector('.lv-now')?.textContent).toContain('已生成报告');
  expect(document.querySelector('.lv-receipts')?.textContent).toContain('已发到飞书');

  calls.length = 0;
  summaryDone = true;
  await act(async () => vi.advanceTimersByTimeAsync(4000));
  expect(document.body.textContent).toContain('本周汇总');
  expect(calls.filter(call => call.kind === '/catalog')).toEqual([]);

  calls.length = 0;
  groups.shift();
  await act(async () => vi.advanceTimersByTimeAsync(4000));
  expect(document.querySelector('[role=dialog]')).toBeNull();
  expect(document.body.textContent).not.toContain('演示群 1的任务');
  expect(document.querySelector('.lv-workspace-name')?.textContent).toBe('选择工作群');
  expect(calls.filter(call => call.kind === '/catalog')).toEqual([]);
});

it('dismisses a late release announcement before the task drawer and keeps its scroll lock', async () => {
  setup(true);
  const fixtureFetch = globalThis.fetch;
  let showRelease!: () => void;
  const release = new Promise<void>(resolve => { showRelease = resolve; });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (new URL(url, location.href).pathname.endsWith('/personal/release')) {
      await release;
      return new Response(JSON.stringify({ version: currentLoomRelease.version, receiptKey: 'layer-test', seen: init?.method === 'POST' }));
    }
    return fixtureFetch(url, init);
  });
  const originalOverflow = document.body.style.overflow;
  document.body.style.overflow = 'auto';
  try {
    await act(async () => root.render(<LiveApp />));
    const row = document.querySelector<HTMLButtonElement>('.lv-task-row')!;
    row.focus();
    await click(row);
    const drawer = document.querySelector<HTMLElement>('.lv-sheet.is-drawer')!;
    expect(document.activeElement).toBe(drawer);
    await act(async () => showRelease());
    const announcement = document.querySelector<HTMLElement>('.lv-release-dialog')!;
    expect(announcement).toBeTruthy();
    expect(document.activeElement).toBe(announcement);

    await press(announcement, 'Escape');
    expect(announcement.isConnected).toBe(false);
    expect(drawer.isConnected).toBe(true);
    expect(document.activeElement).toBe(drawer);
    expect(document.body.style.overflow).toBe('hidden');
    await press(drawer, 'Escape');
    expect(drawer.isConnected).toBe(false);
    expect(document.activeElement).toBe(row);
    expect(document.body.style.overflow).toBe('auto');
  } finally {
    await act(async () => root.render(null));
    document.body.style.overflow = originalOverflow;
    localStorage.removeItem('loom-release-pending:layer-test');
  }
});
it('uses only the company directory for an account without a personal installation', async () => {
  setup(false);
  const result = await catalogReader(false)(new AbortController().signal);
  expect(result.spaces.map(s=>s.label)).toEqual([shared]);
  expect(reads.some(path=>path.includes('installation=mine'))).toBe(false);
  expect(writes).toHaveLength(0);
});

it('keeps a delegation drill-down in its source workspace and restores all results when cleared', async () => {
  setup(true);
  location.hash = 'delegations';
  await act(async () => root.render(<LiveApp />));
  await click(button('任务 1'));
  expect(document.querySelector('.lv-filter')?.textContent).toContain('个人群委托');
  expect([...document.querySelectorAll('.lv-task-row strong')].map(el => el.textContent)).toEqual(['个人群任务']);
  await click(button('显示全部'));
  await click(button('加载更多记录'));
  expect(document.querySelectorAll('.lv-task-row')).toHaveLength(3);
  await click(button('资料库', document.querySelector('nav')!));
  const input = document.querySelector<HTMLInputElement>('[aria-label="搜索资料库"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,personal);
    input.dispatchEvent(new Event('input',{bubbles:true}));
  });
  expect(document.querySelectorAll('.lv-row')).toHaveLength(1);
  expect(document.querySelector('.lv-origin')?.textContent).toBe(personal);
});

it('opens search with the keyboard and resolves a task to its own installation from another page', async () => {
  vi.useFakeTimers();
  setup(true);
  history.replaceState(null, '', '#inbox');
  await act(async () => root.render(<LiveApp />));
  const trigger = document.querySelector<HTMLButtonElement>('.lv-search-trigger')!;
  expect(trigger.closest('.lv-shell-actions')?.textContent).not.toContain('刷新');
  await click(trigger);
  const input = await typeSearch('群任务');
  expect(document.activeElement).toBe(input);
  await advance(250);
  expect([...document.querySelectorAll('[role=option] > span')].map(row => row.textContent)).toEqual(['个人群任务', '公司群任务']);
  await press(input, 'ArrowDown');
  expect(document.getElementById(input.getAttribute('aria-activedescendant')!)?.textContent).toContain('公司群任务');
  await press(input, 'Enter', { isComposing: true });
  expect(document.querySelector('.lv-sheet.is-search')).not.toBeNull();
  await press(input, 'Enter');
  expect(location.hash).toBe('#tasks');
  expect(location.search).toBe('?installation=mine&workspace=same-space');
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('公司群进展');
  expect(reads).toContain('/orchestrator/api/loom/tasks/same-task/progress?workspace=same-space');
  await press(document, 'Escape');
  const taskFilter = document.querySelector<HTMLInputElement>('[aria-label="搜索任务"]')!;
  await act(async () => taskFilter.focus());
  await press(window, 'k', { ctrlKey: true });
  expect(document.querySelector('.lv-sheet.is-search')).not.toBeNull();
  await press(document, 'Escape');
  expect(document.activeElement).toBe(taskFilter);
  revoked = true;
  document.querySelector<HTMLDetailsElement>('.lv-system-menu')!.open = true;
  await click(button('刷新'));
  await click(trigger);
  await typeSearch('公司群');
  expect(document.querySelector('.lv-search-results')?.children).toHaveLength(0);
  expect(document.querySelector('.lv-search-status')?.textContent).toBe('无匹配结果');
  expect(writes).toHaveLength(0);
});

it.each(['持续委托', '管理持续委托'])('opens the delegation page from global search for %s', async query => {
  setup(true);
  await act(async () => root.render(<LiveApp />));
  await click(document.querySelector<HTMLButtonElement>('.lv-search-trigger')!);
  await typeSearch(query);

  const result = [...document.querySelectorAll<HTMLElement>('[role=option]')]
    .find(option => option.querySelector('span')?.textContent === '前往委托');
  expect(result).toBeDefined();
  await click(result!);

  expect(location.hash).toBe('#delegations');
  expect(document.querySelector('section[aria-label="持续委托"]')).not.toBeNull();
  expect(document.querySelector('.lv-sheet.is-search')).toBeNull();
  expect(writes).toHaveLength(0);
});

it('opens evidence for a matching subproject and reaches Base setup without writing', async () => {
  setup(true);
  const meta = document.createElement('meta');
  meta.name = 'loom-group-summaries'; meta.content = '1'; document.head.append(meta);
  await act(async () => root.render(<LiveApp />));
  const trigger = document.querySelector<HTMLButtonElement>('.lv-search-trigger')!;
  await click(trigger);
  await typeSearch('语音联调');
  const result = document.querySelector<HTMLElement>('.lv-search-results [role=option]')!;
  expect(result.textContent).toContain('子项目');
  await click(result);
  expect(location.hash).toBe('#board');
  expect(document.querySelector('[role=dialog] h2')?.textContent).toBe('语音联调');
  await press(document, 'Escape');
  await click(trigger);
  await typeSearch('同步项目进展');
  await click(document.querySelector<HTMLElement>('.lv-search-results [role=option]')!);
  expect(document.querySelector('[role=dialog] h2')?.textContent).toBe('绑定飞书多维表格');
  expect(writes).toHaveLength(0);
});

it('opens the history form for the selected workspace from the global task list', async () => {
  setup(true, true);
  await act(async () => root.render(<LiveApp />));
  const menu = document.querySelector<HTMLDetailsElement>('.lv-system-menu')!;
  const summary = menu.querySelector('summary')!;
  await click(summary);
  await click(button('补读入群前历史', menu));
  expect(menu.open).toBe(false);
  const dialog = document.querySelector('[role=dialog]')!;
  expect(dialog.textContent).toContain(personal);
  expect(button('开始补读', dialog).disabled).toBe(true);
  expect(reads.filter(path => path.includes('group-history')))
    .toEqual(['/orchestrator/api/loom/group-history?installation=mine&workspace=same-space']);
  expect(writes).toHaveLength(0);
  await press(document, 'Escape');
  expect(document.querySelector('[role=dialog]')).toBeNull();
  expect(document.activeElement).toBe(summary);
});

it('switches between the selected group and private memories without merging their scopes', async () => {
  setup(true, false, true);
  location.hash = 'library';
  await act(async () => root.render(<LiveApp />));
  await click(button('记忆'));
  expect(document.querySelector('.lv-memory-list')?.textContent).toContain(personal + '发布决定');
  expect(reads.filter(path => path.includes('workspace-memory')))
    .toEqual(['/orchestrator/api/loom/workspace-memory?installation=mine&workspace=same-space']);
  expect(document.querySelector('.lv-memory-row-actions button')).toBeNull();
  await press(button('群工作空间记忆'), 'ArrowRight');
  expect(button('个人私有记忆').getAttribute('aria-selected')).toBe('true');
  expect(document.querySelector('.lv-memory-list')?.textContent).toContain('个人表达偏好');
  expect(document.querySelector('.lv-memory-list')?.textContent).not.toContain('发布决定');
  expect(reads).toContain('/orchestrator/api/loom/workbench/memory');
  expect(writes).toHaveLength(0);
});

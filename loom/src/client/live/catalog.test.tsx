// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LiveApp } from '../LiveApp';
import { catalogReader } from './catalog';

const shared = '公司群', personal = '个人群';
const group = (name: string, spaceId = 'same-space') => ({ spaceId, name, chatId: 'oc_' + name });
let root: Root;
let revoked = false, blockSecondPage = false;
const reads: string[] = [];
const writes: { path: string; body: unknown }[] = [];
function setup(employee: boolean) {
  document.head.innerHTML = '<meta name="loom-product-server"><meta name="loom-multiple-groups">' + (employee ? '<meta name="loom-employee-setup">' : '');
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
      expect(u.search).toBe('');
      return response({ guideSeen:true, guideKey:'test-round' });
    }
    if (path.endsWith('/personal/status')) return response({ phase: 'workspace', spaceId: 'same-space', sharedSpaceId: 'same-space', admissionRole: 'member' });
    if (path === '/workspaces') {
      expect(scope).toBeNull();
      return response({ groups: !mine && revoked ? [] : [group(name)] });
    }
    expect(scope).toBe('same-space');
    if (!mine && revoked) return response({error:'已撤销授权'},403);
    const older = u.searchParams.has('after'), id = older ? 'old' : 'same-task', at = mine ? 1000 : 2000;
    if (older && blockSecondPage && !mine) return response({ error: '来源不可用' }, 403);
    const report = { subject: id, kind: 'task', title: name + '报告' + (older ? '历史' : ''), body: name+'正文', sources: [], at: new Date(at).toISOString(), version: 1, author: 'agent' };
    if (path === '') return response({
      workspace: { mode: 'group', group: { name } }, paused: false,
      tasks: [{id, title: name + (older ? '历史' : '任务'), ruleIds: ['daily'], description: '', updatedAt: older ? 0 : at, createdAt: at, status: 'open', control: {mode:'agent',revision:3,pending:0}}],
      artifacts: [{ ...report, body: '' }], drafts: [], mode: 'auto', model:'synthetic', rules:[], automation:{maxWorkers:2}, connection:{chats:[]},
      delegations: [{id:'daily',title:name+'委托',taskIds:['same-task'],scopes:[],keywords:[],available:true}], resultDeliveries: [], events: [],
      ...(!mine && !older ? { next:'page/2+' } : {}),
    });
    if (path === '/tasks/same-task/progress') return response({label:name+'进展',events:[],control:{mode:'agent',pending:[]}});
    if (path === '/tasks/same-task/control') return response({});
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
  await act(async () => root.unmount()); vi.unstubAllGlobals(); vi.restoreAllMocks();
  document.head.innerHTML = ''; document.body.innerHTML = ''; history.replaceState(null,'','/');
});
function button(label: string, parent: ParentNode = document) {
  const item = [...parent.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === label);
  expect(item, label).toBeDefined(); return item!;
}
const click = async (element: HTMLElement) => { await act(async () => element.click()); };
it('unifies both installations, preserves colliding IDs, and binds control, progress, report and export to the origin', async () => {
  setup(true);
  await act(async () => root.render(<LiveApp />));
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
  expect(first.spaces.flatMap(s => s.data.tasks).length).toBe(3);
  blockSecondPage = true;
  const partial = await read(new AbortController().signal);
  expect(partial.failed).toBe(1); expect(partial.spaces.map(s=>s.label)).toEqual([personal]);
  expect(reads).toContain('/orchestrator/api/loom?after=page%2F2%2B&workspace=same-space');
  expect(partial.spaces[0]?.request).toBe(first.spaces.find(s=>s.label===personal)?.request);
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

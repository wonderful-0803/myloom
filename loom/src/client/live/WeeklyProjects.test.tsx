// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { WeeklyProjectBoard, WeeklyProjectHistoryPage } from '../../../../src/app/weekly-project-types';
import { WeeklyProjects } from './WeeklyProjects';

it('shows current work, its dependency and weekly source, and confirms edited fields', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div'), root = createRoot(container);
  document.body.append(container);
  const path = '/orchestrator/api/loom/workbench/summaries/weekly/weekly-projects';
  const value: WeeklyProjectBoard = { revision: 3, pending: [], projects: [{ id: 'luin', name: '陆音 Luin',
    fields: { progress: '官网 ICP 备案已通过' }, confirmed: [], items: [
      { id: 'icp', name: '官网 ICP 备案', kind: 'task', status: 'completed', confirmed: [], fields: {}, dependsOn: [] },
      { id: 'app', name: 'App 备案', kind: 'task', status: 'ready', confirmed: [], fields: {}, dependsOn: ['icp'] },
    ] }] };
  const history: WeeklyProjectHistoryPage = { events: [{ id: 'history', projectId: 'luin', itemId: 'app', kind: 'task', action: 'updated',
    at: '2026-12-18T10:00:00.000Z', project: '陆音 Luin', name: 'App 备案', fields: {}, status: 'ready', certainty: 'confirmed',
    source: { sourceId: 'doc', reportId: 'period-two', label: '产品周报', period: { start: '2026-12-14', end: '2026-12-18' },
      quotes: ['官网 ICP 备案已经通过。'] } }] };
  const request = vi.fn(async (input: string, options: RequestInit) => {
    if (input === path + '/history') return Response.json(history);
    if (input === path && options.method === 'GET') return Response.json(value);
    if (input === path && options.method === 'PUT') return Response.json({ ...value, revision: value.revision + 1 });
    throw new Error('Unexpected weekly projects endpoint');
  });
  vi.stubGlobal('fetch', request);
  const button = (text: string) => [...document.querySelectorAll('button')].find(button => button.textContent === text)!;
  try {
    await act(async () => root.render(<WeeklyProjects board="weekly" latest="period-two" reload={0} close={vi.fn()} />));
    const rows = document.querySelectorAll('[role=dialog] li');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('已完成');
    expect(rows[1]?.textContent).toContain('待推进');
    expect(rows[1]?.textContent).toContain('前置事项 · 官网 ICP 备案');
    await act(async () => button('项目历史').click());
    expect(document.querySelector('blockquote')?.textContent).toBe('官网 ICP 备案已经通过。');
    const source = [...document.querySelectorAll<HTMLAnchorElement>('a')].find(link => link.textContent === '产品周报');
    expect(source?.href).toContain('baseReport=period-two');
    expect([...document.querySelectorAll('[role=dialog]')].at(-1)?.textContent).toContain('2026-12-14 至 2026-12-18');
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    await act(async () => button('编辑或确认项目').click());
    const input = document.querySelector<HTMLInputElement>('label input[value="官网 ICP 备案已通过"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '已通过，等待分发回执');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => document.querySelector('form')!.requestSubmit());
    const submitted = request.mock.calls.find(([, options]) => options.method === 'PUT');
    expect(JSON.parse(String(submitted?.[1].body))).toEqual({
      action: 'edit', revision: 3, projectId: 'luin', fields: { progress: '已通过，等待分发回执' },
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it('filters history by the selected project and restarts pagination when the selection changes', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div'), root = createRoot(container);
  document.body.append(container);
  const path = '/orchestrator/api/loom/workbench/summaries/weekly/weekly-projects';
  const value: WeeklyProjectBoard = { revision: 3, pending: [], projects: [
    { id: 'luin', name: '陆音', fields: {}, confirmed: [], items: [] },
    { id: 'beacon', name: '灯塔', fields: {}, confirmed: [], items: [] },
    { id: 'voyage', name: '远航', fields: {}, confirmed: [], items: [] },
  ] };
  const event = (id: string, projectId: string, name: string): WeeklyProjectHistoryPage['events'][number] => ({
    id, projectId, name, action: 'edited', at: '2026-12-18T10:00:00.000Z',
    project: value.projects.find(project => project.id === projectId)!.name, fields: {},
  });
  const all = { events: [event('all-first', 'voyage', '全量历史条目')], before: 'all-first' };
  const first = { events: [event('luin-first', 'luin', '陆音最新进展')], before: 'luin-first' };
  const second = { events: [event('luin-second', 'luin', '陆音早期进展')] };
  const historyPath = path + '/history';
  const request = vi.fn(async (input: string) => {
    if (input === path) return Response.json(value);
    if (input === historyPath) return Response.json(all);
    if (input === historyPath + '?projectId=luin') return Response.json(first);
    if (input === historyPath + '?projectId=luin&before=luin-first') return Response.json(second);
    if (input === historyPath + '?projectId=beacon') return Response.json({ events: [] });
    throw new Error('Unexpected weekly projects endpoint');
  });
  vi.stubGlobal('fetch', request);
  const button = (text: string) => [...document.querySelectorAll('button')].find(button => button.textContent === text)!;
  try {
    await act(async () => root.render(<WeeklyProjects board="weekly" reload={0} close={vi.fn()} />));
    await act(async () => button('项目历史').click());
    const dialog = [...document.querySelectorAll('[role=dialog]')].at(-1)!;
    const select = dialog.querySelector('select')!;
    const choose = (id: string) => act(async () => {
      select.value = id;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect([...select.options].map(option => option.textContent)).toEqual(['全部项目', '陆音', '灯塔', '远航']);
    expect(select.value).toBe('');
    expect(dialog.textContent).toContain('全量历史条目');

    await choose('luin');
    expect(request.mock.lastCall?.[0]).toBe(historyPath + '?projectId=luin');
    expect(dialog.textContent).toContain('陆音最新进展');
    expect(dialog.textContent).not.toContain('全量历史条目');
    await act(async () => button('更多历史').click());
    expect(request.mock.lastCall?.[0]).toBe(historyPath + '?projectId=luin&before=luin-first');
    expect([...dialog.querySelectorAll('summary')].map(row => row.textContent)).toEqual([
      '陆音 · 陆音最新进展 · 人工修改', '陆音 · 陆音早期进展 · 人工修改',
    ]);

    await choose('beacon');
    expect(request.mock.lastCall?.[0]).toBe(historyPath + '?projectId=beacon');
    expect(dialog.textContent).toContain('该项目暂无历史');
    expect(dialog.querySelectorAll('summary')).toHaveLength(0);
    await choose('');
    expect(request.mock.lastCall?.[0]).toBe(historyPath);
    expect(dialog.textContent).toContain('全量历史条目');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

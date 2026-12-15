// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { LoomTaskRow } from '../../../../src/app/loom-types';
import type { PageSpace } from './context';
import { Tasks } from './Pages';

it('clears task search without changing the selected status or delegation', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const openTask = vi.fn(), clearDelegation = vi.fn();
  const active: LoomTaskRow = { id: 'active', title: '进行中的巡检', description: 'API 巡检', summary: '', status: 'open',
    completed: false, updatedAt: 1000, ruleIds: ['daily'], control: { mode: 'agent' } };
  const done: LoomTaskRow = { ...active, id: 'done', title: '已完成的巡检', description: 'DoneOnly', status: 'ended', completed: true };
  const space: PageSpace = { key: 'group', label: '测试群', workspace: {
    data: { paused: false, drafts: [], artifacts: [], resultDeliveries: [], delegations: [{ id: 'daily', title: '每日巡检' }], tasks: [
      active, done, { ...active, id: 'other', title: '其他委托的巡检', ruleIds: ['other'] },
    ] },
    locked: false, openTask, openDoc: vi.fn(), run: vi.fn(), refresh: vi.fn(), notify: vi.fn(), go: vi.fn(),
  } };
  const tab = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find(button => button.textContent?.startsWith(label))!;
  const rows = () => [...container.querySelectorAll<HTMLButtonElement>('.lv-task-row')];
  const titles = () => rows().map(row => row.querySelector('strong')?.textContent);
  const empty = () => container.querySelector('.lv-empty');

  try {
    await act(async () => root.render(<Tasks spaces={[space]} delegation="daily" clearDelegation={clearDelegation} />));
    const input = container.querySelector<HTMLInputElement>('[aria-label="搜索任务"]')!;
    const enterKeyword = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await enterKeyword('  DoNeOnLy  ');
    expect(titles()).toEqual([done.title]);

    await act(async () => tab('进行中').click());
    expect(rows()).toHaveLength(0);
    expect(empty()?.textContent).toContain('没有符合条件的任务');
    expect(empty()?.textContent).toContain('「DoNeOnLy」');
    const clearSearch = empty()!.querySelector<HTMLButtonElement>('button')!;
    expect(clearSearch.textContent).toBe('清空搜索');

    await act(async () => { clearSearch.focus(); clearSearch.click(); });
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
    expect(tab('进行中').getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('.lv-filter')?.textContent).toContain('每日巡检');
    expect(clearDelegation).not.toHaveBeenCalled();
    expect(titles()).toEqual([active.title]);
    expect(empty()).toBeNull();
    await act(async () => rows()[0].click());
    expect(openTask).toHaveBeenCalledWith(active.id);

    await act(async () => tab('需要处理').click());
    expect(empty()?.textContent).toBe('没有符合条件的任务');
    await enterKeyword('   ');
    expect(empty()?.textContent).toBe('没有符合条件的任务');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

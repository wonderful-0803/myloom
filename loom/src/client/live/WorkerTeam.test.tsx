// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { WorkspaceContext, type Workspace } from './context';
import { WorkerTeam } from './WorkerTeam';

it('links a busy specialist to its original task and removes finished work from the roster', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div'), root = createRoot(host), openTask = vi.fn();
  document.body.appendChild(host);
  const writing = { id: 'writing', label: '文案写作' }, meeting = { id: 'meeting', label: '转录与会议纪要' };
  const task = { id: 't1', title: '活动文案', status: 'open', executionState: 'running', specialist: { ...writing, assigned: true }, control: { mode: 'agent' } };
  const show = (items: typeof task[]) => act(async () => root.render(<WorkspaceContext.Provider value={{
    data: { workerTeam: [writing, meeting], tasks: items, paused: false }, openTask,
  } as unknown as Workspace}><WorkerTeam /></WorkspaceContext.Provider>));
  const dialog = () => document.querySelector<HTMLElement>('[role=dialog]');
  const open = () => act(async () => host.querySelector<HTMLButtonElement>('.lv-team-trigger')!.click());
  try {
    await show([task, { ...task, id: 't0', title: '过去的工作', status: 'ended' }]);
    await open();
    expect(dialog()?.querySelector('h2')?.textContent).toBe('2 位专职助手');
    const rows = [...dialog()!.querySelectorAll('.lv-worker-row')];
    expect(rows.map(row => row.querySelector('strong')?.textContent)).toEqual(['阿墨 · 文案写作', '回声 · 录音纪要']);
    expect(rows.map(row => row.querySelector('.lv-pill')?.textContent)).toEqual(['执行中', '待命']);
    expect(rows[0].querySelector('img')?.src).toContain('writing');
    expect(rows[0].querySelector('p')?.textContent).toContain('Word');
    expect(dialog()?.textContent).not.toContain('过去的工作');
    expect(openTask).not.toHaveBeenCalled();
    const jobs = dialog()!.querySelector<HTMLDetailsElement>('.lv-worker-jobs')!;
    expect(jobs.open).toBe(false);
    await act(async () => jobs.querySelector('summary')!.click());
    await act(async () => jobs.querySelector<HTMLButtonElement>('.lv-worker-task')!.click());
    expect(openTask).toHaveBeenCalledWith('t1');
    expect(dialog()).toBeNull();
    await show([{ ...task, control: { mode: 'human' } }]);
    await open();
    expect(dialog()?.querySelector('.lv-worker-row .lv-pill')?.textContent).toBe('本人已接管');
    await show([]);
    expect(dialog()?.textContent?.match(/待命/g)).toHaveLength(2);
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(dialog()).toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

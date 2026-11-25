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
  try {
    await show([task, { ...task, id: 't0', title: '过去的工作', status: 'ended' }]);
    expect(host.textContent).toContain('执行中');
    expect(host.textContent).not.toContain('过去的工作');
    const worker = host.querySelector<HTMLButtonElement>('.lv-worker-person')!;
    const tip = document.getElementById(worker.getAttribute('aria-describedby')!)!;
    expect(worker.textContent).toContain('阿墨');
    expect(worker.querySelector('img')?.src).toContain('writing');
    expect(tip.textContent).toContain('Word');
    expect(tip.hidden).toBe(true);
    await act(async () => worker.click());
    expect(tip.hidden).toBe(false);
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(tip.hidden).toBe(true);
    expect(openTask).not.toHaveBeenCalled();
    const jobs = host.querySelector<HTMLDetailsElement>('.lv-worker-jobs')!;
    expect(jobs.open).toBe(false);
    await act(async () => jobs.querySelector('summary')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('.lv-worker-task')!.click());
    expect(openTask).toHaveBeenCalledWith('t1');
    await show([{ ...task, control: { mode: 'human' } }]);
    expect(host.textContent).not.toContain('执行中');
    await show([]);
    expect(host.textContent?.match(/空闲/g)).toHaveLength(2);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { LoomTask } from '../../../../src/app/loom-types';
import { WorkspaceContext, type Workspace } from './context';
import { TaskSheet } from './Details';

it('shows one next action and asks for materials only when the task needs them', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const request = vi.fn(async () => ({}));
  const workspace = {
    data: { paused: false, artifacts: [], resultDeliveries: [], workspace: { mode: 'group' } },
    locked: false, request, run: async (work: () => Promise<string>) => { await work(); return true; },
  } as unknown as Workspace;
  const show = (nextStep: NonNullable<LoomTask['intervention']>['nextStep']) => act(async () => {
    const task: LoomTask = {
      id: 'fixture', title: '评分表计时口径不一致提示', status: 'open', completed: false,
      description: '供查看的任务范围', summary: '供复核的上一轮报告', createdAt: 1, updatedAt: 1,
      control: { mode: 'agent', revision: 0, pending: 0 }, ruleIds: [], executionState: 'waiting',
      intervention: { assignment: nextStep?.kind ?? 'fixture', waiting: true, materialCount: 0, runner: false, useServerByDefault: false, nextStep },
    };
    root.render(<WorkspaceContext.Provider value={workspace}><TaskSheet task={task} onClose={() => {}} /></WorkspaceContext.Provider>);
  });
  const dialog = () => document.body.querySelector('[role="dialog"]')!;
  const button = (label: string) => [...dialog().querySelectorAll('button')].find(item => item.textContent === label)!;
  const click = (element: HTMLElement) => act(async () => element.click());
  try {
    await show({ kind: 'continue' });
    expect(dialog().textContent).toContain('还差最终结果');
    expect(dialog().textContent).not.toMatch(/供查看的任务范围|供复核的上一轮报告|执行进展|在途操作/);
    expect(dialog().querySelector('form')).toBeNull();
    expect(request).not.toHaveBeenCalled();
    await click(button('继续完成'));
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('/tasks/fixture/intervention', 'POST', {
      action: 'continue', revision: 0, assignment: 'continue',
    });

    const prompt = '请上传原始评分表，或粘贴表格的可访问链接。';
    await show({ kind: 'material', prompt });
    expect(dialog().textContent).toContain(prompt);
    expect(button('继续完成')).toBeUndefined();
    await click(button('补充资料'));
    expect(document.activeElement).toBe(dialog().querySelector('textarea[data-task-input]'));
    expect(button('提交并继续').disabled).toBe(true);
    await click(button('粘贴链接'));
    expect(dialog().querySelector('textarea[data-task-input]')).toBeNull();
    expect(dialog().querySelector('input[type="file"]')).toBeNull();
    const input = dialog().querySelector<HTMLInputElement>('input[type="url"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'https://example.org/score');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(button('提交并继续'));
    expect(request).toHaveBeenLastCalledWith('/tasks/fixture/intervention', 'POST', {
      action: 'continue', revision: 0, assignment: 'material', url: 'https://example.org/score',
    });

    await show({ kind: 'answer', prompt: '计时以收到请求还是模型开始运行为准？' });
    expect(dialog().textContent).toContain('计时以收到请求还是模型开始运行为准？');
    await click(button('回答问题'));
    expect(dialog().querySelector('textarea[data-task-input]')).not.toBeNull();
    expect(button('上传文件')).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

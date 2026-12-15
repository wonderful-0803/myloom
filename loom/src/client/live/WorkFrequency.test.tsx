// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { Settings } from './Pages';
import { WorkspaceContext, type Workspace } from './context';
import { frequencyHints, workFrequencies } from '../../../../src/work-frequency';

it('explains all four levels on hover, focus or tap and saves only a deliberate workspace change', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const request = vi.fn(async () => ({ message: '已保存' }));
  const show = (revision = 1, canManage = true, mode = 'auto') => act(async () => root.render(<WorkspaceContext.Provider value={{
    data: { mode, rules: [], automation: { workFrequency: 'medium', revision }, workspace: { mode: 'group', canManage } },
    locked: false, request, run: async (action: () => Promise<string>) => { await action(); return true; },
  } as unknown as Workspace}><Settings /></WorkspaceContext.Provider>));
  const button = (text: string) => [...container.querySelectorAll('button')].find(el => el.textContent === text)!;
  const click = (el: HTMLElement) => act(async () => el.click());
  const tooltip = () => container.querySelector('[role=tooltip]');
  try {
    await show();
    expect(container.querySelector('nav [aria-current="page"]')?.textContent).toBe('自主处理');
    const help = container.querySelector('button[aria-label="查看四档工作频率说明"]') as HTMLButtonElement;
    const slider = container.querySelector('input[type=range]') as HTMLInputElement;
    expect(slider.getAttribute('aria-valuetext')).toBe('中');
    expect(tooltip()).toBeNull();
    await act(async () => help.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
    expect([...tooltip()!.querySelectorAll('dt')].map(el => el.textContent)).toEqual(['低', '中', '高', '极高']);
    for (const level of workFrequencies) expect(tooltip()!.textContent).toContain(frequencyHints[level]);
    await act(async () => help.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })));
    expect(tooltip()).toBeNull();
    await act(async () => help.focus());
    expect(tooltip()?.id).toBe(help.getAttribute('aria-describedby'));
    await act(async () => help.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(tooltip()).toBeNull();
    await click(help); expect(tooltip()).not.toBeNull();
    await click(help); expect(tooltip()).toBeNull();
    await click(button('高')); expect(slider.value).toBe('2');
    expect(request).not.toHaveBeenCalled();
    await click(button('保存设置'));
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('/automation', 'PUT', { workFrequency: 'high', revision: 1 });
    await click(button('极高'));
    await show(2);
    expect(button('保存设置').disabled).toBe(true);
    await click(button('取消'));
    expect(slider.getAttribute('aria-valuetext')).toBe('中');
    await show(2, false);
    expect(slider.disabled).toBe(true);
    await show(2, true, 'off');
    expect(slider.disabled).toBe(true);
    expect(help.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount()); container.remove();
  }
});

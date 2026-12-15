// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { LoomWorkspaceMemoryDetail } from '../../../../src/app/loom-types';
import { WorkspaceContext, type Workspace } from './context';
import { WorkspaceMemoryPanel } from './WorkspaceMemory';

it('shows source evidence, allows an administrator to correct and confirm deletion, and keeps viewer access read-only', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const at = '2026-11-24T02:30:00.000Z';
  let entry: LoomWorkspaceMemoryDetail | undefined = { id: 'state/one', revision: 1, topic: 'Quartz', subject: '分桶编号',
    status: 'active', kind: 'constraint', at, text: '使用紫杉-731', sources: [{ id: 'original', at, quote: '按照群里原话记录紫杉-731' }] };
  const request = vi.fn(async (path: string, method?: string, input?: unknown) => {
    if (method === 'POST') {
      const change = input as { action: string; revision: number; text: string };
      if (change.action === 'delete') entry = undefined;
      else entry = { ...entry!, text: change.text, revision: change.revision + 1, correctedAt: at };
      return { saved: true };
    }
    return path === '/workspace-memory' ? { entries: entry ? [entry] : [] } : entry;
  }) as unknown as Workspace['request'];
  const notify = vi.fn();
  const show = (canManage: boolean) => act(async () => root.render(<WorkspaceContext.Provider value={{
    data: { workspace: { memoryAvailable: true, canManage, group: { name: '合成群' } } }, request, notify, locked: false,
  } as unknown as Workspace}><WorkspaceMemoryPanel /></WorkspaceContext.Provider>));
  const dialog = () => document.querySelector('[role=dialog]')!;
  const button = (label: string) => [...document.querySelectorAll('button')].find(node => node.textContent === label);
  const click = (label: string) => act(async () => button(label)!.click());
  const select = () => act(async () => dialog().querySelector<HTMLButtonElement>('.lv-memory-row-title')!.click());
  try {
    await show(false);
    button('查看记忆')!.focus();
    await click('查看记忆');
    await select();
    expect(dialog().textContent).toContain('按照群里原话记录紫杉-731');
    expect(button('纠正记忆')).toBeUndefined();
    expect(button('删除记忆')).toBeUndefined();
    await show(true);
    await click('纠正记忆');
    const field = dialog().querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '使用松柏-942');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('保存纠正');
    expect(request).toHaveBeenCalledWith('/workspace-memory/state%2Fone', 'POST', { action: 'correct', revision: 1, text: '使用松柏-942' });
    expect(dialog().textContent).toContain('使用松柏-942');
    await select();
    await click('删除记忆');
    expect(dialog().textContent).toContain('删除这条记忆？');
    expect(request).not.toHaveBeenCalledWith('/workspace-memory/state%2Fone', 'POST', { action: 'delete', revision: 2 });
    await click('确认删除');
    expect(request).toHaveBeenCalledWith('/workspace-memory/state%2Fone', 'POST', { action: 'delete', revision: 2 });
    expect(dialog().textContent).toContain('还没有工作空间记忆');
    expect(notify).toHaveBeenCalledWith('记忆已删除');
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect(document.querySelector('[role=dialog]')).toBeNull();
    expect(document.activeElement).toBe(button('查看记忆'));
  } finally { await act(async () => root.unmount()); host.remove(); }
});

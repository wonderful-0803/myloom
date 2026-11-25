// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { WorkspaceContext, type Workspace } from './context';
import { GroupHistoryButton, GroupHistoryMessages } from './GroupHistory';

it('takes the date range in Beijing time and exposes the import only to the selected group administrator', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const before = '2026-11-06T07:14:38.000Z';
  const request = vi.fn(async (_path: string, method?: string, body?: unknown) => ({
    before, ...(method === 'POST' ? { run: { ...body as object, state: 'done', added: 3, duplicate: 0 } } : {}),
  }));
  const refresh = vi.fn(async () => {}), go = vi.fn();
  const show = (canManage: boolean) => act(async () => root.render(<WorkspaceContext.Provider value={{
    data: { workspace: { historyAvailable: true, canManage, operator: 'ou_fixture', group: {
      chatId: 'oc_fixture', name: '合成群', masters: [{ id: 'ou_fixture', name: '演示管理员' }],
    } } },
    request, refresh, go, locked: false,
  } as unknown as Workspace}><GroupHistoryButton /></WorkspaceContext.Provider>));
  const button = (text: string) => [...document.querySelectorAll('button')].find(node => node.textContent === text);
  const input = (field: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  try {
    await show(false);
    await act(async () => { button('补读历史')!.click(); });
    expect(document.querySelector('[role=dialog]')?.textContent).toContain('请联系工作空间管理员 演示管理员');
    expect(button('开始补读')).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
    await act(async () => { button('查看历史消息')!.click(); });
    expect(go).toHaveBeenCalledWith('inbox', { view: 'history' });
    expect(document.querySelector('[role=dialog]')).toBeNull();
    go.mockClear();
    await show(true);
    await act(async () => { button('补读历史')!.click(); });
    const dialog = document.querySelector('[role=dialog]')!;
    expect(dialog.textContent).toContain('合成群');
    const [start, end] = [...dialog.querySelectorAll('input')];
    expect(end.value.slice(0, 19)).toBe('2026-11-06T15:14:38');
    expect(button('开始补读')!.disabled).toBe(true);
    await input(start, '2026-11-05T09:30:00');
    expect(button('开始补读')!.disabled).toBe(false);
    await act(async () => { button('开始补读')!.click(); });
    expect(request).toHaveBeenCalledWith('/group-history', 'POST', {
      start: '2026-11-05T01:30:00.000Z', end: before,
    });
    expect(dialog.textContent).toContain('已保存 3 条');
    await act(async () => button('查看历史消息')!.click());
    expect(go).toHaveBeenCalledWith('inbox', { view:'history' });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('loads a separate group history page and appends older records on demand', async () => {
  const element = document.createElement('div'), root = createRoot(element);
  const request = vi.fn(async (path: string) => path.includes('before=') ? { messages:[{ id:'a', text:'更早消息' }] }
    : { messages:[{ id:'b', text:'旧群消息' }], next:'next' });
  try {
    await act(async () => root.render(<WorkspaceContext.Provider value={{ request } as unknown as Workspace}>
      <GroupHistoryMessages render={event => <p key={event.id}>{event.text}</p>} />
    </WorkspaceContext.Provider>));
    expect(element.textContent).toContain('旧群消息');
    const next = [...element.querySelectorAll('button')].find(button => button.textContent === '加载更早记录')!;
    await act(async () => next.click());
    expect(request).toHaveBeenLastCalledWith('/group-history/messages?before=next','GET',undefined,expect.any(AbortSignal));
    expect([...element.querySelectorAll('p')].map(p => p.textContent)).toEqual(['旧群消息','更早消息']);
  } finally { await act(async () => root.unmount()); }
});

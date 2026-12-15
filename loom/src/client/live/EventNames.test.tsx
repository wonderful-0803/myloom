// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { WorkspaceContext, type Workspace } from './context';
import { Inbox } from './Pages';
import type { LoomSnapshot, LoomTask } from '../../../../src/app/loom-types';

it('shows group and sender names on old messages, searches by sender, and handles a missing name', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div'), root = createRoot(host);
  const event = { id:'m1', chat:'oc_room', actor:'ou_a', text:'已完成', at:'2026-11-19T12:00:00Z', direct:false };
  const data = { mode:'observe', tasks:[], connection:{chats:[]}, workspace:{group:{chatId:'oc_room',name:'项目群',masters:[]}},
    events:[{...event, actorName:'小林'}, {...event,id:'m2',actor:'ou_b'}] };
  try {
    await act(async () => root.render(<WorkspaceContext.Provider value={{data} as unknown as Workspace}><Inbox /></WorkspaceContext.Provider>));
    expect([...host.querySelectorAll('article header strong')].map(el=>el.textContent)).toEqual(['项目群 · 小林','项目群 · 姓名暂不可用']);
    expect(host.textContent).not.toMatch(/oc_room|ou_[ab]/);
    const input = host.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'小林');
      input.dispatchEvent(new Event('input',{bubbles:true}));
    });
    expect(host.querySelectorAll('article')).toHaveLength(1);
    expect(host.querySelector('article header strong')?.textContent).toBe('项目群 · 小林');
  } finally { await act(async () => root.unmount()); }
});

it('distinguishes unassigned work signals from an explicit request that was not accepted', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div'), root = createRoot(host);
  const item = { chat:'oc_room', at:'2026-11-25T07:00:00Z', direct:false, decision:'ignore' };
  const data = { mode:'auto', tasks:[], connection:{ chats:[] }, workspace:{ mode:'group' }, events:[
    { ...item,id:'signal',text:'拟个上线清单',workSignal:true }, { ...item,id:'explicit',text:'@Friday 讨论一下',explicitRequest:true },
  ] };
  try {
    await act(async () => root.render(<WorkspaceContext.Provider value={{data} as unknown as Workspace}><Inbox /></WorkspaceContext.Provider>));
    expect(host.textContent).toContain('明确请求 · 未接单');
    expect(host.textContent).toContain('工作信号 · 待授权');
    const filter = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(button => button.textContent === '工作信号')!;
    await act(async () => filter.click());
    expect(host.querySelectorAll('article')).toHaveLength(1);
    expect(host.querySelector('article p')?.textContent).toBe('拟个上线清单');
  } finally { await act(async () => root.unmount()); }
});

it('shows the topic feedback and opens the task associated with the accepted request', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div'), root = createRoot(host);
  const opened: string[] = [];
  const item = { chat: 'oc_room', at: '2026-11-25T07:00:00Z', direct: false, observed: false };
  const task = { id: 'task-1', title: '拟验收清单', status: 'open', control: { mode: 'agent', revision: 0, pending: 0 } } as LoomTask;
  const events: LoomSnapshot['events'] = [
    { ...item, id: 'accepted', text: '@Friday 拟验收清单', taskIds: [task.id], requestFeedback: { kind: 'accepted', text: '已接单。' } },
    { ...item, id: 'denied', text: '@Friday 拟测试清单', contextOnly: true, requestFeedback: { kind: 'permission', text: '你暂无本群的任务权限，请联系工作空间管理员。' } },
    { ...item, id: 'clarification', text: '@Friday 改验收计划', requestFeedback: { kind: 'clarification', text: '还缺一项信息，请在原话题回复。请贴一下新版格式。' } },
  ];
  const data = { mode: 'auto', tasks: [task], connection: { chats: [] }, workspace: { mode: 'group' }, events };
  try {
    await act(async () => root.render(<WorkspaceContext.Provider value={{ data, openTask: (id: string) => { opened.push(id); } } as unknown as Workspace}><Inbox /></WorkspaceContext.Provider>));
    const [accepted, denied, clarification] = host.querySelectorAll('article');
    expect(accepted.textContent).toContain('已接单');
    expect(denied.textContent).toContain(data.events[1].requestFeedback!.text);
    expect(denied.querySelector('button')).toBeNull();
    expect(clarification.textContent).toContain(data.events[2].requestFeedback!.text);
    await act(async () => accepted.querySelector('button')!.click());
    expect(opened).toEqual([task.id]);
  } finally { await act(async () => root.unmount()); }
});

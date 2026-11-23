// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { WorkspaceContext, type Workspace } from './context';
import { Inbox } from './Pages';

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

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EmployeeEntry } from './EmployeeSetup';
import { api } from './api';
import { GuideLauncher } from './UsageGuide';
vi.mock('./api', async importOriginal => ({ ...await importOriginal<typeof import('./api')>(), api: vi.fn() }));
let element: HTMLDivElement, root: Root, meta: HTMLMetaElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear(); history.replaceState(null, '', '/orchestrator/loom/');
  meta = document.createElement('meta'); meta.name = 'loom-employee-setup'; document.head.append(meta);
  element = document.createElement('div'); document.body.append(element); root = createRoot(element); vi.mocked(api).mockReset();
});
afterEach(async () => { await act(async () => root.unmount()); element.remove(); meta.remove(); });
const render = () => act(async () => root.render(<EmployeeEntry><div>已授权群概览</div></EmployeeEntry>));
const button = (text: string) => [...element.querySelectorAll('button')].find(b => b.textContent === text)!;

it('starts a new employee at private bot setup without displaying the shared workspace', async () => {
  vi.mocked(api).mockResolvedValueOnce({ phase:'bot' }).mockResolvedValueOnce({ capabilities:[{ required:true, scopes:['im:chat:read'] }] });
  await render();
  expect(element.textContent).toContain('绑定飞书应用机器人');
  expect(element.textContent).toContain('im:chat:read');
  expect(element.textContent).not.toContain('已授权群概览');
  expect(element.querySelector('input[type=password]')).toBeTruthy();
  expect(button('验证并前往飞书授权').disabled).toBe(true);
});

it('uses the verified personal bot to list and activate only the selected group, defaulting to observe', async () => {
  vi.mocked(api).mockResolvedValueOnce({ phase:'group', name:'我的助手' })
    .mockResolvedValueOnce({chats:[{chatId:'oc_mine',name:'体验群'}]}).mockResolvedValueOnce({spaceId:'my-space'});
  await render();
  await act(async () => button('读取机器人已加入的群').click());
  const select = element.querySelector('select')!;
  await act(async () => { select.value='oc_mine'; select.dispatchEvent(new Event('change',{bubbles:true})); });
  await act(async () => button('核验成员并启用此群').click());
  expect(api).toHaveBeenCalledWith('/workbench/personal/activate','POST',{chatId:'oc_mine',mode:'observe'});
  expect(element.textContent).toContain('在群里试一次');
  expect(element.textContent).not.toContain('已授权群概览');
});

it('preserves the existing workspace for current group members', async () => {
  vi.mocked(api).mockResolvedValueOnce({phase:'bot',sharedSpaceId:'shared'});
  await render(); expect(element.textContent).toBe('已授权群概览');
});

it('explains pilot access for employees without a Friday admin role or a verifiable roster', async () => {
  vi.mocked(api).mockResolvedValueOnce({phase:'bot',admissionRole:'member'});
  await render(); expect(element.textContent).toContain('Friday 应用管理员');
  expect(element.querySelector('input[type=password]')).toBeNull();
});
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const tourButton = (text: string) => [...dialog()!.querySelectorAll('button')].find(b => b.textContent === text)!;
const click = async (label: string) => act(async () => tourButton(label).click());

it('walks a new administrator through real group selection and explicit registration before the sample message', async () => {
  vi.mocked(api).mockImplementation(async (path, method) => {
    if (path.endsWith('/status')) return {phase:'bot',admissionRole:'administrator',guideSeen:false} as never;
    if (path === '/workspaces/chats') return {chats:[{chatId:'oc_b',name:'产品群'}]} as never;
    if (path === '/workspaces' && method==='POST') return {spaceId:'new-space'} as never;
    throw Error('unexpected '+path);
  });
  await render();
  expect(dialog()?.textContent).toContain('1 / 4');
  const select = dialog()!.querySelector('select')!;
  await act(async () => { select.value='oc_b'; select.dispatchEvent(new Event('change',{bubbles:true})); });
  await click('下一步');
  expect(dialog()?.textContent).toContain('2 / 4');
  expect(vi.mocked(api).mock.calls.some(row=>row[1]==='POST')).toBe(false);
  await click('确认接入并继续');
  expect(api).toHaveBeenCalledWith('/workspaces','POST',{reference:'oc_b',mode:'observe',requestId:expect.any(String)});
  expect(dialog()?.textContent).toContain('复制测试消息');
  await click('上一步'); await click('下一步'); await click('下一步');
  expect(dialog()?.textContent).toContain('4 / 4');
  expect(vi.mocked(api).mock.calls.filter(call=>call[0]==='/workspaces' && call[1]==='POST')).toHaveLength(1);
});

it('dismisses the modal for this employee and reopens only through the explicit help action', async () => {
  let seen = false;
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.endsWith('/dismiss-guide')) { seen=true; return {guideSeen:true} as never; }
    return {phase:'bot',sharedSpaceId:'already-here',guideSeen:seen,guideKey:'fixture'} as never;
  });
  const content = <EmployeeEntry><div>已有群的任务</div><GuideLauncher /></EmployeeEntry>;
  await act(async () => root.render(content));
  expect(dialog()?.textContent).toContain('整理总结'); expect(element.textContent).toContain('已有群的任务');
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'})));
  expect(dialog()).toBeNull(); expect(seen).toBe(true);
  await act(async () => root.render(null)); await act(async () => root.render(content));
  expect(dialog()).toBeNull();
  await act(async () => button('重新查看使用指南').click());
  await click('下一步'); await click('下一步'); await click('下一步'); await click('完成引导');
  expect(dialog()).toBeNull();
  expect(vi.mocked(api).mock.calls.filter(row=>row[0].endsWith('/dismiss-guide'))).toHaveLength(1);
});

it('remembers dismissal offline without suppressing the introduction for a second user in the same browser', async () => {
  let guideKey = 'a';
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.endsWith('/dismiss-guide')) throw Error('offline');
    return {phase:'bot',sharedSpaceId:'group',guideSeen:false,guideKey} as never;
  });
  await render(); await click('跳过引导');
  await act(async () => root.render(null)); await render(); expect(dialog()).toBeNull();
  guideKey = 'b'; await act(async () => root.render(null)); await render();
  expect(dialog()?.textContent).toContain('1 / 4');
});

it('opens a repeatable first-use preview from its link without registering a group', async () => {
  history.replaceState(null, '', '/orchestrator/loom/?workspace=shared#guide');
  vi.mocked(api).mockResolvedValue({ phase:'bot', admissionRole:'administrator', sharedSpaceId:'shared', guideSeen:true });
  await render();
  const sample = dialog()!.querySelector('select')!;
  await act(async () => { sample.value='example'; sample.dispatchEvent(new Event('change',{bubbles:true})); });
  await click('下一步');
  await act(async () => dialog()!.querySelectorAll<HTMLInputElement>('input[type=radio]')[1]!.click());
  await click('下一步'); await click('下一步'); await click('完成引导');
  expect(dialog()).toBeNull(); expect(location.hash).toBe('#workspaces');
  expect(vi.mocked(api).mock.calls.map(call => call[0])).toEqual(['/workbench/personal/status']);
});

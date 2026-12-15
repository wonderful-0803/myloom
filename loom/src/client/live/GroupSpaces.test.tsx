// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GroupSpaces } from './GroupSpaces';
import { api } from './api';
vi.mock('./api', async original => ({ ...await original<typeof import('./api')>(), api:vi.fn() }));
let host: HTMLDivElement, root: Root, meta: HTMLMetaElement;
const id = '11111111-1111-4111-8111-111111111111';
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; history.replaceState(null, '', '/?workspace=' + id);
  meta = document.createElement('meta'); meta.name = 'loom-multiple-groups'; document.head.append(meta);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host); vi.mocked(api).mockReset();
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); meta.remove(); });
const button = (text: string) => [...document.querySelectorAll('button')].find(item => item.textContent === text)!;
const directory = { groups: [{ spaceId: id, chatId: 'oc_a', name: 'Group A', enabled: true, mode: 'auto', state: 'ready', revision: 4, canManage: true }], canManage: true, operator: 'ou_owner', maxGroups: 20 };
it('keeps the personal and single-group application free of multi-group requests', async () => {
  meta.remove(); await act(async () => root.render(<GroupSpaces />)); expect(api).not.toHaveBeenCalled(); expect(host.textContent).toBe('');
});
it('loads the directory only on the workspace page once a group is selected', async () => {
  vi.mocked(api).mockResolvedValue(directory);
  await act(async () => root.render(<GroupSpaces visible={false} />));
  expect(host.textContent).toBe(''); expect(api).not.toHaveBeenCalled();
  await act(async () => root.render(<GroupSpaces visible />));
  expect(host.querySelector('[role="combobox"]')?.textContent).toBe('Group A');
  expect(vi.mocked(api).mock.calls.map(call => call[0])).toEqual(['/workspaces']);
  await act(async () => root.render(<GroupSpaces visible={false} />));
  expect(host.querySelector('[role="combobox"]')).toBeNull();
});

it('previews groups with the keyboard and only switches workspace after selection', async () => {
  const second = '22222222-2222-4222-8222-222222222222';
  vi.mocked(api).mockResolvedValue({ ...directory, groups: [
    directory.groups[0], { ...directory.groups[0], spaceId: second, chatId: 'oc_b', name: 'Group B' },
  ] });
  await act(async () => root.render(<GroupSpaces />));
  const picker = host.querySelector<HTMLButtonElement>('[role="combobox"]')!;
  const key = (name: string) => act(async () => {
    picker.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
  });
  picker.focus();
  await key('ArrowDown');
  expect(picker.getAttribute('aria-expanded')).toBe('true');
  expect(document.getElementById(picker.getAttribute('aria-activedescendant')!)?.textContent).toBe('Group A');
  await key('End');
  expect(document.getElementById(picker.getAttribute('aria-activedescendant')!)?.textContent).toBe('Group B');
  expect(new URLSearchParams(location.search).get('workspace')).toBe(id);
  await key('Escape');
  expect(picker.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(picker);
  await key('ArrowDown');
  await key('ArrowDown');
  await key('Enter');
  expect(new URLSearchParams(location.search).get('workspace')).toBe(second);
  expect(location.hash).toBe('#workspaces');
  expect(picker.getAttribute('aria-expanded')).toBe('false');
});
async function setChat(value: string) {
  if (button('手动输入')) await act(async () => button('手动输入').click());
  const input = document.querySelector<HTMLInputElement>('input[list], input[placeholder]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input,value);
    input.dispatchEvent(new Event('input',{bubbles:true}));
  });
}
it('submits one admission action with safe defaults and holds the request ID across retries', async () => {
  vi.mocked(api).mockImplementation(async (path, method) => {
    if (method === 'POST') throw Error('核验未完成');
    if (path === '/workspaces/chats') return {chats:[]} as never;
    return directory as never;
  });
  await act(async () => root.render(<GroupSpaces />)); await act(async () => button('管理接入群').click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('接入工作群');
  expect(button('一键接入工作群').disabled).toBe(true);
  await setChat('演示群');
  await act(async () => button('一键接入工作群').click());
  const first = vi.mocked(api).mock.calls.find(call => call[1] === 'POST')!;
  expect(first[2]).toEqual({reference:'演示群',mode:'observe',requestId:expect.any(String)});
  await act(async () => button('一键接入工作群').click());
  expect(api).toHaveBeenLastCalledWith(...first);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('核验未完成');
  expect(vi.mocked(api).mock.calls.some(call => call[0].includes('/members'))).toBe(false);
});
it('explains modes on click and sends only explicitly selected additional members', async () => {
  vi.mocked(api).mockImplementation(async (path,method) => {
    if (method === 'POST') throw Error('登记未完成');
    if (path === '/workspaces/chats') return {chats:[]} as never;
    if (path.includes('/members')) return {chatId:'oc_b',members:[{id:'ou_owner'},{id:'ou_b'}]} as never;
    return {...directory,canBrowseChats:false} as never;
  });
  await act(async () => root.render(<GroupSpaces onboarding />));
  await setChat('体验群');
  const help = host.querySelector<HTMLButtonElement>('[aria-label="查看处理方式说明"]')!;
  await act(async () => help.click()); expect(help.getAttribute('aria-expanded')).toBe('true');
  expect(host.textContent).toContain('汇总数据');
  await act(async () => host.querySelector<HTMLInputElement>('input[value="auto"]')!.click());
  await act(async () => button('选择其他成员').click());
  const checks = host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  expect(checks[0]!.disabled).toBe(true); expect(checks[1]!.checked).toBe(false);
  await act(async () => checks[1]!.click());
  await act(async () => button('一键接入工作群').click());
  expect(api).toHaveBeenLastCalledWith('/workspaces','POST',{ chatId:'oc_b',masters:['ou_owner','ou_b'],mode:'auto',requestId:expect.any(String) });
  await setChat('另一个群'); expect(host.querySelector('input[type=checkbox]')).toBeNull();
});
it('hides group registration from non-administrators', async () => {
  vi.mocked(api).mockResolvedValue({ ...directory, canManage: false }); await act(async () => root.render(<GroupSpaces />));
  expect([...host.querySelectorAll('button')].some(item => item.textContent === '管理接入群')).toBe(false);
});

it('loads the candidate list on opening and sends the ID of the explicitly chosen group, including duplicate names', async () => {
  vi.mocked(api).mockImplementation(async (path, method) => {
    if (method === 'POST') throw Error('测试结束');
    if (path === '/workspaces/chats') return {chats:[{name:'产品群',chatId:'oc_b'},{name:'产品群',chatId:'oc_c'}]} as never;
    return directory as never;
  });
  await act(async () => root.render(<GroupSpaces onboarding />));
  const select = host.querySelector<HTMLSelectElement>('.lv-picker select')!;
  expect(select.options).toHaveLength(3); expect(select.value).toBe('');
  expect(select.options[2]?.textContent).toContain('oc_c');
  await act(async () => {select.value='oc_c'; select.dispatchEvent(new Event('change',{bubbles:true}));});
  expect(vi.mocked(api).mock.calls.some(row=>row[1]==='POST')).toBe(false);
  await act(async () => button('一键接入工作群').click());
  expect(api).toHaveBeenLastCalledWith('/workspaces','POST',{reference:'oc_c',mode:'observe',requestId:expect.any(String)});
  await act(async () => button('刷新群列表').click());
  expect(select.value).toBe(''); expect(button('一键接入工作群').disabled).toBe(true);
});

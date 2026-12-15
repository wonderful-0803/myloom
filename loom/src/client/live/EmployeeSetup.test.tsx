// @vitest-environment jsdom
import { act, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EmployeeEntry } from './EmployeeSetup';
import { api } from './api';
import { GuideLauncher, GuidePracticeContext } from './UsageGuide';
import { GuidePractice } from './GuidePractice';
import { currentLoomRelease, releaseCategories } from '../../../../src/app/loom-releases';
import { guideRoundQuery } from '../../../../src/app/loom-guide';
const guidePath = '/workbench/personal/guide' + guideRoundQuery;
const dismissPath = '/workbench/personal/dismiss-guide' + guideRoundQuery;
const { portal } = vi.hoisted(() => ({ portal:vi.fn() }));
vi.mock('./api', async importOriginal => ({ ...await importOriginal<typeof import('./api')>(), api:vi.fn(), scopedApi:() => portal }));
let element: HTMLDivElement, root: Root, meta: HTMLMetaElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear(); history.replaceState(null, '', '/orchestrator/loom/');
  meta = document.createElement('meta'); meta.name = 'loom-employee-setup'; document.head.append(meta);
  element = document.createElement('div'); document.body.append(element); root = createRoot(element); vi.mocked(api).mockReset();
  portal.mockReset().mockResolvedValue({ guideKey:'fixture',guideSeen:true });
  vi.spyOn(window,'scrollTo').mockImplementation(() => {});
});
afterEach(async () => { await act(async () => root.unmount()); element.remove(); meta.remove(); vi.restoreAllMocks(); });
function Workspace() {
  return useContext(GuidePracticeContext) ? <GuidePractice /> : <div>已授权群概览</div>;
}
const render = () => act(async () => root.render(<EmployeeEntry><Workspace /></EmployeeEntry>));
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

it('walks through all seven guide pages without reading or writing live workspaces', async () => {
  history.replaceState(null,'','/orchestrator/loom/#tasks');
  portal.mockImplementation(async path => ({ guideKey:'new-employee',guideSeen:path === dismissPath }));
  vi.mocked(api).mockResolvedValue({ phase:'bot',admissionRole:'member' });
  await render();
  expect(dialog()?.textContent).toContain('跟着 Loom 做一次');
  await click('开始练习');
  expect(location.hash).toBe('#workspaces');
  const navigation = element.querySelector('[aria-label="主导航"]')!;
  expect([...navigation.querySelectorAll('button')].map(item => item.textContent)).toEqual(['今日聚焦', '个人看板', '任务', '资料库']);
  await act(async () => element.querySelector<HTMLButtonElement>('.lv-rail-add[aria-label="管理接入群"]')!.click());
  const select = dialog()!.querySelector('select')!;
  expect(tourButton('模拟接入工作群').disabled).toBe(true);
  await act(async () => { select.selectedIndex=1; select.dispatchEvent(new Event('change',{bubbles:true})); });
  await act(async () => dialog()!.querySelector<HTMLInputElement>('input[value="auto"]')!.click());
  await click('模拟接入工作群');
  expect(element.querySelector('.lv-guide-connection')?.textContent).toContain('已接入 自动执行');
  await act(async () => button('6 位助手').click());
  expect(dialog()?.textContent).toContain('阿墨 · 文案写作');
  await click('完成');

  const friday = element.querySelector<HTMLDetailsElement>('.lv-system-menu')!;
  const fridayAction = async (label: string) => act(async () => {
    friday.open = true;
    button(label).click();
  });
  await fridayAction('群消息');
  expect(location.hash).toBe('#inbox');
  expect(element.querySelector('.lv-event')?.textContent).toContain('已关联任务');
  await act(async () => element.querySelector<HTMLButtonElement>('.lv-chip-link')!.click());
  expect(dialog()?.textContent).toContain('整理本周联调进展');
  await click('查看交付物');
  expect(location.hash).toBe('#library');
  expect(dialog()?.textContent).toContain('本周联调总结.docx');
  await act(async () => dialog()!.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click());
  await act(async () => button('记忆').click());
  expect(element.textContent).toContain('群里约定的验收步骤');
  await act(async () => button('个人私有记忆').click());
  expect(element.textContent).toContain('总结时先写结论');
  await act(async () => button('上一步').click());
  expect(location.hash).toBe('#tasks');
  await act(async () => button('需要处理1').click());
  expect(element.querySelector('.lv-task-row')?.textContent).toContain('安排导出验收');

  await fridayAction('管理持续委托');
  expect(location.hash).toBe('#delegations');
  await act(async () => button('＋ 新建委托').click());
  expect(tourButton('模拟保存委托').disabled).toBe(true);
  await click('群聊总结');
  await act(async () => dialog()!.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
  await click('模拟保存委托');
  expect(element.textContent).toContain('每周五 17:00');
  await act(async () => button('去个人看板').click());
  expect(location.hash).toBe('#board');
  expect(element.textContent).toContain('项目周报（示例）');
  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="查看依据 导出验收"]')!.click());
  expect(dialog()?.textContent).toContain('导出权限待核对');
  await act(async () => dialog()!.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click());
  await act(async () => button('上一步').click());
  expect(element.textContent).toContain('每周五 17:00');
  await act(async () => button('去个人看板').click());
  await act(async () => button('去偏好设置').click());
  expect(location.hash).toBe('#settings');
  await act(async () => button('极高').click());
  expect(element.querySelector('input[type="range"]')?.getAttribute('aria-valuetext')).toBe('极高');
  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="搜索"]')!.click());
  expect(dialog()?.querySelector('[aria-label="全局搜索"]')).toBeTruthy();
  await act(async () => dialog()!.querySelector<HTMLButtonElement>('[aria-label="关闭搜索"]')!.click());
  expect(portal.mock.calls.filter(row=>row[1]==='POST')).toHaveLength(0);
  await act(async () => button('完成引导').click());
  expect(location.hash).toBe('#tasks');
  expect(dialog()).toBeNull();
  expect(api).toHaveBeenCalledTimes(1);
  expect(api).toHaveBeenCalledWith('/workbench/personal/status','GET',undefined,expect.any(AbortSignal));
  expect(portal.mock.calls.filter(row=>row[1]==='POST')).toEqual([
    [dismissPath,'POST',{guideKey:'new-employee'},expect.any(AbortSignal)],
  ]);
});

it('dismisses the modal for this employee and reopens only through the explicit help action', async () => {
  let seen = false;
  vi.mocked(api).mockResolvedValue({ phase:'bot',sharedSpaceId:'already-here' });
  portal.mockImplementation(async path => {
    if (path === dismissPath) seen=true;
    return {guideSeen:seen,guideKey:'fixture'};
  });
  const content = <EmployeeEntry><div>已有群的任务</div><GuideLauncher /></EmployeeEntry>;
  await act(async () => root.render(content));
  expect(dialog()?.textContent).toContain('跟着 Loom 做一次'); expect(element.textContent).toContain('已有群的任务');
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'})));
  expect(dialog()).toBeNull(); expect(seen).toBe(true);
  localStorage.clear(); // A refreshed or different browser can rely on the account receipt.
  await act(async () => root.render(null)); await act(async () => root.render(content));
  expect(dialog()).toBeNull();
  await act(async () => button('重新查看使用指南').click());
  await click('跳过引导');
  expect(dialog()).toBeNull();
  expect(portal.mock.calls.filter(row=>row[0] === dismissPath)).toEqual([
    [dismissPath,'POST',{ guideKey:'fixture' },expect.any(AbortSignal)],
  ]);
});

it('remembers dismissal offline without suppressing the introduction for a second user in the same browser', async () => {
  let guideKey = 'a';
  vi.mocked(api).mockResolvedValue({phase:'bot',sharedSpaceId:'group'});
  portal.mockImplementation(async path => {
    if (path === dismissPath) throw Error('offline');
    return {guideSeen:false,guideKey};
  });
  await render(); await click('跳过引导');
  await act(async () => root.render(null)); await render(); expect(dialog()).toBeNull();
  guideKey = 'b'; await act(async () => root.render(null)); await render();
  expect(dialog()?.textContent).toContain('跟着 Loom 做一次');
});

it('presents the new round even when the workspace directory is unavailable or a legacy dismissal exists', async () => {
  localStorage.setItem('loom-guide-dismissed:account-round-1','1');
  localStorage.setItem('loom-guide-pending:account-round-1','1');
  vi.mocked(api).mockRejectedValue(new Error('读取工作空间失败'));
  portal.mockResolvedValue({guideKey:'account-round-2',guideSeen:false});
  await render();
  expect(element.textContent).toContain('读取工作空间失败');
  expect(dialog()?.textContent).toContain('跟着 Loom 做一次');
});

it('waits for the account receipt when the WebView blocks local storage', async () => {
  vi.mocked(api).mockResolvedValue({phase:'bot',sharedSpaceId:'group'});
  let confirm!: (state: { guideKey:string; guideSeen:boolean }) => void;
  const receipt = new Promise(resolve => { confirm = resolve; });
  portal.mockImplementation(async path => path === dismissPath ? receipt : {guideKey:'no-storage',guideSeen:false});
  const blocked = vi.spyOn(Storage.prototype,'setItem').mockImplementation(() => { throw new Error('storage unavailable'); });
  try {
    await render(); await click('跳过引导');
    expect(dialog()).not.toBeNull();
    expect(tourButton('跳过引导').disabled).toBe(true);
    await act(async () => confirm({guideKey:'no-storage',guideSeen:true}));
    expect(dialog()).toBeNull();
  } finally { blocked.mockRestore(); }
});

it('offers the guide from the private workspace URL independently of setup', async () => {
  history.replaceState(null,'','/orchestrator/loom/?personal=1');
  const memory = document.createElement('meta'); memory.name='loom-personal-memory'; document.head.append(memory);
  vi.mocked(api).mockRejectedValue(new Error('personal data unavailable'));
  portal.mockImplementation(async path => path === guidePath ? {guideKey:'personal-entry',guideSeen:false} : {memories:[],tasks:[]});
  try {
    await render();
    expect(element.textContent).toContain('个人空间');
    expect(dialog()?.textContent).toContain('跟着 Loom 做一次');
    expect(vi.mocked(api).mock.calls.some(([path])=>path==='/workbench/personal/status')).toBe(false);
    expect(portal).toHaveBeenCalledWith(guidePath,'GET',undefined,expect.any(AbortSignal));
  } finally { memory.remove(); }
});

it('opens a repeatable first-use preview from its link without registering a group', async () => {
  history.replaceState(null, '', '/orchestrator/loom/?workspace=shared#guide');
  vi.mocked(api).mockResolvedValue({ phase:'bot', admissionRole:'administrator', sharedSpaceId:'shared' });
  await render();
  await click('开始练习');
  expect(element.querySelector('.lv-guide-coach h2')?.textContent).toBe('接入工作群');
  await act(async () => button('跳过引导').click());
  expect(dialog()).toBeNull(); expect(location.hash).toBe('#workspaces');
  expect(vi.mocked(api).mock.calls.map(call => call[0])).toEqual(['/workbench/personal/status']);
  expect(portal.mock.calls.map(call=>call[0])).toEqual([guidePath,'/workbench/personal/release']);
});

it('shows the current release after the guide and remembers dismissal for the signed-in account', async () => {
  vi.mocked(api).mockResolvedValue({phase:'bot',sharedSpaceId:'shared'});
  let receiptKey = 'first-account', guideSeen = false;
  const saved = new Set<string>();
  portal.mockImplementation(async (path, method) => {
    if (path === guidePath) return {guideKey:'fixture',guideSeen};
    if (path === dismissPath) { guideSeen=true; return {guideKey:'fixture',guideSeen}; }
    if (method==='POST') saved.add(receiptKey);
    return {version:currentLoomRelease.version,receiptKey,seen:saved.has(receiptKey)};
  });
  await render();
  expect(dialog()?.textContent).toContain('跟着 Loom 做一次');
  expect(portal.mock.calls.some(([path])=>path.endsWith('/release'))).toBe(false);
  await click('跳过引导');
  expect(dialog()?.textContent).toContain(currentLoomRelease.version);
  expect([...dialog()!.querySelectorAll('h3')].map(heading => heading.textContent)).toEqual(
    releaseCategories.filter(([category]) => currentLoomRelease[category]?.length).map(([, label]) => label),
  );
  await click('知道了');
  expect(dialog()).toBeNull();
  expect(portal).toHaveBeenCalledWith('/workbench/personal/release','POST',{receiptKey:'first-account'},expect.any(AbortSignal));
  localStorage.clear();
  await act(async () => root.render(null));
  await render();
  expect(dialog()).toBeNull();
  receiptKey = 'another-account';
  await act(async () => root.render(null));
  await render();
  expect(dialog()?.textContent).toContain(currentLoomRelease.version);
});

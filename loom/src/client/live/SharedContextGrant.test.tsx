// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { LoomTask } from '../../../../src/app/loom-types';
import { openFeishuAuthorization } from './api';
import { RecordWorkspaceContext, WorkspaceContext, type Workspace } from './context';
import { SharedContextGrant } from './SharedContextGrant';

vi.mock('./api', async importOriginal => ({
  ...await importOriginal<typeof import('./api')>(),
  openFeishuAuthorization: vi.fn(),
}));

it.each([WorkspaceContext, RecordWorkspaceContext])('opens Feishu in the task scope and allows revocation', async Context => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.mocked(openFeishuAuthorization).mockClear();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const authUrl = 'https://accounts.feishu.cn/open-apis/authen/v1/authorize?state=shared-context.fixture';
  let deliverGrant: (grant: { location: string }) => void = () => undefined;
  const request = vi.fn((_path: string, method: string, _body: unknown, _signal: AbortSignal) => method === 'POST'
    ? new Promise(resolve => { deliverGrant = resolve; })
    : Promise.resolve({ revoked: true }));

  const show = (chatId: string, available = true) => act(async () => {
    const task = { id: 'topic/one', sharedContextAvailable: available } as LoomTask;
    const workspace = { locked: false, data: { workspace: { group: { chatId } } }, request } as unknown as Workspace;
    root.render(<Context.Provider value={workspace}><SharedContextGrant task={task} /></Context.Provider>);
  });
  const button = (label: string) => Array.from(host.querySelectorAll('button')).find(node => node.textContent === label);
  const click = (label: string) => act(async () => button(label)!.click());
  const deliver = (url = authUrl) => act(async () => deliverGrant({ location: url }));

  try {
    await show('group-one', false);
    expect(button('在本机打开话题')).toBeUndefined();
    await show('group-one');
    await click('在本机打开话题');
    const firstSignal = request.mock.calls[0]![3];
    expect(request).toHaveBeenCalledWith('/tasks/topic%2Fone/shared-context-grant', 'POST', {}, firstSignal);
    expect(button('正在打开飞书…')?.disabled).toBe(true);
    await show('group-two');
    expect(firstSignal.aborted).toBe(true);
    await deliver();
    expect(openFeishuAuthorization).not.toHaveBeenCalled();

    await click('在本机打开话题');
    await deliver();
    expect(openFeishuAuthorization).toHaveBeenCalledTimes(1);
    expect(openFeishuAuthorization).toHaveBeenCalledWith(authUrl);
    await click('撤销读取授权');
    expect(request).toHaveBeenLastCalledWith('/tasks/topic%2Fone/shared-context-grant', 'DELETE', {}, expect.any(AbortSignal));
    expect(host.textContent).toContain('已撤销读取授权。');

    vi.mocked(openFeishuAuthorization).mockImplementationOnce(() => { throw new Error('Invalid authorization URL'); });
    await click('在本机打开话题');
    await deliver('https://outside.example/oauth');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('暂时无法发起授权');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

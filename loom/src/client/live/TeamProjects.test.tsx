// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  teamProjectsLanding, teamProjectsPath, type TeamProjectCatalog, type TeamProjectDetail, type TeamProjectUpdate,
} from '../../../../src/app/team-project-types';
import { LiveApp } from '../LiveApp';
import type { LoomSnapshot } from '../../../../src/app/loom-types';
import { personalAgentPath, type CodexWorkerSettings } from '../../../../src/app/codex-worker-types';
import { personalAgentSettingsHash, personalAgentSettingsTitle } from './PersonalAgentSettings';

const at = '2026-12-08T08:00:00.000Z';
const project = { id: 'project-blue', name: '蓝图计划', version: 2, updatedAt: at };
const catalog: TeamProjectCatalog = { group: '项目试点群', canCreate: false, projects: [project] };
const base = '/orchestrator/api/loom' + teamProjectsPath;
const path = base + '/' + project.id;
const previous: TeamProjectUpdate = {
  id: 'previous', kind: 'decision', text: '按原定计划推进。', version: 2, at, author: '同事甲', origin: { kind: 'workbench' },
};
let root: Root;
let content: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  history.replaceState(null, '', teamProjectsLanding + '&installation=mine&workspace=isolated#' + project.id);
  for (const name of ['loom-product-server', 'loom-employee-setup', 'loom-team-projects']) {
    const meta = document.createElement('meta');
    meta.name = name;
    meta.content = '1';
    document.head.append(meta);
  }
  content = document.createElement('div');
  document.body.append(content);
  root = createRoot(content);
});

afterEach(async () => {
  await act(async () => root.unmount());
  content.remove();
  document.head.querySelectorAll('meta[name^="loom-"]').forEach(meta => meta.remove());
  vi.unstubAllGlobals();
});

function button(label: string) {
  const found = Array.from(document.querySelectorAll('button')).find(element => element.textContent === label);
  if (!found) throw new Error('Missing button: ' + label);
  return found;
}

const click = (label: string) => act(async () => button(label).click());
const open = () => act(async () => root.render(<LiveApp />));
const response = (body: unknown, status = 200) => Response.json(body, { status });

function snapshot(workerAvailable: boolean, canManage = true): LoomSnapshot {
  return {
    at, paused: false, mode: 'auto', model: 'test', policyRevision: 1,
    workspace: { mode: 'group', operator: 'ou_owner', canManage: true, revision: 1,
      ...(workerAvailable && { codexWorkerAvailable: true, codexWorkerCanManage: canManage }), group: { name: catalog.group, chatId: 'oc_pilot', masters: [] } },
    automation: { revision: 1, maxWorkers: 1, timeoutSeconds: 60 },
    delivery: { mode: 'feishu', revision: 1, effectiveMode: 'feishu' },
    connection: { appId: 'cli_test', name: 'Friday', cardsEnabled: false, draftsEnabled: false,
      mailProvider: '', chats: [], health: [] },
    tasks: [], artifacts: [], drafts: [], events: [], resultDeliveries: [], delegations: [], rules: [], deliveries: [],
  };
}

it('selects personal agents from preferences, restores the connected agent and gates controls by workspace role', async () => {
  document.querySelector('meta[name=loom-team-projects]')?.remove();
  history.replaceState(null, '', '/orchestrator/loom/?workspace=pilot#settings-codex-worker');
  let config: CodexWorkerSettings = { group: catalog.group, enabled: false, revision: 1 };
  const writes: { action: string; revision: number }[] = [];
  const setups: unknown[] = [];
  const settingsPath = '/orchestrator/api/loom' + personalAgentPath;
  const settingsUrl = settingsPath + '?workspace=pilot';
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/auth/session') return response({ csrf: 'fixture-csrf' });
    if (url.startsWith('/orchestrator/api/loom/workbench/personal/status')) return response({ phase: 'bot', sharedSpaceId: 'pilot' });
    if (url === '/orchestrator/api/loom/workbench/personal/guide') return response({ guideSeen: true, guideKey: 'fixture' });
    if (url === '/orchestrator/api/loom?workspace=pilot') return response(snapshot(true));
    if (url === '/orchestrator/api/loom?workspace=other') return response(snapshot(true, false));
    if (url === settingsPath + '/setup?workspace=pilot') {
      setups.push(JSON.parse(String(init?.body)));
      // An older host must not accidentally open a Codex connection for a Google selection.
      return response({ code: 'a'.repeat(64) });
    }
    if (url === settingsUrl) {
      if (init?.method === 'POST') {
        const input = JSON.parse(String(init.body));
        writes.push(input);
        config = { ...config, revision: config.revision + 1, enabled: input.action === 'enable',
          ...(input.action === 'revoke' && { device: undefined }) };
      }
      return response(config);
    }
    throw new Error('Unexpected request: ' + url);
  });
  vi.stubGlobal('fetch', fetchMock);

  await open();
  expect(content.querySelector('[aria-label="主导航"]')?.textContent).not.toContain('团队项目');
  const panel = () => content.querySelector('.lv-personal-agent-settings');
  expect(panel()?.textContent).toContain('尚未连接电脑');
  await click(personalAgentSettingsTitle);
  expect(location.hash).toBe(personalAgentSettingsHash);
  config = { ...config, device: { name: '测试电脑', status: 'online', expiresAt: at } };
  await act(async () => window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })));
  expect(panel()?.textContent).toContain('Codex · 测试电脑');
  expect(panel()?.textContent).toContain(catalog.group);
  const provider = panel()!.querySelector('select')!;
  expect([...provider.options].map(option => option.text)).toEqual(['Codex', 'Antigravity', 'Gemini']);
  const choose = (agent: string) => act(async () => {
    provider.value = agent;
    provider.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await choose('antigravity');
  expect(panel()?.textContent).toContain('连接新的 Agent 后会切回默认 Worker');
  await click('连接 Antigravity');
  expect(panel()?.textContent).toContain('工作台未能核验所选 Agent');
  await choose('gemini');
  await click('连接 Gemini');
  expect(setups).toEqual([{ agent: 'antigravity' }, { agent: 'gemini' }]);
  await choose('codex');
  await click('启用群任务派发');
  expect(writes).toEqual([{ action: 'enable', revision: 1 }]);
  expect(panel()?.textContent).toContain('派发已启用');
  await click('撤销连接');
  expect(writes).toHaveLength(1);
  await click('确认撤销');
  expect(writes.at(-1)).toEqual({ action: 'revoke', revision: 2 });
  expect(panel()?.textContent).toContain('尚未连接电脑');

  const requests = fetchMock.mock.calls.filter(([url]) => url === settingsUrl).length;
  await act(async () => {
    history.pushState(null, '', '/orchestrator/loom/?workspace=other' + personalAgentSettingsHash);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  expect(panel()).toBeNull();
  expect(content.querySelector('[aria-label="设置分类"]')?.textContent).toContain(personalAgentSettingsTitle);
  expect(content.textContent).toContain('工作空间负责人可以连接本机 Agent');
  expect(fetchMock.mock.calls.filter(([url]) => url === settingsUrl)).toHaveLength(requests);
});

async function fill(field: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('lets a regular group member publish progress and correct it against the displayed project version', async () => {
  let detail: TeamProjectDetail = { project, updates: [previous], editable: [], drafts: [] };
  const writes: { url: string; body: unknown }[] = [];
  let publishedRequest: string | null = null;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/auth/session') return response({ csrf: 'fixture-csrf' });
    if (url === base) return response(catalog);
    if (url === path) return response(detail);
    if (url === path + '/updates' || url === path + '/updates/published/correct') {
      const body = JSON.parse(String(init?.body));
      const key = new Headers(init?.headers).get('idempotency-key');
      if (url === path + '/updates' && publishedRequest) {
        expect(key).toBe(publishedRequest);
        return response({ id:'published', version:3 });
      }
      writes.push({ url, body });
      const corrected = url.endsWith('/correct');
      const update: TeamProjectUpdate = {
        ...previous, id: corrected ? 'corrected' : 'published', author: '本人', kind: body.kind, text: body.text,
        version: detail.project.version + 1, ...(corrected ? { supersedes: 'published' } : {}),
      };
      detail = { ...detail, project: { ...project, version: update.version }, updates: [update, previous], editable: [update.id] };
      if (!corrected) {
        publishedRequest = key;
        throw new Error('响应连接中断');
      }
      return response({ id: update.id, version: update.version });
    }
    throw new Error('Unexpected request: ' + url);
  });
  vi.stubGlobal('fetch', fetchMock);

  await open();
  expect(content.textContent).toContain('项目试点群');
  expect(content.querySelector('[aria-label="主导航"] [aria-current="page"]')?.textContent).toBe('资料库');
  expect(content.textContent).not.toContain(personalAgentSettingsTitle);
  expect(content.textContent).toContain('版本 2');
  expect(content.textContent).toContain(previous.text);
  expect(content.textContent).not.toContain('新建项目');
  await click('发布更新');
  const field = document.querySelector('textarea')!;
  expect(button('确认发布').disabled).toBe(true);
  await fill(field, '  完成首轮对账。  ');
  await click('确认发布');
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain('响应连接中断');
  await click('确认发布');
  expect(writes).toEqual([{ url: path + '/updates', body: { kind: 'progress', text: '完成首轮对账。' } }]);
  expect(content.textContent).toContain('已发布，项目更新至版本 3');
  expect(content.textContent).toContain('完成首轮对账。');

  await click('纠正');
  await fill(document.querySelector('textarea')!, '完成第二轮对账。');
  await click('确认纠正');
  expect(writes.at(-1)).toEqual({ url: path + '/updates/published/correct', body: {
    kind: 'progress', text: '完成第二轮对账。', expectedVersion: 3,
  } });
  expect(content.textContent).toContain('已纠正，项目更新至版本 4');
  expect(content.textContent).toContain('完成第二轮对账。');
  expect(content.textContent).not.toContain('完成首轮对账。');
  expect(fetchMock.mock.calls.some(([url]) => url.includes('isolated') || url.includes('/workbench/personal'))).toBe(false);
});

it('previews the exact private draft before publication and hides one-time connection codes on close or revoke', async () => {
  const draft = { id: 'draft-blue', kind: 'next', text: '核对报价。\n<img src=x onerror=alert(1)>', digest: 'approved-digest', createdAt: at } as const;
  let detail: TeamProjectDetail = { project, updates: [], editable: [], drafts: [draft] };
  const writes: { url: string; method: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/auth/session') return response({ csrf: 'fixture-csrf' });
    if (url === base) return response(catalog);
    if (url === path) return response(detail);
    writes.push({ url, method: init!.method!, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url === path + '/drafts/draft-blue/publish') {
      detail = { project: { ...project, version: 3 }, updates: [{
        id: 'new', kind: draft.kind, text: draft.text, version: 3, author: '本人', origin: { kind: 'agent', draftId: draft.id }, at,
      }], editable: ['new'], drafts: [] };
      return response({ id: 'new', version: 3 });
    }
    if (url === path + '/access') {
      if (init?.method === 'DELETE') return response({ revoked: true });
      return response({ expiresAt: '2026-12-08T09:00:00.000Z' });
    }
    throw new Error('Unexpected request: ' + url);
  });
  await open();
  expect(content.textContent).toContain('我的 Agent 草稿');
  await click('预览草稿');
  let dialog = document.querySelector('[role=dialog]')!;
  expect(dialog.textContent).toContain(draft.text);
  expect(dialog.querySelector('img')).toBeNull();
  expect(writes).toEqual([]);
  await click('确认发布');
  expect(writes).toEqual([{ url: path + '/drafts/draft-blue/publish', method: 'POST', body: { digest: draft.digest } }]);
  expect(content.textContent).not.toContain('我的 Agent 草稿');
  expect(content.textContent).toContain('已发布，项目更新至版本 3');
  expect(content.textContent).toContain(draft.text);

  await click('Agent 连接');
  await click('生成连接码');
  dialog = document.querySelector('[role=dialog]')!;
  const token = dialog.querySelector('code')!.textContent!;
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  expect(writes.at(-1)).toEqual({ url: path + '/access', method: 'POST', body: { token } });
  expect(dialog.textContent).toContain('/path/to/team-project-mcp.mjs');
  expect(dialog.textContent).toContain('LOOM_TEAM_PROJECT_TOKEN');
  expect(location.href).not.toContain(token);
  expect(Object.values(localStorage)).not.toContain(token);
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click());
  await click('Agent 连接');
  expect(document.querySelector('[role=dialog]')?.textContent).not.toContain(token);
  await click('生成连接码');
  const replacement = document.querySelector('[role=dialog] code')!.textContent!;
  expect(replacement).toMatch(/^[0-9a-f]{64}$/);
  expect(replacement).not.toBe(token);
  await click('撤销连接');
  expect(writes.at(-1)).toEqual({ url: path + '/access', method: 'DELETE', body: undefined });
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('已撤销连接。');
  expect(document.querySelector('[role=dialog]')?.textContent).not.toContain(replacement);
});


it('shows the destination and literal selected text before submitting the exact group approval', async () => {
  const draft = {
    id: 'selected', kind: 'progress', text: '# 完成复核\n<img src=x onerror=alert(1)>',
    digest: 'bound-digest', createdAt: at, groupDestination: { group: '试点群', bot: 'Friday', reviewer: '成员甲' },
  } as const;
  let detail: TeamProjectDetail = { project, updates: [], editable: [], drafts: [draft] };
  const approvals: unknown[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/auth/session') return response({ csrf: 'fixture-csrf' });
    if (url === base) return response(catalog);
    if (url === path) return response(detail);
    if (url === path + '/drafts/selected/approve-group') {
      approvals.push(JSON.parse(String(init?.body)));
      const delivery = { id: 'published', draftId: draft.id, version: 3, destination: draft.groupDestination, status: 'queued' } as const;
      detail = { ...detail, drafts: [], groupDeliveries: [delivery] };
      return response(delivery);
    }
    throw new Error('Unexpected request: ' + url);
  });

  await open();
  await click('审核群分享');
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain(draft.text);
  expect(dialog.textContent).toContain('飞书群 试点群');
  expect(dialog.textContent).toContain('发送机器人 Friday');
  expect(dialog.textContent).toContain('审核账号 成员甲');
  expect(dialog.querySelector('.lv-tp-preview img')).toBeNull();
  expect(approvals).toEqual([]);
  await click('确认发布并发送到群');
  expect(approvals).toEqual([{ digest: draft.digest }]);
  expect(content.textContent).toContain('待发送');
  detail = { ...detail, groupDeliveries: [{ ...detail.groupDeliveries![0]!, status: 'unknown' }] };
  await click('刷新');
  expect(content.textContent).toContain('送达未确认');
});

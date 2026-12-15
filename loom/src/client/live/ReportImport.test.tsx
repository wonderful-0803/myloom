// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { LoomSummaryDelegation } from '../../../../src/app/loom-types';
import { ReportImport } from './ReportImport';

it('validates dropped files and submits the chosen report type, destination and link options', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const element = document.createElement('div'), root = createRoot(element);
  document.body.append(element);
  const accepted = vi.fn();
  const fetch = vi.fn(async () => new Response(JSON.stringify({ id: 'daily-board' })));
  vi.stubGlobal('fetch', fetch);
  const board = (cadence: LoomSummaryDelegation['cadence']) => ({
    title: cadence === 'daily' ? '研发日报' : '产品周报',
    item: { id: cadence + '-board', cadence } as LoomSummaryDelegation,
  });
  const click = (button: HTMLElement) => act(async () => button.click());
  const button = (label: string) => [...document.querySelectorAll('button')].find(node => node.textContent === label)!;
  const drop = (file: File) => act(async () => {
    const event = Object.assign(new Event('drop', { bubbles: true, cancelable: true }), { dataTransfer: { files: [file] } });
    document.querySelector('.lv-import-file')!.dispatchEvent(event);
  });
  const select = (list: HTMLSelectElement, value: string) => act(async () => {
    list.value = value;
    list.dispatchEvent(new Event('change', { bubbles: true }));
  });

  try {
    await act(async () => root.render(<ReportImport documents boards={[board('weekly'), board('daily')]} currentWeekly="weekly-board" close={vi.fn()} accepted={accepted} />));
    expect(button('交给拾序整理').disabled).toBe(true);
    await drop(new File(['fixture'], 'invalid.csv'));
    expect(document.querySelector('[role=alert]')?.textContent).toContain('请选择 TXT');
    expect(fetch).not.toHaveBeenCalled();
    await drop(new File(['report'], '研发简报.markdown'));
    expect(document.querySelector('.lv-import-extension')?.textContent).toBe('MD');
    expect(document.querySelector('[role=alert]')).toBeNull();
    const target = document.querySelector('select')!;
    expect(target.value).toBe('weekly-board');
    await click(button('日报'));
    expect(target.value).toBe('');
    expect([...target.options].map(option => option.value)).toEqual(['', 'daily-board']);
    await select(target, 'daily-board');
    await click(document.querySelector<HTMLButtonElement>('[role=switch]')!);
    expect(document.querySelector('input[type=date]')).not.toBeNull();
    await act(async () => {
      button('继续授权并导入').click();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    });
    expect(fetch).toHaveBeenCalledWith('/orchestrator/api/loom/workbench/summaries/import', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ cadence: 'daily', appendTo: 'daily-board', followLinks: {}, source: 'file', name: '研发简报.markdown', data: 'cmVwb3J0' }),
    }));
    expect(accepted).toHaveBeenCalledWith('daily-board');
  } finally {
    await act(async () => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});

it('only requests continuous import of a Wiki link after the user opts in', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const element = document.createElement('div'), root = createRoot(element);
  document.body.append(element);
  const accepted = vi.fn();
  const fetch = vi.fn(async () => new Response(JSON.stringify({ id: 'weekly-source' })));
  vi.stubGlobal('fetch', fetch);
  const button = (label: string) => [...document.querySelectorAll('button')].find(node => node.textContent === label)!;
  try {
    const openImport = async (attempt: number) => {
      await act(async () => root.render(<ReportImport key={attempt} documents subscriptions close={vi.fn()} accepted={accepted} />));
      await act(async () => button('飞书云文档').click());
    };
    const typeLink = (link: string) => act(async () => {
      const input = document.querySelector<HTMLInputElement>('[aria-label="飞书文档链接"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, link);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await openImport(1);
    await typeLink('https://example.feishu.cn/docx/StandaloneDocument');
    expect(button('继续授权并导入')).toBeDefined();
    const url = 'https://example.feishu.cn/wiki/WeeklyEntry';
    await typeLink(url);
    const switchSelector = '[role="switch"][aria-label="持续订阅"]';
    expect(document.querySelector(switchSelector)?.getAttribute('aria-checked')).toBe('false');
    await act(async () => button('继续授权并导入').click());
    expect(fetch).toHaveBeenNthCalledWith(1, '/orchestrator/api/loom/workbench/summaries/import', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ cadence: 'weekly', followLinks: {}, source: 'feishu', url }),
    }));
    await openImport(2);
    await typeLink(url);
    await act(async () => document.querySelector<HTMLButtonElement>(switchSelector)!.click());
    expect(document.querySelector('input[type=date]')).toBeNull();
    await act(async () => button('继续授权并订阅').click());
    expect(fetch).toHaveBeenCalledWith('/orchestrator/api/loom/workbench/summaries/import', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ cadence: 'weekly', subscribe: true, source: 'feishu', url }),
    }));
    expect(accepted).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});

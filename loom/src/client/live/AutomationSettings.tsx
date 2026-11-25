import React, { useState } from 'react';
import type { LoomSnapshot } from '../../../../src/app/loom-types';
import { api, enc, modeName, ruleName } from './api';
import { useWorkspace } from './context';
import { GroupModeHelp } from './UsageGuide';
import { Panel, Switch } from './ui';

type Mode = LoomSnapshot['mode'];
const modeHint: Record<Mode, string> = {
  auto: '不用 @，目标、资料和交付物明确且符合规则时，自动创建任务',
  observe: '只记录候选需求，不自动接单；符合条件的纯文本总结会进草稿',
  off: '停止基础规则的主动发现；@、私聊和单独启用的委托照常处理',
};

/** Base-rule mode and switches. Each save carries its own revision so a stale page cannot overwrite newer settings. */
export function AutomationSettings() {
  const { data, locked, run } = useWorkspace();
  const [pick, setPick] = useState<Mode | null>(null);
  const mode = pick ?? data.mode;
  const disabled = locked || data.workspace?.canManage === false;
  return <Panel title="自主处理" aside={data.workspace?.mode === 'group' && <GroupModeHelp />}>
    <div className="lv-seg is-wide" role="radiogroup" aria-label="基础规则处理模式">
      {(['auto', 'observe', 'off'] as Mode[]).map(value =>
        <button type="button" role="radio" key={value} aria-checked={mode === value} disabled={disabled} onClick={() => setPick(value === data.mode ? null : value)}>{modeName[value]}</button>)}
    </div>
    <p className="lv-fine">{mode === 'observe' && data.workspace?.mode === 'group' ? '只记录候选需求，不自动接单；群内共享模式不生成个人草稿。' : modeHint[mode]}</p>
    {pick && <div className="lv-actions">
      <button type="button" className="lv-btn is-primary" disabled={disabled} onClick={() => void run(async () => {
        const value = await api<{ message: string }>('/automation', 'PUT', { mode: pick, revision: data.automation.revision }); setPick(null); return value.message;
      })}>切换为{modeName[pick]}</button>
      <button type="button" className="lv-link" onClick={() => setPick(null)}>取消</button>
    </div>}
    <ul className="lv-rules">{data.rules.map(rule => <li key={rule.id}>
      <div><strong>{ruleName[rule.id] ?? rule.name}</strong><details><summary>适用范围</summary><p>{rule.text}</p></details></div>
      <Switch on={rule.enabled} label={(rule.enabled ? '停用' : '启用') + (ruleName[rule.id] ?? rule.name)} disabled={disabled}
        onChange={() => void run(async () => (await api<{ message: string }>('/rules/' + enc(rule.id), 'PATCH', { enabled: !rule.enabled, revision: data.policyRevision })).message)} />
    </li>)}</ul>
    <p className="lv-fine">只影响之后的新消息，不重放历史；已开始的任务请在任务里暂停或接管。{document.querySelector('meta[name="loom-multiple-groups"]') ? '各群共享执行容量，忙时任务会排队。' : <>最多 {data.automation.maxWorkers} 个任务同时执行。</>}</p>
    {data.paused && <p className="lv-note">当前工作空间的后台处理已暂停，恢复后才会派发新任务。</p>}
    {data.workspace?.scopeFixed && data.workspace.canManage && <button type="button" className="lv-btn" disabled={locked} onClick={() => void run(async () =>
      (await api<{ message: string }>('/pause', 'PUT', { revision: data.policyRevision, paused: !data.paused })).message
    )}>{data.paused ? '恢复后台处理' : '暂停后台处理'}</button>}
  </Panel>;
}

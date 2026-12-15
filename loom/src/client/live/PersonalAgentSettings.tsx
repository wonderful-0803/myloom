import React, { useEffect, useMemo, useState } from 'react';
import { codexWorkerConnectUrl, personalAgentPath, type CodexWorkerSettings as WorkerSettings } from '../../../../src/app/codex-worker-types';
import { personalAgents, personalAgentNames, type PersonalAgent } from '../../../../src/personal-agent';
import { scopedApi, type ApiScope } from './api';
import { useProjectRead, useProjectWrite } from './team-project-requests';
import { Alert, Facts, Panel, Pill } from './ui';

export const personalAgentSettingsHash = '#settings-personal-agent';
export const personalAgentSettingsTitle = '个人 Agent';
export const isPersonalAgentSettingsHash = (hash: string) => hash === personalAgentSettingsHash || hash === '#settings-codex-worker';

const deviceStatus = { online: '在线', offline: '离线', expired: '授权已过期' } as const;

export function PersonalAgentSettings({ scope }: { scope: ApiScope }) {
  const { installation, workspace } = scope;
  const request = useMemo(() => scopedApi({ installation, workspace }), [installation, workspace]);
  const config = useProjectRead<WorkerSettings>(personalAgentPath, undefined, request);
  const { refresh } = config;
  const action = useProjectWrite(request);
  const [selected, setSelected] = useState<PersonalAgent>();
  const [revoke, setRevoke] = useState(false);
  const value = config.value;
  const paired = value?.device && (value.device.agent ?? 'codex');
  const agent = selected ?? paired ?? 'codex';
  const switching = paired !== undefined && paired !== agent;

  useEffect(() => {
    const restored = (event: PageTransitionEvent) => { if (event.persisted) refresh(); };
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, [refresh]);

  function change(choice: 'enable' | 'disable' | 'revoke') {
    if (!value) return;
    void action.run(async () => {
      await action.post(personalAgentPath, { action: choice, revision: value.revision });
      setRevoke(false);
      refresh();
    });
  }

  const busy = action.busy || config.loading;
  return <Panel title={personalAgentSettingsTitle} className="lv-personal-agent-settings"
    note="让这台电脑上的 Agent 处理 Friday 接下的任务，结果发回原飞书话题。">
    <div className="lv-form">
      {config.error ? <Alert tone="error">{config.error} <button type="button" className="lv-link" onClick={refresh}>重试</button></Alert>
        : !value ? <p role="status">正在读取设备状态…</p>
        : <>
          <div aria-live="polite"><Facts items={[
            ['派发工作群', value.group],
            ['当前连接', value.device && paired ? <>{personalAgentNames[paired]} · {value.device.name} <Pill tone={value.device.status === 'online' ? 'accent' : 'wait'}>
              {deviceStatus[value.device.status]}</Pill></> : '尚未连接电脑'],
            ['群任务派发', value.enabled ? '派发已启用' : '使用默认 Worker'],
          ]} /></div>
          {value.enabled && value.device?.status === 'offline' && <p className="lv-fine">新任务会等待这台电脑上线。</p>}
          {revoke ? <>
            <p>撤销后，Friday 会停止向这台电脑派发，未完成的本机任务会停止。</p>
            <div className="lv-actions">
              <button type="button" className="lv-btn" disabled={busy} onClick={() => setRevoke(false)}>取消</button>
              <button type="button" className="lv-btn is-primary" disabled={busy} onClick={() => change('revoke')}>确认撤销</button>
            </div>
          </> : <>
            <label className="lv-field lv-personal-agent-choice">选择本机 Agent
              <select className="lv-input" value={agent} disabled={busy}
                onChange={event => setSelected(personalAgents.find(choice => choice === event.target.value))}>
                {personalAgents.map(choice => <option key={choice} value={choice}>{personalAgentNames[choice]}</option>)}
              </select>
            </label>
            {switching && <p className="lv-fine">连接新的 Agent 后会切回默认 Worker。再次启用派发即可使用新连接。</p>}
            <div className="lv-actions">
              {(!value.device || value.device.status === 'expired' || switching) && <button type="button" className="lv-btn is-primary" disabled={busy}
                onClick={() => void action.run(async () => {
                  const setup = await action.post<{ code: string; agent?: PersonalAgent }>(personalAgentPath + '/setup', agent === 'codex' ? {} : { agent });
                  if ((setup.agent ?? 'codex') !== agent) throw new Error('工作台未能核验所选 Agent，请刷新后再试。');
                  location.assign(codexWorkerConnectUrl + '#' + setup.code);
                })}>连接 {personalAgentNames[agent]}</button>}
              {(value.enabled || (!switching && value.device && value.device.status !== 'expired')) &&
                <button type="button" className={switching ? 'lv-btn' : 'lv-btn is-primary'} disabled={busy}
                  onClick={() => change(value.enabled ? 'disable' : 'enable')}>{value.enabled ? '切回默认 Worker' : '启用群任务派发'}</button>}
              {value.device && <button type="button" className="lv-btn" disabled={busy} onClick={() => setRevoke(true)}>撤销连接</button>}
              <button type="button" className="lv-btn" disabled={busy} onClick={refresh}>刷新状态</button>
            </div>
          </>}
        </>}
      {action.error && <Alert tone="error">{action.error}</Alert>}
    </div>
  </Panel>;
}

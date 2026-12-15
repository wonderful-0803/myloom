import React, { useEffect, useRef, useState } from 'react';
import type { LoomSummaryBaseExport } from '../../../../src/app/loom-types';
import { Icon } from '../components/Icon';
import { startLiveSync } from '../live-sync';
import { enc, message, openFeishuAuthorization } from './api';
import { SummaryBaseAccessNote, type SummaryBaseSettings } from './SummaryBaseAuthorization';
import { summaryApi, summaryPath } from './SummaryRuns';

const inProgress = (state?: LoomSummaryBaseExport['state']) => state === 'queued' || state === 'running';

export function SummaryBaseExport({ board, report, settings, focus, retryAuthorization, onSubmitted }: {
  board: string; report: string; settings: SummaryBaseSettings; focus?: boolean; retryAuthorization?: boolean; onSubmitted(): void;
}) {
  const path = summaryPath + '/' + enc(board);
  const [status, setStatus] = useState<LoomSummaryBaseExport>();
  const [reload, setReload] = useState(0);
  const [loadError, setLoadError] = useState(''), [submitError, setSubmitError] = useState('');
  const [busy, setBusy] = useState(false);
  const section = useRef<HTMLElement>(null);

  useEffect(() => {
    if (focus) section.current?.focus();
  }, [focus]);

  useEffect(() => {
    setLoadError('');
    const live = startLiveSync({
      interval: 2500,
      load: signal => summaryApi<LoomSummaryBaseExport>(path + '/base-export?report=' + enc(report), 'GET', undefined, signal),
      value: next => {
        setStatus(next);
        if (!inProgress(next.state)) live.stop();
      },
      error: failure => { setLoadError(message(failure)); live.stop(); },
    });
    return () => live.stop();
  }, [path, report, reload]);

  const submit = async () => {
    if (busy || inProgress(status?.state)) return;
    setBusy(true); setSubmitError('');
    try {
      const result = await summaryApi<{ location?: string }>(path + '/base', 'POST', { action: 'export', reportId: report });
      if (result.location) openFeishuAuthorization(result.location);
      else setReload(value => value + 1);
      onSubmitted();
    } catch (failure) { setSubmitError(message(failure)); }
    finally { setBusy(false); }
  };

  const active = inProgress(status?.state);
  const label = status?.state === 'review' ? '核对导出' : status?.state === 'authorize' || retryAuthorization ? '重新授权并导出'
    : status?.state === 'failed' ? '重试导出' : '导出为飞书多维表格';
  return <section ref={section} tabIndex={focus ? -1 : undefined} className="lv-base-export" aria-label="导出本期项目进展">
    {loadError ? <button type="button" className="lv-btn" onClick={() => setReload(value => value + 1)}>重试读取导出状态</button>
      : status?.url ? <a href={status.url} className="lv-btn" target="_blank" rel="noopener noreferrer">打开导出的多维表格 <Icon name="external" size={15} /></a>
      : <button type="button" className="lv-btn" disabled={!status || busy || active || status.state === 'review' && !status.canRetry} onClick={() => void submit()}>
        <Icon name="download" size={15} /><span>{busy ? '正在提交…' : active ? '正在导出…' : label}</span>
      </button>}
    {active && !loadError && <span className="lv-fine" role="status">{status?.state === 'queued' ? '等待写入飞书' : '正在写入本期项目进展'}</span>}
    {(submitError || loadError || status?.message && (status.state === 'review' || !status.issue || status.issue === 'expired')) &&
      <p className="lv-fine lv-base-note" role="alert">{submitError || loadError || status?.message}</p>}
    {status?.issue && <SummaryBaseAccessNote issue={status.issue} settings={settings} action="export" />}
  </section>;
}

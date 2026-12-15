import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { LoomSummaryBase } from '../../../../src/app/loom-types';
import { Icon } from '../components/Icon';
import { startLiveSync } from '../live-sync';
import { enc, message, openFeishuAuthorization } from './api';
import { summaryApi, summaryPath } from './SummaryRuns';
import { SummaryBaseAccessNote, type SummaryBaseSettings } from './SummaryBaseAuthorization';
import { Alert, Sheet } from './ui';

const labels: Record<LoomSummaryBase['state'], string> = {
  unbound: '尚未绑定', ready: '已绑定', queued: '等待同步', running: '正在同步', done: '本期已同步',
  failed: '同步未完成', authorize: '需要重新授权', review: '等待核对',
};

export function SummaryBaseSync({ board, report, config, openSettings, onSubmitted }: {
  board: string; report: string; config: SummaryBaseSettings; openSettings?: boolean; onSubmitted(): void;
}) {
  const path = summaryPath + '/' + enc(board) + '/base';
  const [status, setStatus] = useState<LoomSummaryBase>();
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [settings, setSettings] = useState(false), [disconnect, setDisconnect] = useState(false);
  const [method, setMethod] = useState<'copy' | 'bind'>('bind');
  const [url, setUrl] = useState(''), [automatic, setAutomatic] = useState(false);
  const sync = useRef<ReturnType<typeof startLiveSync>>(), form = useId();
  const revealSettings = useRef(openSettings);

  useEffect(() => {
    const live = startLiveSync({ interval: 3500, load: signal => summaryApi<LoomSummaryBase>(path + '?report=' + enc(report), 'GET', undefined, signal),
      value: next => { setStatus(next); setUnavailable(false); }, error: () => setUnavailable(true) });
    sync.current = live;
    return () => { live.stop(); sync.current = undefined; };
  }, [path, report]);

  const submit = async (input: Record<string, unknown>) => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const result = await summaryApi<{ location?: string }>(path, 'POST', input);
      if (result.location) {
        openFeishuAuthorization(result.location);
        onSubmitted();
        return;
      }
      onSubmitted();
      setSettings(false); setDisconnect(false); sync.current?.refresh();
    } catch (failure) { setError(message(failure)); }
    finally { setBusy(false); }
  };

  const active = status?.state === 'queued' || status?.state === 'running';
  const showSettings = useCallback(() => {
    setError(''); setDisconnect(false); setAutomatic(!!status?.automatic);
    setMethod('bind'); setSettings(true);
  }, [status?.automatic]);
  useEffect(() => {
    if (!revealSettings.current || !status || unavailable) return;
    revealSettings.current = false;
    showSettings();
  }, [status, unavailable, showSettings]);
  const close = () => { if (!busy) { setSettings(false); setError(''); } };
  const bound = !!status?.url;
  const changedAutomatic = bound && automatic !== status?.automatic;
  const manualLabel = status?.state === 'authorize' ? '重新授权并同步' : status?.state === 'review' ? '核对写入结果' : '同步本期';
  let submitLabel = '授权并同步本期';
  if (bound) {
    if (disconnect) submitLabel = '解除绑定';
    else if (changedAutomatic) submitLabel = automatic ? '授权自动同步' : '保存设置';
    else submitLabel = manualLabel;
  }
  const ready = !!status && !unavailable && !busy && (bound
    ? disconnect || changedAutomatic || !active
    : !active && (method === 'copy' || !!url.trim()));

  return <>
    <button type="button" className="lv-btn lv-board-button is-primary" aria-haspopup="dialog" disabled={!status && !unavailable} onClick={showSettings}>
      <Icon name="board" size={15} /><span>同步飞书多维表格</span>
    </button>
    {settings && <Sheet title={bound ? '同步飞书多维表格' : '绑定飞书多维表格'} kind="dialog" onClose={close} actions={
      <><button className="lv-btn" type="button" onClick={close} disabled={busy}>取消</button>
        <button className={'lv-btn ' + (disconnect ? 'lv-board-delete' : 'is-primary')} type="submit" form={form}
          disabled={!ready}>
          {busy ? '正在提交…' : submitLabel}
        </button></>}>
      <form className="lv-form" id={form} onSubmit={event => {
        event.preventDefault();
        if (!ready) return;
        if (disconnect && bound) void submit({ action: 'disconnect' });
        else if (changedAutomatic) void submit({ action: 'automatic', reportId: report, enabled: automatic });
        else if (bound) void submit({ action: 'publish', reportId: report });
        else void submit({ action: method, reportId: report, automatic, ...(method === 'bind' && { url: url.trim() }) });
      }}>
        {unavailable && <Alert tone="error">暂时无法读取同步状态。 <button type="button" className="lv-link" onClick={() => sync.current?.refresh()}>重试</button></Alert>}
        {!unavailable && status && (bound || status.checkCopy || active) &&
          <p className="lv-fine" role="status">{labels[status.state]}{status.automatic && ' · 自动同步'}</p>}
        {status?.message && (status.state === 'review' || !status.issue || status.issue === 'expired') && <p className="lv-fine">{status.message}</p>}
        {status?.issue && <SummaryBaseAccessNote issue={status.issue} settings={config} action="sync" />}
        {status?.url ? <>
          <a href={status.url} target="_blank" rel="noopener noreferrer" className="lv-link">查看当前绑定的表格 <Icon name="external" size={14} /></a>
          <label className="lv-check"><input type="checkbox" checked={disconnect} disabled={busy} onChange={event => setDisconnect(event.target.checked)} />解除绑定</label>
          {disconnect && <p className="lv-fine">解除后将停止后续同步，已写入飞书的记录继续保留。</p>}
        </> : <>
          {status?.checkCopy && <p className="lv-fine">请在飞书云空间找到刚创建的表格，再粘贴它的链接。</p>}
          {config.template && !status?.checkCopy && <label className="lv-field">同步目标<select className="lv-input" value={method} disabled={busy}
            onChange={event => setMethod(event.target.value === 'copy' ? 'copy' : 'bind')}>
            <option value="copy">从 Loom 模板创建</option><option value="bind">绑定已有表格</option></select></label>}
          {method === 'bind' && <label className="lv-field">多维表格链接<input className="lv-input" type="url" value={url} disabled={busy || active} required
            placeholder="https://…feishu.cn/base/…" onChange={event => setUrl(event.target.value)} /></label>}
          <p className="lv-fine">请选用 Loom 模板的副本。表格协作者可见发布的项目内容，依据仍须在 Loom 内按权限查阅。</p>
        </>}
        {!disconnect && <><label className="lv-check"><input type="checkbox" checked={automatic} disabled={busy}
          onChange={event => setAutomatic(event.target.checked)} />新报告生成或编辑后自动同步</label>
          {automatic && <p className="lv-fine">飞书会授权 Loom 在你离线时同步这块看板。</p>}</>}
        {error && <Alert tone="error">{error}</Alert>}
      </form>
    </Sheet>}
  </>;
}

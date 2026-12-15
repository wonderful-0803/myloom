import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { guideRoundQuery } from '../../../../src/app/loom-guide';
import { message, scopedApi } from './api';
import { startLiveSync } from '../live-sync';
import { Sheet } from './ui';
import { guideCopy as copy, type PracticePage } from './usage-guide-copy';

type GuideStatus = { guideKey: string; guideSeen: boolean };
const portal = scopedApi({ installation:'shared' });
const receiptKey = (key: string) => 'loom-guide-pending:' + key;

export function useGuideRound(enabled: boolean) {
  const [status,setStatus] = useState<GuideStatus>();
  const [acknowledged,setAcknowledged] = useState<string>();
  const pending = useRef<{ key: string; saved: Promise<boolean> }>();
  const key = status?.guideKey;
  let local = false;
  try { local = !!key && localStorage.getItem(receiptKey(key))==='1'; } catch { /* Optional browser fallback. */ }
  const put = useCallback((key: string) => {
    if (pending.current?.key===key) return pending.current.saved;
    const abort = new AbortController(), timeout = window.setTimeout(() => abort.abort(),4500);
    const saved = portal<GuideStatus>('/workbench/personal/dismiss-guide'+guideRoundQuery,'POST',{ guideKey:key },abort.signal).then(next => {
      setStatus(current => current?.guideKey===key ? next : current);
      try { localStorage.removeItem(receiptKey(key)); } catch { /* Server owns the receipt. */ }
      return true;
    }, () => false).finally(() => {
      window.clearTimeout(timeout);
      if (pending.current?.key===key) pending.current = undefined;
    });
    pending.current = {key,saved};
    return saved;
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let retry: number | undefined;
    const live = startLiveSync({
      load: signal => portal<GuideStatus>('/workbench/personal/guide'+guideRoundQuery,'GET',undefined,signal),
      value: next => {
        window.clearTimeout(retry);
        setStatus(current => current?.guideKey===next.guideKey && current.guideSeen ? current : next);
      },
      error: () => {
        window.clearTimeout(retry);
        retry = window.setTimeout(refresh,5000);
      },
      interval:60_000,timeout:8000,
    });
    const refresh = () => { if (!document.hidden) void live.refresh(); };
    window.addEventListener('online',refresh);
    window.addEventListener('pageshow',refresh);
    return () => {
      live.stop(); window.clearTimeout(retry);
      window.removeEventListener('online',refresh);
      window.removeEventListener('pageshow',refresh);
    };
  }, [enabled]);
  useEffect(() => {
    if (!key) return;
    const sync = (event: StorageEvent) => { if (event.key===receiptKey(key) && event.newValue==='1') setAcknowledged(key); };
    window.addEventListener('storage',sync);
    return () => window.removeEventListener('storage',sync);
  }, [key]);

  const seen = !!key && (!!status?.guideSeen || local || acknowledged===key);
  useEffect(() => {
    if (!key || status?.guideSeen || !seen) return;
    const retry = () => { void put(key); };
    retry();
    window.addEventListener('online',retry);
    window.addEventListener('focus',retry);
    return () => {
      window.removeEventListener('online',retry);
      window.removeEventListener('focus',retry);
    };
  }, [key, status?.guideSeen, seen, put]);

  const dismiss = async () => {
    if (!key || seen) return true;
    let cached = false;
    try {
      localStorage.setItem(receiptKey(key),'1');
      setAcknowledged(key);
      cached = true;
    } catch { /* Wait for the server if the WebView disables local storage. */ }
    return await put(key) || cached;
  };
  return { key, seen, dismiss };
}

export const OpenGuide = createContext<(() => void) | undefined>(undefined);
export function GuideLauncher() {
  const open = useContext(OpenGuide);
  return open ? <button type="button" className="lv-btn" onClick={open}>{copy.reopen}</button> : null;
}

export const GuidePracticeContext = createContext<{ page: PracticePage; go(page: PracticePage): void; finish(): Promise<void> } | null>(null);

export function UsageGuide({ onStart, onClose }: { onStart(): void; onClose(): Promise<void> }) {
  const [busy,setBusy] = useState(false), [error,setError] = useState('');
  const close = async () => {
    if (busy) return;
    setBusy(true); setError('');
    try { await onClose(); } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  };
  return <Sheet kind="dialog" className="lv-guide-welcome" title={copy.welcome} onClose={() => void close()} actions={<>
    <button type="button" className="lv-link" disabled={busy} onClick={() => void close()}>{copy.skip}</button>
    <button type="button" className="lv-btn is-primary" disabled={busy} onClick={onStart}>{copy.start}</button>
  </>}>
    <div className="lv-tour"><p>{copy.purpose}</p><p className="lv-fine">{copy.simulated}</p>
      {error && <p role="alert" className="lv-error">{error}</p>}
    </div>
  </Sheet>;
}

export function GroupModeHelp() {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <div className="lv-mode-help">
    <button type="button" className="lv-info" aria-expanded={open} aria-controls={id}
      aria-label="查看处理方式说明" title="仅观察与自动执行有什么区别？" onClick={() => setOpen(!open)}><span aria-hidden="true">i</span></button>
    {open && <dl id={id} className="lv-help-copy">
      <div><dt>仅观察</dt><dd>匹配群规则的新需求会出现在「消息」里。主动发现到此为止，不会自动创建任务或发送报告。</dd></div>
      <div><dt>自动执行</dt><dd>匹配已启用规则、且在授权范围内的新需求会创建任务，例如整理工作总结、汇总数据、查阅公开资料。进度在「任务」里，报告交付到原话题。你可以暂停或接管。</dd></div>
      <div><dt>生效范围</dt><dd>这个设置用于群里的主动发现。明确 @ 机器人的请求和单独配置的持续委托各按自己的规则处理。</dd></div>
    </dl>}
  </div>;
}

import React, { useState } from 'react';
import { message } from './api';
import { Alert, Pill, Sheet, Switch } from './ui';

export function DelegationRow({ title, source, enabled, unavailable, disabled, toggle, edit, remove, children }: {
  title: string; source?: string; enabled: boolean; unavailable?: boolean; disabled: boolean;
  toggle(): void; edit(): void; remove?(): void; children: React.ReactNode;
}) {
  return <article className="lv-delegation-row">
    <details className="lv-delegation-entry">
      <summary className="lv-delegation-disclosure">
        <span className="lv-delegation-chevron" aria-hidden="true" />
        <span className="lv-delegation-item-label"><strong>{title}</strong>{source && <small>{source}</small>}</span>
      </summary>
      <div className="lv-delegation-entry-detail">{children}</div>
    </details>
    <div className="lv-delegation-controls">
      <Pill tone={unavailable ? 'wait' : enabled ? 'done' : 'off'}>{unavailable ? '来源不可用' : enabled ? '已启用' : '已暂停'}</Pill>
      <button type="button" className="lv-link" aria-label={'编辑' + title} disabled={disabled} onClick={edit}>编辑</button>
      {remove && <button type="button" className="lv-link is-danger" aria-label={'删除' + title} disabled={disabled} onClick={remove}>删除</button>}
      <Switch on={enabled} label={(enabled ? '暂停' : '启用') + title} disabled={disabled || (!enabled && unavailable)} onChange={toggle} />
    </div>
  </article>;
}

export function RemoveDelegationDialog({ title, name, context, consequence, disabled, close, remove }: {
  title: string; name: string; context?: string; consequence: string; disabled?: boolean;
  close(): void; remove(): Promise<void>;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const submit = async () => {
    if (busy || disabled) return;
    setBusy(true); setError('');
    try { await remove(); close(); }
    catch (failure) { setError(message(failure)); setBusy(false); }
  };
  return <Sheet title={title} kind="dialog" className="lv-board-remove" onClose={() => { if (!busy) close(); }}
    actions={<><button type="button" className="lv-btn" disabled={busy} onClick={close}>取消</button>
      <button type="button" className="lv-btn lv-board-delete is-confirm" disabled={busy || disabled} onClick={() => void submit()}>
        {busy ? '正在删除…' : '确认删除'}
      </button></>}>
    <div className="lv-board-remove-target"><strong>{name}</strong>{context && <span>{context}</span>}</div>
    <p>{consequence}</p>
    {error && <Alert tone="error">{error}</Alert>}
  </Sheet>;
}

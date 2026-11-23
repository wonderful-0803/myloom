import { createContext, useContext, useId, useState } from 'react';
import { api, message } from './api';
import { Sheet } from './ui';
import { GroupPicker } from './GroupPicker';
import { requestId } from './request-id';
import { guideCopy as copy } from './usage-guide-copy';

export const OpenGuide = createContext<(() => void) | undefined>(undefined);
export function GuideLauncher() {
  const open = useContext(OpenGuide);
  return open ? <button type="button" className="lv-btn" onClick={open}>{copy.reopen}</button> : null;
}

type ExitPage = typeof copy.destinations[number]['page'];
export function UsageGuide({ canRegister, hasWorkspace, preview = false, onClose }: {
  canRegister: boolean; hasWorkspace: boolean; preview?: boolean; onClose: (space?: string, page?: ExitPage) => void;
}) {
  const [step, setStep] = useState(0), [group, setGroup] = useState(''), [space, setSpace] = useState('');
  const [mode, setMode] = useState<'observe' | 'auto'>('observe'), [key, setKey] = useState(requestId);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [copied, setCopied] = useState(false);
  const connecting = !preview && canRegister && !hasWorkspace && !space;
  const close = (page?: ExitPage) => { if (!busy) onClose(space || undefined,page); };
  function go(next: number) { setError(''); setStep(next); }
  async function connect() {
    setBusy(true); setError('');
    try {
      const result = await api<{spaceId: string}>('/workspaces','POST',{reference:group.trim(),mode,requestId:key});
      setSpace(result.spaceId); go(2);
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  const current = copy.steps[step]!;
  return <Sheet kind="dialog" title={current.title}
    eyebrow={(preview ? copy.previewTitle : copy.progress)+' · '+(step+1)+' / '+copy.steps.length} onClose={()=>close()}
    actions={<>
      <button type="button" className="lv-link" disabled={busy} onClick={()=>close()}>{copy.skip}</button>
      {step > 0 && <button type="button" className="lv-btn" disabled={busy} onClick={()=>go(step-1)}>{copy.back}</button>}
      {step === 1 && connecting && group.trim() ? <button type="button" className="lv-btn is-primary" disabled={busy} onClick={()=>void connect()}>{busy ? copy.registering : copy.register}</button>
        : <button type="button" className="lv-btn is-primary" onClick={()=>step === 3 ? close() : go(step+1)}>{step === 3 ? copy.finish : copy.next}</button>}
    </>}>
    <div className="lv-tour" aria-live="polite">
      {step === 0 && <p>{copy.purpose}</p>}
      <p>{step === 0 && preview ? copy.previewGroupHint : step === 0 && !connecting ? hasWorkspace || space ? copy.connected : copy.member : current.body}</p>
      {preview && step === 0 && <label className="lv-field">{copy.previewGroup}
        <select className="lv-input" value={group} onChange={e => setGroup(e.target.value)}>
          <option value="">{copy.pickExample}</option><option value="example">{copy.exampleGroup}</option>
        </select></label>}
      {connecting && <div hidden={step !== 0}><GroupPicker value={group} onChange={value=>{ setGroup(value); setKey(requestId()); }} /></div>}
      {step === 1 && <>
        <p className="lv-fine">{preview ? copy.previewMode : connecting && group.trim() ? copy.access : hasWorkspace || space ? copy.alreadyConfigured : copy.preview}</p>
        <div className="lv-mode-options">{(['observe','auto'] as const).map(value=>
          <label key={value}><input type="radio" name="guide-mode" disabled={busy} checked={mode===value} onChange={()=>{setMode(value);setKey(requestId());}} />{copy[value]}</label>)}</div>
        <p className="lv-tour-example">{mode === 'observe' ? copy.observeResult : copy.autoResult}</p>
      </>}
      {step === 2 && <>
        <blockquote className="lv-tour-example">{copy.example}</blockquote>
        <button type="button" className="lv-btn" onClick={async ()=>{ try { await navigator.clipboard.writeText(copy.example); setCopied(true); setError(''); } catch {setError(copy.copyFallback);} }}>{copied ? copy.copied : copy.copy}</button>
      </>}
      {step === 3 && <div className="lv-tour-places">{copy.destinations.map(item=><div key={item.page}>
        {hasWorkspace || space ? <button type="button" className="lv-link" onClick={()=>close(item.page)}>{item.label} →</button> : <strong>{item.label}</strong>}
        <p>{item.detail}</p></div>)}</div>}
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

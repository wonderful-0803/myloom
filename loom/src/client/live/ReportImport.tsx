import React, { useId, useState } from 'react';
import { message } from './api';
import { summaryApi, summaryPath } from './SummaryRuns';
import { Alert, Sheet } from './ui';

const maxBytes = 1_500_000;
function encode(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('无法读取所选文件，请重新选择。'));
    reader.onload = () => resolve(String(reader.result).split(',')[1]!);
    reader.readAsDataURL(file);
  });
}

export function ReportImport({ documents, close, accepted }: { documents: boolean; close(): void; accepted(id: string): void }) {
  const form = useId();
  const [source, setSource] = useState<'file' | 'feishu'>('file');
  const [cadence, setCadence] = useState<'daily' | 'weekly'>('weekly');
  const [file, setFile] = useState<File>();
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const ready = source === 'file' ? !!file : documents && !!url.trim();
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !ready) return;
    setBusy(true); setError('');
    try {
      const input = source === 'file' && file ? { source, cadence, name:file.name, data:await encode(file) } : { source, cadence, url:url.trim() };
      const result = await summaryApi<{ id: string } | { location: string }>(summaryPath+'/import','POST',input);
      if ('location' in result) {
        const destination = new URL(result.location);
        if (destination.origin !== 'https://accounts.feishu.cn' || destination.pathname !== '/open-apis/authen/v1/authorize') throw new Error('飞书授权地址不可用。');
        location.assign(destination.href);
      } else accepted(result.id);
    } catch (error) { setError(message(error)); setBusy(false); }
  }
  return <Sheet title="导入周报" kind="dialog" className="lv-report-import" onClose={() => { if (!busy) close(); }} actions={
    <><button type="button" className="lv-btn" disabled={busy} onClick={close}>取消</button>
      <button type="submit" className="lv-btn is-primary" form={form} disabled={busy || !ready}>
        {busy ? '正在提交…' : source === 'feishu' ? '前往飞书授权' : '交给拾序整理'}
      </button></>}>
    <form className="lv-form" id={form} onSubmit={event => void submit(event)}>
      <div className="lv-seg" role="group" aria-label="报告来源">
        <button type="button" aria-pressed={source==='file'} disabled={busy} onClick={() => {setSource('file');setError('');}}>本地文件</button>
        <button type="button" aria-pressed={source==='feishu'} disabled={busy} onClick={() => {setSource('feishu');setError('');}}>飞书云文档</button>
      </div>
      {source === 'file' ? <label className="lv-field">选择报告文件
        <input className="lv-input" type="file" accept=".txt,.md,.markdown,.docx" disabled={busy} onChange={event => {
          const chosen = event.target.files?.[0];
          const issue = !chosen ? '' : chosen.size > maxBytes ? '文件超过 1.5 MB。' : !/\.(?:txt|md|markdown|docx)$/i.test(chosen.name) ? '请选择 TXT、Markdown 或 DOCX 文件。' : '';
          setFile(issue ? undefined : chosen); setError(issue);
        }} />
        {file && <span className="lv-fine">已选 {file.name}</span>}
        <span className="lv-fine">TXT、Markdown 或 DOCX，最大 1.5 MB</span>
      </label> : <label className="lv-field">飞书文档链接
        <input type="url" className="lv-input" placeholder="https://…feishu.cn/docx/…" value={url} disabled={busy || !documents} required
          onChange={event => { setUrl(event.target.value); setError(''); }} />
        <span className="lv-fine">{documents ? '使用当前飞书账号授权读取所选文档。' : '当前工作台未配置飞书文档读取。'}</span>
      </label>}
      <label className="lv-field">报告类型<select className="lv-input" value={cadence} disabled={busy} onChange={event=>setCadence(event.target.value==='daily' ? 'daily' : 'weekly')}>
        <option value="weekly">周报</option><option value="daily">日报</option>
      </select></label>
      <p className="lv-fine">拾序会把进展、卡点和下一步整理成一张新看板，仅你可见。</p>
      {error && <Alert tone="error">{error}</Alert>}
    </form>
  </Sheet>;
}

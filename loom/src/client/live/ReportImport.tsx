import React, { useId, useRef, useState } from 'react';
import type { LoomSummaryDelegation } from '../../../../src/app/loom-types';
import { Icon } from '../components/Icon';
import { encodeFile, message } from './api';
import { summaryApi, summaryPath } from './SummaryRuns';
import { summaryAvatar } from './WorkerTeam';
import { Alert, Pill, Sheet, Switch } from './ui';
import './report-import.css';

const maxBytes = 1_500_000;
const formats = /\.(txt|md|markdown|docx)$/i;
const followLabel = '汇总链接里的飞书周报';

export function ReportImport({ documents, subscriptions, boards = [], currentWeekly, close, accepted }: {
  documents: boolean; subscriptions?: boolean; boards?: { item: LoomSummaryDelegation; title: string }[];
  currentWeekly?: string; close(): void; accepted(id: string): void;
}) {
  const form = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const filePicker = useRef<HTMLButtonElement>(null);
  const [source, setSource] = useState<'file' | 'feishu'>('file');
  const [cadence, setCadence] = useState<'daily' | 'weekly'>('weekly');
  const [appendTo, setAppendTo] = useState(currentWeekly ?? '');
  const [file, setFile] = useState<File>();
  const [dragging, setDragging] = useState(false);
  const [url, setUrl] = useState('');
  const [followCloud, setFollowCloud] = useState(true), [followFile, setFollowFile] = useState(false);
  const [continuous, setContinuous] = useState(false);
  const [date, setDate] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const local = source === 'file';
  const linkKind = /^https:\/\/(?:[a-z0-9-]+\.)?feishu\.cn\/(docx|wiki)\/[a-z0-9]{6,128}\/?(?:[?#].*)?$/i.exec(url.trim())?.[1]?.toLowerCase();
  const canSubscribe = !local && subscriptions && cadence === 'weekly';
  const subscribe = canSubscribe && continuous;
  const ready = local ? !!file : documents && !!url.trim();
  const follow = documents && (local ? followFile : followCloud);
  const extension = file && formats.exec(file.name)?.[1]?.toUpperCase().replace('MARKDOWN', 'MD');
  const targetBoards = boards.filter(board => board.item.cadence === cadence && !board.item.subscription);
  const fileHelp = form + '-file-help', cloudHelp = form + '-cloud-help';
  const target = form + '-target', since = form + '-since';

  function chooseFiles(files: FileList | null) {
    if (busy || !files?.length) return;
    const chosen = files[0];
    let issue = '';
    if (files.length > 1) issue = '一次请选择一个报告文件。';
    else if (!formats.test(chosen.name)) issue = '请选择 TXT、Markdown 或 DOCX 文件。';
    else if (chosen.size > maxBytes) issue = '文件超过 1.5 MB。';
    else if (!chosen.size) issue = '文件为空，请选择包含报告正文的文件。';
    setFile(issue ? undefined : chosen);
    setError(issue);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !ready) return;
    setBusy(true); setError('');
    try {
      const options = { cadence, ...(subscribe ? {subscribe:true}
        : { ...(appendTo && { appendTo }), ...(follow && {followLinks:date ? {date} : {}}) }) };
      const input = local && file ? { ...options,source,name:file.name,data:await encodeFile(file) } : { ...options,source,url:url.trim() };
      const result = await summaryApi<{ id: string } | { location: string }>(summaryPath+'/import','POST',input);
      if ('location' in result) {
        const destination = new URL(result.location);
        if (destination.origin !== 'https://accounts.feishu.cn' || destination.pathname !== '/open-apis/authen/v1/authorize') throw new Error('飞书授权地址不可用。');
        location.assign(destination.href);
      } else accepted(result.id);
    } catch (error) { setError(message(error)); setBusy(false); }
  }
  return <Sheet title="导入周报" kind="dialog" className="lv-report-import" onClose={() => { if (!busy) close(); }} actions={
    <><span className="lv-import-agent"><img src={summaryAvatar} width="20" height="20" alt="" />
      {subscribe ? '归档目录内可读取的历期周报 · 仅你可见' : appendTo ? cadence === 'weekly' ? '追加新一期并更新此看板的项目。' : '作为新一期加入此看板，保留之前各期。' : '拾序整理为新看板 · 仅你可见'}</span>
      <div className="lv-import-actions">
        <button type="button" className="lv-btn lv-import-cancel" disabled={busy} onClick={close}>取消</button>
        <button type="submit" className="lv-btn is-primary" form={form} disabled={busy || !ready}>
          {busy ? '正在提交…' : subscribe ? '继续授权并订阅' : !local || follow ? '继续授权并导入' : '交给拾序整理'}
        </button>
      </div></>}>
    <form className="lv-import-form" id={form} onSubmit={event => void submit(event)}>
      <div className="lv-import-seg lv-import-sources" role="group" aria-label="报告来源">
        <button type="button" aria-pressed={local} disabled={busy} onClick={() => { setSource('file'); setError(''); }}>本地文件</button>
        <button type="button" aria-pressed={!local} disabled={busy} onClick={() => { setSource('feishu'); setError(''); }}>飞书云文档</button>
      </div>
      {local ? <div className={'lv-import-file' + (file ? ' is-picked' : '') + (dragging ? ' is-dragging' : '')}
        onDragOver={event => {
          if (!event.dataTransfer.types.includes('Files')) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = busy ? 'none' : 'copy';
          if (!busy) setDragging(true);
        }}
        onDragLeave={event => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
        }}
        onDrop={event => { event.preventDefault(); setDragging(false); chooseFiles(event.dataTransfer.files); }}>
        <input ref={fileInput} type="file" accept=".txt,.md,.markdown,.docx" hidden disabled={busy} aria-label="选择报告文件"
          onChange={event => { chooseFiles(event.currentTarget.files); event.currentTarget.value = ''; }} />
        <button ref={filePicker} type="button" className="lv-import-pick" disabled={busy} aria-describedby={fileHelp}
          onClick={() => fileInput.current?.click()}>
          {file ? <><span className="lv-import-extension" aria-hidden="true">{extension}</span>
            <span className="lv-import-file-meta"><strong title={file.name}>{file.name}</strong>
              <small id={fileHelp}>{file.size < 1000 ? file.size + ' B' : (file.size / 1000).toFixed(1) + ' KB'} · 点击更换</small></span></>
            : <><span className="lv-import-upload"><Icon name="upload" size={18} /></span>
              <strong>拖入报告文件，或点击选择</strong>
              <small id={fileHelp}>支持 TXT、Markdown、DOCX · 最大 1.5 MB</small></>}
        </button>
        {file && <button type="button" className="lv-icon-btn lv-import-clear" aria-label="移除文件" disabled={busy}
          onClick={() => { filePicker.current?.focus(); setFile(undefined); setError(''); }}><Icon name="close" size={15} /></button>}
      </div> : <div className="lv-import-cloud">
        <div className="lv-import-url">
          <Icon name="link" size={16} />
          <input type="url" className="lv-input" placeholder="https://…feishu.cn/docx/…" value={url} disabled={busy || !documents} required
            aria-label="飞书文档链接" aria-describedby={cloudHelp} onChange={event => { setUrl(event.target.value); setError(''); }} />
          {linkKind && <Pill tone="done">{linkKind === 'wiki' ? '知识库' : '云文档'}</Pill>}
        </div>
        <p id={cloudHelp}>{!documents ? '当前工作台未配置飞书文档读取' : subscribe ? '授权后识别知识库目录，同步历期周报'
          : canSubscribe && linkKind === 'wiki' ? '单篇文档可一次性导入。同步整个目录请开启持续订阅。' : '使用当前飞书账号一次性只读授权'}</p>
      </div>}
      <div className="lv-import-options">
        <div className="lv-import-row">
          <span>报告类型</span>
          <div className="lv-import-seg" role="group" aria-label="报告类型">
            {(['weekly', 'daily'] as const).map(value => <button key={value} type="button" aria-pressed={cadence === value} disabled={busy}
              onClick={() => { if (cadence !== value) { setCadence(value); setAppendTo(value === 'weekly' ? currentWeekly ?? '' : ''); } }}>{value === 'weekly' ? '周报' : '日报'}</button>)}
          </div>
        </div>
        {canSubscribe && <div className="lv-import-row">
          <span>持续订阅<small>默认每周一 15:00（北京时间）同步，可在看板调整</small></span>
          <Switch on={!!subscribe} label="持续订阅" disabled={busy} onChange={()=>{setContinuous(!subscribe); setError('');}} />
        </div>}
        {!subscribe && <><div className="lv-import-row">
          <label htmlFor={target}>导入到</label>
          <div className="lv-import-select"><select id={target} value={appendTo} disabled={busy} onChange={event => setAppendTo(event.target.value)}>
            <option value="">新建看板</option>
            {targetBoards.map(board => <option key={board.item.id} value={board.item.id}>追加到 · {board.title}</option>)}
          </select><Icon name="down" size={13} /></div>
        </div>
        <div className="lv-import-row">
          <span>{followLabel}<small>{documents ? '自动跟读目录或正文指向的飞书云文档' : '当前工作台未配置飞书文档读取'}</small></span>
          <Switch on={follow} label={followLabel} disabled={busy || !documents}
            onChange={() => { (local ? setFollowFile : setFollowCloud)(!follow); setError(''); }} />
        </div>
        {follow && <div className="lv-import-row">
          <label htmlFor={since}>起始日期（选填）<small>留空时默认读取目录中最新一期</small></label>
          <input id={since} type="date" value={date} disabled={busy} onChange={event => setDate(event.target.value)} />
        </div>}
        </>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
    </form>
  </Sheet>;
}

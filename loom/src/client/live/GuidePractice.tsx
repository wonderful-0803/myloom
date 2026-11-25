import { useContext, useEffect, useId, useRef, useState } from 'react';
import { message, modeName } from './api';
import { DelegationKindPicker } from './Delegations';
import { RegisterGroup } from './GroupSpaces';
import { SummaryFields, type SummaryDraft } from './PersonalBoard';
import { GuidePracticeContext } from './UsageGuide';
import { Alert, Panel, Pill, Sheet } from './ui';
import { guideCopy as copy, practicePages } from './usage-guide-copy';

const group = { workspace:'guide-workspace',installation:'shared' as const,name:copy.exampleGroup };
const candidates = { chats:[{chatId:group.workspace,name:group.name}] };
const board = { groups:[group],delegations:[] };

function PracticeDelegation({ close, save }: { close(): void; save(draft: SummaryDraft): void }) {
  const form = useId();
  const [draft,setDraft] = useState<SummaryDraft>();
  return <Sheet title="新建委托" eyebrow="模拟练习 · 群聊总结" kind="dialog" onClose={close}
    actions={<>
      <button type="button" className="lv-btn" onClick={close}>取消</button>
      <button type="submit" form={form} className="lv-btn is-primary" disabled={!draft?.groups.length || !draft.time}>模拟保存委托</button>
    </>}>
    <form id={form} className="lv-form" onSubmit={event => {
      event.preventDefault();
      if (draft?.groups.length && draft.time) save(draft);
    }}>
      <DelegationKindPicker kinds={['feishu','summary']} selected={draft ? 'summary' : undefined} summaryOnly
        choose={() => setDraft(current => current ?? { cadence:'weekly',day:5,time:'17:00',groups:[],enabled:true })} />
      {draft ? <SummaryFields draft={draft} change={setDraft} board={board} error="" disabled={false} />
        : <p className="lv-fine">选择「群聊总结」安排定时日报或周报。</p>}
    </form>
  </Sheet>;
}

export function GuidePractice() {
  const practice = useContext(GuidePracticeContext)!;
  const [groupOpen,setGroupOpen] = useState(false);
  const [mode,setMode] = useState<'observe' | 'auto'>();
  const [formOpen,setFormOpen] = useState(false);
  const [delegate,setDelegate] = useState<SummaryDraft>();
  const [ending,setEnding] = useState(false), [error,setError] = useState('');
  const { page } = practice;
  const step = practicePages.indexOf(page);
  const previous = practicePages[step-1], next = practicePages[step+1];
  const workspace = page==='workspaces', delegation = page==='delegations';
  const example = workspace || delegation ? undefined : copy.examples[page];
  const description = workspace ? (mode ? copy.workspace.done : copy.workspace.choose)
    : delegation ? (delegate ? copy.delegation.done : copy.delegation.choose) : example?.overview;
  const mayGoNext = workspace ? !!mode : delegation ? !!delegate : true;
  const missing = !mode ? 'workspaces' : !delegate ? 'delegations' : undefined;
  const heading=useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll:true }); window.scrollTo(0,0); },[page]);
  const finish = async () => {
    setEnding(true); setError('');
    try { await practice.finish(); }
    catch (cause) { setError(message(cause)); }
    finally { setEnding(false); }
  };
  return <div className="lv-guide-grid">
    <aside className="lv-panel lv-guide-coach" aria-label="使用引导">
      <span className="lv-guide-index">第 {step + 1} 步 / 共 {practicePages.length} 步</span>
      <h2 ref={heading} tabIndex={-1}>{example?.title ?? (workspace ? copy.workspace.title : copy.delegation.title)}</h2>
      {workspace && <p>{copy.workspace.overview}</p>}
      <p>{description}</p>
      {workspace && !mode && <p className="lv-fine">{copy.workspace.invite}</p>}
      <p className="lv-fine">{copy.simulated}</p>
      <div className="lv-guide-actions">
        {previous && <button type="button" className="lv-btn" disabled={ending} onClick={() => practice.go(previous)}>{copy.previous}</button>}
        {next && mayGoNext && <button type="button" className="lv-btn is-primary" onClick={() => practice.go(next)}>{copy.openPage[next]}</button>}
        {!next && (missing ? <button type="button" className="lv-btn is-primary" onClick={() => practice.go(missing)}>{copy.openPage[missing]}完成练习</button>
          : <button type="button" className="lv-btn is-primary" disabled={ending} onClick={() => void finish()}>{copy.finish}</button>)}
        <button type="button" className="lv-link" disabled={ending} onClick={() => void finish()}>{copy.skip}</button>
      </div>
      {error && <Alert tone="error">{error}</Alert>}
    </aside>

    <div className="lv-guide-work">
      {workspace ?
        <Panel title="群工作空间" aside={<button type="button" className={'lv-btn' + (!mode && !groupOpen ? ' is-primary' : '')} aria-expanded={groupOpen}
          onClick={() => setGroupOpen(!groupOpen)}>{groupOpen ? '收起群管理' : '管理接入群'}</button>}>
          {groupOpen && <RegisterGroup example={candidates} saved={value => { setMode(value); setGroupOpen(false); }} />}
          {mode ? <div className="lv-guide-saved" role="status"><strong>{group.name}</strong><Pill tone="done">监听就绪</Pill><span>{modeName[mode]}</span></div>
            : !groupOpen && <p className="lv-fine">练习空间暂未接入工作群。</p>}
        </Panel>
      : delegation ? <>
        <Panel title="持续委托" aside={<button type="button" className="lv-btn is-primary" onClick={() => setFormOpen(true)}>新建委托</button>}>
          {delegate ? <div className="lv-guide-saved" role="status">
            <strong>{delegate.cadence==='weekly' ? '项目周报' : '日报总结'}</strong><Pill tone="done">模拟已保存</Pill>
            <span>{group.name} · {delegate.cadence==='weekly' ? '每周' + '一二三四五六日'[delegate.day-1] : '每天'} {delegate.time}</span>
          </div> : <p className="lv-fine">练习空间暂无定时委托。</p>}
        </Panel>
        {formOpen && <PracticeDelegation close={() => setFormOpen(false)} save={draft => { setDelegate(draft); setFormOpen(false); }} />}
      </> : example && <Panel key={page} title={example.section}>
        {example.entries.map(([label, detail], index) => <details className="lv-details lv-guide-example" key={label} open={index===0}>
          <summary>{label}</summary><p>{detail}</p>
        </details>)}
      </Panel>}
    </div>
  </div>;
}

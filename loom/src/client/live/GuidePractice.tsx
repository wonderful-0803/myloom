import { useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import type { LoomGroupHistoryRun } from '../../../../src/app/loom-types';
import { defaultWorkFrequency } from '../../../../src/work-frequency';
import { Icon } from '../components/Icon';
import { message, modeName, needsYou, taskState, type Request } from './api';
import { WorkspaceContext, type LibraryView, type Page, type View, type Workspace } from './context';
import { DelegationKindPicker } from './Delegations';
import { GroupHistoryDialog } from './GroupHistory';
import { RegisterGroup } from './GroupSpaces';
import { MemoryListRow } from './Memory';
import { Inbox, Library, Overview, Tasks } from './Pages';
import { ReportProjects, SummaryFields, SummarySources, type SummaryDraft, type SummaryRow } from './PersonalBoard';
import { GroupModeHelp, GuidePracticeContext } from './UsageGuide';
import { SearchButton, WorkbenchSearch } from './WorkbenchSearch';
import { WorkbenchShell, workbenchPages } from './WorkbenchShell';
import { WorkerTeam } from './WorkerTeam';
import { WorkFrequencyField } from './WorkFrequency';
import { WorkspaceSwitcher } from './WorkspaceSwitcher';
import { Alert, Empty, Panel, Pill, Sheet } from './ui';
import { exampleAt, exampleBoard, exampleGroup, exampleGroups, exampleHistory, exampleReport, exampleSnapshot } from './guide-example';
import { guideCopy as copy, isPracticePage, practicePages } from './usage-guide-copy';
import './usage-guide.css';

type PracticeDialog = { kind: 'group' | 'history' | 'delegation' | 'search' } | { kind: 'task' | 'doc'; id: string } | { kind: 'evidence'; row: SummaryRow };
const practiceNavigation = workbenchPages.filter(page => isPracticePage(page.id));
const clearDelegation = () => {};
const refreshExample = async () => {};

function PracticeMemory({ scope, query }: { scope: keyof typeof copy.memories; query: string }) {
  const [open, setOpen] = useState(false);
  const { title, text, category, detail } = copy.memories[scope];
  return <div className="lv-memory-surface">
    {(title + text + category).toLowerCase().includes(query) ? <ul className="lv-memory-list">
      <MemoryListRow title={title} text={text} category={category} version={1} active onOpen={() => setOpen(true)} />
    </ul> : <Empty title="没有符合条件的记忆" />}
    {open && <Sheet title={title} eyebrow={category} className="lv-memory-sheet" onClose={() => setOpen(false)}>
      <p>{text}</p><p className="lv-fine">{detail}</p>
    </Sheet>}
  </div>;
}

function PracticeDelegation({ close, save }: { close(): void; save(draft: SummaryDraft): void }) {
  const form = useId();
  const [draft, setDraft] = useState<SummaryDraft>();
  const ready = !!draft?.groups.length && !!draft.time;
  return <Sheet title="新建委托" eyebrow="模拟练习" kind="dialog" onClose={close}
    actions={<>
      <button type="button" className="lv-btn" onClick={close}>取消</button><span className="lv-grow" />
      <button type="submit" form={form} className="lv-btn is-primary" disabled={!ready}>模拟保存委托</button>
    </>}>
    <form id={form} className="lv-form" onSubmit={event => {
      event.preventDefault();
      if (ready) save(draft);
    }}>
      <DelegationKindPicker kinds={['feishu', 'summary']} selected={draft ? 'summary' : 'feishu'} summaryOnly
        choose={() => setDraft(current => current ?? { cadence: 'weekly', day: 5, time: '17:00', groups: [], enabled: true })} />
      {draft ? <SummaryFields draft={draft} change={setDraft} board={exampleBoard} error="" disabled={false} />
        : <p className="lv-fine">选择「群聊总结」安排定时日报或周报。</p>}
    </form>
  </Sheet>;
}

function useExampleHistory(): Request {
  const run = useRef<LoomGroupHistoryRun>();
  // Only these practice requests are handled here. No request is forwarded to the workbench server.
  return useCallback(async <T,>(path: string, method = 'GET', body?: unknown) => {
    if (path === '/group-history' && method === 'GET') return { before: exampleAt, run: run.current } as T;
    if (path === '/group-history' && method === 'POST') {
      const { start, end } = body as { start: string; end: string };
      const added = Number(start <= exampleHistory.at && exampleHistory.at < end);
      run.current = { id: 'guide-history-run', start, end, state: 'done', added, duplicate: 0 };
      return { before: exampleAt, run: run.current } as T;
    }
    if (path === '/group-history/messages' && method === 'GET') return { messages: run.current?.added ? [exampleHistory] : [] } as T;
    throw new Error('此操作没有模拟步骤。');
  }, []);
}

export function GuidePractice() {
  const practice = useContext(GuidePracticeContext)!;
  const { page } = practice;
  const [mode, setMode] = useState<'observe' | 'auto'>();
  const [frequency, setFrequency] = useState(defaultWorkFrequency);
  const [delegate, setDelegate] = useState<SummaryDraft>();
  const [dialog, setDialog] = useState<PracticeDialog>();
  const [view, setView] = useState<View>();
  const [ending, setEnding] = useState(false), [error, setError] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const request = useExampleHistory();
  const workspaceKey = mode ? exampleGroup.workspace : 'no-example-group';
  const step = practicePages.indexOf(page);
  const previous = practicePages[step - 1], next = practicePages[step + 1];
  const guide = copy.steps[page];
  useEffect(() => { heading.current?.focus({ preventScroll: true }); window.scrollTo(0, 0); }, [page, workspaceKey]);
  const close = () => setDialog(undefined);
  const finish = async () => {
    setEnding(true); setError('');
    try { await practice.finish(); }
    catch (cause) { setError(message(cause)); }
    finally { setEnding(false); }
  };
  function navigate(next: Page, options?: { view?: View }) {
    if (!isPracticePage(next) || ending) return;
    close(); setView(options?.view); practice.go(next);
  }
  const data = exampleSnapshot(mode ?? 'observe', frequency);
  const workspace: Workspace = {
    data, request, locked: false, go: navigate, refresh: refreshExample,
    run: async () => false, notify: () => {},
    openTask: id => setDialog({ kind: 'task', id }), openDoc: id => setDialog({ kind: 'doc', id }),
  };
  const list = { spaces: [{ key: exampleGroup.workspace, label: exampleGroup.name, workspace }], delegation: null, clearDelegation };
  const report = exampleReport(delegate?.cadence ?? 'weekly');
  const evidence = dialog?.kind === 'evidence' && report.projects.find(project => project.id === dialog.row.projectId);
  const task = dialog?.kind === 'task' && data.tasks.find(task => task.id === dialog.id);
  const doc = dialog?.kind === 'doc' && data.artifacts.find(artifact => artifact.subject === dialog.id);
  const description = page === 'workspaces' && mode ? copy.steps.workspaces.done
    : page === 'delegations' && delegate ? copy.steps.delegations.done : guide.detail;
  const primary = page === 'workspaces' && !mode ? { label: copy.steps.workspaces.action, act: () => setDialog({ kind: 'group' }) }
    : page === 'delegations' && !delegate ? { label: '练习新建委托', act: () => setDialog({ kind: 'delegation' }) }
    : next ? { label: copy.openPage[next], act: () => navigate(next) } : { label: copy.finish, act: () => void finish() };
  const pageTitle = page === 'workspaces' && mode ? exampleGroup.name : workbenchPages.find(item => item.id === page)?.title;

  return <WorkspaceContext.Provider value={workspace}>
    <WorkbenchShell key={workspaceKey} page={page} practice navigate={navigate} label={mode ? exampleGroup.name : undefined}
      attention={mode ? data.tasks.filter(needsYou).length + data.drafts.length : 0}
      picker={<section className="lv-group-spaces is-rail" aria-label="群工作空间">
        <div className="lv-workspace-context"><div className="lv-workspace-scope">
          <WorkspaceSwitcher groups={mode ? [{ spaceId: exampleGroup.workspace, name: exampleGroup.name }] : []}
            selected={mode ? exampleGroup.workspace : null} disabled={!mode} badge onSelect={() => navigate('workspaces')} />
        </div>
          <button type="button" className={'lv-icon-btn lv-rail-add' + (!mode && page === 'workspaces' ? ' is-guide-target' : '')}
            title="管理接入群" aria-label="管理接入群" aria-haspopup="dialog" onClick={() => setDialog({ kind: 'group' })}><Icon name="plus" size={16} /></button>
        </div>
      </section>}
      openHistory={mode || page !== 'workspaces' ? () => setDialog({ kind: 'history' }) : undefined}
      system={<span className="lv-sync"><i />练习工作台</span>}
      actions={<SearchButton open={dialog?.kind === 'search'} change={open => { if (open) setDialog({ kind: 'search' }); else close(); }} />}>
      <aside className="lv-guide-coach" aria-label="使用引导">
        <div className="lv-guide-copy">
          <div className="lv-guide-index"><span>模拟练习</span><span>{step + 1} / {practicePages.length}</span></div>
          <h2 ref={heading} tabIndex={-1}>{guide.title}</h2>
          <p>{description}</p>
          {error && <Alert tone="error">{error}</Alert>}
        </div>
        <div className="lv-guide-actions">
          <button type="button" className="lv-link" disabled={ending} onClick={() => void finish()}>{copy.skip}</button>
          {previous && <button type="button" className="lv-btn" disabled={ending} onClick={() => navigate(previous)}>{copy.previous}</button>}
          <button type="button" className="lv-btn is-primary" disabled={ending} onClick={primary.act}>{primary.label}</button>
        </div>
      </aside>
      <div className="lv-head"><h1>{pageTitle}</h1>
        {page === 'workspaces' && mode && <WorkerTeam />}
        {page === 'delegations' && <button type="button" className={'lv-btn is-primary' + (!delegate ? ' is-guide-target' : '')}
          onClick={() => setDialog({ kind: 'delegation' })}>＋ 新建委托</button>}
      </div>
      {page === 'workspaces' && (mode ? <>
        <div className="lv-guide-connection" role="status"><Pill tone="done">已接入</Pill> {modeName[mode]}</div>
        <Overview />
      </> : <Panel><Empty title="请选择一个工作群" /></Panel>)}
      {page === 'inbox' && <Inbox key={view} view={view === 'history' ? 'history' : undefined} />}
      {page === 'tasks' && <Tasks {...list} />}
      {page === 'library' && <Library key={view} {...list} workspaceKey={exampleGroup.workspace} view={view as LibraryView | undefined}
        renderMemoryExample={(scope, query) => <PracticeMemory key={scope} scope={scope} query={query} />} />}
      {page === 'delegations' && <Panel className="lv-delegation-panel" title="已发布的委托">
        {delegate ? <div className="lv-guide-saved" role="status"><strong>{report.label}</strong><Pill tone="done">模拟已保存</Pill>
          <span>{exampleGroup.name} · {delegate.cadence === 'weekly' ? '每周' + '一二三四五六日'[delegate.day - 1] : '每天'} {delegate.time}</span></div>
          : <p className="lv-fine">练习空间暂无定时委托。</p>}
      </Panel>}
      {page === 'board' && <div className="lv-board">
        <p className="lv-guide-report"><strong>{report.label}</strong><span>{report.start} 至 {report.end}</span></p>
        <ReportProjects report={report} readOnly show={detail => {
          if (detail.kind === 'evidence') setDialog({ kind: 'evidence', row: detail.row });
        }} />
      </div>}
      {page === 'settings' && <Panel title="自主处理" aside={<GroupModeHelp />} className="lv-guide-automation">
        <p className="lv-fine">实际工作频率按群保存，由工作空间管理员调整。</p>
        <WorkFrequencyField value={frequency} disabled={false} onChange={setFrequency} />
        <p className="lv-fine">可在「偏好设置 → 通用」重新查看使用指南。</p>
      </Panel>}
      {dialog?.kind === 'group' && <Sheet title="管理接入群" eyebrow="模拟练习" className="lv-group-manager-sheet" onClose={close}>
        <div className="lv-group-manager"><RegisterGroup example={exampleGroups} saved={value => {
          setMode(value); navigate('workspaces');
        }} /></div>
      </Sheet>}
      {dialog?.kind === 'history' && <GroupHistoryDialog centered onClose={close} />}
      {dialog?.kind === 'delegation' && <PracticeDelegation close={close} save={value => { setDelegate(value); close(); }} />}
      {dialog?.kind === 'search' && <WorkbenchSearch practice pages={practiceNavigation} listing listingFailed={false} catalog={null} current={data}
        multiple={false} includePersonal={false} runs={[]} close={close} go={navigate} openRun={workspace.openTask}
        openBoard={() => navigate('board')} automation={() => navigate('settings')}
        openRecord={({ kind, id, draft }) => { navigate(kind === 'task' ? 'tasks' : 'library', { view: draft ? 'drafts' : undefined }); setDialog({ kind, id }); }} />}
      {task && <Sheet title={task.title} eyebrow={exampleGroup.name} onClose={close}>
        <Pill tone={taskState(task, false).tone}>{taskState(task, false).label}</Pill><p>{task.summary}</p>
        {task.completed && <button type="button" className="lv-btn" onClick={() => { navigate('library'); workspace.openDoc(task.id); }}>查看交付物</button>}
      </Sheet>}
      {doc && <Sheet title={doc.filename ?? doc.title} eyebrow={exampleGroup.name} className="lv-library-sheet" onClose={close}>
        <Pill>v{doc.version}</Pill><p>{doc.body}</p>
      </Sheet>}
      {evidence && dialog.kind === 'evidence' && <SummarySources report={report} entry={evidence} subproject={dialog.row.subproject} close={close} />}
    </WorkbenchShell>
  </WorkspaceContext.Provider>;
}

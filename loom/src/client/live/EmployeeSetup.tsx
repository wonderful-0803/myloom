import { createContext, useEffect, useState, type ReactNode } from 'react';
import { api, message } from './api';
import { GroupSpaces } from './GroupSpaces';
import { OpenGuide, GuideLauncher, UsageGuide, GroupModeHelp, GuidePracticeContext, useGuideRound } from './UsageGuide';
import { ReleaseAnnouncement } from './Releases';
import type { PracticePage } from './usage-guide-copy';
import { Alert, Panel } from './ui';
import { memoryEnabled, PersonalMemoryPanel } from './Memory';
import { summaryEnabled } from './SummaryRuns';
import type { WorkbenchCapability } from './WorkbenchSetup';
const logo = new URL('./loom-mark.png', import.meta.url).href;
type Status = { admissionRole?: 'administrator' | 'member' | 'unavailable'; appId?: string; permissions?: { verifiedByList: boolean; requested: string[] }; phase: 'bot' | 'group' | 'workspace'; name?: string; spaceId?: string; sharedSpaceId?: string };
const base = '/workbench/personal/';
export const HasPersonalWorkspace = createContext(false);
export const employeeEnabled = () => !!document.querySelector('meta[name="loom-employee-setup"]');
function enter(spaceId: string, mine: boolean, page = 'workspaces') {
  const url = new URL('/orchestrator/loom/', location.origin);
  if (mine) url.searchParams.set('installation', 'mine');
  url.searchParams.set('workspace', spaceId); url.hash = page; location.replace(url.href);
}

export function EmployeeEntry({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>(), [error, setError] = useState(''), [retry, setRetry] = useState(0);
  const [pageHash, setPageHash] = useState(() => location.hash);
  const [guideOpen, setGuideOpen] = useState(() => location.hash === '#guide');
  const [practice,setPractice] = useState<{ guideKey: string; page: PracticePage; returnTo: string }>();
  const enabled = employeeEnabled();
  const round = useGuideRound(enabled);
  const query = new URLSearchParams(location.search);
  const personal = memoryEnabled() && query.get('personal') === '1';
  useEffect(() => {
    if (!enabled || personal) return;
    const abort = new AbortController();
    void api<Status>(base + 'status', 'GET', undefined, abort.signal).then(next => {
      if (!abort.signal.aborted) setStatus(next);
    }, cause => { if (!abort.signal.aborted) setError(message(cause)); });
    return () => abort.abort();
  }, [enabled, personal, retry]);
  useEffect(() => {
    const onHash = () => { setPageHash(location.hash); setGuideOpen(location.hash === '#guide'); };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  useEffect(() => {
    if (!practice || practice.guideKey === round.key) return;
    history.replaceState(null, '', practice.returnTo);
    setPractice(undefined);
    setGuideOpen(false);
  }, [practice, round.key]);
  const setup = query.has('setup'), mine = query.get('installation') === 'mine';
  const standalone = pageHash==='#about' || summaryEnabled() && pageHash==='#board';
  const redirect = !standalone && !personal && !setup && !mine && !query.has('workspace') ? status?.spaceId : undefined;
  useEffect(() => {
    if (practice) return;
    if (redirect) enter(redirect, true, location.hash.slice(1) || 'workspaces');
    else if (!standalone && mine && status?.admissionRole && status.phase !== 'workspace') location.replace('/orchestrator/loom/');
  }, [redirect, mine, status, practice, standalone]);
  const showGuide = !!round.key && !practice && !redirect && (guideOpen || !round.seen);
  const workspace = mine ? status?.spaceId : status?.sharedSpaceId;

  const closeGuide = async () => {
    if (!await round.dismiss()) throw new Error('暂时无法保存本轮引导状态，请联网后重试。');
    if (practice) history.replaceState(null,'',practice.returnTo);
    else if (location.hash === '#guide') history.replaceState(null,'','#workspaces');
    setPractice(undefined);
    setGuideOpen(false);
  };
  const startPractice = () => {
    if (!round.key) return;
    const returnTo = location.pathname + location.search + (location.hash==='#guide' ? '#workspaces' : location.hash);
    history.replaceState(null,'','#workspaces');
    setPractice({ guideKey:round.key,page:'workspaces',returnTo });
  };
  if (!enabled) return <>{children}</>;
  if (practice && practice.guideKey === round.key) return <GuidePracticeContext.Provider value={{ page:practice.page, finish:closeGuide, go: page => {
    history.replaceState(null,'','#'+page);
    setPractice({ ...practice,page });
  } }}>{children}</GuidePracticeContext.Provider>;
  return <OpenGuide.Provider value={round.key ? () => setGuideOpen(true) : undefined}>
    {personal ? <div className="lv-app"><header className="lv-top"><div className="lv-top-in">
      <a className="lv-brand" href={location.pathname}><img src={logo} width="30" height="30" alt="" />Loom<i>.</i></a>
    </div></header><main className="lv-main"><div className="lv-head"><h1>个人空间</h1><div className="lv-actions">
      <GuideLauncher />
    </div></div><PersonalMemoryPanel /></main></div>
    : status && !setup && !redirect && (workspace || standalone) ? <HasPersonalWorkspace.Provider value={status.phase === 'workspace'}>{children}</HasPersonalWorkspace.Provider> : <div className="lv-app"><header className="lv-top"><div className="lv-top-in"><strong className="lv-brand"><img src={logo} width="30" height="30" alt="" />Loom<i>.</i></strong></div></header>
    <main className="lv-main lv-setup"><div className="lv-head"><h1>连接你的工作空间</h1></div>
      {status?.admissionRole && !(setup && status.admissionRole === 'administrator') ? <>
        {status.admissionRole === 'administrator' ? (!showGuide && <GroupSpaces onboarding />) : <Panel title="使用公司机器人 Friday">
          <p>{status.admissionRole === 'unavailable' ? '暂时无法从飞书核验应用管理员。请联系 Friday 的所有者检查读取应用协作者的权限，稍后重新检查。' : '内测期间由 Friday 应用管理员接入工作群。要使用已有工作群，请联系该工作空间的管理者，将你加入任务授权成员名单。'}</p>
          <button className="lv-btn" onClick={() => location.reload()}>重新检查身份</button>
        </Panel>}
      </> : status ? <Wizard status={status} /> : error ? <Alert tone="error">{error} <button className="lv-link" onClick={() => { setError(''); setRetry(i => i+1); }}>重试</button></Alert> : <p role="status">正在确认飞书身份…</p>}
      {status?.sharedSpaceId && <button className="lv-link" onClick={() => enter(status.sharedSpaceId!, false)}>进入已加入的工作空间</button>}
      {status && summaryEnabled() && <a className="lv-btn" href="/orchestrator/loom/#board">打开个人看板</a>}
      {memoryEnabled() && <a className="lv-btn" href="?personal=1">打开个人空间</a>}
      {status && !setup && <a className="lv-btn" href="#about">版本信息</a>}
      {!showGuide && <GuideLauncher />}
    </main></div>}
    {showGuide && <UsageGuide key={round.key} onStart={startPractice} onClose={closeGuide} />}
    <ReleaseAnnouncement enabled={!!status && round.seen && !showGuide && !redirect && !setup && pageHash!=='#about'} />
  </OpenGuide.Provider>;
}

function Wizard({ status }: { status: Status }) {
  const [appId, setAppId] = useState(''), [secret, setSecret] = useState(''), [extra, setExtra] = useState('');
  const [capabilities, setCapabilities] = useState<WorkbenchCapability[]>([]), [scopeError, setScopeError] = useState(false);
  const [chat, setChat] = useState(''), [chats, setChats] = useState<{name: string; chatId: string}[]>();
  const [mode, setMode] = useState<'observe'|'auto'>('observe'), [busy, setBusy] = useState(false);
  const [error, setError] = useState(new URLSearchParams(location.search).get('notice') ?? ''), [copied, setCopied] = useState(false);
  const [space, setSpace] = useState(status.spaceId);
  const step = space ? 2 : status.phase === 'group' ? 1 : 0;
  const loadScopes = () => { setScopeError(false); void api<{ capabilities: WorkbenchCapability[] }>('/workbench/capabilities').then(v => setCapabilities(v.capabilities), () => setScopeError(true)); };
  useEffect(() => { if (status.phase === 'bot') loadScopes(); }, [status.phase]);
  const action = async (fn: () => Promise<void>) => { setBusy(true); setError(''); try { await fn(); } catch (cause) { setError(message(cause)); } finally { setBusy(false); } };
  const options = extra.trim().split(/[\s,，]+/).filter(Boolean);
  const scopes = [...new Set([...capabilities.filter(c => c.required).flatMap(c => c.scopes), ...options])];
  const manifest = JSON.stringify({ scopes: { tenant: scopes, user: [] } }, null, 2);
  return <><ol className="lv-steps">{['绑定机器人', '选择工作群', '首次体验'].map((name,i) => <li key={name} aria-current={step === i ? 'step' : undefined}><span>{i < step ? '✓' : i+1}</span>{name}</li>)}</ol>
    {step === 0 && <Panel title="绑定飞书应用机器人" note="准备好本企业自建机器人的 App ID 和 App Secret。下一步将由飞书确认这是你本人的账号。">
      <details className="lv-details"><summary>创建机器人或配置已有应用</summary>
        <ol><li><a href="https://open.feishu.cn/app" target="_blank" rel="noreferrer">打开飞书开放平台</a>，创建企业自建应用或选择已有应用，添加机器人能力。</li>
        <li>在权限管理中批量导入下方清单。在事件与回调中选用长连接。平台若要求先建立连接，可在下一步启用工作群后回到此处订阅 <code>im.message.receive_v1</code>。</li>
        <li>在安全设置中添加重定向 URL <code>{location.origin}/auth/callback</code>，发布版本并完成企业所需的审批。</li></ol>
        <label className="lv-field">额外申请的应用权限（选填）<input className="lv-input" value={extra} onChange={e => { setExtra(e.target.value); setCopied(false); }} placeholder="用空格分隔 scope" /></label>
        {capabilities.length > 0 && <><pre tabIndex={0}>{manifest}</pre><button className="lv-btn" onClick={() => void action(async () => { await navigator.clipboard.writeText(manifest); setCopied(true); })}>{copied ? '已复制权限清单' : '复制权限清单'}</button></>}
        {scopeError && <button className="lv-btn" onClick={loadScopes}>重新读取权限清单</button>}
      </details>
      <form className="lv-form" onSubmit={e => { e.preventDefault(); void action(async () => {
        const result = await api<{location: string}>(base + 'bind','POST',{ appId: appId.trim(), appSecret: secret, optionalScopes: options });
        setSecret(''); location.assign(result.location);
      }); }}>
        <label className="lv-field">App ID<input className="lv-input" required value={appId} autoComplete="off" placeholder="cli_…" onChange={e => setAppId(e.target.value)} /></label>
        <label className="lv-field">App Secret<input className="lv-input" required type="password" autoComplete="new-password" value={secret} onChange={e => setSecret(e.target.value)} /></label>
        <button className="lv-btn is-primary" disabled={busy || !secret || !appId}>{busy ? '正在校验…' : '验证并前往飞书授权'}</button>
      </form></Panel>}
    {step === 1 && <Panel title="选择第一个工作群" note={`将「${status.name}」加入你所在的群，再读取群列表。首次接入由你管理这个群。`}>
      <button className="lv-btn" disabled={busy} onClick={() => void action(async () => { const value = await api<{chats: NonNullable<typeof chats>}>(base + 'chats'); setChats(value.chats); })}>{busy ? '处理中…' : '读取机器人已加入的群'}</button>
      {chats?.length === 0 && <Alert>机器人还没有可见的群。加入目标群后可再次读取。</Alert>}
      {!!chats?.length && <label className="lv-field">工作群<select className="lv-input" value={chat} onChange={e => setChat(e.target.value)}><option value="">请选择群</option>{chats.map(c => <option key={c.chatId} value={c.chatId}>{c.name}</option>)}</select></label>}
      <div className="lv-mode-label"><strong>处理方式</strong><GroupModeHelp /></div>
      <label className="lv-field"><span className="lv-sr">处理方式</span><select className="lv-input" value={mode} onChange={e => setMode(e.target.value as typeof mode)}><option value="observe">仅观察，先看识别结果</option><option value="auto">自动执行并交付</option></select></label>
      <button className="lv-btn is-primary" disabled={busy || !chat} onClick={() => void action(async () => { const value = await api<{spaceId:string}>(base + 'activate','POST',{chatId:chat, mode}); setSpace(value.spaceId); })}>核验成员并启用此群</button></Panel>}
    {step === 2 && <Panel title="在群里试一次" note="请确认应用已发布、长连接已订阅 im.message.receive_v1。进入工作台后可查看监听状态。">
      <p>在刚接入的群里发一句「需要整理今天的工作小结，R1 已完成资料核对，R2 明天复核」。打开「消息」查看识别结果。启用自动执行后，可在「任务」查看进度，在「资料库」查看交付物。</p>
      <button className="lv-btn is-primary" onClick={() => enter(space!, true)}>进入我的工作空间</button></Panel>}
    {status.appId && status.permissions && <details className="lv-details"><summary>机器人权限与发布状态</summary>
      <p>{status.permissions.verifiedByList ? '飞书返回的授权清单已覆盖所申请的权限。' : '飞书未返回完整授权清单。Loom 在接入时实测群、成员与消息读取，原线程回复及附件发送需用首条测试任务核对。'}</p>
      <p className="lv-fine">{status.permissions.requested.join(' · ')}</p>
      <a href={`https://open.feishu.cn/app/${encodeURIComponent(status.appId)}/auth`} target="_blank" rel="noreferrer">打开此应用的权限管理</a></details>}
    {error && <Alert tone="error">{error}{error.includes('重新从飞书') && <a href="/auth/login"> 重新授权</a>}</Alert>}
  </>;
}

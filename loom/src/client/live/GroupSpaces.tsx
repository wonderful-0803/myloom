import { requestId as newRequestId } from './request-id';
import { useEffect, useId, useState } from 'react';
import { api, enc, message, modeName } from './api';
import { GroupPicker } from './GroupPicker';
import { GroupModeHelp } from './UsageGuide';
import { Pill, Sheet } from './ui';

type Group = { spaceId: string; chatId: string; name: string; enabled: boolean; mode: 'observe' | 'auto' | 'off'; revision: number; state: string; canManage: boolean };
type Directory = { groups: Group[]; canManage: boolean; maxGroups: number; operator: string };
type Member = { id: string; name?: string };
export const groupSpacesEnabled = () => document.querySelector('meta[name="loom-multiple-groups"]') !== null;
const stateNames: Record<string, string> = { ready: '监听就绪', starting: '正在连接', paused: '已停用', error: '需要检查' };

export function WorkspaceGlyph() {
  return <span className="lv-workspace-glyph" aria-hidden="true">
    <svg width="20" height="20" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3" /><path d="M9 4v16m3-11h5m-5 4h5" /></svg>
  </span>;
}

type RegisterProps = { directory: Directory; enter: (id: string) => void; onboarding: boolean } |
  { example: {chats:{chatId:string;name:string}[]}; saved(mode: 'observe' | 'auto'): void };
export function RegisterGroup(props: RegisterProps) {
  const practice = 'example' in props ? props : undefined;
  const directory = 'directory' in props ? props.directory : undefined;
  const operator = directory?.operator ?? '';
  const [chat, setChat] = useState('');
  const [verified, setVerified] = useState<{ chatId: string; members: Member[] }>();
  const [members, setMembers] = useState<string[]>([operator]);
  const [mode, setMode] = useState<'observe' | 'auto'>('observe');
  const [busy, setBusy] = useState<'members' | 'create' | null>(null), [error, setError] = useState('');
  const [requestId, setRequestId] = useState(newRequestId);
  const modeId = useId();
  function changeChat(value: string) {
    setChat(value); setMembers([operator]); setVerified(undefined); setError(''); setRequestId(newRequestId());
  }
  const reference = chat.trim();
  async function loadMembers() {
    setBusy('members'); setError('');
    try {
      const result = await api<{chatId: string; members: Member[]}>(`/workspaces/members?chatId=${enc(reference)}`);
      setVerified(result);
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(null); }
  }
  async function register() {
    if (busy || !reference) return;
    if ('example' in props) { props.saved(mode); return; }
    setBusy('create'); setError('');
    const payload = verified ? { chatId: verified.chatId, masters: members } : { reference };
    try {
      const result = await api<{spaceId: string}>('/workspaces', 'POST', { ...payload, mode, requestId });
      props.enter(result.spaceId);
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(null); }
  }
  return <form className="lv-register" onSubmit={e => { e.preventDefault(); void register(); }}>
    <h2>{'onboarding' in props && props.onboarding ? '接入第一个工作群' : '接入工作群'}</h2>
    <GroupPicker value={chat} onChange={changeChat} disabled={!!busy} candidates={practice?.example} />
    <div className="lv-mode-field"><div className="lv-mode-label"><strong id={modeId}>处理方式</strong><GroupModeHelp /></div>
      <div className="lv-mode-options" role="group" aria-labelledby={modeId}>
        {(['observe','auto'] as const).map(option => <label key={option} title={option === 'observe' ? '在消息中记录匹配的需求' : '按启用的群规则创建任务并交付结果'}><input type="radio" name={modeId} value={option}
          disabled={!!busy} checked={option === mode} onChange={() => { setMode(option); setRequestId(newRequestId()); }} />{modeName[option]}</label>)}
      </div>
    </div>
    {!practice && <p className="lv-fine">接入后可在新工作空间的「最近消息」里按时间段补读群历史。</p>}
    {!practice && <details className="lv-access-options"><summary>任务授权成员 <span>{members.length === 1 ? '仅自己' : members.length + ' 人'}</span></summary>
      <p>这些成员可以 @ Friday 直接派工，也可查看、暂停和接管本群任务。任何群成员的工作信号都可按本群自主处理规则识别。工作空间管理员可以调整名单。</p>
      {verified ? <fieldset className="lv-checks"><legend className="lv-sr">选择任务授权成员</legend>{verified.members.map(person =>
        <label className="lv-check" key={person.id}><input type="checkbox" checked={members.includes(person.id)} disabled={!!busy || person.id === operator}
          onChange={e => { setMembers(e.target.checked ? [...members, person.id] : members.filter(id => id !== person.id)); setRequestId(newRequestId()); }} />
          <span>{person.name || person.id}{person.id === operator ? '（自己）' : ''}</span></label>)}</fieldset>
        : <button type="button" className="lv-btn" disabled={!!busy || !reference} onClick={() => void loadMembers()}>{busy === 'members' ? '正在读取群成员…' : '选择其他成员'}</button>}
    </details>}
    {error && <div role="alert" className="lv-error"><p>{error}</p><details><summary>检查接入条件</summary><p>先确认已连接公司网络。打开目标飞书群，在群机器人列表中添加当前机器人，然后刷新工作群列表。也可以手动填写群 ID。</p></details></div>}
    <button type="submit" className="lv-btn is-primary" disabled={!reference || !!busy || !!directory && directory.groups.length >= directory.maxGroups}>
      {practice ? '模拟接入工作群' : busy === 'create' ? '正在核验并接入…' : '一键接入工作群'}
    </button>
    {directory && directory.groups.length >= directory.maxGroups && <p role="status">已达到可接入群数上限。</p>}
  </form>;
}

export function GroupSpaces({ onboarding = false, visible = true }: { onboarding?: boolean; visible?: boolean } = {}) {
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [readError, setReadError] = useState(''), [actionError, setActionError] = useState('');
  const [manage, setManage] = useState(onboarding), [busy, setBusy] = useState(false);
  const selected = new URLSearchParams(location.search).get('workspace');
  function switchTo(spaceId: string) {
    const url = new URL(location.href);
    if (onboarding) { url.searchParams.delete('installation'); url.searchParams.delete('setup'); }
    url.searchParams.set('workspace', spaceId); url.hash = 'workspaces';
    if (onboarding) { location.assign(url.href); return; }
    history.pushState(null, '', url);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }
  useEffect(() => {
    // Unscoped bookmarks still need the default authorized workspace, even on another page.
    if (!groupSpacesEnabled() || (!visible && selected)) return;
    const controller = new AbortController();
    let polling = false;
    async function refresh() {
      if (polling) return;
      polling = true;
      try {
        const next = await api<Directory>('/workspaces','GET',undefined,controller.signal);
        if (controller.signal.aborted) return;
        setDirectory(next); setReadError('');
        if (!onboarding && !selected && next.groups[0]) {
          const url = new URL(location.href); url.searchParams.set('workspace', next.groups[0].spaceId);
          history.replaceState(null, '', url);
          window.dispatchEvent(new PopStateEvent('popstate'));
        }
      } catch (cause) { if (!controller.signal.aborted) setReadError(message(cause)); }
      finally { polling = false; }
    }
    void refresh();
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [onboarding, selected, visible]);
  if (!groupSpacesEnabled() || !visible) return null;
  async function update(group: Group, retry: boolean) {
    setBusy(true); setActionError('');
    try {
      if (retry) await api(`/workspaces/${enc(group.spaceId)}/retry`, 'POST', {});
      else await api(`/workspace/source?workspace=${enc(group.spaceId)}`, 'PUT', { enabled: !group.enabled, revision: group.revision });
      setDirectory(await api<Directory>('/workspaces'));
    } catch (cause) { setActionError(message(cause)); }
    finally { setBusy(false); }
  }
  const current = directory?.groups.find(group => group.spaceId === selected);
  const management = manage && directory?.canManage && <div className={onboarding ? 'lv-panel lv-group-panel' : 'lv-group-manager'}>
      <RegisterGroup directory={directory} enter={switchTo} onboarding={onboarding} />
      {directory.groups.length > 0 && <details className="lv-registered"><summary>已接入的群 <span>{directory.groups.length}</span></summary>
        {directory.groups.map(g => <div className="lv-actions" key={g.spaceId}><strong>{g.name}</strong><span>{stateNames[g.state] ?? g.state}</span>
          {g.canManage && g.state === 'error' && <button className="lv-btn" disabled={busy} onClick={() => void update(g, true)}>重试接入</button>}
          {g.canManage && <button className="lv-btn" disabled={busy || g.revision === 0} onClick={() => void update(g, false)}>{g.enabled ? '停用本群监听' : '恢复本群监听'}</button>}
        </div>)}
        {actionError && <p role="alert" className="lv-error">{actionError}</p>}
      </details>}
    </div>;
  return <section className="lv-group-spaces" aria-label="群工作空间">
    {!onboarding && <div className="lv-workspace-context">
      <WorkspaceGlyph />
      <label className="lv-workspace-scope"><span>当前工作空间</span>
        <select className="lv-input" aria-label="切换群工作空间" value={selected ?? ''} disabled={busy || !directory?.groups.length} onChange={e => { if (e.target.value) switchTo(e.target.value); }}>
          {!current && <option value="" disabled>选择工作群</option>}
          {directory?.groups.map(g => <option key={g.spaceId} value={g.spaceId}>{g.name}</option>)}
        </select>
      </label>
      {current && <div className="lv-workspace-listener"><Pill tone={current.state === 'ready' ? 'done' : current.state === 'error' ? 'attn' : 'off'}>{stateNames[current.state] ?? current.state}</Pill></div>}
      {directory?.canManage && <button className="lv-btn lv-workspace-manage" type="button" aria-haspopup="dialog" onClick={() => setManage(true)}>管理接入群</button>}
    </div>}
    {onboarding ? management : management && <Sheet title="管理接入群" className="lv-group-manager-sheet" onClose={() => setManage(false)}>{management}</Sheet>}
    {!directory && !readError && <p role="status">正在读取工作空间…</p>}
    {onboarding && directory && !directory.canManage && <p role="status">请联系应用管理员接入工作群。</p>}
    {readError && <p className="lv-error" role="status">{readError}</p>}
  </section>;
}

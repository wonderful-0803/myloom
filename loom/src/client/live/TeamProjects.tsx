import React, { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  teamProjectKinds, teamProjectLocalSetupUrl, teamProjectsLanding, teamProjectsPath,
  type TeamProject, type TeamProjectCatalog, type TeamProjectDetail, type TeamProjectDraft,
  type TeamProjectDeliveryStatus, type TeamProjectGroupDelivery, type TeamProjectKind, type TeamProjectPublished, type TeamProjectUpdate,
} from '../../../../src/app/team-project-types';
import { Icon } from '../components/Icon';
import { enc, when } from './api';
import { projectRequest, useProjectRead, useProjectWrite } from './team-project-requests';
import { Alert, Empty, Panel, Pill, Sheet } from './ui';
import './team-projects.css';

const kindLabel: Record<TeamProjectKind, string> = {
  progress: '进展', blocker: '阻塞', decision: '决定', proposal: '提议', next: '下一步',
};
const originLabel = { feishu: '飞书', workbench: '工作台', agent: '个人 Agent' };
const deliveryLabel: Record<TeamProjectDeliveryStatus, string> = {
  queued: '待发送', sending: '正在发送', sent: '已发送', unknown: '送达未确认', cancelled: '已取消',
};
const hasPendingDelivery = (detail: TeamProjectDetail) =>
  detail.groupDeliveries?.some(({ status }) => status === 'queued' || status === 'sending') ?? false;

function readProjectHash() {
  const hash = location.hash.slice(1);
  try { return decodeURIComponent(hash); } catch { return hash; }
}

function ReadError({ error, retry }: { error: string; retry(): void }) {
  return <Alert tone="error">{error} <button type="button" className="lv-link" onClick={retry}>重试</button></Alert>;
}

export function TeamProjects() {
  const [hash, setHash] = useState(readProjectHash);
  const catalog = useProjectRead<TeamProjectCatalog>(teamProjectsPath);
  const [create, setCreate] = useState(false);
  const projectId = hash || catalog.value?.projects[0]?.id;
  useEffect(() => {
    const onHashChange = () => setHash(readProjectHash());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);
  useEffect(() => {
    if (hash || !projectId) return;
    history.replaceState(history.state, '', '#' + enc(projectId));
    setHash(projectId);
  }, [hash, projectId]);

  return <section aria-label="共享项目">
    <div className="lv-head lv-tp-page-head">
      <div><h1>共享项目</h1>{catalog.value && <p>{catalog.value.group}</p>}</div>
      {catalog.value?.canCreate && <div className="lv-actions lv-tp-actions">
        <button type="button" className="lv-btn lv-tp-button" onClick={() => setCreate(true)}>
          <Icon name="plus" size={16} />新建项目
        </button>
      </div>}
    </div>
    {catalog.error ? <ReadError error={catalog.error} retry={catalog.refresh} /> : catalog.value ?
      <div className="lv-tp-layout">
        <Panel title="项目列表" className="lv-tp-list">
          {catalog.value.projects.length ? <nav aria-label="项目列表">{catalog.value.projects.map(project =>
            <a key={project.id} href={teamProjectsLanding + '#' + enc(project.id)}
              aria-current={project.id === projectId ? 'page' : undefined}>
              <Icon name="overview" size={16} /><span>{project.name}</span><Icon name="chevron" size={14} />
            </a>)}</nav> : <p className="lv-fine">暂无项目</p>}
        </Panel>
        {projectId ? <ProjectPage key={projectId} path={teamProjectsPath + '/' + enc(projectId)} refreshCatalog={catalog.refresh} />
          : <Panel><Empty title="还没有共享项目">{catalog.value.canCreate ? '创建项目后，群成员就可以发布进展。' : '群工作空间管理员创建项目后，你可以在这里查看进展。'}</Empty></Panel>}
      </div> : <p className="lv-loading" role="status">正在读取共享项目…</p>}
    {create && <CreateProject onClose={() => setCreate(false)} onCreated={project => {
      setCreate(false);
      location.hash = enc(project.id);
      setHash(project.id);
      catalog.refresh();
    }} />}
  </section>;
}

function CreateProject({ onClose, onCreated }: { onClose(): void; onCreated(project: TeamProject): void }) {
  const [name, setName] = useState('');
  const action = useProjectWrite();
  const initialFocus = useRef<HTMLInputElement>(null);
  return <Sheet title="新建项目" kind="dialog" initialFocus={initialFocus} onClose={() => { if (!action.busy) onClose(); }}>
    <form className="lv-form" onSubmit={event => {
      event.preventDefault();
      if (name.trim()) void action.run(async () => onCreated(await action.post<TeamProject>(teamProjectsPath, { name: name.trim() })));
    }}>
      <label className="lv-field">项目名称<input className="lv-input" ref={initialFocus} value={name} maxLength={60} required
        onChange={event => setName(event.target.value)} /></label>
      {action.error && <Alert tone="error">{action.error}</Alert>}
      <div className="lv-actions lv-tp-sheet-actions">
        <button type="submit" className="lv-btn is-primary" disabled={action.busy || !name.trim()}>{action.busy ? '正在创建…' : '创建项目'}</button>
      </div>
    </form>
  </Sheet>;
}

type UpdateAction =
  | { kind: 'publish' }
  | { kind: 'correct' | 'withdraw'; update: TeamProjectUpdate; expectedVersion: number }
  | { kind: 'draft'; draft: TeamProjectDraft };

function ProjectPage({ path, refreshCatalog }: { path: string; refreshCatalog(): void }) {
  const detail = useProjectRead<TeamProjectDetail>(path, hasPendingDelivery);
  const [editing, setEditing] = useState<UpdateAction>();
  const [connection, setConnection] = useState(false);
  const [notice, setNotice] = useState('');

  if (detail.error) return <ReadError error={detail.error} retry={detail.refresh} />;
  if (!detail.value) return <p className="lv-loading" role="status">正在读取项目…</p>;
  const { project, updates, drafts, editable, groupDeliveries } = detail.value;

  return <div className="lv-tp-detail">
    <Panel className="lv-tp-summary" title={project.name}
      note={<><span>版本 {project.version}</span><span>更新于 <time dateTime={project.updatedAt}>{when(project.updatedAt)}</time></span></>}>
      <div className="lv-actions lv-tp-actions">
        <button type="button" className="lv-btn is-primary lv-tp-button" onClick={() => setEditing({ kind: 'publish' })}>
          <Icon name="plus" size={16} />发布更新
        </button>
        <button type="button" className="lv-btn lv-tp-button" onClick={() => setConnection(true)}>
          <Icon name="link" size={16} />Agent 连接
        </button>
        <button type="button" className="lv-btn lv-tp-button" disabled={detail.loading} onClick={() => { refreshCatalog(); detail.refresh(); }}>
          <Icon name="reset" size={16} />{detail.loading ? '刷新中…' : '刷新'}
        </button>
      </div>
    </Panel>
    {notice && <Alert onClose={() => setNotice('')}>{notice}</Alert>}
    {drafts.length > 0 && <Panel title="我的 Agent 草稿" note="仅你可见。发布后，群成员可在项目中查看。" className="lv-tp-drafts">
      <ul>{drafts.map(draft => <li key={draft.id}>
        <div><strong>{kindLabel[draft.kind]}</strong><time className="lv-fine" dateTime={draft.createdAt}>{when(draft.createdAt)}</time>
          <p className="lv-tp-draft-excerpt">{draft.text}</p>
        </div>
        <button className="lv-btn" type="button" onClick={() => setEditing({ kind: 'draft', draft })}>
          {draft.groupDestination ? '审核群分享' : '预览草稿'}
        </button>
      </li>)}</ul>
    </Panel>}
    {!!groupDeliveries?.length && <Panel title="我的飞书群投递" className="lv-tp-drafts">
      <ul aria-live="polite">{groupDeliveries.map(delivery => <li key={delivery.draftId}>
        <div><strong>{delivery.destination.group}</strong><p className="lv-fine">项目版本 {delivery.version}</p></div>
        <Pill tone={delivery.status === 'unknown' ? 'attn' : 'off'}>{deliveryLabel[delivery.status]}</Pill>
      </li>)}</ul>
    </Panel>}
    <Panel title="已发布更新">
      {!updates.length ? <Empty title="暂无更新">发布第一条进展、决定或下一步。</Empty> :
        <ol className="lv-tp-feed">{[...updates].sort((left, right) => right.version - left.version).map(update =>
          <li key={update.id}>
            <div className="lv-tp-feed-head">
              <div className="lv-tp-meta">
                <Pill tone={update.kind === 'blocker' ? 'attn' : 'off'}>{kindLabel[update.kind]}</Pill>
                <span>版本 {update.version}</span>
                {update.supersedes && <span>已纠正</span>}
              </div>
              {editable.includes(update.id) && <div className="lv-actions lv-tp-actions">
                <button type="button" className="lv-link" onClick={() => setEditing({ kind: 'correct', update, expectedVersion: project.version })}>纠正</button>
                <button type="button" className="lv-link" onClick={() => setEditing({ kind: 'withdraw', update, expectedVersion: project.version })}>撤回</button>
              </div>}
            </div>
            <p className="lv-tp-text">{update.text}</p>
            <div className="lv-tp-meta lv-fine">
              <span>{update.author}</span><time dateTime={update.at}>{when(update.at)}</time><UpdateSource update={update} />
            </div>
          </li>)}</ol>}
    </Panel>
    {editing && <UpdateSheet path={path} edit={editing} onClose={() => setEditing(undefined)}
      onPublished={(receipt, verb) => {
        setEditing(undefined);
        setNotice(`已${verb}，项目更新至版本 ${receipt.version}。`);
        detail.refresh();
      }} />}
    {connection && <ConnectionSheet path={path} project={project.name} onClose={() => setConnection(false)} />}
  </div>;
}

function UpdateSource({ update }: { update: TeamProjectUpdate }) {
  const { origin } = update;
  if (origin.kind === 'feishu' && origin.url) {
    const url = URL.canParse(origin.url) ? new URL(origin.url) : undefined;
    if (url?.protocol === 'https:' && !url.username && !url.password &&
      (url.hostname === 'feishu.cn' || url.hostname.endsWith('.feishu.cn'))) {
      return <a href={url.href} target="_blank" rel="noreferrer">飞书原消息</a>;
    }
  }
  return <span>{originLabel[origin.kind]}</span>;
}

function UpdateSheet({ path, edit, onClose, onPublished }: {
  path: string; edit: UpdateAction; onClose(): void; onPublished(receipt: TeamProjectPublished, verb: string): void;
}) {
  const update = 'update' in edit ? edit.update : undefined;
  const [kind, setKind] = useState<TeamProjectKind>(update?.kind ?? 'progress');
  const [text, setText] = useState(update?.text ?? '');
  const action = useProjectWrite();
  const destination = edit.kind === 'draft' ? edit.draft.groupDestination : undefined;
  const title = destination ? '审核飞书群分享' : { publish: '发布项目更新', correct: '纠正已发布更新', withdraw: '撤回已发布更新', draft: '预览 Agent 草稿' }[edit.kind];
  const verb = { publish: '发布', correct: '纠正', withdraw: '撤回', draft: '发布' }[edit.kind];
  const composing = edit.kind === 'publish' || edit.kind === 'correct';
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (composing && !text.trim()) return;
    void action.run(async () => {
      let receipt: TeamProjectPublished;
      switch (edit.kind) {
        case 'publish':
          receipt = await action.post(path + '/updates', { kind, text: text.trim() });
          break;
        case 'correct':
          receipt = await action.post(path + '/updates/' + enc(edit.update.id) + '/correct', { kind, text: text.trim(), expectedVersion: edit.expectedVersion });
          break;
        case 'withdraw':
          receipt = await action.post(path + '/updates/' + enc(edit.update.id) + '/withdraw', { expectedVersion: edit.expectedVersion });
          break;
        case 'draft': {
          const draftPath = path + '/drafts/' + enc(edit.draft.id);
          const input = { digest: edit.draft.digest };
          if (destination) {
            const delivery = await action.post<TeamProjectGroupDelivery>(draftPath + '/approve-group', input);
            onPublished(delivery, '批准群投递');
            return;
          }
          receipt = await action.post(draftPath + '/publish', input);
          break;
        }
      }
      onPublished(receipt, verb);
    });
  };

  const preview = edit.kind === 'draft' ? edit.draft : edit.kind === 'withdraw' ? edit.update : undefined;
  return <Sheet title={title} kind="dialog" onClose={() => { if (!action.busy) onClose(); }}>
    <form className="lv-form" onSubmit={submit}>
      {composing && <>
        <label className="lv-field">更新类型<select className="lv-input" value={kind} onChange={event => setKind(event.target.value as TeamProjectKind)}>
          {teamProjectKinds.map(value => <option key={value} value={value}>{kindLabel[value]}</option>)}
        </select></label>
        <label className="lv-field">更新内容<textarea className="lv-input" value={text} rows={5} maxLength={2000} required
          onChange={event => setText(event.target.value)} /></label>
      </>}
      {destination && <div className="lv-tp-text">
        <p>飞书群 <strong>{destination.group}</strong></p>
        <p>发送机器人 <strong>{destination.bot}</strong></p>
        <p>审核账号 <strong>{destination.reviewer}</strong></p>
      </div>}
      {preview && <div className="lv-tp-preview"><Pill>{kindLabel[preview.kind]}</Pill><p className="lv-tp-text">{preview.text}</p></div>}
      <p className="lv-fine">{destination ? '确认后，Loom 将发布这条项目更新，并将上面的正文作为纯文本发送到该群。'
        : edit.kind === 'withdraw' ? '撤回后，这条更新将从项目当前版本中移除。' : '确认后，这条更新将对项目所在群的成员可见。'}</p>
      {action.error && <Alert tone="error">{action.error}</Alert>}
      <div className="lv-actions lv-tp-sheet-actions">
        <button type="button" className="lv-btn" disabled={action.busy} onClick={onClose}>取消</button>
        <button type="submit" className="lv-btn is-primary" disabled={action.busy || composing && !text.trim()}>
          {action.busy ? '正在提交…' : destination ? '确认发布并发送到群' : '确认' + verb}
        </button>
      </div>
    </form>
  </Sheet>;
}

function ConnectionSheet({ path, project, onClose }: { path: string; project: string; onClose(): void }) {
  const action = useProjectWrite();
  const setup = useRef<string>();
  const [credential, setCredential] = useState<{ token: string; expiresAt: string }>();
  const [status, setStatus] = useState('');
  const script = '/path/to/team-project-mcp.mjs';
  const codex = `[mcp_servers.loom_team_project]
command = "node"
args = [${JSON.stringify(script)}]

[mcp_servers.loom_team_project.env]
LOOM_TEAM_PROJECT_ORIGIN = ${JSON.stringify(location.origin)}
LOOM_TEAM_PROJECT_TOKEN = "填入刚生成的连接码"`;
  const config = JSON.stringify({ mcpServers: {
    'loom-team-project': {
      command: 'node', args: [script],
      env: { LOOM_TEAM_PROJECT_ORIGIN: location.origin, LOOM_TEAM_PROJECT_TOKEN: '填入刚生成的连接码' },
    },
  } }, null, 2);

  const newSecret = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), value => value.toString(16).padStart(2, '0')).join('');

  return <Sheet title="管理 Agent 连接" kind="dialog" onClose={() => { if (!action.busy) onClose(); }}>
    <div className="lv-form">
      <p>连接仅限「{project}」。你的 Agent 可以读取项目、提交待你确认的草稿。</p>
      <p className="lv-fine">已安装 Loom 本机连接器的 Linux 电脑，可以确认后自动配置 Codex。</p>
      <div className="lv-actions lv-tp-actions">
        <button type="button" className="lv-btn is-primary" disabled={action.busy} onClick={() => void action.run(async () => {
          setStatus('');
          const code = setup.current ??= newSecret();
          await action.post(path + '/access/setup', { code });
          setup.current = undefined;
          location.assign(teamProjectLocalSetupUrl + '#' + code);
        })}>连接本机 Codex</button>
        <button type="button" className="lv-btn" disabled={action.busy} onClick={() => void action.run(async () => {
          setStatus('');
          await projectRequest(path + '/access', 'DELETE');
          setup.current = undefined;
          setCredential(undefined);
          setStatus('已撤销连接。');
        })}>撤销连接</button>
      </div>
      {action.busy && <p className="lv-fine" role="status">正在更新连接…</p>}
      {action.error && <Alert tone="error">{action.error}</Alert>}
      {status && <p role="status">{status}</p>}
      <details className="lv-details" open={credential ? true : undefined}>
        <summary>手动配置 Agent</summary>
        <p className="lv-fine">生成连接码会替换你在此项目中的旧连接。</p>
        <button type="button" className="lv-btn" disabled={action.busy} onClick={() => void action.run(async () => {
          setStatus('');
          setCredential(undefined);
          const token = newSecret();
          const access = await projectRequest<{ expiresAt: string }>(path + '/access', 'POST', { token });
          setup.current = undefined;
          setCredential({ token, expiresAt: access.expiresAt });
        })}>生成连接码</button>
        {credential && <div className="lv-tp-preview">
          <p className="lv-fine" role="status">连接码已生成，有效至 <time dateTime={credential.expiresAt}>{new Date(credential.expiresAt).toLocaleString('zh-CN')}</time></p>
          <code className="lv-tp-token">{credential.token}</code>
          <button className="lv-btn" type="button" disabled={action.busy} onClick={() => void action.run(async () => {
            await navigator.clipboard.writeText(credential.token);
            setStatus('已复制连接码。');
          })}>复制连接码</button>
        </div>}
        <p>将示例中的脚本路径替换为本机团队项目 MCP 文件的路径，再填入连接码。</p>
        <p className="lv-fine">工作台使用自签证书时，在 MCP 环境变量中用 <code>NODE_EXTRA_CA_CERTS</code> 指定受信任的证书文件。</p>
        <p className="lv-fine">Codex 的 config.toml</p>
        <pre className="lv-tp-config" tabIndex={0}>{codex}</pre>
        <p className="lv-fine">Claude Code 或 Gemini CLI 的 JSON 配置</p>
        <pre className="lv-tp-config" tabIndex={0}>{config}</pre>
      </details>
    </div>
  </Sheet>;
}

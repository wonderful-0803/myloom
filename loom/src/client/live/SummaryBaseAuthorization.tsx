import React from 'react';
import type { LoomSummaryBaseIssue, LoomSummaryBoard } from '../../../../src/app/loom-types';

export type SummaryBaseSettings = NonNullable<LoomSummaryBoard['baseSync']>;
export type SummaryBaseAction = 'export' | 'sync';
type AuthorizationFailure = { issue?: LoomSummaryBaseIssue; error: string; scopes: string[]; action?: SummaryBaseAction };

const issueText: Record<LoomSummaryBaseIssue, string> = {
  scope: '飞书未授予本次操作所需的多维表格权限。',
  cancelled: '本次飞书授权已取消。重新发起后，请在飞书确认授权。',
  expired: '本次飞书授权已过期或失效，请重新发起。',
  account: '请用当前登录 Loom 的同一个公司飞书账号授权。',
  'app-access': '当前账号无法使用该飞书应用。请联系应用管理员检查应用的发布状态和可用范围。',
  'table-access': '当前飞书账号无权操作这张表。请在飞书表格的「分享」中申请可编辑权限。',
  unavailable: '飞书暂时未能完成授权，请重试。',
};

export function readBaseAuthorization(query: URLSearchParams): AuthorizationFailure | undefined {
  const issue = query.get('baseIssue') ?? '', error = query.get('baseError') ?? '';
  if (!Object.hasOwn(issueText, issue) && !error) return;
  const action = query.get('baseAction');
  const scopes = [...new Set((query.get('baseScopes') ?? '').split(' ').filter(scope => /^(?:base:[a-z_:]+|offline_access)$/.test(scope)))];
  return { issue: Object.hasOwn(issueText, issue) ? issue as LoomSummaryBaseIssue : undefined, error, scopes,
    action: action === 'export' || action === 'sync' ? action : undefined };
}

export function SummaryBasePermissionGuide({ settings, action, scopes }: {
  settings?: SummaryBaseSettings; action?: SummaryBaseAction; scopes?: readonly string[];
}) {
  const required = scopes?.length ? scopes : action === 'sync' ? settings?.syncScopes : settings?.exportScopes;
  return <details className="lv-base-permission-guide">
    <summary>权限开通指引</summary>
    <p>如果飞书授权页没有所需权限，请将清单交给 Friday 的应用管理员。管理员在「开发配置 → 权限管理 → 用户身份权限」开通，若显示待发布，提交飞书应用版本审核。生效后返回 Loom 重新授权。</p>
    {!!required?.length && <ul aria-label="需核对的飞书权限">{required.map(scope => <li key={scope}><code>{scope}</code></li>)}</ul>}
    <a className="lv-link" href={settings?.permissionsUrl ?? 'https://open.feishu.cn/app'} target="_blank" rel="noopener noreferrer">打开飞书应用权限管理</a>
  </details>;
}

export function SummaryBaseAuthorizationNotice({ failure, settings, close }: {
  failure: AuthorizationFailure; settings?: SummaryBaseSettings; close(): void;
}) {
  const { issue, error, scopes, action } = failure;
  const retry = action === 'export' ? '点下方「重新授权并导出」，在飞书确认授权。'
    : action === 'sync' ? '点「同步飞书多维表格」核对表格后重新授权。' : '请回到刚才的报告，重新发起导出或同步。';
  return <section className="lv-alert is-error lv-base-authorization" role="alert">
    <div>
      <p>{issue ? issueText[issue] : error}</p>
      {issue !== 'app-access' && issue !== 'table-access' && <p>{retry}</p>}
      {(!issue || issue === 'scope' || issue === 'app-access' || issue === 'unavailable') &&
        <SummaryBasePermissionGuide settings={settings} action={action} scopes={scopes} />}
    </div>
    <button type="button" className="lv-link" onClick={close}>关闭</button>
  </section>;
}

export function SummaryBaseAccessNote({ issue, settings, action }: {
  issue: LoomSummaryBaseIssue; settings: SummaryBaseSettings; action: SummaryBaseAction;
}) {
  if (issue !== 'scope' && issue !== 'table-access') return null;
  return <div className="lv-base-note">
    <p role="alert">{issueText[issue]}</p>
    {issue === 'scope' && <SummaryBasePermissionGuide settings={settings} action={action} />}
  </div>;
}

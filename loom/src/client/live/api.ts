import { requestId as newRequestId } from './request-id';
/** Workspace API client and shared labels for the live Loom page. Paths and payloads match src/app/loom.ts. */
import type { LoomTask, LoomTaskRow } from '../../../../src/app/loom-types';

const base = '/orchestrator/api/loom';
const companyServer = () => document.querySelector('meta[name="loom-product-server"]') !== null;
const loginPath = () => location.search === '?team-projects=1' ? '/auth/login?team-projects=1' : '/auth/login';
let login: Promise<{ csrf: string }> | undefined;
async function csrf(): Promise<string> {
  login ??= fetch('/auth/session', { credentials: 'same-origin', cache: 'no-store' }).then(async response => {
    if (!response.ok) { login = undefined; if (response.status === 401) location.assign(loginPath()); throw new Error('请登录飞书并确认当前授权。'); }
    return response.json() as Promise<{ csrf: string }>;
  });
  return (await login).csrf;
}

type RequestOptions = { idempotencyKey?: string };
export type Request = <T>(path: string, method?: string, body?: unknown, signal?: AbortSignal, options?: RequestOptions) => Promise<T>;

export type ApiScope = { installation: 'shared' | 'mine'; workspace?: string };
export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
export const permissionExpired = (error: unknown) => error instanceof ApiError && (error.status === 401 || error.status === 403);
export function scopedApi(scope: ApiScope): Request {
  return (path, method, body, signal, options) => request(path, method, body, signal, scope, options);
}
export const api: Request = (path, method, body, signal, options) => request(path, method, body, signal, undefined, options);

async function request<T>(path = '', method = 'GET', body?: unknown, signal?: AbortSignal, scope?: ApiScope, options?: RequestOptions): Promise<T> {
  const writes = !['GET', 'HEAD'].includes(method), server = companyServer();
  const url = new URL(base + path, location.origin);
  if (server) {
    const current = new URLSearchParams(location.search);
    if (scope) {
      // A global list row carries its own authority, including when viewed from a private installation.
      if (scope.installation === 'mine') url.searchParams.set('installation', 'mine');
      else url.searchParams.delete('installation');
      if (scope.workspace) url.searchParams.set('workspace', scope.workspace);
      else url.searchParams.delete('workspace');
    } else {
      if (current.get('installation') === 'mine') url.searchParams.set('installation', 'mine');
      if (current.has('workspace') && !url.searchParams.has('workspace')) url.searchParams.set('workspace', current.get('workspace')!);
    }
  }
  const response = await fetch(url.pathname + url.search, {
    method, signal, credentials: 'same-origin',
    headers: { 'x-orchestrator-request': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(server && writes ? { 'x-loom-csrf': await csrf(), 'idempotency-key': options?.idempotencyKey ?? newRequestId() } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  if (!response.ok) { if (server && response.status === 401 && data.login === '/auth/login') { login = undefined; location.assign(loginPath()); } throw new ApiError(data.error || '请求未完成，请刷新后重试。', response.status); }
  return data as T;
}

export const enc = encodeURIComponent;
export function openFeishuAuthorization(url: string) {
  const destination = new URL(url);
  if (destination.origin !== 'https://accounts.feishu.cn' || destination.pathname !== '/open-apis/authen/v1/authorize' ||
    destination.username || destination.password)
    throw new Error('飞书授权地址不可用。');
  location.assign(destination.href);
}

export function encodeFile(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('无法读取所选文件，请重新选择。'));
    reader.onload = () => resolve(String(reader.result).split(',')[1]!);
    reader.readAsDataURL(file);
  });
}

export const controlName: Record<LoomTask['control']['mode'], string> = {
  agent: '助手执行', pausing: '正在暂停', paused: '已暂停', taking_over: '正在移交', human: '本人已接管',
};
export const draftName: Record<string, string> = {
  ready: '待查看', confirmed: '已确认', queued: '排队中', running: '起草中', failed: '起草失败', interrupted: '已中断', budget: '已达预算上限',
};
export const mailName: Record<string, string> = {
  preview: '等待确认', cancelled: '已取消', submitted: '邮箱服务器已接收', delivered: '已送达', unknown: '结果待核查',
  sending: '正在提交', drafting: '正在准备', draft: '邮件草稿已创建', blocked: '提交受阻',
};
export const modeName = { auto: '自动执行', observe: '仅观察', off: '已关闭' } as const;
export const ruleName: Record<string, string> = { 'office-summary': '工作总结与纪要', 'office-data': '数据汇总', 'office-research': '资料查阅', 'quick-answer': '简短答复' };
export const decisionName: Record<string, string> = { accept: '已接单', ignore: '已观察', unavailable: '评估未完成', stop: '已停止' };

export type Tone = 'run' | 'wait' | 'attn' | 'done' | 'off';

/** One label per task, in the order a person cares about: control first, then outcome, then execution. */
export function taskState(task: LoomTaskRow, paused: boolean): { label: string; tone: Tone } {
  if (task.intervention?.manualCompletion) return { label: '已手动完成', tone: 'done' };
  if (task.awaitingDeadline) return { label: '待确认时间', tone: 'attn' };
  if (task.deadlinePending) return { label: '待定时执行', tone: 'wait' };
  if (task.control.mode !== 'agent') return { label: controlName[task.control.mode], tone: task.control.mode === 'human' ? 'attn' : 'wait' };
  if (task.intervention?.waiting) return { label: '待处理', tone: 'attn' };
  if (task.completed) return { label: '已完成', tone: 'done' };
  if (task.status === 'blocked') return { label: '需要处理', tone: 'attn' };
  if (task.status === 'ended') return { label: '已结束', tone: 'off' };
  if (paused && !task.summaryRun) return { label: '等待后台恢复', tone: 'wait' };
  const personalAgent = task.intervention?.codexWorker || task.specialist?.id === 'codex-worker';
  if (task.executionState === 'queued') return { label: personalAgent ? '等待' + (task.specialist?.label ?? '个人 Agent') : '等待 Worker', tone: 'wait' };
  if (task.executionState === 'waiting') return { label: personalAgent ? '等待本机停止确认' : '等待补充', tone: 'wait' };
  return { label: '执行中', tone: 'run' };
}

export function needsYou(task: LoomTaskRow) {
  return !task.intervention?.manualCompletion && (task.awaitingDeadline === true || task.intervention?.waiting || task.status === 'blocked' || task.control.mode === 'human' || task.control.mode === 'taking_over');
}

export function when(at: number | string, full = true) {
  const value = typeof at === 'string' ? Date.parse(at) : at;
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', ...(full ? { month: '2-digit', day: '2-digit' } : {}), hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(value);
}

export function duration(ms: number) {
  if (ms < 1000) return `${Math.round(Math.max(0, ms))} 毫秒`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  return `${Math.floor(s / 3600)} 时 ${Math.floor((s % 3600) / 60)} 分`;
}

export function message(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  if (/failed to fetch|networkerror|network request failed|load failed/i.test(text)) return '暂时连不上 Loom，请确认已连接公司网络后重试。';
  return text;
}

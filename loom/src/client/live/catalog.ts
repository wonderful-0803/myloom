import type { LoomSnapshot } from '../../../../src/app/loom-types';
import { scopedApi, type ApiScope, type Request } from './api';

type Group = { spaceId: string; name: string; chatId: string };
type Origin = Group & { installation: ApiScope['installation']; key: string };
export type CatalogSpace = { key: string; label: string; data: LoomSnapshot; request: Request };
export type Catalog = { spaces: CatalogSpace[]; failed: number };
export const originKey = (installation: ApiScope['installation'], spaceId: string) => installation + '/' + spaceId;

async function readPage<T>(request: Request, path: string, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(abort, 12000);
  try { return await request<T>(path, 'GET', undefined, controller.signal); }
  finally { clearTimeout(timeout); signal.removeEventListener('abort', abort); }
}

async function allPages(request: Request, signal: AbortSignal): Promise<LoomSnapshot> {
  type Page = LoomSnapshot & { next?: string };
  const first = await readPage<Page>(request, '', signal);
  if (!first.next) return first;
  const tasks = new Map(first.tasks.map(task => [task.id, task]));
  const artifacts = new Map(first.artifacts.map(report => [report.subject, report]));
  const visited = new Set<string>();
  let cursor: string | undefined = first.next;
  while (cursor) {
    if (visited.has(cursor)) throw new Error('任务分页游标重复，请刷新重试。');
    visited.add(cursor);
    const page: Page = await readPage(request, '?after=' + encodeURIComponent(cursor), signal);
    for (const task of page.tasks) {
      const previous = tasks.get(task.id);
      if (!previous || task.updatedAt > previous.updatedAt) tasks.set(task.id, task);
    }
    for (const report of page.artifacts) {
      if ((artifacts.get(report.subject)?.version ?? 0) < report.version) artifacts.set(report.subject, report);
    }
    cursor = page.next;
  }
  return { ...first, tasks: [...tasks.values()], artifacts: [...artifacts.values()] };
}

// Keep the request function stable for open detail panels. Authorization and data are read again on every refresh.
export function catalogReader(includePersonal: boolean, bind: (scope: ApiScope) => Request = scopedApi) {
  const clients = new Map<string, Request>();
  const installations: ApiScope['installation'][] = includePersonal ? ['shared', 'mine'] : ['shared'];
  return async (signal: AbortSignal): Promise<Catalog> => {
    const directories = await Promise.allSettled(installations.map(async installation => {
      const { groups } = await readPage<{ groups: Group[] }>(bind({ installation }), '/workspaces', signal);
      return groups.map(group => ({ ...group, installation, key: originKey(installation, group.spaceId) }));
    }));
    signal.throwIfAborted();
    const origins = new Map<string, Origin>();
    let failed = 0;
    for (const directory of directories) {
      if (directory.status === 'rejected') { failed++; continue; }
      for (const origin of directory.value) origins.set(origin.key, origin);
    }
    if (failed === directories.length) throw new Error('暂时无法读取工作空间列表，请刷新重试。');
    for (const key of clients.keys()) if (!origins.has(key)) clients.delete(key);
    const groups = [...origins.values()];
    const spaces: CatalogSpace[] = [];
    let next = 0;
    async function readGroups() {
      while (next < groups.length) {
        signal.throwIfAborted();
        const origin = groups[next++];
        let request = clients.get(origin.key);
        if (!request) {
          request = bind({ installation: origin.installation, workspace: origin.spaceId });
          clients.set(origin.key, request);
        }
        try {
          const data = await allPages(request, signal);
          const sameName = groups.filter(group => group.name === origin.name);
          let label = origin.name || origin.chatId;
          if (sameName.length > 1) {
            label += origin.installation === 'mine' ? ' · 我的机器人' : ' · 公司机器人';
            if (sameName.some(group => group.key !== origin.key && group.installation === origin.installation)) label += ' · ' + origin.chatId;
          }
          spaces.push({ key: origin.key, label, data, request });
        } catch { failed++; }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, groups.length) }, readGroups));
    signal.throwIfAborted();
    return { spaces: spaces.sort((a,b) => a.key.localeCompare(b.key)), failed };
  };
}

import type { LoomCatalogHit, LoomCatalogPage, LoomSnapshot, LoomSummaryRun } from '../../../../src/app/loom-types';
import { scopedApi, type ApiScope, type Request } from './api';

type Group = {
  spaceId: string; name: string; chatId: string; enabled: boolean; mode: 'observe' | 'auto' | 'off';
  revision: number; state: string; canManage: boolean; snapshotVersion?: string;
};
export type GroupDirectory = { groups: Group[]; canManage: boolean; maxGroups: number; operator: string };
type Origin = Group & { installation: ApiScope['installation']; key: string };
export type CatalogOrigin = { key: string; label: string; request: Request; revision?: number; snapshotVersion?: string };
export type CatalogSpace = CatalogOrigin & { data: LoomCatalogPage; checkedAt: number; pages: number };
export type CatalogDirectory = { origins: CatalogOrigin[]; failed: number };
export type Catalog = CatalogDirectory & { spaces: CatalogSpace[]; unavailable: string[]; pending: boolean };
export const originKey = (installation: ApiScope['installation'], spaceId: string) => installation + '/' + spaceId;

type DirectoryData = { directory: GroupDirectory; runs?: LoomSummaryRun[] | null };
type DirectoryUpdate = { version: string; data?: DirectoryData };
export type CatalogIndex = {
  directories: Partial<Record<ApiScope['installation'], GroupDirectory>>;
  runs?: LoomSummaryRun[] | null;
};
type Watch = { runs: () => boolean; index: (index: CatalogIndex) => void };

export async function readPage<T>(request: Request, path: string, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(abort, 12000);
  try { return await request<T>(path, 'GET', undefined, controller.signal); }
  finally { clearTimeout(timeout); signal.removeEventListener('abort', abort); }
}

export async function readWorkspace(request: Request, signal: AbortSignal): Promise<LoomSnapshot> {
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

export function catalogDirectory(includePersonal: boolean, bind: (scope: ApiScope) => Request = scopedApi, watch?: Watch) {
  const clients = new Map<string, Request>();
  const indexes = new Map<ApiScope['installation'], DirectoryData & { withRuns: boolean; version: string }>();
  const installations: ApiScope['installation'][] = includePersonal ? ['shared', 'mine'] : ['shared'];
  const runsInstallation = installations.at(-1);
  let previous: CatalogDirectory | undefined;
  let previousIndex: CatalogIndex | undefined;

  return async (signal: AbortSignal): Promise<CatalogDirectory> => {
    const wantsRuns = watch?.runs() ?? false;
    const directories = await Promise.allSettled(installations.map(async (installation): Promise<DirectoryData> => {
      const request = bind({ installation });
      if (!watch) return { directory: await readPage<GroupDirectory>(request, '/workspaces', signal) };
      const withRuns = wantsRuns && installation === runsInstallation;
      const params = new URLSearchParams({ updates: '1' });
      if (withRuns) params.set('runs', '1');
      const last = indexes.get(installation);
      if (last?.withRuns === withRuns) params.set('since', last.version);
      const update = await readPage<DirectoryUpdate | GroupDirectory>(request, '/workspaces?' + params, signal);
      signal.throwIfAborted();
      // Older servers return the original directory without a version.
      if ('groups' in update) {
        indexes.delete(installation);
        return { directory: update };
      }
      if (!update.data) {
        if (last?.withRuns === withRuns && last.version === update.version) return last;
        throw new Error('工作空间目录更新不完整，请刷新重试。');
      }
      const current = { ...update.data, withRuns, version: update.version };
      indexes.set(installation, current);
      return current;
    }));
    signal.throwIfAborted();
    const index: CatalogIndex = { directories: {} };
    const groups: Origin[] = [];
    let failed = 0;
    directories.forEach((result, position) => {
      const installation = installations[position]!;
      if (result.status === 'rejected') {
        failed++;
        indexes.delete(installation);
        if (wantsRuns && installation === runsInstallation) index.runs = null;
        return;
      }
      const { directory, runs } = result.value;
      index.directories[installation] = directory;
      if (installation === runsInstallation) index.runs = runs;
      for (const group of directory.groups) groups.push({ ...group, installation, key: originKey(installation, group.spaceId) });
    });
    if (watch) {
      if (previousIndex && index.runs !== previousIndex.runs && JSON.stringify(index.runs) === JSON.stringify(previousIndex.runs))
        index.runs = previousIndex.runs;
      if (!previousIndex || index.runs !== previousIndex.runs || installations.some(id => index.directories[id] !== previousIndex?.directories[id])) {
        previousIndex = index;
        watch.index(index);
      }
    }
    const active = new Set(groups.map(group => group.key));
    for (const key of clients.keys()) if (!active.has(key)) clients.delete(key);
    if (failed === directories.length) { previous = undefined; throw new Error('暂时无法读取工作空间列表，请刷新重试。'); }
    const origins = groups.map(origin => {
      let request = clients.get(origin.key);
      if (!request) {
        request = bind({ installation: origin.installation, workspace: origin.spaceId });
        clients.set(origin.key, request);
      }
      const sameName = groups.filter(group => group.name === origin.name);
      let label = origin.name || origin.chatId;
      if (sameName.length > 1) {
        label += origin.installation === 'mine' ? ' · 我的机器人' : ' · 公司机器人';
        if (sameName.some(group => group.key !== origin.key && group.installation === origin.installation)) label += ' · ' + origin.chatId;
      }
      return { key: origin.key, label, request, revision: origin.revision, snapshotVersion: origin.snapshotVersion };
    }).sort((a, b) => a.key.localeCompare(b.key));
    if (previous && previous.failed === failed && previous.origins.length === origins.length && origins.every((origin, i) => {
      const old = previous!.origins[i]!;
      return origin.key === old.key && origin.label === old.label && origin.request === old.request &&
        origin.revision === old.revision && origin.snapshotVersion === old.snapshotVersion;
    })) return previous;
    return previous = { failed, origins };
  };
}

export async function visitOrigins<T>(origins: T[], signal: AbortSignal, visit: (origin: T) => Promise<void>) {
  let next = 0;
  async function worker() {
    while (!signal.aborted && next < origins.length) await visit(origins[next++]);
  }
  await Promise.all(Array.from({ length: Math.min(3, origins.length) }, worker));
  signal.throwIfAborted();
}

// Publish each changed group as soon as it returns. Only reuse pages from an authorized origin.
export function catalogReader(includePersonal: boolean, bind: (scope: ApiScope) => Request = scopedApi, watch?: Watch) {
  const directory = catalogDirectory(includePersonal, bind, watch);
  let previous: Catalog | undefined;
  let currentRead: Set<string> | undefined;
  const forget = (key: string) => {
    currentRead?.add(key);
    if (previous) previous = { ...previous, spaces: previous.spaces.filter(space => space.key !== key) };
  };
  const read = async (signal: AbortSignal, publish?: (value: Catalog) => void, depth = 1): Promise<Catalog> => {
    const discarded = new Set<string>();
    currentRead = discarded;
    try {
      const { origins, failed } = await directory(signal).catch(error => { previous = undefined; throw error; });
      const spaces = new Map(origins.flatMap(origin => {
        const former = previous?.spaces.find(space => space.key === origin.key && space.revision === origin.revision);
        if (!former || discarded.has(origin.key)) return [];
        const space = former.label === origin.label ? former : { ...former, label: origin.label };
        return [[origin.key, space] as const];
      }));
      const cached = (origin: CatalogOrigin) => {
        const former = spaces.get(origin.key);
        return origin.snapshotVersion && former?.snapshotVersion === origin.snapshotVersion ? former : undefined;
      };
      const unread = origins.filter(origin => {
        const former = cached(origin);
        return !former || former.pages < depth && !!former.data.next;
      });
      const unavailable = new Set<string>();
      const update = (pending: boolean) => {
        for (const key of discarded) {
          spaces.delete(key);
          if (origins.some(origin => origin.key === key)) unavailable.add(key);
        }
        const list = [...spaces.values()].sort((a, b) => a.key.localeCompare(b.key));
        if (previous?.origins === origins && previous.pending === pending && previous.failed === failed + unavailable.size &&
          previous.unavailable.length === unavailable.size && previous.unavailable.every(key => unavailable.has(key)) &&
          previous.spaces.length === list.length && list.every((space, i) => space === previous!.spaces[i])) return previous;
        const result = { origins, spaces: list, failed: failed + unavailable.size, unavailable: [...unavailable], pending };
        previous = result;
        if (pending) publish?.(result);
        return result;
      };
      if (unread.length) {
        update(true);
        await visitOrigins(unread, signal, async origin => {
          const former = cached(origin);
          let data = former?.data, cursor = data?.next, pages = former?.pages ?? 0;
          const visited = new Set<string>();
          try {
            do {
              if (discarded.has(origin.key)) return;
              if (cursor && visited.has(cursor)) throw new Error('任务分页游标重复，请刷新重试。');
              if (cursor) visited.add(cursor);
              const page: LoomCatalogPage = await readPage(origin.request, '/catalog' + (cursor ? '?after=' + encodeURIComponent(cursor) : ''), signal);
              signal.throwIfAborted();
              if (discarded.has(origin.key)) return;
              data = data ? {
                ...data, next: page.next,
                tasks: [...new Map([...page.tasks, ...data.tasks].map(task => [task.id, task])).values()],
                artifacts: [...new Map([...page.artifacts, ...data.artifacts].map(artifact => [artifact.subject, artifact])).values()],
                resultDeliveries: [...data.resultDeliveries, ...page.resultDeliveries],
              } : page;
              cursor = page.next;
              spaces.set(origin.key, { ...origin, data, checkedAt: Date.now(), pages: ++pages });
              update(true);
            } while (cursor && pages < depth);
          } catch {
            if (signal.aborted) return;
            spaces.delete(origin.key);
            unavailable.add(origin.key);
            update(true);
          }
        });
      }
      signal.throwIfAborted();
      return update(false);
    } finally {
      if (currentRead === discarded) currentRead = undefined;
    }
  };
  return Object.assign(read, { forget });
}

export async function searchCatalog(origin: CatalogOrigin, query: string, after: string | undefined, signal: AbortSignal,
  publish: (hits: LoomCatalogHit[]) => void) {
  const params = new URLSearchParams({ q: query, label: origin.label });
  const visited = new Set<string>();
  let cursor = after;
  do {
    if (cursor && visited.has(cursor)) throw new Error('搜索分页游标重复，请刷新重试。');
    if (cursor) { visited.add(cursor); params.set('after', cursor); }
    const page: { hits: LoomCatalogHit[]; next?: string } = await readPage(origin.request, '/catalog/search?' + params, signal);
    signal.throwIfAborted();
    publish(page.hits);
    cursor = page.next;
  } while (cursor);
}

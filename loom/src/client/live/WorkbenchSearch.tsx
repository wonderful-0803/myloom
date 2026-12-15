import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { LoomCatalogHit, LoomCatalogPage, LoomSnapshot, LoomSummary, LoomSummaryRun } from '../../../../src/app/loom-types';
import { normalizeSearch, recordSearchLabel, searchRank } from '../../../../src/app/loom-search';
import { summaryProjectRows, summaryProjectStatus } from '../../../../src/app/summary-project-rows';
import { Icon } from '../components/Icon';
import { startLiveSync } from '../live-sync';
import { api, enc, permissionExpired } from './api';
import { catalogDirectory, readWorkspace, searchCatalog, visitOrigins, type Catalog, type CatalogDirectory, type CatalogOrigin } from './catalog';
import type { Page } from './context';
import { useSummaries, type ActiveSummaryReport, type SummaryBaseAction, type SummaryRow } from './PersonalBoard';
import { summaryApi, summaryEnabled, summaryPath, summaryTask, summaryTitles } from './SummaryRuns';
import { Sheet } from './ui';

type Hit = { key: string; title: string; meta: string; terms?: string; rank?: number; open(): void };
export type SearchRecord = { key: string; id: string; kind: 'task' | 'doc'; draft?: boolean };
type SearchSpace = { key: string; label?: string; data: LoomCatalogPage | LoomSnapshot };
type SearchData<T> = { items: T[]; failed: boolean };
type RemoteHits = { origin: CatalogOrigin; hits: LoomCatalogHit[]; failed?: boolean; denied?: boolean };
type ReportHit = { report: LoomSummary; title: string };

const pageTerms: Partial<Record<Page, string>> = {
  workspaces: '首页 工作空间 概览', board: '项目进展 日报 周报',
  tasks: '任务与群消息信号', library: '资料库与记忆 交付物 草稿',
  inbox: '群消息 历史消息', settings: '设置 机器人 Runner',
  delegations: '管理持续委托',
};

export function SearchButton({ open, change }: { open: boolean; change(value: boolean): void }) {
  const shortcut = /Macintosh|iPhone|iPad|iPod/i.test(navigator.userAgent) ? '⌘K' : 'Ctrl K';
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !(event.metaKey || event.ctrlKey) ||
          event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k') return;
      if (!open && document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      event.preventDefault();
      if (!event.repeat) change(!open);
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [open, change]);
  return <button type="button" className="lv-search-trigger" onClick={() => change(true)} aria-label="搜索"
    aria-haspopup="dialog" aria-expanded={open} aria-keyshortcuts="Control+K Meta+K" title="快速搜索与跳转">
    <Icon name="search" size={13} /><span>搜索</span><kbd aria-hidden="true">{shortcut}</kbd>
  </button>;
}

export function WorkbenchSearch({ pages, listing, listingFailed, catalog, current, currentKey, multiple, includePersonal, activeReport, runs, close, go, openRecord, forgetScope, openRun, openBoard, automation, practice = false }: {
  pages: { id: Page; label: string }[]; listing: boolean; listingFailed: boolean; catalog: Catalog | null;
  current: (LoomSnapshot & { next?: string }) | null; currentKey?: string; multiple: boolean; includePersonal: boolean; activeReport?: ActiveSummaryReport;
  runs: LoomSummaryRun[]; close(): void; go(page: Page): void; openRecord(record: SearchRecord): void; openRun(id: string): void;
  forgetScope?(key: string): void;
  openBoard(delegation: string, report: string, options: { project?: SummaryRow; base?: SummaryBaseAction }): void;
  automation(): void; practice?: boolean;
}) {
  const [query, setQuery] = useState(''), [active, setActive] = useState<string>();
  const [records, setRecords] = useState<SearchData<SearchSpace>>();
  const [directory, setDirectory] = useState<CatalogDirectory>();
  const [projects, setProjects] = useState<SearchData<ReportHit>>();
  const input = useRef<HTMLInputElement>(null), resultId = useId();
  const keyword = normalizeSearch(query).slice(0, 512), searching = !!keyword;
  const { board, error: boardError } = useSummaries(!practice);
  const sources = listing ? catalog && !catalog.pending ? catalog : undefined : directory;
  // A later edit can return to the same keyword while an earlier request is still settling.
  const search = useMemo(() => ({ keyword, sources }), [keyword, sources]);
  const [remote, setRemote] = useState<{ search: typeof search; spaces: RemoteHits[]; pending: boolean }>();

  useEffect(() => {
    if (practice || !searching || listing || multiple || records) return;
    const abort = new AbortController();
    const read = async () => {
      const data = await readWorkspace(api, abort.signal);
      return { items: [{ key: 'current', label: data.workspace?.group?.name, data }], failed: false };
    };
    void read().then(result => { if (!abort.signal.aborted) setRecords(result); },
      () => { if (!abort.signal.aborted) setRecords({ items: [], failed: true }); });
    return () => abort.abort();
  }, [practice, searching, listing, records, multiple]);

  useEffect(() => {
    if (!searching || !multiple || listing || practice) return;
    const live = startLiveSync({ load: catalogDirectory(includePersonal), interval: 15000, timeout: 15000,
      value: setDirectory, error: () => setDirectory({ origins: [], failed: 1 }) });
    return live.stop;
  }, [searching, multiple, listing, practice, includePersonal]);

  const reuse = useRef({ current, currentKey, catalog });
  reuse.current = { current, currentKey, catalog };
  const cached = ({ key, revision }: CatalogOrigin, { current, currentKey, catalog }: typeof reuse.current) => {
    const space = catalog?.spaces.find(space => space.key === key && space.revision === revision && Date.now() - space.checkedAt < 15000);
    if (space) return space.data;
    if (current && key === currentKey && (revision === undefined || revision === current.workspace?.revision)) return current;
  };
  useEffect(() => {
    const { keyword, sources } = search;
    if (!keyword || !multiple || practice || !sources) return;
    const abort = new AbortController();
    const spaces = new Map<string, RemoteHits>();
    const missing = sources.origins.flatMap(origin => {
      if (listing && reuse.current.catalog?.unavailable.includes(origin.key)) return [];
      const data = listing ? reuse.current.catalog?.spaces.find(space => space.key === origin.key)?.data : cached(origin, reuse.current);
      return !data || data.next ? [{ origin, after: data?.next }] : [];
    });
    const update = (pending: boolean) => {
      if (!abort.signal.aborted) setRemote({ search, spaces: [...spaces.values()], pending });
    };
    update(missing.length > 0);
    if (!missing.length) return;
    const timer = setTimeout(() => {
      void visitOrigins(missing, abort.signal, async ({ origin, after }) => {
        try {
          await searchCatalog(origin, keyword, after, abort.signal, hits => {
            const combined = [...(spaces.get(origin.key)?.hits ?? []), ...hits];
            spaces.set(origin.key, { origin, hits: combined.sort((a, b) => a.rank - b.rank).slice(0, 8) });
            update(true);
          });
        } catch (error) {
          if (abort.signal.aborted) return;
          const denied = permissionExpired(error);
          if (denied) forgetScope?.(origin.key);
          spaces.set(origin.key, { origin, hits: [], failed: true, denied });
          update(true);
        }
      }).then(() => update(false), () => undefined);
    }, 250);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [search, multiple, listing, practice, forgetScope]);

  useEffect(() => {
    if (!searching || !board || projects) return;
    const abort = new AbortController();
    const items = board.delegations.flatMap(item => item.latest ? [{ id: item.id, report: item.latest, title: item.imported?.title ?? summaryTitles[item.cadence] }] : []);
    const results: SearchData<ReportHit> = { items: [], failed: false };
    void (async () => {
      for (let offset = 0; offset < items.length && !abort.signal.aborted; offset += 3) {
        const batch = await Promise.allSettled(items.slice(offset, offset + 3).map(async item => {
          const { report } = await summaryApi<{ report?: LoomSummary }>(
            summaryPath + '/' + enc(item.id) + '?report=' + enc(item.report), 'GET', undefined, abort.signal,
          );
          return report && { report, title: item.title };
        }));
        for (const result of batch) {
          if (result.status === 'fulfilled' && result.value) results.items.push(result.value);
          else results.failed = true;
        }
      }
      if (!abort.signal.aborted) setProjects(results);
    })();
    return () => abort.abort();
  }, [searching, board, projects]);

  const remoteResults = remote?.search === search ? remote : undefined;
  const permitted = (key: string) => !remoteResults?.spaces.some(space => space.origin.key === key && space.denied);
  const homeSpaces: SearchSpace[] | undefined = directory?.origins.flatMap(origin => {
    const data = cached(origin, reuse.current);
    return data && permitted(origin.key) ? [{ ...origin, data }] : [];
  }) ?? (current && currentKey ? [{ key: currentKey, label: current.workspace?.group?.name, data: current }] : undefined);
  const spaces = practice && current ? [{ key: 'example', label: current.workspace?.group?.name, data: current }]
    : multiple ? listing ? catalog?.spaces.filter(space => permitted(space.key)) : homeSpaces
    : listing ? current && [{ key: 'current', label: current.workspace?.group?.name, data: current }]
    : records?.items;
  const sourceFailed = listing ? listingFailed || !!catalog?.failed || remoteResults?.spaces.some(space => space.failed)
    : multiple ? !!directory?.failed || remoteResults?.spaces.some(space => space.failed) : records?.failed;
  const sourcePending = multiple ? (!listingFailed || !listing) && (!remoteResults || remoteResults.pending)
    : !listingFailed && !spaces;
  const pending = searching && !practice && (sourcePending || (summaryEnabled() && !projects && !boardError));
  const partial = searching && (sourceFailed || projects?.failed || !!boardError);
  const links: Hit[] = pages
    .filter(page => (page.id !== 'board' || practice || summaryEnabled()) &&
      (!['codex', 'sync'].includes(page.id) || (!multiple && current?.workspace?.mode !== 'group')))
    .map(page => ({ key: page.id, title: '前往' + page.label, meta: '页面', terms: pageTerms[page.id], open: () => go(page.id) }));
  const boards = board?.delegations ?? [];
  const base = board?.baseSync && (boards.find(item => item.id === activeReport?.delegation) ?? boards.find(item => item.latest));
  const baseReport = base && (activeReport?.delegation === base.id ? activeReport.report : base.latest);
  if (base && baseReport) {
    const meta = '操作 · ' + (base.imported?.title ?? summaryTitles[base.cadence]);
    links.unshift(
      { key: 'base-export', title: '导出项目进展为飞书多维表格', meta,
        terms: '导出 新建 Bitable Base', open: () => openBoard(base.id, baseReport, { base: 'export' }) },
      { key: 'base-sync', title: '同步项目进展到飞书多维表格', meta,
        terms: '同步设置 绑定已有表格 Bitable Base', open: () => openBoard(base.id, baseReport, { base: 'sync' }) },
    );
  }
  if (current?.workspace?.mode === 'group' || multiple) links.push({
    key: 'automation', title: '调整工作频率', meta: '偏好设置 · 自主处理', terms: '规则 介入频率',
    open: automation,
  });

  const recordHit = (record: SearchRecord, label: string | undefined, title: string, terms?: string, rank?: number): Hit => ({
    key: JSON.stringify([record.key, record.kind, record.id]), title, meta: recordSearchLabel(record.kind, label, record.draft), terms, rank,
    open: () => openRecord(record),
  });
  const hits: Hit[] = searching ? [
    ...links,
    ...(spaces ?? []).flatMap(({ key, label, data }) => [
      ...data.tasks.map(task => recordHit({ key, kind: 'task', id: task.id }, label, task.title, task.description)),
      ...data.artifacts.map(artifact => recordHit({ key, kind: 'doc', id: artifact.subject, draft: artifact.kind === 'draft' },
        label, artifact.title || artifact.filename || '未命名交付物', artifact.filename)),
    ]),
    ...(remoteResults?.spaces.slice().sort((a, b) => a.origin.key.localeCompare(b.origin.key)).flatMap(({ origin, hits }) =>
      hits.map(hit => recordHit({ ...hit, key: origin.key }, origin.label, hit.title, undefined, hit.rank))) ?? []),
    ...runs.map(run => ({ key: 'run:' + run.id, title: summaryTask(run).title, meta: ['委托任务', ...run.groups.map(group => group.name)].join(' · '),
      terms: run.imported?.title, open: () => openRun(run.id) })),
    ...(projects?.items ?? []).flatMap(({ report, title }) => summaryProjectRows(report).flatMap(({ root, children }) =>
      [root, ...children].map(row => ({
        key: JSON.stringify([report.id, row.key]), title: row.values.name,
        meta: [row === root ? '项目' : '子项目', row.entry.group || title, summaryProjectStatus[row.status], row.values.responsible].filter(Boolean).join(' · '),
        terms: [row.entry.name, root.values.name, row.values.responsible, report.label, title].join(' '),
        open: () => openBoard(report.delegationId, report.id, { project: { projectId: row.entry.id, subproject: row.subproject } }),
      })))),
  ] : links;

  const unique = new Map<string, { hit: Hit; rank: number }>();
  if (searching) for (const hit of hits) {
    const rank = hit.rank ?? searchRank(keyword, hit.title, hit.meta, hit.terms);
    const previous = unique.get(hit.key);
    if (rank !== undefined && (!previous || rank < previous.rank)) unique.set(hit.key, { hit, rank });
  }
  const results = (searching ? [...unique.values()].sort((a, b) => a.rank - b.rank).map(result => result.hit) : hits).slice(0, 8);
  const activeIndex = Math.max(0, results.findIndex(hit => hit.key === active));
  const updateQuery = (value: string) => {
    setQuery(value);
    setActive(undefined);
  };
  const activate = (hit: Hit) => { close(); hit.open(); };
  const move = (step: number) => {
    if (!results.length) return;
    const next = (activeIndex + step + results.length) % results.length;
    setActive(results[next].key);
    document.getElementById(resultId + '-' + next)?.scrollIntoView?.({ block: 'nearest' });
  };

  return <Sheet title="全局搜索" kind="search" hideHeader initialFocus={input} onClose={close}>
    <div className="lv-search-field">
      <input ref={input} role="combobox" aria-label="全局搜索" aria-autocomplete="list" aria-controls={resultId} aria-expanded={true}
        aria-activedescendant={results.length ? resultId + '-' + activeIndex : undefined}
        placeholder="搜索页面、项目、任务，或执行操作…" value={query} autoComplete="off" maxLength={512}
        onChange={event => updateQuery(event.target.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault(); move(event.key === 'ArrowDown' ? 1 : -1);
          } else if (event.key === 'Enter' && results[activeIndex]) {
            event.preventDefault(); activate(results[activeIndex]);
          }
        }} />
      {query && <button type="button" className="lv-icon-btn lv-search-clear" aria-label="清空搜索" onClick={() => {
        updateQuery('');
        input.current?.focus();
      }}>清空</button>}
      <button type="button" className="lv-icon-btn" aria-label="关闭搜索" onClick={close}><Icon name="close" size={16} /></button>
    </div>
    <div className="lv-search-results" id={resultId} role="listbox" aria-label="搜索结果" aria-busy={pending}>
      {results.map((hit, index) => <div className="lv-search-hit" id={resultId + '-' + index} key={hit.key} role="option"
        aria-selected={activeIndex === index} onMouseMove={() => setActive(hit.key)}
        onMouseDown={event => event.preventDefault()} onClick={() => activate(hit)}>
        <span>{hit.title}</span><small title={hit.meta}>{hit.meta}</small>
      </div>)}
    </div>
    {(pending || partial || !results.length) && <p className="lv-search-status" role="status">
      {pending ? partial ? '正在查找，部分内容暂时无法读取' : '正在查找…'
        : partial ? results.length ? '部分内容暂时无法读取' : '没有找到可用结果，部分内容暂时无法读取' : '无匹配结果'}
    </p>}
  </Sheet>;
}

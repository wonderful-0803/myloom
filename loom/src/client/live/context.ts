import { createContext, useContext, useEffect, useState } from 'react';
import type { LoomArtifactRow, LoomCatalogPage, LoomDeliverySetting, LoomResultReceipt, LoomSnapshot, LoomTask } from '../../../../src/app/loom-types';
import { startLiveSync } from '../live-sync';
import { api, enc, type Request } from './api';

export type Page = 'workspaces' | 'tasks' | 'library' | 'board' | 'inbox' | 'delegations' | 'codex' | 'sync' | 'settings';
export type TaskView = 'all' | 'active' | 'attention' | 'done';
export type LibraryView = 'reports' | 'drafts' | 'sources' | 'memory';
export type View = TaskView | LibraryView | 'history' | 'automation';

export interface Workspace<Data = LoomSnapshot> {
  data: Data;
  request?: Request;
  originLabel?: string;
  /** Disables writes while a request is running or the snapshot is stale. */
  locked: boolean;
  /** Runs one write, shows its error or the given confirmation, then refreshes the snapshot. */
  run: (work: () => Promise<string | void>) => Promise<boolean>;
  refresh: () => Promise<void>;
  notify: (text: string) => void;
  /** Switches page; `view` picks a tab or filter on that page, `delegation` selects one delegation's results. */
  go: (page: Page, options?: { view?: View; delegation?: string }) => void;
  openTask: (id: string) => void;
  openDoc: (subject: string, version?: number) => void;
}

export const WorkspaceContext = createContext<Workspace | null>(null);
type RecordData = Pick<LoomSnapshot, 'workspace' | 'paused'> & { tasks?: LoomTask[]; artifacts?: LoomArtifactRow[] };
export const RecordWorkspaceContext = createContext<Workspace<RecordData> | null>(null);
export function useWorkspace() {
  const value = useContext(WorkspaceContext);
  if (!value) throw new Error('Workspace context missing');
  return value;
}

export function useRecordWorkspace() {
  const record = useContext(RecordWorkspaceContext), full = useContext(WorkspaceContext);
  const value = record ?? full;
  if (!value) throw new Error('Workspace context missing');
  return value;
}

export function useWorkspaceRequest(): Request {
  const record = useContext(RecordWorkspaceContext), full = useContext(WorkspaceContext);
  return record?.request ?? full?.request ?? api;
}

export interface PageSpace { key: string; label?: string; workspace: Workspace<LoomCatalogPage | LoomSnapshot>; checkedAt?: number }

export type TaskDelivery = { setting: LoomDeliverySetting; receipts: LoomResultReceipt[] };

/** Per-task delivery setting and receipts, refreshed every 3s while visible. */
export function useTaskDelivery(subject: string | undefined) {
  const request = useWorkspaceRequest();
  const [value, setValue] = useState<TaskDelivery | null>(null);
  useEffect(() => {
    setValue(null);
    if (!subject) return;
    return startLiveSync({
      load: signal => request<TaskDelivery>(`/tasks/${enc(subject)}/delivery`, 'GET', undefined, signal),
      value: setValue,
      error: () => setValue(null),
    }).stop;
  }, [subject, request]);
  return [value, setValue] as const;
}

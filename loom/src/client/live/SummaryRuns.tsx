import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { LoomSummaryRun, LoomTask } from '../../../../src/app/loom-types';
import { startLiveSync } from '../live-sync';
import { scopedApi, taskState, when } from './api';
import { Facts, Pill, Sheet } from './ui';
import { AssignedWorker } from './WorkerTeam';

export const summaryPath = '/workbench/summaries';
export const summaryApi = scopedApi({ installation: 'shared' });
export const summaryTitles = { daily: '日报总结', weekly: '项目周报' } as const;
export const summaryEnabled = () => !!document.querySelector('meta[name="loom-group-summaries"][content="1"]');

export function useSummaryRuns(enabled: boolean) {
  const [runs, setRuns] = useState<LoomSummaryRun[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const sync = useRef<ReturnType<typeof startLiveSync>>();
  useEffect(() => {
    setRuns([]); setUnavailable(false);
    if (!enabled || !summaryEnabled()) return;
    const live = startLiveSync({ load: signal => summaryApi<LoomSummaryRun[]>(summaryPath + '/runs','GET',undefined,signal),
      value: next => { setRuns(next); setUnavailable(false); },
      error: () => { setRuns([]); setUnavailable(true); }, interval:4000 });
    sync.current = live;
    return () => { live.stop(); sync.current = undefined; };
  },[enabled]);
  const refresh = useCallback(() => sync.current?.refresh(),[]);
  return { runs, unavailable, refresh };
}

export function summaryTask(run: LoomSummaryRun): LoomTask {
  return {
    id:'summary:' + run.id, title:(run.imported ? '导入报告' : summaryTitles[run.cadence]) + ' · ' + run.label, description:run.phase,
    summary:run.phase, specialist:{ id:'summary',label:'拾序',assigned:run.state!=='queued' },
    status:run.state==='done'?'ended':run.state==='failed'?'blocked':'open', completed:run.state==='done',
    executionState:run.state==='queued'?'queued':run.state==='running'?'running':undefined,
    ruleIds:[run.delegationId], createdAt:Date.parse(run.startedAt ?? run.updatedAt), updatedAt:Date.parse(run.updatedAt),
    control:{ mode:'agent',revision:0,pending:0 }, summaryRun:run,
  };
}

export function SummaryRunSheet({ run, close, open }: { run: LoomSummaryRun; close(): void; open(): void }) {
  const task = summaryTask(run), state = taskState(task,false);
  return <Sheet title={run.imported?.title ?? summaryTitles[run.cadence]} eyebrow={run.imported ? '导入报告' : '群聊总结委托'} onClose={close}
    actions={run.reportId && <button type="button" className="lv-btn is-primary" onClick={open}>查看这期报告</button>}>
    <div className="lv-stack">
      <div className="lv-actions"><Pill tone={state.tone}>{state.label}</Pill><AssignedWorker worker={task.specialist!} /></div>
      <strong>{run.phase}</strong>
      <Facts items={[...(run.imported ? [['来源',run.imported.source==='feishu' ? '飞书云文档' : '本地文件'] as [string,string]] : [['报告周期',run.label],['来源群',run.groups.map(group=>group.name).join('、')]] as [string,string][]),
        ...(run.startedAt ? [['执行开始',when(run.startedAt)] as [string,string]] : []),['状态更新',when(run.updatedAt)]]} />
    </div>
  </Sheet>;
}

import React, { useEffect, useId, useRef, useState } from 'react';
import type { LoomSpecialist, LoomTask } from '../../../../src/app/loom-types';
import { taskState } from './api';
import { useWorkspace } from './context';
import { Panel, Pill } from './ui';

const members: Record<string, { name: string; avatar: string; description: string }> = {
  writing: { name: '阿墨', avatar: new URL('../../../../design-system/loom-lark/worker-icons/writing.png', import.meta.url).href, description: '写通知、公告和工作总结，交付可编辑的 Word 文档。' },
  meeting: { name: '回声', avatar: new URL('../../../../design-system/loom-lark/worker-icons/meeting.png', import.meta.url).href, description: '转写已确认的录音，从会议材料里整理决定、负责人和待办。' },
  research: { name: '知微', avatar: new URL('../../../../design-system/loom-lark/worker-icons/research.png', import.meta.url).href, description: '查找资料，核对来源，把结论和出处整理给你。' },
  data: { name: '九章', avatar: new URL('../../../../design-system/loom-lark/worker-icons/data.png', import.meta.url).href, description: '按口径汇总数据，核对重复项、缺失值和合计。' },
  summary: { name: '拾序', avatar: new URL('../../../../design-system/loom-lark/worker-icons/summary.png', import.meta.url).href, description: '按项目和时间核对群聊进展，生成有消息依据的日报和周报。' },
  general: { name: '飞梭', avatar: new URL('../../../../design-system/loom-lark/worker-icons/general.png', import.meta.url).href, description: '接手其他已授权的任务，需要你补充材料时会提醒你。' },
};

function profile(role: LoomSpecialist) {
  return Object.hasOwn(members, role.id) ? members[role.id] : { name: role.label, avatar: undefined, description: role.label };
}

export function AssignedWorker({ worker }: { worker: NonNullable<LoomTask['specialist']> }) {
  const member = profile(worker);
  return <small className="lv-fine lv-assigned-worker" title={member.description}>
    {member.avatar && <img alt="" src={member.avatar} width="20" height="20" />}
    {worker.assigned ? '执行' : '待分配'} · {member.name}
  </small>;
}

type Hint = { id: string; via: 'hover' | 'focus' | 'press' };

export function WorkerTeam() {
  const { data: snapshot, openTask } = useWorkspace();
  const [hint, setHint] = useState<Hint | null>(null);
  const activeCard = useRef<HTMLLIElement>(null);
  const prefix = useId();
  useEffect(() => {
    if (!hint) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !activeCard.current?.contains(event.target)) setHint(null);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setHint(null); };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [hint]);
  if (!snapshot.workerTeam) return null;
  const active = snapshot.tasks.filter(task => task.specialist && task.status !== 'ended' && !task.outcome && !task.completed);
  const team = snapshot.workerTeam.map(role => ({ role, member: profile(role), tasks: active.filter(task => task.specialist?.id === role.id) }));
  team.sort((a, b) => Number(b.tasks.length > 0) - Number(a.tasks.length > 0));

  return <Panel title="Worker Team" className="lv-workspace-team">
    <ul className="lv-worker-team">
      {team.map(({ role, member, tasks }) => {
        const visible = hint?.id === role.id;
        const tip = prefix + '-' + role.id;
        const status = tasks.length === 1 ? taskState(tasks[0], snapshot.paused) : undefined;
        return <li key={role.id} ref={visible ? activeCard : undefined}
          onPointerEnter={event => { if (event.pointerType === 'mouse') setHint(current => current?.id === role.id ? current : { id: role.id, via: 'hover' }); }}
          onPointerLeave={() => setHint(current => current?.id === role.id && current.via === 'hover' ? null : current)}>
          <button type="button" className="lv-worker-person" aria-describedby={tip}
            onFocus={event => { if (event.currentTarget.matches(':focus-visible')) setHint({ id: role.id, via: 'focus' }); }}
            onBlur={() => setHint(current => current?.id === role.id ? null : current)}
            onClick={() => setHint(current => current?.id === role.id && current.via === 'press' ? null : { id: role.id, via: 'press' })}>
            {member.avatar && <img alt="" src={member.avatar} width="52" height="52" />}
            <strong>{member.name}</strong>
            {status ? <Pill tone={status.tone}>{status.label}</Pill> : <span className="lv-worker-state">{tasks.length ? tasks.length + ' 项任务' : '空闲'}</span>}
          </button>
          <span className="lv-worker-tip" id={tip} role="tooltip" hidden={!visible}>{member.description}</span>
        </li>;
      })}
    </ul>
    {active.length > 0 && <details className="lv-worker-jobs"><summary>查看 Worker 的任务 <span className="lv-count">{active.length}</span></summary>
      {team.flatMap(({ member, tasks }) => tasks.map(task => {
      const state = taskState(task, snapshot.paused);
      return <button type="button" className="lv-worker-task" key={task.id} onClick={() => openTask(task.id)}>
        <span className="lv-worker-by">{member.name}</span><span>{task.title}</span><Pill tone={state.tone}>{state.label}</Pill>
      </button>;
    }))}</details>}
  </Panel>;
}

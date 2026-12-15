import React, { useState } from 'react';
import type { LoomSpecialist, LoomTask } from '../../../../src/app/loom-types';
import { taskState } from './api';
import { useWorkspace } from './context';
import { Pill, Sheet } from './ui';

export const summaryAvatar = new URL('../../../../design-system/loom-lark/worker-icons/summary.png', import.meta.url).href;

const members: Record<string, { name: string; role: string; avatar: string; description: string }> = {
  writing: { name: '阿墨', role: '文案写作', avatar: new URL('../../../../design-system/loom-lark/worker-icons/writing.png', import.meta.url).href, description: '写通知、公告和工作总结，交付可编辑的 Word 文档。' },
  meeting: { name: '回声', role: '录音纪要', avatar: new URL('../../../../design-system/loom-lark/worker-icons/meeting.png', import.meta.url).href, description: '转写已确认的录音，从会议材料里整理决定、负责人和待办。' },
  research: { name: '知微', role: '资料调研', avatar: new URL('../../../../design-system/loom-lark/worker-icons/research.png', import.meta.url).href, description: '查找资料，核对来源，把结论和出处整理给你。' },
  data: { name: '九章', role: '数据汇总', avatar: new URL('../../../../design-system/loom-lark/worker-icons/data.png', import.meta.url).href, description: '按口径汇总数据，核对重复项、缺失值和合计。' },
  summary: { name: '拾序', role: '日报周报', avatar: summaryAvatar, description: '按项目和时间核对群聊进展，生成有消息依据的日报和周报。' },
  general: { name: '飞梭', role: '通用执行', avatar: new URL('../../../../design-system/loom-lark/worker-icons/general.png', import.meta.url).href, description: '接手其他已授权的任务，需要你补充材料时会提醒你。' },
};

function profile(role: LoomSpecialist) {
  return Object.hasOwn(members, role.id) ? members[role.id] : { name: role.label, role: undefined, avatar: undefined, description: undefined };
}

export function AssignedWorker({ worker }: { worker: NonNullable<LoomTask['specialist']> }) {
  const member = profile(worker);
  return <small className="lv-fine lv-assigned-worker" title={member.description}>
    {member.avatar && <img alt="" src={member.avatar} width="20" height="20" />}
    {worker.assigned ? '执行' : '待分配'} · {member.name}
  </small>;
}

export function WorkerTeam() {
  const { data: snapshot, openTask } = useWorkspace();
  const [open, setOpen] = useState(false);
  if (!snapshot.workerTeam) return null;
  const active = snapshot.tasks.filter(task => task.specialist && task.status !== 'ended' && !task.outcome && !task.completed)
    .map(task => ({ task, state: taskState(task, snapshot.paused) }));
  const team = snapshot.workerTeam.map(role => ({ role, member: profile(role), jobs: active.filter(({ task }) => task.specialist?.id === role.id) }));
  const close = () => setOpen(false);
  return <>
    <button type="button" className="lv-btn lv-team-trigger" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <span className="lv-worker-stack" aria-hidden="true">{team.slice(0, 3).map(({role,member}) => member.avatar && <img key={role.id} alt="" src={member.avatar} width="23" height="23" />)}</span>
      {team.length} 位助手
    </button>
    {open && <Sheet title={team.length + ' 位专职助手'} eyebrow={['Worker Team', snapshot.workspace?.group?.name].filter(Boolean).join(' · ')}
      className="lv-team-sheet" onClose={close} actions={<>
        <span className="lv-fine">均受当前工作空间权限约束</span>
        <button type="button" className="lv-btn" onClick={close}>完成</button>
      </>}>
      <ul className="lv-worker-team">
        {team.map(({ role, member, jobs }) => {
          const status = jobs.find(job => job.state.tone === 'run')?.state ?? jobs[0]?.state;
          return <li key={role.id} className="lv-worker-row">
            <span className="lv-worker-avatar" aria-hidden="true">
              {member.avatar ? <img alt="" src={member.avatar} width="42" height="42" /> : member.name.slice(0, 1)}
              <i className={'lv-worker-dot' + (status?.tone === 'run' ? ' is-running' : '')} />
            </span>
            <div className="lv-worker-caption">
              <strong>{member.name}{member.role && ' · ' + member.role}</strong>
              {member.description && <p>{member.description}</p>}
            </div>
            <Pill tone={status?.tone}>{status?.label ?? '待命'}</Pill>
          </li>;
        })}
      </ul>
      {active.length > 0 && <details className="lv-worker-jobs"><summary>查看 Worker 的任务 <span className="lv-count">{active.length}</span></summary>
        {team.flatMap(({ member, jobs }) => jobs.map(({ task, state }) => <button type="button" className="lv-worker-task" key={task.id}
          onClick={() => { close(); openTask(task.id); }}>
          <span className="lv-worker-by">{member.name}</span><span>{task.title}</span><Pill tone={state.tone}>{state.label}</Pill>
        </button>))}
      </details>}
    </Sheet>}
  </>;
}

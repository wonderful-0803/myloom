import type { LoomGroupHistoryPage, LoomSnapshot, LoomSummary, LoomSummaryBoard, LoomTask } from '../../../../src/app/loom-types';
import type { WorkFrequency } from '../../../../src/work-frequency';
import { guideCopy } from './usage-guide-copy';

export const exampleGroup = { workspace: 'guide-workspace', installation: 'shared' as const, name: guideCopy.exampleGroup };
export const exampleGroups = { chats: [{ chatId: exampleGroup.workspace, name: exampleGroup.name }] };
export const exampleBoard: LoomSummaryBoard = { groups: [exampleGroup], delegations: [] };
export const exampleAt = '2026-11-20T08:40:00Z';
const timestamp = Date.parse(exampleAt);
const progress = '登录联调已通过。测试账号的导出权限待核对。';
const initialMessage = '请整理本周联调进展。' + progress;
const sourceId = 'guide-source';
const reportTaskId = 'guide-report-task';
const draftId = 'guide-draft';
const writer = { id: 'writing', label: '文案写作', assigned: true };
const task = { createdAt: timestamp, updatedAt: timestamp, completed: false, ruleIds: [], description: initialMessage,
  control: { mode: 'agent', revision: 1, pending: 0 } } satisfies Partial<LoomTask>;
const tasks: LoomTask[] = [
  { ...task, id: reportTaskId, title: '整理本周联调进展', summary: progress, status: 'ended', completed: true, specialist: writer },
  { ...task, id: 'guide-active', title: '撰写导出验收说明', summary: '已整理测试步骤，正在撰写。', status: 'open', executionState: 'running', specialist: writer },
  { ...task, id: 'guide-attention', title: '安排导出验收', summary: '请补充导出验收的开工时间。', status: 'open', awaitingDeadline: true },
];
const source = { id: sourceId, text: initialMessage, at: exampleAt, chat: exampleGroup.workspace, direct: false, actorName: '小林', observed: false };

export const exampleHistory: LoomGroupHistoryPage['messages'][number] = {
  ...source, id: 'guide-history', at: '2026-11-19T06:00:00Z', importedHistory: true,
  text: '本轮验收先核对登录，再验证测试账号导出。',
};
export function exampleSnapshot(mode: LoomSnapshot['mode'], workFrequency: WorkFrequency): LoomSnapshot {
  return {
    at: exampleAt, paused: false, mode, model: '',
    workspace: { mode: 'group', operator: 'example', revision: 1, historyAvailable: true, memoryAvailable: true,
      group: { chatId: exampleGroup.workspace, name: exampleGroup.name, masters: [] }, canManage: true, scopeFixed: true },
    automation: { revision: 1, maxWorkers: 2, timeoutSeconds: 0, workFrequency },
    connection: { name: 'Friday', appId: '', chats: [], cardsEnabled: false, draftsEnabled: false, mailProvider: '', health: [] },
    delivery: { mode: 'default', revision: 1, effectiveMode: 'feishu' },
    workerTeam: [writer, {id:'meeting',label:'录音纪要'}, {id:'research',label:'资料调研'}, {id:'data',label:'数据汇总'},
      {id:'summary',label:'日报周报'}, {id:'general',label:'通用执行'}],
    tasks, events: [
      { ...source, taskIds: [reportTaskId], decision: 'accept', workSignal: true },
      { ...source, id: 'guide-observed', observed: true, text: '下次把验收项也列出来。' },
    ],
    artifacts: [
      { kind: 'task', subject: reportTaskId, title: '本周联调总结', filename: '本周联调总结.docx', version: 1,
        body: progress + ' 下一步用测试账号复核导出。', at: exampleAt, author: 'agent', hash: 'bcd1a234', sources: [{ triggerId: sourceId, hash: 'fc89e012' }] },
      { kind: 'draft', subject: draftId, title: '验收准备清单', version: 1, body: '确认测试账号和可用的导出样本。',
        at: exampleAt, author: 'agent', hash: 'bb45a678', sources: [] },
    ],
    drafts: [{ id: draftId, title: '验收准备清单', at: exampleAt, status: 'ready' }],
    resultDeliveries: [], policyRevision: 1, delegations: [], rules: [], deliveries: [],
  };
}

export function exampleReport(cadence: LoomSummary['cadence']): LoomSummary {
  const period = { start: cadence === 'weekly' ? '2026-11-16' : '2026-11-20', end: '2026-11-20' };
  return {
    id: 'guide-report', delegationId: 'guide-delegation', cadence, groups: [exampleGroup], start: period.start, end: period.end,
    label: cadence === 'weekly' ? '项目周报（示例）' : '日报总结（示例）', createdAt: exampleAt, period,
    sources: [{ id: sourceId, group: exampleGroup.name, at: exampleAt, text: initialMessage }], unassigned: [],
    projects: [{ id: 'guide-project', name: '导出验收', group: exampleGroup.name, scope: exampleGroup, status: 'blocked', period,
      items: [
        { title: '登录联调', subproject: '登录联调', status: 'progress', text: '登录联调已通过。', next: '', evidence: [{ id: sourceId, text: '登录联调已通过。' }] },
        { title: '导出验证', subproject: '导出验证', status: 'blocked', text: '测试账号的导出权限待核对。', next: '开通权限后复核导出。',
          evidence: [{ id: sourceId, text: '测试账号的导出权限待核对。' }] },
      ],
    }],
  };
}

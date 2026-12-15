export const releaseCategories = [
  ['updates', '更新内容'],
  ['fixes', '修复内容'],
  ['improvements', '优化内容'],
] as const

export interface LoomRelease {
  version: `Loom_${number}.${number}.${number}`
  date: string
  updates?: readonly string[]
  fixes?: readonly string[]
  improvements?: readonly string[]
}

/** Add the next production release at the top. The workbench and its receipt share this version. */
export const loomReleases: readonly [LoomRelease, ...LoomRelease[]] = [
  {
    version: 'Loom_1.0.7',
    date: '2026-12-10',
    updates: ['个人看板可订阅飞书周报目录，归档历史周报，每周同步新增和更新，也可调整时间或手动同步。'],
    fixes: ['目录或周报表格暂时读不完整时，保留已归档的报告和人工编辑。'],
    improvements: ['可按日期查看各期周报、原始链接和同步状态。'],
  },
  {
    version: 'Loom_1.0.6',
    date: '2026-12-04',
    updates: ['新增受管 Codex 话题只读试点。试点成员可以在任务详情发起飞书授权，读取本人有权查看的话题文字。'],
  },
  {
    version: 'Loom_1.0.5',
    date: '2026-11-30',
    fixes: ['「总结上周进展」按北京时间的上一自然周取材。在原话题要求改得更简洁时沿用原周期。'],
    improvements: [
      'Friday 主动协助时参考同一话题里的原问题和相关回复，围绕当前讨论提炼要点，保留关键条件与分歧。',
      '群聊回复更自然。普通工作总结默认简洁，正式通知、公函等文书按用途使用正式措辞。',
    ],
  },
  {
    version: 'Loom_1.0.4',
    date: '2026-11-27',
    updates: [
      '项目进展可授权同步到飞书多维表格。在飞书中可查看同一期的项目、卡点和下一步。',
      '右上角新增全局搜索，可打开页面、任务、交付物和看板项目。',
      '左下角「Friday 工作台」新增「补读入群前历史」入口。',
    ],
    improvements: [
      '项目进展页可直接打开新版「导入周报」。支持拖拽文件、切换日报和周报，以及追加到已有看板。',
    ],
  },
  {
    version: 'Loom_1.0.3',
    date: '2026-11-26',
    updates: [
      '群管理员可在「设置 → 自主处理」选择低、中、高、极高四档工作频率。悬停「工作频率」可查看各档区别。',
    ],
    improvements: [
      'Friday 主动接单后，任务详情会显示当时的档位、介入理由和引用的群消息。',
    ],
  },
  {
    version: 'Loom_1.0.2',
    date: '2026-11-26',
    updates: ['任务详情可补充正文、文件或参考链接，并让 Friday 继续处理。接管后可写报告、修改要求或标记完成。'],
    fixes: ['修复绑定 Runner 的任务在 Worker 停止后仍卡在「正在移交」的问题。'],
    improvements: ['新任务仅在明确需要读取个人设备时使用 Runner。'],
  },
  {
    version: 'Loom_1.0.1',
    date: '2026-11-26',
    updates: ['工作台新增更新公告，可在「设置 → 关于」查看版本历史。'],
    fixes: ['飞书周报表格中的「跟进人」会按原表行填到对应项目的「负责人」列。'],
    improvements: ['项目名下方显示项目周期或该项目引用的周报日期区间。'],
  },
  {
    version: 'Loom_1.0.0',
    date: '2026-11-26',
    updates: [
      '个人看板支持按期导入飞书周报目录，汇总链接中的成员周报并保留原文依据。',
      '项目和子项目可整行编辑、补充依据和恢复拾序原文。',
    ],
  },
]

export const currentLoomRelease = loomReleases[0]
export interface LoomReleaseStatus { version: LoomRelease['version']; receiptKey: string; seen: boolean }

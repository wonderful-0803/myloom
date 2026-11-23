// Friday 首次引导的界面文案。顺序与实际操作流程一致。
export const guideCopy = {
  previewTitle: '引导体验', previewGroup: '工作群', pickExample: '选择示例群', exampleGroup: '产品体验群（示例）',
  previewGroupHint: '先选一个示例群，体验接入流程。', previewMode: '可以试选两种模式，体验中的选择仅在本次引导中生效。',
  purpose: 'Friday 可以从群讨论中发现工作，整理总结、汇总数据或查阅资料。',
  steps: [
    { title: '选择工作群', body: '先选一个你和 Friday 都已加入的群。' },
    { title: '决定 Friday 何时开工', body: '选择群里出现新需求时的处理方式。以后可以在「委托」中调整。' },
    { title: '在飞书群里试一次', body: '复制下面这条示例，在已接入的群里发一条新消息。Friday 会按该群的规则处理。' },
    { title: '找到工作进度和报告', body: '工作台和飞书话题对应同一项工作。你可以从下面任一入口继续。' },
  ],
  connected: '你的账号已有工作群。打开顶部导航的「工作空间」可以切换工作群。',
  member: '内测期间由应用管理员接入群，并选择可以发起和接管任务的成员。你可以先走一遍后面的流程。',
  alreadyConfigured: '这里可以试选两种方式，了解各自的效果。已有工作群的设置可在「委托」中调整。',
  preview: '先试选一种方式，接入工作群时再应用。',
  access: '这次接入默认仅你可以发起和接管任务。以后可在设置中添加同事。',
  observe: '仅观察', auto: '自动执行',
  observeResult: '新发现的需求记入「消息」，由你判断是否值得跟进。',
  autoResult: '符合已启用规则的需求会创建任务，完成后把报告发回原话题。',
  example: '帮我整理今天的进展，列出已完成和下一步。R1：已完成客户访谈。R2：明天核对销售数据。',
  copy: '复制测试消息', copied: '已复制', copyFallback: '请选中上方文字复制。',
  destinations: [
    { page: 'inbox', label: '消息', detail: '查看需求是否被识别，以及处理决定。' },
    { page: 'tasks', label: '任务', detail: '查看各群任务的进度，必要时暂停或接管。' },
    { page: 'library', label: '资料库', detail: '按来源群查找报告和其他交付物。' },
  ],
  next: '下一步', back: '上一步', skip: '跳过引导', register: '确认接入并继续',
  registering: '正在接入…', finish: '完成引导', reopen: '重新查看使用指南', progress: '首次使用',
} as const;

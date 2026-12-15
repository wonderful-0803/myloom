export const practicePages = ['workspaces', 'inbox', 'tasks', 'library', 'delegations', 'board', 'settings'] as const;
export type PracticePage = typeof practicePages[number];
export const isPracticePage = (page: string): page is PracticePage => practicePages.some(candidate => page === candidate);

export const guideCopy = {
  welcome: '跟着 Loom 做一次',
  purpose: '试着接入一个工作群，跟踪一条消息从接单到交付，再安排一次群聊周报。',
  simulated: '练习使用示例数据。',
  exampleGroup: '产品体验群（示例）',
  steps: {
    workspaces: {
      title: '接入工作群',
      detail: '点侧栏群名旁的「＋」，从 Friday 已加入的群中选择一个，设定仅观察或自动执行。共用 Friday 的群由应用管理员接入。',
      done: '在侧栏切换工作群。「今日聚焦」显示待处理事项和后台进度，点助手头像可看各自的分工和状态。',
      action: '选择示例群',
    },
    inbox: {
      title: '查看群消息的处理结果',
      detail: '在侧栏底部的「Friday 工作台」打开「群消息」。试着用「已关联任务」筛选，再点开一条任务。管理员可从同一菜单补读入群前历史，供后续任务和记忆参考。',
    },
    tasks: {
      title: '跟进任务进度',
      detail: '「任务」汇总所有已授权工作空间的任务，列表会标注来源群。切到「需要处理」，看看哪项工作还需要你补充时间或资料。',
    },
    library: {
      title: '查交付物、原件和记忆',
      detail: '点开示例交付物查看版本，切到「来源原件」查看引用。打开「记忆」可切换当前群的工作状态和仅本人可见的偏好。',
    },
    delegations: {
      title: '安排一条定时委托',
      detail: '从「Friday 工作台 → 管理持续委托」进入，点「新建委托 → 群聊总结」。勾选示例群，选择日报或周报，可展开「修改时间」。',
      done: '模拟委托已保存。下一步去「个人看板」查看示例报告。',
    },
    board: {
      title: '在个人看板查看报告',
      detail: '日报和周报按项目、子项目显示进展、卡点和下一步。点「依据」查看原消息。正式使用时可导入周报，也可从右上角「… → 群聊总结」安排定时报告。',
    },
    settings: {
      title: '调整 Friday 的工作方式',
      detail: '从侧栏底部打开「偏好设置」。在「自主处理」试一下工作频率的四个档位。右上角「搜索」也能找到功能和已授权的任务、交付物。',
    },
  },
  openPage: {
    workspaces: '去今日聚焦', inbox: '去群消息', tasks: '去任务', library: '去资料库',
    delegations: '去持续委托', board: '去个人看板', settings: '去偏好设置',
  },
  memories: {
    workspace: { title: '群里约定的验收步骤', category: '决定', text: '登录联调通过后，先核对测试账号权限，再验收导出。',
      detail: '群工作空间记忆保存本群的决定、约束和待办。' },
    personal: { title: '总结时先写结论', category: '文案写作', text: '工作总结先给结论，再列下一步。',
      detail: '个人私有记忆只对本人可见，可在相关个人任务中使用。' },
  },
  start: '开始练习', skip: '跳过引导', previous: '上一步', finish: '完成引导', reopen: '重新查看使用指南',
} as const;

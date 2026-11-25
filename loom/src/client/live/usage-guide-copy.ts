export const practicePages = ['workspaces', 'inbox', 'tasks', 'library', 'delegations', 'board', 'settings'] as const;
export type PracticePage = typeof practicePages[number];
export const isPracticePage = (page: string): page is PracticePage => practicePages.some(candidate => page === candidate);

const sampleTask = '整理本周联调进展';

export const guideCopy = {
  welcome: '跟着 Loom 做一次',
  purpose: '先接入一个示例群，看看消息怎样变成任务和交付物。接着安排一次定时总结，了解从哪里看报告、调整设置。',
  simulated: '练习使用示例数据，只在本次练习中生效。',
  exampleGroup: '产品体验群（示例）',
  workspace: {
    overview: '从这里切换工作群，查看当前群的后台任务、最近消息和 Worker 状态。有接入权限时，可以添加或管理工作群。',
    title: '接入群聊机器人',
    invite: '实际接入时，先在飞书群的机器人列表添加 Friday。内测期间，工作群由应用管理员接入。',
    choose: '打开「管理接入群」，选择示例群和处理方式，再尝试接入。',
    done: '出现「监听就绪」后，到「消息」看看 Friday 收到的群消息和处理结果。',
  },
  delegation: {
    title: '安排一条定时委托',
    choose: '点「新建委托 → 群聊总结」，选择周期和工作群。展开「修改时间」可设置生成时间。',
    done: '定时总结到点生成。接下来去「个人看板」看看生成后的样子。',
  },
  openPage: {
    workspaces: '去工作空间', inbox: '去消息页', tasks: '去任务页', library: '去资料库',
    delegations: '去委托页', board: '去个人看板', settings: '去设置页',
  },
  examples: {
    inbox: {
      title: '看懂一条群消息的处理结果',
      overview: '查看当前工作群里 Friday 已接收的消息，以及每条消息的处理结果。用「已关联任务」找已接单的消息，用「仅观察」看尚未自动开工的需求。',
      section: '消息示例',
      entries: [
        ['已关联任务', `“请${sampleTask}。” Friday 已把这条消息关联到一项任务，可从「任务」查看进度。`],
        ['仅观察', '“下次把验收项也列出来。” Loom 记录了这条消息，当前未创建任务。'],
        ['历史消息', '群接入后，工作空间管理员可点「补读历史」，选择要补读的时间段。Friday 能看到的入群前消息会显示在「历史消息」中，供之后的任务使用。'],
      ],
    },
    tasks: {
      title: '看进度和需要你处理的事项',
      overview: '在这里看所有已授权工作空间的任务，按群名搜索，或用「进行中」「需要处理」「已完成」筛选。',
      section: '点开一条示例任务',
      entries: [
        [sampleTask, '进行中 · 已整理消息依据，正在撰写报告。打开实际任务可查看处理步骤。'],
        ['需要处理', '等待你补充交付时间或资料的任务会出现在这里。任务详情也提供可用的暂停、继续和接管操作。'],
      ],
    },
    library: {
      title: '找报告、草稿和来源',
      overview: '资料库汇总已授权工作空间的交付物、草稿和来源资料。按群名或标题搜索，打开产物可查看版本与依据，并下载可下载的文件。',
      section: '资料库示例',
      entries: [
        ['交付物 · 本周联调总结.docx', '本周已完成登录联调。导出权限待核对，下一步是用测试账号复核。'],
        ['来源资料与草稿', '「来源资料」可查报告引用的消息或附件，「草稿」可查看待确认的内容。'],
        ['个人记忆', '从资料库的「个人记忆」标签查看和管理 Loom 记下的个人偏好。'],
      ],
    },
    board: {
      title: '查定时总结和项目进展',
      overview: '每份已配置的日报或周报委托会在个人看板里有自己的入口。选择看板和统计周期，就能查看当期报告。',
      section: '个人看板示例',
      entries: [
        ['联调项目 · 有卡点', '本期已完成登录联调。测试账号缺少导出权限，开通后将验证导出。'],
        ['查看依据', '在实际报告里可以展开子项目，查看消息依据，也可以编辑项目进展。'],
      ],
    },
    settings: {
      title: '检查连接和调整工作方式',
      overview: '到「设置」查看机器人与群的连接情况、调整运行范围和检查交付。可修改的内容取决于你在当前工作空间的权限。',
      section: '按用途找设置',
      entries: [
        ['运行模式', '查看当前工作空间的运行范围。管理员可在这里管理任务授权成员。'],
        ['机器人与连接 · 监听与服务', '查看 Friday 是否已绑定、各群接收消息的范围和服务状态。'],
        ['产物交付', '查看交付方式和最近的飞书发送回执。'],
        ['通用', '随时从这里重新查看使用指南。'],
      ],
    },
  },
  start: '开始练习', skip: '跳过引导', previous: '上一步', finish: '完成引导', reopen: '重新查看使用指南',
} as const;

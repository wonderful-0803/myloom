# Worker 能力装配

公司版的“办公场景”描述的是任务路由与交付方式，不是 DSH Worker 的工具上限。Worker 继续使用 DSH 的 AgentLoop 和已审核的 Worker preset；Loom 只在任务边界上增加授权、资源范围和结果验收。

当前 Worker preset 保留这些原生能力：

- `web_search`、`web_fetch`：公开资料检索与网页读取；
- `read`、`read_image`、`glob`、`grep`、`write`、`edit`：任务环境中的文件和图片处理；
- `bash`、`job_output`、`job_list`、`job_kill`：受 DSH sandbox 和任务目录限制的命令执行与后台作业；
- `skill`、`todo_write`、PTC 运行时和已登记的子任务控制工具；
- Loom 自己的 `orchestrator_read`、`orchestrator_artifact`、`orchestrator_report` 等任务工具。

## 能力目录

Worker 现在会为每项能力生成一份可审计的 manifest。旧配置只填写 `effect` 和 `description` 时仍然有效，解析后补齐以下字段：

- `version`：能力契约版本，当前内置能力为 `1`；
- `executor`：`native`、`runner` 或 `connector`，说明调用落点；
- `resources`：能力涉及的受控资源标签；
- `timeoutMs`、`maxOutputBytes`：可选的时间和结果预算；
- `requiresGrant`：是否需要额外资源／外部副作用授权。

Worker 调用 `orchestrator_capabilities` 时同时返回实际可见工具和完整声明目录。声明目录不等于授权，实际调用仍经过当前 preset、任务目录、连接器策略和租约检查。这样可以把“当前 Worker 会什么”和“本次任务能用什么”分开显示，也为后续按场景装配能力保留稳定契约。

`src/state/native.ts` 在 Worker 建立时装配 `WorkerCapabilities`。每次工具调用都要同时通过：当前 Agent 的 DSH 工具可见性、当前 permission preset、任务目录／读取根校验、Loom 任务授权和租约校验。外部写入类插件不能因为出现在 Skill 文本中就获得权限，必须提供 connector policy；调用会先写入 operation ledger，结果未知时任务保持核查状态，不自动重放。

本地文件和 Shell 使用任务专属工作目录，不能读取数据库、凭据或其他群的目录；`workspace-write` 仍由 DSH sandbox 执行，Loom 侧补充 canonical path 校验。网页检索不需要把联网权限误当成文件或外部写入权限。缺少网页、GitHub 或其他连接器时，Worker 必须提交 `blocked`／`waiting`，不能把“没有取得证据”的限制说明提交为 `ready`；研究类任务在完成前还要留下实际外部读取证据。

这轮实现位置：

- `src/state/worker-capabilities.ts`：原生能力清单、工具调用门禁、插件资源策略和研究证据；
- `src/state/worker-sandbox.ts`：任务路径 containment 和受限进程参数；
- `src/state/native.ts`：Worker preset 装配、工具执行回执和完成验收；
- `tests/state-contract/worker-capabilities.spec.ts`：能力表、路径逃逸、提权参数、外部连接器和 Linux sandbox 验收。

远程 Runner 的只读能力目录已增加 `fs.stat`。它只返回授权文件的相对路径、字节数和修改时间，不读取文件正文，也不改变现有 `fs.read`、`fs.glob`、`fs.grep` 的许可边界。实现位于 `src/execution/protocol.ts`、`src/execution/runner/files.ts`、`src/execution/company.ts` 和 `src/state/native.ts`，Runner grant 必须显式包含 `fs.stat`。

2026-11-16 AI 盒子部署 release `20261116-worker-capabilities-9d74e67b`。服务、Feishu consumer 和 LAN 工作台重启后就绪；实际 profile 检查确认 Worker preset 含网页、文件、Shell、job、Skill、todo、subagent 相关 DSH 插件。未发送新的群消息，原群／任务／产物记录保持不变。

## 工作空间的 Worker Team

公司版由 Router 先按群规则与授权接单。每个 Ticket 使用原有的一个 DSH Worker Session。进入队列时，工作台展示预计分工。后台首次获得这个 Ticket 的执行租约时，在同一 StateStore 事务中保存专职角色和插件版本。服务重启、重投、原线程补充要求或交还助手时，复用已经分配的角色。

| Worker | 处理内容 | 挂到本次 DSH 会话的能力 |
| --- | --- | --- |
| 文案写作 | 文案、公告稿、工作总结 | 按受众写可直接使用的正文，审阅字数、占位符、套话和连接词；定稿交付可编辑的 Word 文档 |
| 转录与会议纪要 | 经确认的录音、文字会议记录 | 文字材料直接整理。录音任务另挂 `orchestrator_transcribe_recording`，复用既有 ASR 授权、逐页转录稿与纪要验收 |
| 资料调研 | 来源查阅、研究问题 | 使用现有授权检索工具，核对来源、日期和证据缺口 |
| 数据汇总 | 统计、聚合、数据分析 | 使用现有授权计算工具，核对单位、排除项、合计与复算方法 |
| 通用执行 | 其余已接单任务 | 按任务授权选用现有原生能力 |

角色登记见 `src/worker-team.ts`。公司版由 `src/state/native.ts` 装配并用 StateStore 保存绑定，独立个人版由 `src/app/sessions.ts` 装配并用本地任务库保存绑定。个人版的忙闲状态读取 DSH 活动会话及仍在占用执行名额的后台工作。新角色实现 `setup`，可以挂载专职工作说明和具备输入 schema 的工具。工具只在该任务回合注册，退出时释放。涉及业务资料、外部写入或设备的工具须接入对应的资源授权与操作回执。升级时需要保留已有任务的绑定版本或显式迁移。角色选择依据已接单的标题、规则和任务范围。必要时参考原始请求的首行，已绑定的录音优先。

工作空间成员按角色 ID 显示头像和名字。文案叫阿墨，会议叫回声，调研叫知微，数据叫九章，通用执行叫飞梭。头像和名字支持悬停、键盘聚焦和点按查看分工；下方的任务可直接打开。角色名和说明维护在 `loom/src/client/live/WorkerTeam.tsx`，头像来自 `design-system/loom-lark/worker-icons/`。

工作空间面板与任务列表使用同一个授权快照。面板只列本群尚未结束的任务，任务标题直达原任务。执行中取自仍有效的 Session 租约，暂停、接管、阻塞与完成取自任务状态。升级前已经结束且没有角色绑定的任务保留原记录。

### 文案定稿与交付

阿墨写通知、公告和总结时默认给精简版。开头先说结论、决定或读者要做的事，每段围绕一个结论，按事项先后或依赖组织。共用字段的待办、选项和数字对比用表格。用户要求详写时，保留完整的依据、条件和解释。回声、知微和九章在写纪要、调研报告与数据说明时也使用这套写作要求。

写作指令和审阅提示位于 `src/worker-team.ts`。阿墨的审阅工具会提示重复段落、可能混入多个结论的长段、适合用表格的并列项，以及空泛用词和过密的连接词。提示用于指导审稿，篇幅由用户的要求和事实需要决定。定稿出现可识别的助手客套话、内部工具自查、写作说明或 Markdown 表头分隔行错误时，报告工具会退回给当前 Worker 重写。

`src/state/native.ts`（公司版）和 `src/app/tools/executor.ts`（个人飞书任务）根据已绑定的角色生成 DOCX。模型只提交正文也会生成附件。Word 中的标题、段落和列表可编辑，Loom 同时保留正文供预览。飞书交付读取已保存版本的附件字节，遵循既有任务权限、暂停和交付设置。用户选择仅保存时，文件留在 Loom。个人版仅保存到本机的 Codex 日报沿用 Markdown。

隔离验收可用 `scripts/smoke-dsh-office.mjs --harness-root <新版绝对路径> --seed-harness-root <旧版绝对路径> --scenario restart --sample-docx <新文件绝对路径>`，并设置指向专用测试数据库的 `LOOM_DSH_B5_DATABASE_URL`。它让旧版开工、新版续写，并检查重新启动后的投递次数。使用 `--live --scenario restart --sample-docx` 可以让已配置的模型根据虚构材料写通知，保留发往模拟飞书的原始附件用于校阅。

### 插件库调研

- **会议转写**。可借鉴本地语音识别和发言人区分。该插件的录音入口依赖桌面交互，Loom 的群附件仍走既有的原线程确认流程。[dsh-meeting-room](https://deepseek.club/plugins/dsh-meeting-room)
- **内容创作**。脚本、配图和分镜适合扩展写作 Worker。作者标注最低 Harness 版本为 0.2.1-rc.5，本轮将公司运行时升级至该版本。[自媒体工作台](https://deepseek.club/plugins/dsh-media-desk)
- **研究资料**。支持查询本机文献库和笔记、引用已有论文。用于公司版时，需要把可读取的资料库限定在本次任务获准访问的设备或项目。[Agentero 论文阅读](https://deepseek.club/plugins/agentero-dsh)

本版交付内置会话插件。上述三个社区插件仅完成目录和作者说明调研，尚未做兼容及权限验收。

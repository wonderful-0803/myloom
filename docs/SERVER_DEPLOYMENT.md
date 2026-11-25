# Loom 公司一体机试点部署

## 2026-11-25 个人看板导入周报

北京时间 18:05，AI 盒子启用 `20261125-report-import-9bc0e1b458`。个人看板可导入本地 TXT、Markdown、DOCX 或经本人授权的飞书新版文档，拾序整理后生成独立的私人看板。[导入方式及飞书权限](MULTI_GROUP.md#导入已有报告)

后端 1798 项通过、4 项跳过，前端 45 项通过。盒子核对了 77 个发布文件、7 份 DSH 恢复契约和 6 个在用群的监听续接，并用合成 Markdown 验证了导入、去重和本人可见。HTTPS 飞书登录跳转正常，匿名导入接口返回 401。真实飞书文档的授权和读取待使用者验证。回滚版本为 `20261125-meeting-workspace-6135616560`，数据库备份与核验回执位于盒子 `/var/lib/loom/company/backups/20261125-report-import-9bc0e1b458/`。

## 2026-11-25 录音纪要与工作空间布局

北京时间 17:15，AI 盒子启用 `20261125-meeting-workspace-6135616560`。录音纪要校验正文并固定交付可编辑的 DOCX。桌面工作空间采用双栏，手机端采用单列。隔离回归 39 项、前端 45 项通过，Chromium 复验了桌面与手机布局和主要入口。盒子用合成纪要验证了 Word 的生成和文件名。

已核对 20 个发布文件及 7 份原生恢复契约。Friday 恢复 6 个在用群的监听，保留 1 个定时开工事项与 5 个定时总结排程。HTTPS 飞书授权入口与受保护接口已核验。真实飞书录音在新版上的交付待业务验收。回滚版本为 `20261125-numbered-brief-e06e2fa938`，备份与核验回执位于盒子 `/var/lib/loom/company/backups/20261125-meeting-workspace-6135616560/`。

## 2026-11-25 委托列表

北京时间 16:49，AI 盒子启用前端 `20261125-delegation-list-991006a290`。委托页按设计稿分组展示持续委托和群聊总结。详情沿行内展开，编辑和启停留在行尾。自主处理位于「设置 → 自主处理」，录音诊断位于「设置 → 监听与服务」。

前端 45 项测试通过，Chromium 使用合成资料验证了桌面与窄屏布局、键盘展开、编辑、启停、个人看板跳转及权限。已核对 14 个前端文件，Friday 持续连接。旧入口保存在盒子 `/var/lib/loom/company/backups/20261125-delegation-list-991006a290/index.html.previous`。

## 2026-11-25 补读历史入口

北京时间 16:29，AI 盒子启用前端 `20261125-history-entry-bbe46d2d21`。已授权成员点「补读历史」可看到当前群的工作空间管理员，并可进入已补读消息。群管理员继续通过该入口选择时间范围并发起补读。

前端 44 项测试通过，Chromium 验证了两种角色、键盘关闭及窄屏布局。SQLite 和隔离 PostgreSQL 确认成员权限及历史重放边界。部署核对 14 个前端文件，Loom 与 Friday 持续运行。旧入口保存在盒子 `/var/lib/loom/company/backups/20261125-history-entry-bbe46d2d21/index.html.previous`。

## 2026-11-25 群聊精简汇报分点

北京时间 16:23，AI 盒子启用 `20261125-numbered-brief-e06e2fa938`。群聊精简汇报按类别逐行编号，正文限 2–4 条、110 字，飞书原话题使用保留换行的纯文本交付。合成材料经真实模型得到 3 条共 106 字，飞书 CLI 预演确认了消息类型和换行。SQLite／PostgreSQL 相关回归通过，上线后 Friday 就绪，6 个在用群恢复监听。

回滚版本为 `20261125-group-brief-bbdf6616df-r2`，数据库备份与核验回执位于盒子 `/var/lib/loom/company/backups/20261125-numbered-brief-e06e2fa938/`。

## 2026-11-25 群聊精简汇报与自动录音纪要

北京时间 16:14，AI 盒子启用 `20261125-group-brief-bbdf6616df-r2`。核对 26 个发布文件、8 份启动配置和 7 份 DSH 恢复契约。Friday 就绪，6 个在用群恢复监听，保留 1 个定时开工事项和 5 个定时总结排程。HTTPS 工作台登录跳转与匿名请求权限校验通过。

「群聊精简汇报」由阿墨处理，自动录音由工作空间模式控制。真实模型使用虚构验收话题复核了首条消息仅作上下文、进展回复命中精简汇报。真实飞书原话题交付由使用者发起验收。程序回滚点为 `20261125-work-signals-230a596be6`，数据库备份及核验回执位于盒子 `/var/lib/loom/company/backups/20261125-group-brief-bbdf6616df-r2/`。

## 2026-11-25 通用工作信号与显式分派

北京时间 15:43，AI 盒子启用 `20261125-work-signals-230a596be6`。明确 @ 的清楚请求可在办公规则之外分派。无 @ 且无匹配规则的明确需求出现在「消息 → 工作信号」。SQLite 和隔离 PostgreSQL 验证通用任务经 DSH 适配层交付、信号去重、群成员权限和无匹配规则的信号不会排程。用真实模型对三条合成消息验证了显式接单、待授权信号和闲聊过滤。前端 45 项测试通过。

切换后 6 个在用群恢复监听，保留 1 项定时开工和 5 项总结排程。此项更新按之后进入的消息生效。回滚版本为 `20261125-group-history-821cb046af`，数据库备份和核验回执位于盒子 `/var/lib/loom/company/backups/20261125-work-signals-230a596be6/`。

## 2026-11-25 群历史补读和分页

北京时间 15:28，AI 盒子启用 `20261125-group-history-821cb046af`。新群工作空间「最近消息」提供补读入口。「消息 → 历史消息」按本群授权分页查看，使用引导也介绍了入口。SQLite 与隔离 PostgreSQL 的历史及多群专项共 32 项通过，前端 44 项通过，Chromium 验证范围提交、补读完成后跳转及加载更早的记录。真实群的入群前可见范围以飞书返回为准，本次切换未执行真实群补读。

核对 17 个发布文件与 7 份 DSH 恢复契约。6 个在用群恢复监听，原有待定时开工事项及总结委托排程保留。回滚版本为 `20261125-guide-round3-51d1c05137`，数据库备份和核验回执位于盒子 `/var/lib/loom/company/backups/20261125-group-history-821cb046af/`。

## 2026-11-25 七页使用引导

北京时间 15:17，AI 盒子启用前端版本 `20261125-guide-tour-b0c81acb20`。引导依次介绍工作空间、消息、任务、资料库、委托、个人看板与设置，包含接入示例群和安排定时总结两段操作。沿用第三轮完成回执，已完成的账号可从设置重新查看。前端 43 项测试通过，Chromium 验证七个页面、两次模拟提交、返回前一步、按账号完成和窄屏显示。

前端 14 个文件已核对摘要，Loom 后端进程与 Friday 群监听持续运行。回滚入口文件、资源清单和核验回执位于盒子 `/var/lib/loom/company/backups/20261125-guide-tour-b0c81acb20/`。

## 2026-11-25 页面内引导重新发放

北京时间 15:11，AI 盒子启用 `20261125-guide-round3-51d1c05137`。第三轮覆盖所有工作台账号，沿用工作空间、委托两段模拟练习。本轮完成或跳过后按飞书账号记一次回执，前两轮的 6 条回执保留。

SQLite 和隔离 PostgreSQL 核验上一轮已完成的账号会看到第三轮、新回执可跨进程复用，以及不同账号隔离。Chromium 核验旧轮次浏览器记录、两段练习、刷新后不重复弹出和手动回看。切换后 6 个在用群恢复监听，保留 1 个待定时开工事项及 5 个总结排程。回滚版本为 `20261125-guide-round2-447f2715f3`，数据库备份和核验回执位于盒子 `/var/lib/loom/company/backups/20261125-guide-round3-51d1c05137/`。

## 2026-11-25 页面内使用引导

北京时间 15:07，AI 盒子启用前端版本 `20261125-guide-practice-d4103a6dba`。引导带用户到「工作空间」模拟接入群，再到「委托」模拟安排群聊总结，沿用第二轮的完成回执。前端 43 项测试通过。Chromium 用示例数据验证了两个页面的操作、回到原页、账号回执和窄屏布局。

先发布带内容摘要的资源，再原子替换 `index.html`，核对 14 个文件的摘要。Loom 进程与群监听继续运行，Friday 就绪，HTTPS 飞书授权及引导接口的访问控制通过核验。回滚入口文件、资源清单及核验回执位于盒子 `/var/lib/loom/company/backups/20261125-guide-practice-d4103a6dba/`。

## 2026-11-25 首次使用引导第二轮

北京时间 14:31，AI 盒子启用 `20261125-guide-round2-447f2715f3`。工作台使用独立引导状态接口，以入口应用、租户、飞书 open_id 和当前轮次保存完成回执。个人空间、已有工作空间及列表暂时不可用的入口均检查本轮引导。旧轮次的 4 条回执保留。

SQLite、隔离 PostgreSQL 和 Chromium 验证旧轮次兼容、不同账号隔离、完成后刷新或换浏览器、WebView 本地存储不可用及手动回看。后端 1786 项、前端 43 项通过。切换后 6 个在用群恢复监听，切换时尚未到期的排程通过核对。HTTPS 工作台返回飞书登录跳转，引导接口要求已登录。

回滚版本为 `20261125-project-progress-fff7386c55`。核验回执及数据库备份位于盒子 `/var/lib/loom/company/backups/20261125-guide-round2-447f2715f3/`。

## 2026-11-25 个人看板与项目进展

北京时间 14:17，AI 盒子启用 `20261125-project-progress-fff7386c55`。新版工作台包含看板切换高亮、单个看板删除、卡点概览、可展开的项目明细、进展编辑，以及定时总结的任务状态联动。前端 40 项测试通过，并在 Chromium 验证看板切换、删除、排序、子项目展开、编辑、窄屏和深色模式。看板删除和运行状态在 SQLite 与隔离 PostgreSQL 验证通过。

切换前备份 PostgreSQL 并检查备份目录，核对 79 个发布文件、8 份启动配置和 7 份 DSH 恢复契约。切换后六个在用群重新取得监听租约，保留一个已排程的开工任务和五个定时总结排程。DSH 沿用 `0.2.1-rc.5`。盒子内部就绪检查通过，局域网 HTTPS 入口返回登录跳转，匿名看板和委托状态 API 返回 401。

回滚版本为 `20261125-shixu-focus-c31bc89e66`。核验回执及数据库备份位于盒子 `/var/lib/loom/company/backups/20261125-project-progress-fff7386c55/`。

## 2026-11-25 拾序与日报周报精简

北京时间 11:21，AI 盒子启用 `20261125-shixu-focus-c31bc89e66`。工作台和 Friday 就绪，六个在用群已续接监听，切换前的一个定时开工记录仍在队列。已核对 79 个发布文件、8 份启动配置和 7 份原生恢复契约。回滚点为 `20261125-timed-start-26f15c1147`，核验回执和数据库备份保存在盒子 `/var/lib/loom/company/backups/20261125-shixu-focus-c31bc89e66/`。

SQLite 及隔离 PostgreSQL 回归通过 1784 项，前端 40 项通过。Chromium 验证四列、短进展、子项目展开和独立证据。真实 DSH rc.5 与 `deepseek-v4.1-flash-1017` 使用六条合成消息完成三次模型调用，正确拆分母项目、续接唯一子项目、更新解除的卡点，并保留同名未归属消息供确认。数据库重启复用了同一份报告。本轮真实群验收由使用者发起。

## 2026-11-25 定时开工修复

北京时间 10:55，AI 盒子启用 `20261125-timed-start-26f15c1147`。群任务收到明确开工时刻后保留为「待定时执行」，由持久队列到点启动。任务材料的时间范围仍由即时任务流程处理。SQLite、隔离 PostgreSQL 和 Chromium 已覆盖提前领取、重启恢复、原话题交付、时间范围识别和北京时间输入。本轮后端 1784 项和前端 40 项通过。

已核对 79 个发布文件、7 份启动配置、HTTPS 入口以及五个在用群的监听续接。原数据库和恢复契约沿用。旧版本、数据库备份和验收回执见盒子 `/var/lib/loom/company/backups/20261125-timed-start-26f15c1147/`。本轮的真实群到点执行待重新验收。

## 2026-11-25 交付时间追问与拾序

北京时间 09:27，AI 盒子启用 `20261125-shixu-5a9beffcee-r2`。79 个发布文件及 7 份启动配置的程序引用已核对。Loom、HTTPS 网关和 Friday 均就绪，五个在用群重新取得监听租约，消息游标已推进。工作台飞书授权入口返回 302，个人看板匿名请求返回 401。DSH 继续使用 `0.2.1-rc.5`，沿用原 PostgreSQL 和原生恢复契约。

首轮切换把一个已解散群的旧租约算作恢复条件，触发回退。飞书确认该群已经解散后，重试以仍在用的群为验收范围，保留已有登记和历史。程序回滚点为 `20261124-workspace-memory-91076772c1`。PostgreSQL 备份、旧启动配置与验证结果保存在盒子 `/var/lib/loom/company/backups/20261125-shixu-5a9beffcee-r2/`。

用测试群里的虚构事项验收 Friday 在原话题追问、明确回复后执行、结果回原话题。另用「委托 → 群聊总结 → 日报」安排当日的下一次生成，检查「个人看板」上的分项目状态和消息依据。真实群业务验收由使用者发起。功能与隔离验收见 [交付时间与个人看板](MULTI_GROUP.md#交付时间与个人看板)。

## 2026-11-24 工作空间记忆

上海时间 14:10，AI 盒子启用 `20261124-workspace-memory-91076772c1`。工作空间记忆通过 `LOOM_WORKSPACE_MEMORY_SPACES` 对三个获授权的群工作空间显式启用。三处分别挂载记忆、重新取得飞书订阅租约并推进消息游标。已核对 78 个发布文件的摘要和四个原生恢复契约。飞书登录入口返回 302，匿名请求工作空间记忆和个人记忆均返回 401。

DSH 继续使用 `0.2.1-rc.5`。停机后只更新 Router 和 Worker 的压缩后端以及对应的契约摘要，会话和业务记录沿用现有数据库。压缩增强只用于启用这项功能的群会话。回滚基准为 `20261121-memory-480796a06f`，原私有配置、恢复契约和验收记录保存在盒子 `/var/lib/loom/company/backups/20261124-workspace-memory-91076772c1/`。

本轮用合成群聊、隔离 PostgreSQL 和真实 DSH 复验自动压缩及记忆管理，并用 `deepseek-v4.1-flash-1017` 复验重启去重、跨群隔离和新 Session 的实际召回。上线检查使用既有群的订阅状态，真实群的自动压缩留待自然触发。使用入口为「工作空间 → 工作空间记忆 → 查看记忆」。

## 2026-11-21 个人记忆界面

上海时间 16:26，飞书工作台上线 `web-memory-ui-948c300df46c`。个人记忆页以列表为主，支持搜索、状态筛选和详情抽屉，添加线索用弹窗，个人任务和飞书私聊各有折叠入口。发布前通过前端类型检查、38 项测试和构建，并用合成数据在不同尺寸及深浅色下走查交互。

发布时先上传带版本的资源，再原子切换入口。已核对 13 个前端文件、HTTPS 登录入口和个人记忆接口的登录校验。Loom 进程与三个现有群的监听租约持续有效。旧入口和校验记录保存在盒子 `/var/lib/loom/company/backups/web-memory-ui-948c300df46c/`。

## 2026-11-21 个人记忆与飞书私聊

上海时间 16:13，AI 盒子启用 `20261121-memory-480796a06f`。已核对 77 个发布文件的摘要、机器人就绪状态，以及三个在用群的监听续接与历史游标。匿名访问个人记忆 API 返回 401。程序回滚点为 `20261121-editorial-bfa4e35ba6`，验证记录位于盒子 `/var/lib/loom/company/backups/20261121-memory-480796a06f/verification.json`。

工作台的「资料库 → 个人记忆」可管理沉淀和引用记录。首次从 Friday 私聊委托前，本人先在同页开启私聊接入。恢复 SQL 快照时保留当前 `/var/lib/loom/company/groups/personal-memory-privacy/`。隔离 PostgreSQL、真实 DSH rc.5、真实模型和模拟飞书已通过完整链路，真实员工账号的私聊收发留待在线验收。[用法与验证](LOOM_SUPERAGENT_EXTENSION_DESIGN.md#接入日常工作流)

## 2026-11-21 办公文档写作

上海时间 15:15，AI 盒子已切换至 `20261121-editorial-bfa4e35ba6`。工作台通过就绪检查，三个在用群重新取得订阅并补齐消息游标。程序回滚点为 `20261120-copy-docx-48096ef278`。

抽查了现有工作空间的四份 Word 产物。文案、纪要、调研和数据 Worker 采用默认精简的写作指令，阿墨在定稿时会退回无法渲染为表格的常见 Markdown 格式错误。隔离 PostgreSQL 上的回归共 1764 项通过、4 项跳过。真实模型用虚构资料生成默认版与详版，分别为 1 页和 2 页，待办均生成可编辑的 Word 表格，两组在模拟飞书中各交付一次。默认版仍有少量句意重复，详版中模型仍可能把待办推演为放行条件，语言规则不能代替事实复核。

## 2026-11-20 Worker Team 成员头像与名字

AI 盒子工作台已加载前端 `web-worker-portraits-25f51b8c7c61`。发布时核对了入口与 12 个静态资源的摘要，工作台进程持续运行，机器人连接就绪。前端 38 项测试通过，另用 Chromium 在桌面和手机宽度核对五张原图、悬停、键盘聚焦、点按开关、切群和打开原任务。旧入口保存在 `/var/lib/loom/company/backups/web-worker-portraits-25f51b8c7c61/index.html`。

## 2026-11-20 Harness 升级与文案交付

上海时间 14:32，AI 盒子工作台已运行 `20261120-copy-docx-48096ef278`。DSH 从 `0.2.1-rc.3` 切到同系列的 `0.2.1-rc.5`。核对了 systemd 运行进程的 Harness 路径、应用解析出的包版本及四个空间的恢复契约。三个在用群重新取得订阅并推进了消息游标，工作台和机器人就绪。

运行时在 `20261120-harness-rc5-e6747dc1f6/harness`。当前 release 的应用依赖和 systemd 启动参数都指向这套包，清理旧 release 时须保留该目录。仅回退文案改动时可回到 `20261120-harness-rc5-e6747dc1f6`；退回 rc.3 还需要同时恢复版本契约、私有配置、profile 依赖链接及 systemd 的原启动参数。原程序为 `20261120-worker-team-babe71fe6c`。

这次迁移先停止源与计算，在每个明确登记的空间用 StateStore 事务调用 `migrateHarnessVersion`。它比较完整的旧契约，拒绝在计算仍持有工作区或作业时更新，仅变更 Harness 版本并写入变更记录。同一迁移可以重试。常规启动仍拒绝与库中契约不一致的运行时。旧版开始的合成任务已在新版恢复并只投递一次，另用 rc.5 验证了接管交还、模型选择和意外退出恢复。

后端回归 1763 项通过、4 项跳过。实际模型使用虚构消息完成试用通知，模拟飞书收到一个可编辑的 DOCX，重新启动后未重发。样件已在本机修改、保存、重新打开并渲染校阅。生产验证止于群监听与服务就绪，真实群内收件待实际业务消息触发。[文案实现与复测](WORKER_CAPABILITIES.md#文案定稿与交付)

## 2026-11-20 工作空间 Worker Team

上海时间 14:12 已在 AI 盒子启用 `20261120-worker-team-babe71fe6c`。签入飞书后从「工作空间 → Worker Team」查看分工。上线时修正了发布检查对已解散群短期租约的识别。三个在用群均已取得新的订阅租约并推进消息游标，服务及机器人就绪。上一版本 `20261120-names-4d6b2b3963` 保留为程序回滚点。[Worker Team 实现与扩展](WORKER_CAPABILITIES.md#工作空间的-worker-team)

验收使用隔离 PostgreSQL、合成消息和回环模型，实际 DSH 0.2.1-rc.3 AgentLoop 完成了重启、接管交还、模型选择恢复、意外退出恢复四组测试，每组恢复后仅投递一份结果。后端 1761 项通过、4 项跳过，前端 38 项通过。用桌面和手机宽度的浏览器验证了切群、专职 Worker 状态、打开原任务和跨群任务来源。生产侧核验了版本、资源摘要和飞书订阅，新任务的线上分工可由已授权群实际触发。

## 2026-11-20 消息显示群名与发言人姓名

AI 盒子版本为 `20261120-names-4d6b2b3963`。历史消息的发言人 ID 用当前群名单补全，工作台的消息、最近消息与来源资料共用显示组件。实际只读对照了目标工作空间的历史发送者和 Friday 所读的群名单，截图中的三位发送者均匹配到姓名。SQLite 与隔离 PostgreSQL 等后端回归共 1756 项通过、4 项跳过，Loom 测试 37 项通过，Chromium 两种宽度验证了消息标题。

切换时旧服务退出耗时约五分钟，发布终端等候回执超时。随后独立核验了实际运行版本、服务端及前端文件摘要、工作台身份入口、机器人连接以及三个在用群恢复订阅及历史水位。旧版本和数据库保留。

## 2026-11-20 本人跨工作空间的任务和资料库

AI 盒子已加载前端 `web-catalog-5d341fed8ae4`。核对了入口 HTML 和 7 个静态资源的摘要，原服务进程与机器人连接通过内部就绪检查。旧 HTML 备份在 `/var/lib/loom/company/backups/web-catalog-5d341fed8ae4/index.html`。

Loom 的 36 项测试通过。新增的 `loom/src/client/live/catalog.test.tsx` 覆盖两个安装使用相同空间和任务 ID、分页、撤权后关闭正文、来源群下载与接管、委托范围和群名搜索。SQLite 和隔离 PostgreSQL 的群与员工安装权限用例共 19 项通过。桌面与手机宽度的 Chromium 用合成数据验证跨群浏览和按群显示的工作空间首页。

## 2026-11-20 工作空间首页、分类设置与首次引导体验

AI 盒子已加载前端 `web-home-settings-29d006fd724a`。工作空间首页展示所选群的进展，在同一页面切换、前进或后退时重新读取对应群资料。设置按类显示，首次引导体验入口为工作台的 `#guide`。前端 32 项测试通过，Chromium 桌面和手机宽度验证了延迟返回时的群隔离、管理员与成员入口、设置分类及四步演示。发布后已核对 HTML 和 7 个静态资源，服务进程持续运行并通过就绪检查。

## 2026-11-20 工作空间独立导航

AI 盒子上的工作台前端已更新为 `web-spaces-nav-47f1df5e978f`。发布时先写入带版本的静态资源，再原子替换 HTML 入口。旧入口备份在 `/var/lib/loom/company/backups/web-spaces-nav-47f1df5e978f/index.html`。已核对 7 个静态文件与入口摘要，服务进程持续运行。前端 31 项测试通过，Chromium 桌面和手机宽度验证新入口、不同群的任务与报告、成员权限、深链接及返回操作。

## 2026-11-20 首次使用弹窗与 Friday 选群

11:37 已部署 `20261120-tour-b48e20532b`。已核对盒子上工作台 HTML 和前端包与验收版本的摘要一致，三个在用群恢复监听。用 Friday 的真实机器人身份只读验证群目录和既有验收群成员列表。应用协作者接口已恢复，可读取到两名飞书应用管理员。管理员与普通成员的可见性、排除未加入和已登记群、登记后重启恢复在隔离环境验证。前端 30 项通过，后端 1752 项通过、4 项跳过。桌面与手机宽度的 Chromium 验证覆盖选群、切换步骤、关闭、刷新与再次打开。

## 2026-11-20 首次引导与群接入简化

11:20 已部署 `20261120-onboarding-7c44d99916`。已核对盒子前后端产物摘要、HTTPS 身份入口、机器人连接和三个在用群的监听恢复。飞书返回第四个已登记群的状态为 `dissolved`，原登记与历史记录保留。SQLite、隔离 PostgreSQL 和真实 rc.3 运行时验证一键接入、默认仅自己、显式添加成员、按账号保存引导状态和重试去重。后端 1752 项通过、4 项跳过，前端 28 项通过。已使用 Chromium 验证桌面和手机宽度下的引导、模式帮助、键盘操作与提交。

## 2026-11-20 Friday 内测管理员接入

10:12 已部署 `20261120-friday-87a31d0795`，三个原有群均恢复监听，网关从局域网对匿名工作空间接口返回 401。隔离 PostgreSQL 与真实 DSH rc.3 使用模拟飞书验证了管理员首次登记、普通账号被拒、跨群隔离和重启恢复。回归通过 1750 项后端和 26 项前端，另有 4 项跳过。盒子上用 Friday 的生产机器人身份读取自身协作者时，飞书返回 99991672。新增飞书管理员的真实账号验收待应用权限生效。操作步骤见[内测接入指南](EMPLOYEE_ONBOARDING.md)。

新登记的共享群在目录里记录自己的管理者。产生这类登记后，回滚服务需使用能读取该字段的版本，或结合登记前备份进行数据恢复。

## 2026-11-20 员工自助接入与新版工作台上线

上海时间 09:09，新版 `20261120-employee-aff9c786c5` 在 AI 盒子启用。员工在公司内网打开 [Loom 工作台](https://192.168.0.158:3444/orchestrator/loom/)，首次使用可从引导绑定同企业自建机器人、验证身份和选择工作群。已有群成员从「设置 → 我的机器人」进入。[员工首次接入指南](EMPLOYEE_ONBOARDING.md)

- 切换前完成隔离 PostgreSQL 回归，后端 1,746 项通过、4 项跳过，前端 24 项通过。DSH rc.3 双员工联调验证了两份模拟原线程交付、跨空间拒绝访问和重启恢复。
- 切换后公司服务及局域网网关均为 active。后端就绪检查返回 `ready=true, source=ready, botConnected=true`。Harness研究小小组、AI-Native:AutoDebug、公司内部论坛均取得新的监听租约，并将群消息恢复游标推进到本次启动之后。
- 在局域网验证了盒子证书、工作台进入飞书 OAuth 的跳转和回调配置。回调地址为 `https://192.168.0.158:3444/auth/callback`。员工接口及员工回调对于无会话的请求均返回 401。前端资源与本次验收构建的校验和一致。
- 切换前后均为 13 项任务、20 个产物版本。上一版 `20261119-context-97ae07cfc1` 保留，原启动配置和本次核验记录位于盒子 `/var/lib/loom/company/backups/20261120-employee-aff9c786c5/`。真实新员工使用本人机器人授权并收到第一份报告，留待本人验收。

## 2026-11-18：飞书工作台入口首版部署

AI 盒子已部署 release `20261118-workbench-6a52bbd5`，`/opt/loom/current` 已切换到该版本，旧 release `20261117-gateway-2a42335a89dc` 保留。多群服务、PostgreSQL、现有 Feishu 消费者、任务和产物状态保持不变；`readyz`、工作台快照、`workbench/status` 和能力清单接口已读回验证。部署证据保存在盒子 `/var/lib/loom/company/backups/workbench-deploy-20261118/verification.json`。

当前工作台已切换为盒子 IP 的 HTTPS 入口 `https://192.168.0.158:3444`，`loom-lan-gateway.service` 使用盒子 IP SAN 证书并代理到 `http://127.0.0.1:3084`。公司配置的 `origin` 为 `https://192.168.0.158:3444`，`loginMode` 为 `feishu-workbench`。Feishu OAuth 回调固定为 `https://192.168.0.158:3444/auth/callback`。证书为局域网自签证书，使用浏览器和飞书工作台前需在体验设备信任该证书；后续有域名时再替换证书、origin 和回调白名单。

体验入口为 [https://192.168.0.158:3444/orchestrator/loom/](https://192.168.0.158:3444/orchestrator/loom/)。首次访问会跳转飞书授权，未登录 API 返回 401 属于预期行为。飞书开放平台需要把上面的回调地址逐字加入 OAuth 重定向地址，应用首页使用同一个盒子 IP 地址。当前证书是自签证书，体验设备首次访问会出现证书信任提示，完成信任后再进行飞书授权；浏览器和飞书客户端必须能够访问 `192.168.0.158`，该入口没有公网暴露。

## 2026-11-17：TLS Gateway 与远程只读 Runner

公司服务现在支持可选的 `gateway` 配置块：CompanyServer 会在产品 HTTP 服务之外启动独立 TLS Gateway，使用同一 PostgreSQL/StateStore 保存设备登记、配对和撤销记录。管理员配对入口位于现有产品 API `/orchestrator/api/loom/gateway/*`，复用当前身份、同源校验和 CSRF；不会新增匿名管理端口。配置模板和第二台 Linux 的 systemd/验收步骤见 [C3](work-packages/GATEWAY_RUNNER_C3.md) 与 [C4 清单](work-packages/GATEWAY_RUNNER_C4_ACCEPTANCE.md)。

AI 盒子已配置 TLS 证书、固定 Gateway identity key 和 `3443` 私网监听；当前 Linux Runner 已完成配对并保持在线。生产服务不会因为代码默认值自动打开远程执行，必须显式增加 `remoteExecution` profile（environment/workspace/grant/revision）后才会让新公司任务使用远程只读工具。

远程 profile 示例：

```json
"remoteExecution": {
  "environmentId": "linux-local-acceptance-final",
  "workspaceId": "linux-local-workspace",
  "resourceGrantId": "company-remote-read",
  "grantRevision": 1,
  "requestTtlMs": 30000
}
```

该 profile 只允许 `fs.read`、`fs.glob`、`fs.grep`，并要求 Worker 通过 `ExecutionRouter` 取得短期 permit；远程目标不能调用服务端本机回调。真实读取验收脚本见 `scripts/smoke-company-remote-read.mjs`。

## 2026-11-13 局域网免登录入口（当前方案）

用户进一步明确要求其他局域网电脑直接访问 AI 盒子工作台，保留免登录。工作台地址为 `http://192.168.0.158:3084/orchestrator/loom/`，同一局域网直接打开，不需要 SSH 隧道、密码或临时码。此入口仍代表当前安装的管理者，并非每位员工独立身份登录；正式多用户入口另行验收。

实施分为两个独立服务：

- `loom.service` 的产品后端继续只监听 `127.0.0.1:3084`，保留 `local-operator`、当前管理者核验、逐群／任务／产物 ACL 和 CSRF。DSH 管理端口仍为回环。
- `loom-lan-gateway.service` 只监听盒子的 `192.168.0.158:3084`，只允许实际网络 `192.168.0.0/21` 内的来源。仅代理工作台、产品 API、会话信息与健康检查。先核验外部准确 Host、Origin 和写请求同源，再将合法请求转给回环后端；CSRF、幂等键与群选择照常送后端验证。不代理 Harness 管理、任意目标、跨站读写或公网。
- `loom/src/client/live/request-id.ts` 兼容普通 HTTP 局域网浏览器缺少 `crypto.randomUUID` 的情况，用 `crypto.getRandomValues` 生成 v4 UUID，避免群选择器白屏及写操作失败。

仓库入口为 `scripts/company-lan-gateway.mjs`，systemd 模板为 `examples/loom-lan-gateway.service`。当前服务参数显式指定 `--origin https://192.168.0.158:3444 --upstream http://127.0.0.1:3084 --subnet 192.168.0.0/21`，并读取 `/var/lib/loom/company/lan-gateway/tls/server.key` 与 `server.crt`；换网段或盒子 IP 时对应修改证书 SAN、origin 和回调地址，而非监听 `0.0.0.0`。停用局域网入口只需 `sudo systemctl disable --now loom-lan-gateway.service`，不会停止后台飞书任务或删除任何状态。

实际验收：当前 release `20261113-lan-console-cba1fc1d`（包 SHA-256 `cba1fc1d0e86fb916b1540f64fadcfe9ae5a0ba96c40badf62919283bb8d119a`）。独立 Linux 电脑经真实 LAN 访问 HTML、会话、快照和报告下载均为 200，浏览器显示“已连接”，没有登录界面；4 个任务、11 个产物版本及其历史哈希、1 个群、4 位主人和 auto 模式保留。伪造 Host、跨站 Origin、缺失 CSRF 和越权产物均为 403；携合法 CSRF 的空群登记请求进入参数校验后返回 400，未登记新群或产生任务；Harness 路径返回 404。后端与网关均 active，网关 enabled，systemd 配置校验和网关重启后就绪通过。新网关／文档专项 9 项、前端 21 项、类型检查、构建和打包通过。开发机证据位于 `.artifacts/lan-console-20261113/`，包含 `verification.json`、`service-verification.log`、实际浏览器截图与部署前后历史核验。没有用网关放宽应用身份或发送飞书测试消息。

本节地址不表示已经完成企业 OAuth、HTTPS 域名或公网部署。

## 2026-11-13 取消当前试点工作台登录（此前阶段）

按当时用户要求，此前 AI 盒子 release 为 `20261113-local-console-d4fd0487`，公司配置的 `loginMode` 为 `local-operator`。直接打开 `http://127.0.0.1:3084/orchestrator/loom/`，不需要密码、扫码、临时码或登录 Cookie；原 `/auth/login`、`/auth/operator` GET 入口直接跳转工作台，旧登录表单 POST 不再接收。旧的生成登录码命令在这个模式下停用。下面的登录修复与 SSH 临时码步骤保留为历史记录，不是当前使用要求。

当时入口只绑定 `127.0.0.1:3084`，沿用原 SSH 隧道；当前新增局域网入口见上节。这个模式把能够访问该本机端口／隧道的人视为服务器当前配置的管理者，适用于本人试点；不用于共享 LAN／公网反向代理。浏览器不能指定 actor 或跳过已登记群的授权。写请求继续核验同源和自动取得的 CSRF 值；该值为防跨站令牌，无登录界面，且重启后保持有效。当前管理者、安装状态和逐群资源权限每次重新检查；公司源、主人、任务和报告权限不扩大。

实现：`src/state/auth.ts` 的 `localOperator()`、`src/state/http.ts` 的明确本机模式及停用旧登录路由、`src/state/server.ts`／`src/company.ts` 和多群启动器的模式装配。模式仅可使用 HTTP IPv4 回环 origin，仍拒绝伪造 Host、跨站读取／写入、缺少或无效 CSRF、范围外任务及产物。默认企业认证模式继续独立保留，当前个人试点明确切换后不再走认证。

2026-11-13 验收：112 文件／1697 项通过，4 项 Windows 原生进程测试在 Linux 跳过，SQLite 与真实 PostgreSQL 已启用；类型检查、构建、安装包及文档／差异检查通过。`scripts/smoke-company-groups.mjs --local-console` 在实际 DSH rc.3 上无登录／无 Cookie 完成两群任务、文件和重启，保留跨群 403、模型上下文隔离与防重复交付。盒子上无 Cookie 的页面／API／已有报告下载均 200，外部 Origin、伪造 Host、无 CSRF 写入及其他任务仍拒绝。切换前后 1 群／4 主人／auto／4 任务／11 产物版本及记录哈希不变，重启仍直接访问。用户原浏览器标签页访问旧登录入口后直接进入工作台，显示“已连接”。脱敏证据与截图在本机 `.artifacts/local-console-20261113/`。

## 2026-11-13 工作台浏览器登录修复（历史版本）

当前 release：`20261113-login-94b22690`；之前的 `20261112-multigroup-52a12c8e` 与私有 profile 备份保留。公司入口、模型、群目录、主人及业务权限不变。

真实浏览器复现：HTTP 登录表单使用全局 `Referrer-Policy: no-referrer` 时，Chromium 的非 CORS 表单 POST 携带 `Origin: null`，被既有同源校验拒绝；此前直接 HTTP 联调手动填入 Origin，未覆盖此差异。`src/state/http.ts` 仅为受限 SSH 登录表单使用 `same-origin` 策略，浏览器因此保留同源来源信息；其他页面继续使用 no-referrer，外部来源与 null Origin 仍然 403，不放宽 Host、回环、Cookie、一次性码或当前主人校验。

同时修复同一浏览器多个登录标签页覆盖校验 Cookie：`ProductSessions.begin()` 仅复用与当前安装、仍有效且未使用的服务端登录状态匹配的浏览器 nonce；不接受未登记或已过期的 nonce。失败页面现在提供明确原因、诊断编号和“重新打开登录页”入口，不再把页面过期／Cookie／来源失败统称为主人权限不足。

验证：全量 1695 通过、4 项 Windows 原生进程测试在 Linux 跳过，SQLite 与实际 PostgreSQL 已启用；类型检查、构建、打包和差异检查通过。盒子切换及重启后，4 任务／11 产物版本的记录哈希、1 个群／4 位主人／auto 保留。原用户浏览器标签页已用新的一次性码实际进入工作台，显示“已连接”、原群和 4 份已交付报告；截图和脱敏证据在本机 `.artifacts/operator-login-20261113/`。没有向飞书发送消息。

日常重新登录时，先打开 `http://127.0.0.1:3084/auth/login` 获取新表单，再运行已有 SSH 命令生成临时码，只复制 JSON 的 `code` 值。页面与码均限五分钟、码仅用一次；错误后点击重新打开登录页。不要从浏览器历史直接复用 `/auth/operator` 的旧提交页面。终端生成码无需发送到聊天。

## 2026-11-12 多群入口切换（历史版本）

当前 release：`20261112-multigroup-52a12c8e`，保留上一版本 `20261112-company-dd75f89c` 与停机备份。新增 systemd drop-in `/etc/systemd/system/loom.service.d/95-multiple-groups.conf`，启动 `scripts/company-groups-server.mjs`；私有 profile `/var/lib/loom/company/multigroup-config/profile.json`，群运行目录 `/var/lib/loom/company/groups`。数据库、主群 scope、附件、对象、模型／ASR 凭据引用与 SSH 管理员登录不变。

2026-11-12 18:57（上海时间）实际核验：`loom.service` active、`/readyz` 显示 `ready=true, source=ready, botConnected=true`；一个实际 `lark-cli` 事件消费者（其 Node 启动包装进程不另计）；工作台 HTML 已包含多群管理标记，目录目前仅原群。4 位主人、auto、4 个任务、11 个产物版本、5 个 native Session 保留；任务及产物记录哈希与切换前一致，重启保留浏览器登录，匿名 API 401。未自动加入／登记新群，也未发送真实群测试消息。

首次切换因图片实时标记与历史 JSON 的同一资源被误判为内容变化而回退；已补相同图片 Key、其余字段一致时保留原始来源表示的严格兼容和 SQLite／PostgreSQL 回归。部署校验还分别修正了多 Set-Cookie 的首项读取、Node 包装器与 CLI 实体消费者的重复计数，保护性回退记录保留。最终验证来自未注入诊断代码的打包产物。实际第二群、多位用户和多群负载仍待管理员指定群后验收。

使用公司原来的 `3084` 工作台地址，登录后点击页面上方 **管理接入群**，核验目标群和主人并明确保存；仅把机器人拉进群不会开启监听。步骤、隔离和多群备份要求见 [MULTI_GROUP.md](MULTI_GROUP.md)。本机开发者的 `3082` 个人实例不因此变成公司多群入口。


2026-11-06：按用户授权，将同一套 Loom 部署到 Ubuntu 22.04.4 / aarch64 一体机。它运行独立的 Harness profile，不依赖个人电脑保持开机；群成员仍在飞书操作。管理页在一体机本机直接访问，其他电脑通过 SSH 隧道访问。群内共享的产品边界见 [GROUP_MODE.md](GROUP_MODE.md)。

## 2026-11-12：公司新版已切换

此为多群切换前的公司入口记录。用户明确授权后，服务曾切到公司入口；修复子 preset 导入后，程序为 `20261112-company-dd75f89c`（初次切换版 `20261112-company-134b15a6`）。以下初始部署章节保留历史背景；当前以本节为准。

- `loom.service` 使用 `scripts/company-server.mjs`，公司产品、Loom 状态、DSH 原生 Session/workspace 共用外置 PostgreSQL 权威；进程和存储独立。
- PostgreSQL 为独立 `loom-company-postgres` 容器，仅回环 `15435`，数据位于 `/var/lib/loom/company-postgres`，由 `loom-company-postgres.service` 管理启动依赖。
- 公司配置与环境契约在 `/var/lib/loom/company/config`；独立持久对象/native 附件和可重建 compute 在 `/var/lib/loom/company/` 的分离子目录。模型凭据仍是盒子上的私有引用，不进入源码或归档。
- 保留原群、4 位主人、模型、auto 模式与未暂停状态。当前已导入 3 个任务、10 个产物版本、3 个 Worker/361 条原生事件。排除两条群模式前消息的显式分区计划保留；旧 Router 和普通 Session 未混入群空间。
- 新版产品仍仅监听 `127.0.0.1:3084`，真实 Feishu consumer 已 ready，只有新版监听。既有服务的 ASR drop-in 保留。Harness 管理 Web 为另外的随机回环端口，不对外代理。
- 切换后实际重启，当前任务与工作台 Cookie 登录仍可读；匿名产品 API 返回 401。用户无 @ 发送 R1/R2 总结验收后，新任务 `5c3c9bd8e73ca017a1f06194fa5c01e0` 完成真实模型执行并在原线程交付 Word v1；已从飞书实际下载，文件与存储哈希一致，OOXML 正文含两组和 R1/R2。不是用 consumer ready 代替任务验收。
- C1 协议和路由为可选开发模块，真实 Runner 尚未启用。

### 暂无域名的工作台访问

采用明确配置的 `loginMode: ssh-operator`，只接受 HTTP IPv4 回环 origin、匹配的 Host/连接。使用原 SSH 隧道及 3084 地址；不能通过裸 IP 的 80 端口进入 Loom（该端口属于主机其他业务）。

```sh
ssh -N -L 127.0.0.1:3084:127.0.0.1:3084 skysi@192.168.0.158
```

另开自己的终端生成一次性登录码：

```sh
ssh -t skysi@192.168.0.158 'sudo /opt/loom/bin/loom-workbench-login'
```

打开 `http://127.0.0.1:3084/orchestrator/loom/`，填入终端中的 `code`。码五分钟内有效、单次使用，不能发送到群或聊天；浏览器登录一小时，仍需当前主人/安装授权，每次写操作继续检查同源/CSRF。登录码只由本机 OS 管理员 CLI 签发，HTTP 无签发接口，不允许浏览器选择 actor。私有网页鉴权不是生产 Feishu OAuth 验收；上线域名后切回默认 `feishu` 并完成白名单/身份联调。

### 切换证据与回滚

最新一致快照、旧服务文件与分区/导入记录在 `/var/lib/loom/company/backups/cutover`，完整旧 SQLite/原生日志保留。`/var/lib/loom/company/cutover-verification.json` 与开发机 `.artifacts/loom-cutover-c1-20261112/box-cutover-verification.json` 保存脱敏证据。当前发行包摘要 `dd75f89c31a5a81ebd8153159b2bfb8b907c79772e687cc7d140d7112a7b8a42`；后续程序修复与重启证据在 `/var/lib/loom/company/preset-fix-verification.json`，开发机同目录的 `box-preset-fix-verification.json` 保存脱敏副本。

激活后外置库是唯一最新权威，不能直接恢复旧 SQLite 丢弃切换后的消息/任务。回滚先暂停来源/消费者，导出当前 SQL/对象/native 附件，再让兼容程序连接同一状态或恢复到空库；操作步骤见 [公司状态维护](work-packages/COMPANY_PRODUCT.md)。旧 release 只是程序回滚点，不是激活后的最新数据。

### 真实任务暴露的问题与修复

首条验收消息在 Router 初始化阶段失败：rc.3 的根配置 import 覆盖没有传递到子 preset；独立私有配置目录旁缺少 `node_modules`，因此子插件停在 `never started`，评估最终超时。之前仅做 HTTP 启动的探针没有创建 Agent，完整角色探针又恰好把配置和依赖放在一起，均未覆盖这个部署布局。

现已在私有配置旁显式关联所审核 release 的依赖图；`company-profile-modules.mjs` 由配置生成器创建该链接，由 launcher 在监听前校验，并递归核对启用 preset 的 Harness 模块是否与锁定 rc.3 一致。已有其他链接/目录不会被覆盖。ARM 上实际执行新生成器成功，生成的角色/模型/环境契约与当前契约完全一致。没有改写 preset 内容或绕过 SQL 的角色摘要校验。修复后通过授权命令重新评估原 trigger，保留超时 Decision，原消息只生成一个任务与一个附件。

本次 Word 为 `report.docx`，9526 字节，SHA-256 `fb0362bb5e9b8457fd8cf68d9c397de08a356cea7937d3aa98c1b8d3e4e0000d`；飞书消息 `om_x100b606381e6e8acb4a67b6dd5b605d`。脱敏证据在盒子 `/var/lib/loom/company/live-task-acceptance/verification.json`，开发机 `.artifacts/loom-cutover-c1-20261112/box-live-task-verification.json` 留存副本。回执和字节核对已通过；本次新任务的首次成功发生在修复后，不宣称首轮无故障或已经完成录音连接器、执行中接管和 OAuth 的新版复验。

## 实际部署结构

| 项目 | 配置 |
| --- | --- |
| 系统账号 | `loom`，专用系统账号，无交互登录 |
| 程序 | `/opt/loom/releases/<release>/app`，`/opt/loom/current` 指向当前版本 |
| 运行时 | `/opt/loom/runtime`；Node 24.21.0 / ARM64 |
| 独立工具链 | `/opt/loom/current/toolchain`；DSH 0.2.1-rc.3、lark-cli 1.0.95 |
| Harness | `DSH_HOME=/var/lib/loom/dsh`，profile `loom-company` |
| Agent 数据 | `DSH_AGENTS_HOME=/var/lib/loom/agents` |
| Loom 数据 | `/var/lib/loom/state/orchestrator.sqlite`；新建数据库 |
| 机器人 | `/opt/loom/bin/lark-bot`，只使用 `/var/lib/loom/lark` 的 bot 身份 |
| 服务 | `loom.service`，配置见 [示例单元](../examples/loom-server.service) |
| 管理监听 | `127.0.0.1:3084`，未开放 LAN / 公网管理端口 |

程序和工具链归 root 所有。服务使用 `ProtectHome=yes`、`ProtectSystem=strict`、`NoNewPrivileges=yes`、私有临时目录和 `UMask=0077`，持久写入范围为 `/var/lib/loom`。这些限制保护现有主机目录，不构成网络出口隔离或完整企业安全验收。群模式还要通过应用工具守卫禁止 Shell、任意文件和个人资料。

本次只配置用户指定的新机器人和既有模型服务；没有复制个人数据库、会话历史、用户登录或邮箱凭据。密钥经 SSH 单独传输，凭据文件为 `0600`，不包含在安装包或仓库中。原机器的个人 Loom、旧机器人及一体机已有业务服务保持独立。

## 管理与维护

在一体机桌面双击 `Loom-公司试点.desktop`（显示名「Loom · 公司试点」），或在一体机浏览器打开 `http://127.0.0.1:3084/orchestrator/loom/`。入口同时安装在 `skysi` 的应用菜单：`/home/skysi/.local/share/applications/luxi-loom-server.desktop`。这是现有浏览器打开同一套 Loom 工作空间的快捷方式；本机尚未安装 ARM64 原生桌面客户端。

后台由 `loom.service` 管理，不依赖桌面登录或窗口是否打开。关闭管理页面不会停止服务。2026-11-06 已复核服务为 active、管理 API 返回 200，工作空间显示 2 个已完成任务和 2 份报告；尚未直接观察一体机远程桌面的窗口呈现。`3082` 是开发机原有个人实例，不能与公司试点的 `3084` 混用。

2026-11-06 设置页补充主人权限说明：所有已保存的主人均可发起、补充和控制任务，管理者保留为其中一员；另行标出当前已生效的名单。此次仅更新静态界面，未保存策略、增添主人或重启服务，前后名单仍仅登登、auto、未暂停、2 项任务与 2 份报告。前端类型检查、成员选择的 2 项现有测试、双主人／第二主人无 @ 接单的 2 项后端回归通过（外部接口仍为替身）；浏览器已从实际服务器读回新说明。UI 增量包 SHA-256：`3240501160ce6c12f0fa9058e36d49327821101655785d43cf5611c6aff873d4`；原界面备份在 `/var/lib/loom/backups/20261106-before-master-copy-ui/client`，保留旧哈希资源以支持已打开的页面。

管理员从自己的电脑建立隧道，两端使用相同端口以保留 Host / Origin 校验：

```sh
ssh -N -L 127.0.0.1:3084:127.0.0.1:3084 user@company-host
```

浏览器打开 `http://127.0.0.1:3084/orchestrator/loom/`。隧道断开只影响管理访问，飞书后台服务继续运行。不要把整个 Harness 直接反代为免登录企业网页。

```sh
sudo systemctl status loom.service
sudo systemctl restart loom.service
sudo systemctl stop loom.service
sudo systemctl start loom.service
```

服务已 enable；异常退出后 10 秒重启，5 分钟内最多连续尝试 5 次。主动 `stop` 保持停止。主机本身未重启，本轮验证的是服务启用状态和进程恢复，不冒充已经完成断电重启测试。查看日志时不要转发未经脱敏的原文，Harness 启动日志可能包含本机访问令牌。

升级前暂停接单，确认在途工作状态，停止服务并使用 SQLite 备份接口备份数据库及对应 Harness / Agent 数据。新版本使用新的 release 目录，保留旧目录；切换程序后再启动。回退代码前核对数据库 schema 兼容性，不用旧数据库覆盖新产生的任务。凭据另行保护，不进入普通诊断包。

## 本轮真实验收

- ARM 上安装并运行实际 DSH 与 CLI，管理 HTML、接口和飞书 bot 身份检查成功。
- 独立 `loom-acceptance` Harness 会话通过现有 `dashscope/deepseek-v4.1-flash-1017` 调用了两次真实 Bash：`uname -m` 返回 `aarch64`，打印验收标记成功，模型最终返回 `LOOM_ARM_ACCEPTANCE_OK`。这证明模型、Harness 和本机工具可用，不代替群任务验收。
- 正常服务重启成功；对主进程发送 SIGUSR2 模拟异常退出后，systemd 自动拉起，记录一次自动重启。
- 重启前后管理者、模型、规则、处理模式、暂停状态、任务和产物记录一致；新实例没有迁入个人任务。
- 管理接口缺少校验头、携带外部 Origin 或非本机 Host 均返回 403，合法回环请求返回 200。
- 脱敏证据保存在开发机 `.artifacts/aibox-deploy/`，服务器保存在 `/var/lib/loom/acceptance/`。初始部署包 SHA-256：`c7cb8b3af98885b48e60bb5c7912b2857776f809444a6ffda4cabd55fa50595b`；共享报告修正后当前版本为 `/opt/loom/releases/20261106-arm64-7d31cfa7`，包 SHA-256：`7d31cfa78dd586f8adbb679ead8673a9a5e59d3f31df4970937652388f62b54e`。

## 飞书接入进展与下一步

用户指定 `cli_aa63c5ce3cbbdcb0`（登登的 Superagent 助手），仅监听 Harness研究小小组，首位主人为本人。已验证机器人凭据、入群及真实长连接；管理者使用新应用返回的 Open ID，通过同一群的群主身份与原应用核对，没有沿用旧应用的 Open ID。

最初成员 API 返回 99991672，后台只开通了用户身份权限。用户补齐应用身份 `im:chat.members:read` 后，服务器实际读取 4 位成员，重新核验并保存本人为唯一主人。2026-11-06 15:14（北京时间）共享空间启用，Router 切换为独立持久会话，自主处理 auto、全局暂停解除。旧机器人在同一测试群改为仅 @ 接收，私聊与历史保留；A1 在旧实例被忽略，没有重复任务。

### 群内真实任务与交付

- A1 为本人实际发送的无 @ 新消息，系统按 `inferred`、`office-summary` 自动接单。15:15:54 消息发出，15:16:08 建立任务，15:16:15 定稿，15:16:19 附件发送成功。从消息到附件约 25 秒，Worker 定稿约 7 秒；这是单条虚构总结的观测值，不是通用性能保证。
- 通过飞书 API 读回原线程，只有结果正文和 `result.txt`，没有开工确认。下载文件与服务器正文完全一致，SHA-256 相同，来源登记 R1–R3 所在实际消息。
- 本人原线程追加三行改稿要求，沿用任务 `22383ff8aeef66dc52e395da7721c17b`，未创建第二个任务。v2 已发附件，但正文误称无法生成附件且多出说明，严格格式验收不通过。
- 修正 `src/executor/dsh.ts`、`src/app/sessions.ts` 和 `src/app/tools/executor.ts`：明确完整正文交给宿主生成附件，隐藏共享模式不可用的继承工具；拒绝 `artifact_file` 在共享任务中读取工作区文件，提交回执分别返回版本与排队状态。新增实际 Runtime 回归验证拒绝文件发布不产生版本或投递副作用。相关 5 个测试文件 70 项通过，类型检查和构建通过。
- 修正后本人再次在原线程发出要求，v3 严格三行，无多余声明；实际下载附件与 v3 哈希一致，v1/v2/v3 全部保留。旧版本没有被覆盖或删除。修正后这轮原生进展只有受控读取与报告成功，未再尝试不可用文件或 Shell 工具。
- 在实际服务器通过管理 API 接管已完成的 A1，等到 `human / drained / 无在途操作`；旧 revision 的交还返回 409。服务重启后仍保持接管状态，使用新 revision 交还，不重跑已完成任务、不重复发送已有附件。此项不代替执行中强中断、实际外部写入不明或多人争用的验收。
- 群模式的邮箱、Codex、同步、个人草稿和个人交付设置 API 实测返回 409。界面隐藏私人历史与跨设备入口，交付固定为原群线程。
- 服务重启后，本人在独立新线程发送 A3，仅引用 A1 讨论，没有重贴 R1–R3。新任务 `c1759d247f88f1d6644e497d9d3fd68b` 取回原始三条记录与两次改稿要求，交接说明引用三个已存在的消息 ID；来源清单登记这些消息及哈希。原线程正文与附件已从飞书读回，下载文件与服务器报告一致。
- A3 从 15:25:01 消息到 15:27:32 附件约 151 秒。原生会话累计模型约 136 秒、工具约 205 毫秒，约 2.08 万输出 token（宿主累计值）；包含报告后的收尾步骤，不能当作纯正文 token。瓶颈主要为模型生成与多步上下文处理，不是网络文件读取。本轮不擅自更换模型或推理参数。
- 召回当前按共享群分页，A3 的来源清单包含 7 条已读取记录，报告只引用了 3 条相关历史消息；尚未实现按所指线程预先裁剪检索。因此证明的是重启后的持久群上下文可用，不能宣称已经具备精确的任务级检索或最少上下文输入。

实际证据包括 `shared-workspace-activation.json`、`live-a1.json`、`a1-delivery-verification.json`、`a1-v3-verification.json`、`a1-progress-v3.json`、`report-fix-restart.json`、`group-control-restart-verification.json`、`a3-verification.json` 与 `a3-progress.json`。数据库备份位于服务器 `/var/lib/loom/backups/20261106-before-shared-report-fix/`，仅允许服务器管理员读取。

### 后续真实验收

- 收窄上下文召回到所指线程与关联记录，减少无关材料和重复读取；增加推理／token 与墙钟预算的实测和可见退出条件。
- 测试群中另外一条纯图片与一条非工作短句分别留下“图片未授权”和“评估超时”的 unavailable 记录，未创建 Worker。当前未删除或静默清除这些诊断；普通闲聊与未接入媒介的轻量分流、超时恢复及健康提示仍需优化。这不影响已完成的 A1/A3，但不算全部输入类型已验收。
- 有第二位真实用户参加后，验证非主人仅贡献上下文、增加主人后的接单与协作、移除后的撤权。尚未实际参加的用户不能用模拟事件充当多人验收。

飞书云文档 / Base ACL 连接器和内网资源连接器仍待实现。本次上线不扩大这些资源权限，也不涉及跨设备私人历史同步服务的部署。

## 2026-11-06：录音纪要与百炼 ASR 增量

16:50（北京时间）已升级到 `/opt/loom/releases/20261106-arm64-recordings-70acad09`，包 SHA-256 为 `70acad0965746541be165143e427e3b059cd99a2c6abc9f8d2bd6b7e39a8c281`。停止服务前核对两项任务均已结束；SQLite、Harness 与 Agent 数据备份到 `/var/lib/loom/backups/20261106-before-recordings/`，旧 release 保留。升级后服务 active、管理 API 200，两项历史任务保留，仍为 auto、未全局暂停。

用户此前已将四位成员选为主人，升级保留 Yoyo、登登、Hugo、砚川，不自行改动名单。通过现有版本化 API 创建委托 `loom-delegate-097981aa52d176a2cb73`「群录音会议纪要」，仅当前共享群、先询问后确认、百炼转写、原线程交付；policy revision 为 4。没有重放旧文件或生成测试群消息。

服务使用独立 systemd drop-in `/etc/systemd/system/loom.service.d/asr.conf` 配置 `bailian`、`qwen-audio-3.1-asr-flash-filetrans` 与凭据文件引用。复用既有百炼账号，`/var/lib/loom/asr.key` 归 loom 所有、0600，安装包不含 Key。真实私有上传、异步任务及结果查询成功：5.592 秒官方示例识别出“开放时间早上9点至下午5点。”，带时间戳与匿名说话人；该探针不是用户会议文件，不能代替真实飞书纪要验收。

浏览器已读回新委托和“百炼转写已配置”。后端完整回归 87 文件、1402 项通过、4 项跳过；Loom 前端 14 项通过，类型检查和构建通过；最后的录音、云 ASR、文档约束专项 24 项通过。外部操作的自动化测试使用替身，真实云服务探针另记 `/var/lib/loom/acceptance/asr-upload-transcript.json`。部署与委托证据见 `.artifacts/aibox-deploy/recordings-release.json`、`recording-delegation-live.json` 和 `recording-delegation-live.png`。

16:54 Yoyo 实际无 @ 上传 40 分 41 秒 m4a，登登原线程确认，真实百炼转写和 v1 附件于 16:56 交付，约 141 秒。随后登登请求详版，16:59 同一任务交付 v2；两版均从飞书实际下载、与保存报告哈希一致，询问／确认／附件均属原线程，全文转写已分页读完。双主人链路证据为 `recording-live-verification.json`、`recording-live-v2-verification.json` 和 `recording-delegation-live-done.png`。识别准确度及纪要语义仍需参会人审阅。具体权限、格式、80 MB / 2 小时限制、48 小时供应商临时空间边界见 [MEETING_RECORDINGS.md](MEETING_RECORDINGS.md)。公司受管 OSS、供应商留存治理、执行中实际撤权和长会议质量仍需后续验证。

## 2026-11-06：Word 生成与真实附件交付修复

已升级至 `/opt/loom/releases/20261106-arm64-word-3167da08`，包 SHA-256 为 `3167da08bd23306bf48f839312692ee959a42b79d0574416d89a39f25e45d716`。新增固定的 Word renderer，由 DSH Worker 经 `orchestrator_report.document` 调用；保留共享模式对任意文件、Shell 和个人资料的限制。无需新增飞书权限，未改变模型、四位主人、录音委托、ASR 凭据或管理端口。

升级前备份到 `/var/lib/loom/backups/20261106-before-word/`，恢复排查时另存 `/var/lib/loom/backups/20261106-word-startup-preserve/`。首轮启动暴露既有录音任务的初始化问题：控制校验早于 Setup 的机器人身份解析，导致管理路由尚未挂载。旧版回退也复现，未恢复旧数据库覆盖新记录。最终版本将控制校验移至身份与来源同步之后，并通过 `tests/meetings.spec.ts` 的持久录音任务重启用例验证。

恢复期间未完成的录音任务曾被保守暂停；确认身份、群和来源后，经原有带 revision 的控制 API 交还助手，实际 DSH Worker 随后完成既有 Word 要求。此处不宣称所有恢复场景都能无条件自动继续：来源暂不可用时应保守暂停，重新核验后才能恢复。最终服务 active，管理 API 200、auto、未全局暂停；三项原任务均已完成，无额外重复任务。服务没有开放公网，也未重启整机。

18:34:21（北京时间）录音任务 `4e157ffba56ffff6014905e87753fcf8` 登记真实 Word v6，18:34:26.889 发回原录音线程。文件「会议纪要-新录音50副本.docx」25,200 字节，SHA-256 `482b8dc4256776826a429ab3746e731ee146ba14c82b4a2eb62272398a95b4c4`。从飞书原生接口实际下载并核对群、线程、文件名；保存文件、下载文件与 Loom API 导出字节一致，3 张 OOXML 表格、16 页实际渲染均检查。v1–v5 保留，未重新上传音频或发起转写。

本次交还到附件约 55 秒，Word 工具生成及登记约 1.1 秒；任务累计耗时包含此前失败、用户讨论和修复等待，不能当作单次转换时间。后端 1408 项通过、4 项跳过，前端 14 项通过，类型检查和构建通过。证据为 `.artifacts/aibox-deploy/word-release.json`、`word-live-verification.json`、`word-api-proof.json`、`word-download-live.png`；服务器保留 `/var/lib/loom/acceptance/word-live-verification.json`。完整能力边界见 [DOCUMENT_ARTIFACTS.md](DOCUMENT_ARTIFACTS.md)，其他文件格式及邮件 Word 附件仍未接入。

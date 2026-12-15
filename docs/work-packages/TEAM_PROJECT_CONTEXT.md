# Loom 团队共享项目上下文

公司同事在一个已接入 Friday 的群里发布进展，也可以把个人 Agent 的成果共享给团队。工作台和各自的 Agent 读取同一份带版本的项目状态。首批用一个群和一个项目验收。每位在群成员都能贡献，项目创建由工作空间管理员负责。

## 开发顺序

| 顺序 | 这一步交付什么 | 验收 |
| --- | --- | --- |
| 1 | 在现有群 StateStore 中保存项目、发布记录、当前版本和操作回执。 | 两名群成员读回同一版本。并发新增各自保存。重放只生效一次，纠正和撤回立即反映在新读取中。 |
| 2 | 接入工作台「团队项目」和 Friday 的明确发布指令。 | 普通群成员通过飞书身份访问项目。模拟 Feishu 事件按原始发件人入账。未登记群和失去群成员资格的账号访问失败。 |
| 3 | 提供共用的 stdio MCP。个人 Agent 读取当前项目，提交仅本人可见的草稿。 | 运行编译后的 MCP 进程。发布人确认固定内容后，另一同事读取新版本。过期或撤回的连接失效。 |
| 4 | 把工作台、飞书消息入口和 MCP 连到同一服务。 | 以两个模拟飞书身份验证各入口、并发、重启和权限边界。用构建产物验收用户操作。随后使用真实飞书应用、群与账号联调。 |
| 5 | 让 Friday 和本机执行任务从项目的授权版本开始工作。 | 任务摘要、报告和交付继承项目权限及版本证据。先验收 Linux Codex 的配对、离线、接管和私有草稿回传。再核验 Claude Code、Gemini CLI 和自动派发。 |

## 记录与权限

项目记录归属于一个群工作空间。每次发布、纠正或撤回都推进项目版本。每条更新保留发布人、时间、类型和来源。Agent 的成果由本人预览，再确认发布。项目记录使用独立的成员核验，读取任务、执行和发布项目更新各有自己的授权。项目页面也可供只有群成员身份的同事使用。 [现有群权限](../ROADMAP.md#f1多用户与共享空间)

工作台复用飞书已登录身份。MCP 连接由成员在项目页授权，限一个项目，可以撤回。项目操作复核当前群成员身份。新增连接和临时草稿与启用代次绑定。Feishu 明确指令保存原消息 ID，个人 Agent 草稿保存内容摘要。所有入口共用 StateStore 项目记录。

项目发布记录和工作空间记忆都保存在群 StateStore。成员发布、纠正和撤回时，项目记录保存准确的操作者与版本。工作空间记忆处理既有的讨论状态提取。项目成员权限和任务的控制权限由后端分别核验。 [工作空间记忆](../WORKSPACE_MEMORY.md) · [原话题读取与本机运行](FRIDAY_CONTEXT_AND_CODEX.md)

飞书指令在接收时记录消息 ID 并入队。成员名单暂时取不全时，发布独立重试，其他消息可以继续接收。历史补拉再次读到同一条消息时沿用第一次接收的内容。项目页只显示已经发布的版本。

第 5 步先把项目来源记录绑定到使用它的任务和结果。每次读项目衍生的摘要、进度或产物，都复核当前群成员权限。写入定稿及交付前核对引用版本。项目状态被纠正或撤回后，从新版本继续。这个检查涵盖任务列表、工作台、导出和交付路由。

## 本地验收

- 隔离 PostgreSQL 16.16 下运行 `pnpm check`，1880 项通过，4 项 Windows 用例跳过。
- 用编译产物运行 `LOOM_TEST_TEAM_PROJECT_MCP=lib/team-project-mcp.mjs pnpm exec vitest run tests/team-project-mcp.spec.ts tests/state-contract/team-project-workbench.spec.ts`，SQLite 和 PostgreSQL 共 5 项通过。两位模拟成员通过飞书发布、工作台和 MCP 读到同一版本。重复消息和补拉沿用原记录，退出群后拒绝新的工作台和 MCP 读取。
- 本机 Codex CLI 0.157.0 连接独立 MCP 文件，用本地模拟模型和 HTTPS 项目服务完成读取与提交草稿。
- `pnpm check:loom` 62 项通过。Chromium 核对了桌面和 375 像素视口，以及普通成员入口、发布更新、预览及确认草稿、生成和撤销连接。
- `pnpm desktop:test` 23 项通过，4 项 Windows 用例跳过。

## 真实飞书联调

1. 确认一个已显式接入 Friday 的群。在公司服务私有配置里设置 `teamProjects.spaceId` 为该群的 Loom 工作空间 ID，`teamProjects.since` 为启用时间的 ISO 8601 字符串。使用既有 AI 盒子 HTTPS 工作台、飞书回调和群成员读取权限。
2. 由工作空间管理员从「资料库 → 共享项目」建立「星桥」。一位普通成员在群里实际选中 `@Friday`，发送 `项目进展「星桥」：登录验收通过`。另一位普通成员登录工作台，核对第一版及原消息来源。
3. 第二位成员在项目页生成连接码，用 Node.js 22.19 或更新版本启动随本次构建生成的 `lib/team-project-mcp.mjs`。连接码有效期一小时。对于盒子现有自签 HTTPS 入口，将受信任的证书文件通过 `NODE_EXTRA_CA_CERTS` 提供给 MCP 进程。按工作台的示例填入实际脚本路径、HTTPS 地址和连接码。
4. 在本机 Agent 读取星桥，提交一条试点成果。本人预览并确认发布后，双方核对第二版。尝试撤销连接，核对旧连接失效。用合成的进展内容进行这轮联调。

## 一键连接本机 Codex

已安装新版 Loom 本机连接器的 Linux 电脑可以从项目页进入「Agent 连接 → 连接本机 Codex」。在本机按飞书账号和项目名称确认授权，然后新开 Codex 会话使用项目工具。首次需要配置本机连接器，后续项目可使用同一个连接器。「手动配置 Agent」提供 stdio 配置示例。

工作台为当前飞书成员生成五分钟内可兑换一次的配置码。本机确认后才签发项目连接，沿用一小时的有效期。Codex 的配置只引用本机私有凭据文件。每次读取和提交草稿仍核验当前群成员资格。撤销项目连接同时使其尚未使用的配置码失效。

连接器使用同一构建中的 `lib/team-project-local.mjs` 和 `lib/team-project-mcp.mjs`。既有 Linux 话题预览服务可用前者启动 `--serve`，设置 `LOOM_TEAM_PROJECT_MCP_FILE` 为后者的本机绝对路径，并沿用其工作台来源及证书。独立安装时设置 `LOOM_TEAM_PROJECT_ORIGIN`、`LOOM_TEAM_PROJECT_DATA_DIR`、`LOOM_TEAM_PROJECT_MCP_FILE` 和适用的 `NODE_EXTRA_CA_CERTS`。默认使用 `/usr/bin/codex`，安装到其他位置时设置 `LOOM_TEAM_PROJECT_CODEX`。本机确认窗口使用 Zenity。


## 审核后分享到飞书群

在项目试点群的私有服务配置中设定 `teamProjects.groupDelivery: true`。首次从旧配置启用时可以保留 `teamProjects.since`。已有项目连接在原有效期内可继续使用。今后变更已设置的开关时，更新 `teamProjects.since` 以更新授权代次。现有项目版本仍在同一群工作空间内。

在个人 Codex 中选择要分享的文字，并使用 `loom_stage_group_result` 提交最多 2000 个字符。打开返回的工作台链接并用同一飞书账号登录。在项目页选择「审核群分享」，核对正文、飞书群与发送机器人，再选择「确认发布并发送到群」。飞书收到纯文本，包括所选 Markdown 的原始字符。常规的 `loom_stage_project_result` 仍可用于仅发布项目版本。

项目版本与群投递请求在同一事务提交。Loom 发送前复查群成员、当前连接、有效期和已审批的项目版本。连接撤回、更新被纠正或群授权变化时，尚未取得发送权的请求会取消。「我的飞书群投递」显示待发送、已发送、已取消或送达未确认。Loom 遇到发送回执丢失或进程中断时保留未确认状态，由群消息核对实际结果。

实现见 `src/state/team-projects.ts`、`src/sync/team-project-mcp.ts` 和 `loom/src/client/live/TeamProjects.tsx`。合成飞书验收见 `tests/state-contract/team-project-workbench.spec.ts`、`tests/state-contract/team-projects.spec.ts` 和 `tests/team-project-mcp.spec.ts`。

## 用个人 Agent 处理群任务

已接入的工作空间提供「偏好设置 → 个人 Agent」。工作空间负责人可为本群连接 Codex、Antigravity 或 Gemini，并在本机确认后启用群任务派发。每群管理自己的设备绑定和派发开关，连接新设备后先由默认 Worker 处理，直到负责人再次启用。已授权成员可以查看入口和配置说明。旧版连接器沿用已有的设备凭据，新版连接器可在同一台电脑上保存多个群的连接，并逐项处理任务。

Friday 沿用群模式、工作频率和任务授权规则。个人 Agent 处理通过这些规则接单的群任务文本、授权引用以及 Loom 已完成的录音转写。Loom 向原话题交付文字或可编辑的 Word 文件。指定文件 Runner、定时看板和个人任务各自沿用已有执行入口。获授权的用户可以在任务详情选择「改用默认 Worker」继续处理。

Linux x86-64 连接器使用 bubblewrap。Windows 11 x64 和 Apple Silicon Mac 的 Codex 连接器复用桌面端，安装及真机验收见 [桌面连接器](../DESKTOP.md#公司工作台的个人-agent-连接器)。Windows 使用 AppContainer 和 Job Object，Mac 使用 Seatbelt。登录由本机 CLI 管理，工作台只保存连接授权和所选 Agent。

- **Codex** 复用 ChatGPT 登录。连接器优先调用桌面版自带的 CLI 0.173.0-alpha.4.1，也兼容终端版 0.157.0。优先使用本机设置里的可用模型。显式配置 `LOOM_CODEX_WORKER_PROFILE` 的部署仍可使用专用模型配置。
- **Antigravity** 使用本机 `agy` 1.5.27 和已有的 Antigravity 登录。系统钥匙串方式需要解锁，并安装 `busctl` 和 `xdg-dbus-proxy`。代理只开放 Antigravity 的单条登录凭据。也兼容 CLI 自身的私有文件凭据。
- **Gemini** 使用本机 `gemini` 0.73.0、支持代理的 Node.js 24，以及有 Gemini CLI 使用权限的现有 Google 登录。连接器识别 CLI 现有的 OAuth 私有文件和本机配置中的 Gemini API 密钥。所用账号如果要求指定 Google Cloud 项目，沿用 CLI 的本机项目配置。普通个人账号的 CLI 权限以 [Google 公告](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/) 为准。

每项群任务在空工作目录中启动隔离的临时会话，通过对应模型服务的限定 HTTPS 出口运行。受管会话只返回本轮文字结果。工作台通过已配置的公司证书核验设备。

设备授权有效期为 30 天。设备离线时，Loom 保留已接任务并等待连接，等待期限为一天。设备确认领取后才启动模型，单台设备同一时间处理一个任务。暂停、接管、取消或授权变化会使旧运行失去续约和交付权。连接器重启后根据本机记录核对进程，并补交已确定的结果或停止回执。回执无法核对时，工作台保留待核查状态。接管后保存的人工报告由 Loom 保留。切回默认 Worker 后，新任务进入默认执行端。

回归测试通过合成飞书事件覆盖选定 Agent、连接切换、领单、旧设备拒绝、重投和原话题交付。Linux 连接器崩溃用受管 Codex 验证停止回执和接管。桌面侧验证加密记录、平台限制和受限 CLI 配置。协议校验覆盖两种 Google CLI 的文本输出及工具调用拒绝。测试见 `tests/state-contract/codex-worker.spec.ts`、`tests/managed-codex.spec.ts`、`tests/managed-desktop-codex.spec.ts` 与 `tests/managed-google.spec.ts`。Windows 和 Mac 的账号、隔离及真实飞书联调在真机验收时记录。

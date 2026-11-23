# 上下文机会判断离线回放

2026-11-19。使用合成讨论验证 Loom 何时值得介入，以及同一问题会产生多少条候选。SQLite 与 PostgreSQL 回放使用相同输入、虚构安装和授权配置。

## 复现

在仓库根目录运行以下命令。脚本输出内存基线和三种策略的回放结果。它会在临时目录创建 SQLite 文件，关闭并重新打开数据库，重放全部输入，核对记录数和版本后清理临时目录。断言失败会以非零状态退出。

```bash
pnpm experiment:context-opportunity
pnpm exec vitest run tests/context-opportunity-replay.spec.ts tests/state-contract/context-opportunity.spec.ts
```

在有 PostgreSQL 服务端和客户端工具的 Linux 上，使用普通用户运行以下命令。启动器通过 `pg_config --bindir` 定位工具，也可用 `PG_BINDIR` 指定包含 `initdb`、`pg_ctl`、`postgres` 和 `createdb` 的目录。

```bash
pnpm experiment:context-opportunity:pg
```

本轮还增加了自动候选的完整链路回放：

```bash
pnpm experiment:context-task:pg
```

它把 JEV 讨论的四条合成消息放进同一个模拟话题根，先经过真实的 AsyncOrchestrator 和 AsyncTaskRuntime，再交给仓库现有的 `NativeOfficeBackend`。Worker 使用测试中的真实 DSH Cordis／AgentFactory、SessionStore、`SqlSessionPersistence` 和受限工具注册，执行 `orchestrator_read` 两次及 `orchestrator_report` 一次，完成会话事件落库、报告发布、Assignment 结束和 Loom 生命周期排空。自动评估返回带 context-research 规则的 inferred accept，运行时随后创建工单，并将确认与结果各写成一个 DurableOutbox 意图。交付传输只返回本地 synthetic-receipt-*，不会访问飞书或其他外部服务，也不调用真实模型或联网插件。

使用现有 Harness 凭据和 DashScope OpenAI 兼容接口运行真实 Provider 回放：

```bash
pnpm experiment:context-task:live:pg
```

该命令仍使用同一组四条合成消息、隔离 PostgreSQL、受限工具注册和本地交付替身。模型默认为 `deepseek-v4.1-flash-1017`，默认读取 `~/.local/share/superagent/dsh/.credentials.yaml` 中的 `DASHSCOPE_API_KEY`，也可用 `LOOM_CONTEXT_MODEL_KEY`、`LOOM_CONTEXT_CREDENTIALS_FILE`、`LOOM_CONTEXT_MODEL` 和 `LOOM_CONTEXT_MODEL_URL` 覆盖。密钥只在进程内使用，不写入脚本、数据库或输出。真实模型响应驱动 `NativeOfficeBackend` 的 DSH Worker 工具循环，回放仍使用确定性的 `companyNativeFixture` AgentFactory 宿主以固定工具范围和终止条件，因此不访问真实群聊、联网插件或飞书发送；如需独立验收完整的全局 DSH AgentLoop，可使用 `scripts/smoke-dsh-office.mjs --live`。

完整 rc.3 AgentLoop 的真实模型回放使用独立启动器：

```bash
LOOM_RC3_HARNESS_ROOT=/absolute/path/to/@deepseek-ai/dsh \
pnpm experiment:dsh-rc3:live:pg
```

启动器会验证 Harness 版本必须为 `0.2.1-rc.3`，创建临时 PostgreSQL 与 `loom_agentloop_test`，再调用真实 Loader、AgentLoop、preset registry、pi-ai adapter、SQL Session provider 和公司服务。它默认跑 `restart` 与 `takeover` 两个合成场景，使用 DashScope `deepseek-v4.1-flash-1017`，输入为虚构 R1/R2，交付只进入隔离 FeishuWire。最近一次回放产生 10 次真实模型调用，两场景均完成跨进程 Session 接续和一次隔离文件交付，第三次 inspect 没有新增 Session 事件或重复交付。模型密钥只通过进程环境传递，不写入 PostgreSQL 或日志。

本次验收机没有全局 PostgreSQL。本机使用 Ubuntu 26.04 的软件包，可按以下步骤在临时目录解包工具并复现，整个过程无需 sudo。

```bash
pg_tools=$(mktemp -d)
(cd "$pg_tools" && apt-get download postgresql-18 postgresql-client-18 libpq5 &&
  for deb in ./*.deb; do dpkg-deb -x "$deb" unpacked || exit 1; done)
pg_lib="$pg_tools/unpacked/usr/lib"
PG_BINDIR="$pg_lib/postgresql/18/bin" LD_LIBRARY_PATH="$pg_lib/$(dpkg-architecture -qDEB_HOST_MULTIARCH)" pnpm experiment:context-opportunity:pg
```

策略回放命令 `experiment:context-opportunity:pg` 每次创建独立数据目录和测试库 `loom_context_replay`，仅在权限为 0700 的临时目录监听 Unix socket。启动器将合成消息交给独立 Node 进程，并在两次切换时分别重启数据库和更换回放进程。正常结束或断言失败都会停止测试实例、清理数据目录。命令输出数据库版本、三个阶段各自的数据库与回放进程 PID，以及各项断言通过后的计数。

## StateStore 回放结果

同一组 6 个场景共 15 次输入，其中 14 条有独立消息 ID。下表使用基础规则，模式由数据库中当前工作空间的配置决定。

| 模式 | 曾创建候选 | 最终观察中 | 最终符合自动处理条件 | 群成员已回答 | 重开库后 15 次输入新增记录 |
| --- | ---: | ---: | ---: | ---: | ---: |
| off | 0 | 0 | 0 | 0 | 0 |
| observe | 6 | 5 | 0 | 1 | 0 |
| auto | 6 | 0 | 5 | 1 | 0 |

JEV 讨论的前三条消息仅提供上下文。第四条追问模型原理时，两种启用模式分别留下观察记录和自动处理资格。重复投递同一条消息保留原判。另一组缓存讨论中，参与者随后给出了答案，对应候选转为已回答。闲聊和敏感问题各产生 0 条候选。RAG 与 SQL 在同一群各有一条候选，两个群讨论相同的 JEV 问题也各有一条候选。

三种模式下，产品工单、执行请求、原生会话、后台作业和发件箱记录均为 0。脚本会逐项断言。上述数量衡量的是这组固定样本的行为，真实群聊的误报率和漏报率仍待评估。

## PostgreSQL 模式切换与重启验收

PostgreSQL 18.6 上逐条比对了三个固定模式的候选、决策回执与 SQLite 基线，包括记录 ID、版本和内容。首次重启后，每种模式重投全部 15 次输入，45 次均返回 `duplicate`。每个空间重投前后的快照指纹一致，覆盖设置、来源窗口、候选、审计、变更游标和作业。三种模式的变更条数分别保持为 17、38、38。

## Auto 候选到工单、Worker 与交付

在独立的 PostgreSQL 18.6 测试库中，四条同一话题的合成消息在 auto 模式下只产生 1 个评估。完整链路结果如下：

| 阶段 | 结果 |
| --- | ---: |
| 工单 | 1 |
| 决策 | 1 条 inferred accept |
| Assignment | 1 次，最终 completed |
| DSH Worker 调用 | 1 次，实际经过 `NativeOfficeBackend` |
| DSH Session 工具调用 | 3 次，`orchestrator_read` ×2、`orchestrator_report` ×1，并写入 SQL 会话日志 |
| 持久交付意图 | 2 个，确认与结果各 1 个 |
| 模拟交付回执 | 2 个 |
| 完成后剩余作业／声明 | 0 |

随后使用 pg_ctl -m fast 重启数据库，更换为新的 Node 回放进程，并用原始 4 个消息 ID 重投。4 次接收全部返回 duplicate。新进程重新装配了 DSH Worker 适配器并读取原有 Session 日志，但不会再次调用 Worker。工单、决策、Assignment 和交付意图的 ID 与回执保持一致，新的 Worker 调用为 0，新的模拟发送为 0，待处理作业仍为 0。数据库重启前后的 postmaster PID 和回放进程 PID 均不同。

本次真实 Provider 回放的 seed 阶段输出 `provider=dashscope`、`model=deepseek-v4.1-flash-1017`、`modelCalls=4`，仍得到相同的 1 条工单、3 次受限工具调用和 2 个交付回执；resume 阶段 `modelCalls=0`，说明重复投递没有重新进入模型或 Worker。

这次回放验证的是“已完成任务再次收到相同消息”这一恢复边界，以及 Loom 到 DSH Worker 的会话落库和工具门禁。确定性命令验证任务幂等，`experiment:context-task:live:pg` 额外验证真实模型 Provider 的工具循环、同一 PostgreSQL 重启和重复投递边界。联网插件、真实 Feishu 发送，以及 Worker 在外部副作用进行到一半时的崩溃恢复仍需单独验收。个人模式的合成消息统一归属于授权主人，未扩展个人模式的多主人权限。

另用独立空间回放 JEV 讨论，通过工作台同一条 `PATCH mode` 产品命令往返切换模式，验证策略版本对新旧消息的影响。

| 操作 | 实际结果 |
| --- | --- |
| 在 observe 收到第四条追问 | 创建 1 条候选，状态为 observed，候选版本 v1 |
| 切到 auto，重启数据库和回放进程，再投原消息 | 命中已有回执，候选仍为 observed、v1 |
| 给同一问题一个新消息 ID，同时投递两次 | 一次 reused、一次 duplicate，同一候选更新为 eligible、v2 |
| 切回 observe，再次重启，重投前述五条不同 ID 的消息 | 五次均为 duplicate，候选仍为 eligible、v2 |
| 再发一条新 ID 的同题追问 | 复用原候选，更新为 observed、v3。原回执保留当时的模式、配置版本和决定 |

此次 JEV 候选 ID 始终为 `ctx-5d8093b4ad716917ffa6839144579cb0`。切换空间最终有 6 条独立消息回执、1 条候选。两次模式变更各产生 1 条 `policy.changed` 配置通知，均未被消费。任务作业、产品工单、执行请求、原生会话与对外投递均为 0。本次重启使用 `pg_ctl -m fast` 有序停启，断电恢复和真实 Worker 的端到端幂等性另行验收。

## 四条 JEV 消息进入真实 rc.3 Router 和 Worker

在仓库根目录运行以下命令。启动器需要已安装的 `@deepseek-ai/dsh@0.2.1-rc.3`、可执行的 PostgreSQL 工具和真实模型凭据，测试库由启动器创建和销毁。

```bash
pnpm build
LOOM_RC3_HARNESS_ROOT=/absolute/path/to/@deepseek-ai/dsh \
pnpm experiment:context-opportunity:rc3:live:pg
```

[JEV 回放脚本](../scripts/fixtures/jev-office.mjs) 复用原始四条消息及时间、同一话题和两个虚构的授权发言者。实验群在 auto 模式下预先授权一份简短的问题简报。交付内容为讨论中的观点、待核实的问题、应查的资料方向及消息引用。飞书收件和文件发送均在本地模拟，实际出网仅调用模型 Provider。

前三条输入各留下忽略回执。第四条追问 JEV 的原理和解码速度时，既有判断器在 PostgreSQL 登记一个 eligible 候选并关联四个来源。回放适配器按该候选的来源 ID，把原始消息整批交给编排器，再启动消费者。Router 在独立原生 Session 中通过工具记录 inferred accept；Worker 使用自己的原生 Session 读取材料并提交报告。实验不追加用户消息，也不在脚本中指定 Router 的决定。

| 独立场景 | Worker 执行被打断后 | PostgreSQL 重启，换进程重投四条原消息 |
| --- | --- | --- |
| 有序重启 | 从原 Session 接续，完成一份报告并向模拟原线程交付一次 | 机会判断与任务入口各命中四次去重，新增模型调用、Worker 执行、文本和文件发送均为零 |
| 人工接管并交还 | 先保存人工 v1，交还后沿用同一工单生成 v2，保留人工标记并交付一次 | 同样全部去重，原工单、Assignment 列表、两个 Session 的事件数、产物哈希与交付回执保持一致 |

使用 DashScope 的 `deepseek-v4.1-flash-1017` 连续两轮完成上述全部场景，共分别调用真实模型 12 和 13 次。最终复跑中，有序重启场景首次执行和恢复分别调用 2 和 2 次，人工接管场景分别调用 3 和 6 次。两个场景使用独立空间。每个空间只出现一项机会、一条接受决定、一张工单和一个由 Agent 发布的版本。脚本从数据库读回四条来源的绑定，并逐字节比较交付文件与持久版本。恢复阶段实际运行 Worker 以完成中断的任务；表中零次执行指完成后的原消息重投。

接管场景中，被替换的旧 Assignment 留下 1 条 held 的启动作业。脚本核对旧 Assignment 已结束、作业不能被领取、没有活跃声明，新 Assignment 完成了交付，重投后旧作业仍保持挂起。这是待处理的旧作业生命周期问题。早期试跑还观察到 1500 token 的单次预算触顶，Worker 未提交结构化报告。本实验将每次模型输出上限设为 6144；调用量随模型输出变化。该样本只验证离线授权简报、任务恢复和去重；线上误报率、联网调研质量以及真实群投递需分别验证。

## 一条消息如何落账

1. 合成事件使用现有飞书消息解析器转换为 Trigger。回放适配器在当前事务内通过 ProductAccess 读取安装、配置版本、群范围、发送者权限和策略。每次接收都检查监听范围，主动候选只使用范围内人类发出的无 @ 群消息。
2. 内存基线在最多 32 条消息中查找尚未回答的研究问题，用技术词、疑问表达和回答标记形成可复核的判断。主会话按群分窗，话题回复单独分窗。时间倒退的输入记为迟到。窗口保存授权范围的指纹，来源、名单或匹配规则变化后重新积累上下文。
3. 实验配置显式登记“讨论中的资料查阅”规则 `context-research`。普通的查阅请求规则继续沿用原有语义。回放复用现有策略的 `gate`、`delegationMatches` 和 `admitsInferred`。基础规则服从全局模式，带有持续委托的实验规则还受委托人、群、关键词、生效时间和委托自身模式约束。暂停和规则禁用都会阻止新候选。
4. StateStore 的 `source-state` 保存有限窗口与候选，`audit` 保存按消息 ID 唯一的原判、输入摘要哈希、来源 ID 和策略版本。观察记录带有 `would_accept`，自动模式记录 `eligible`。资格描述当时的策略决定。新事件可依当前策略更新同一个候选，原消息重投只做幂等检查。相同消息 ID 携带不同内容时事务报冲突。
5. 候选的键包含安装、群或话题以及归一化问题。当问题省略主题时，键还包括由前文推断的主题。窗口、决定回执和候选更新在同一事务提交。已回答的候选保留历史，后续执行或重新开放的生命周期留待接入任务系统时定义。

## 实现与边界

- [离线判断器与内存基线](../src/context-opportunity.ts)
- [持久化回放适配器](../src/state/context-opportunity.ts)
- [回放命令](../scripts/replay-context-opportunity.mjs)、[PostgreSQL 隔离启动器](../scripts/replay-context-postgres.mjs) 与 [实验配置](../scripts/fixtures/context-replay.ts)
- [自动任务完整链路回放](../scripts/replay-context-task.mjs)、[确定性 PostgreSQL 启动器](../scripts/replay-context-task-postgres.mjs) 与 [真实 Provider 启动器](../scripts/replay-context-task-live-postgres.mjs)
- [判断测试](../tests/context-opportunity-replay.spec.ts) 与 [持久化契约测试](../tests/state-contract/context-opportunity.spec.ts)

SQLite 契约测试另覆盖持续委托、禁用与暂停、越界发送者和群、事务回滚及窗口轮转。真实 Provider 回放只覆盖合成输入和受限 DSH Worker 工具循环，不改变真实群聊、联网插件或飞书交付的边界。生产 Worker 调度、真实消息质量和外部副作用中断恢复仍待验收。

## 公司飞书入口的按群试点

公司服务通过 `LOOM_CONTEXT_RESEARCH_SPACES` 指定试点。值是 JSON 对象，键为已登记的工作空间 UUID，值为开始接收的 UTC ISO 时间。缺省为空。每群已有的「资料查阅」规则、监听开关、主人和自主模式继续生效。停用资料查阅或切换“已关闭”可停止新的判断。部署前的消息和旧任务不会回填。

`DurableFeishuSource` 和 `AsyncOrchestrator.receive` 在写入来源的同一事务内记录判断。按群或话题保留最近 20 分钟、最多 32 条消息，主群消息仅选择提及当前主题的相关材料，最多绑定 8 条。普通成员可提供事实，新的调查只能由当前主人发言触发。开放技术问题、可查证的未决选型、尚无人核实的资料都可成为候选；候选本身不创建工单。

现有 DSH Router 将候选与实际发言、资料查阅规则一同评估。观察模式记录判断。自动模式在同一工作空间事务内再次核对机会是否仍待处理，再写入接受决定、工单绑定及来源。Worker 可从任务读取关联的讨论材料，交付遵循既有原线程策略。判断回执位于 `audit` 的 `context.decisions` 关系，接受决定审计含 `contextOpportunity` 与 `contextSourceIds`。精确重复的提问按机会 ID 复用，改写同义句的语义去重仍待真实样本验证。人工标注和误触发率统计另行开发。

2026-11-19，公司盒子版本 `20261119-context-97ae07cfc1` 已在三个显式配置的群启动。切换时既有任务沿用原有 office-research 规则。新判断的线上命中以切换后的新增 decision 记录为准。

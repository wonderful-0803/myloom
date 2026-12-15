# Loom 代码审查报告

本次审查核对当前 Loom 源码中的可复现问题，重点查看任务投递与控制、飞书跨设备同步、工作台和桌面端。P1 表示核心流程持续受阻，P2 表示具体用户操作或状态展示出错，P3 表示局部交互受影响。

## P1 · 单个会话同步到 201 条消息后，整个飞书同步项目无法读取

上传时，`SyncHub` 将每批消息合并到会话。累计上限是 20,000 条消息和 200 万字符。读回同一会话时，`FeishuCloud.rebuild` 用单批 `Snapshot` 的规则校验累计消息，最多接受 200 条。项目请求会先重放所有会话，因此一条会话超限就会使项目详情、会话原文和 AI 续接一起失败。后续同步也无法向该项目追加消息。 [src/sync/hub.ts:98](../src/sync/hub.ts#L98) · [src/sync/model.ts:11](../src/sync/model.ts#L11) · [src/sync/feishu-cloud.ts:100](../src/sync/feishu-cloud.ts#L100) · [src/sync/feishu-cloud.ts:145](../src/sync/feishu-cloud.ts#L145)

**验证。** 使用真实 `FeishuSync`、内存 SQLite 和飞书云盘替身。第一次回填后能读到 150 条消息。第二次回填使累计消息达到 201 条，连接器仍记录成功。紧接着读取项目，累计消息数组超过单批上限，项目请求失败。 [src/sync/client.ts:110](../src/sync/client.ts#L110)

## P1 · 暂停期间留下的待投递消息会阻塞同一飞书话题

工作空间暂停后，如果消费者此时领到一条已排队的消息，`requireAgent` 会在发送前抛错。消费者把作业挂起，投递记录仍是 `pending`。恢复工作空间后，这条投递仍挂起，同话题的新消息继续等待它完成。现有投递核查入口只接受 `unknown`，无法处理这条已确定未发送的记录。 [src/state/controls.ts:33](../src/state/controls.ts#L33) · [src/state/consumer.ts:128](../src/state/consumer.ts#L128) · [src/state/product.ts:430](../src/state/product.ts#L430) · [src/state/outbox.ts:85](../src/state/outbox.ts#L85) · [src/state/outbox.ts:114](../src/state/outbox.ts#L114)

**验证。** 用真实 SQLite 状态存储和 `AsyncTaskRuntime` 消费者执行暂停、恢复，再加入两条新消息。旧作业进入挂起，同话题的新消息继续等待，另一话题的消息正常到达发送替身。核查旧记录时，入口因其状态仍为 `pending` 拒绝处理。 [src/state/runtime.ts:65](../src/state/runtime.ts#L65)

## P2 · 工作空间接口故障时，桌面端无法停止已确认归属的助手

桌面端先核对单一进程、项目目录和服务地址。随后只要工作空间快照读取失败，桌面端就把 `connected` 留为 `false`。托盘据此禁用「停止助手并退出」，显式停止也在调用管理命令前被挡住。接口故障期间，用户无法从桌面端停止仍在运行的助手。 [desktop/runtime.cjs:81](../desktop/runtime.cjs#L81) · [desktop/runtime.cjs:95](../desktop/runtime.cjs#L95) · [desktop/runtime.cjs:106](../desktop/runtime.cjs#L106) · [desktop/main.cjs:92](../desktop/main.cjs#L92)

**验证。** 对真实 `RuntimeLink` 使用同一个归属校验通过的进程替身。工作空间快照读取失败时，显式停止只查询进程状态。快照恢复后，同一停止操作调用了停止命令。

## P2 · 暂停或接管写入成功后，工作台仍会启用旧按钮

写入结束时，`LiveApp` 先解除忙碌状态再刷新。若已有一次写入前发起的快照请求在途，`startLiveSync.refresh()` 直接等待旧请求，随后没有发起新的读取。任务详情仍按旧控制版本显示「暂停」和「接管」，用户可能再次提交过时的操作，直至下一次轮询或主动刷新。 [loom/src/client/LiveApp.tsx:145](../loom/src/client/LiveApp.tsx#L145) · [loom/src/client/live-sync.ts:4](../loom/src/client/live-sync.ts#L4) · [loom/src/client/live/Details.tsx:82](../loom/src/client/live/Details.tsx#L82)

**验证。** 使用真实 `startLiveSync` 延迟第一次读取，在提交版本 2 后调用并等待刷新。页面仍收到版本 1，且只发起了一次读取。

## P2 · 任务交付查询会漏掉已保存的回执

外部状态版的任务交付接口先按记录 ID 取整个空间的前 100 条回执，再在内存中过滤当前任务和操作者。其他任务的回执可以占满这 100 条，使选中任务返回空列表。共享群详情也先取全空间最近的 100 条，再按任务筛选。用户打开旧任务时可能看不到已成功的投递记录。 [src/state/product.ts:461](../src/state/product.ts#L461) · [src/state/results.ts:50](../src/state/results.ts#L50) · [src/state/sql.ts:178](../src/state/sql.ts#L178) · [src/state/product.ts:142](../src/state/product.ts#L142) · [loom/src/client/live/Details.tsx:54](../loom/src/client/live/Details.tsx#L54)

**验证。** 向真实 SQLite 状态存储写入其他任务的 100 条回执和选中任务的 1 条已发送回执。选中任务的回执在库中可读，工作台任务交付查询返回空列表。

## P3 · 更新公告叠在任务详情上时，Esc 会关闭下层详情

任务详情可以先于异步加载的更新公告打开。两个弹层都在 `document` 上监听键盘事件。先打开的任务详情会先消费 `Escape` 并关闭。其清理函数还会恢复页面滚动，此时获得焦点的更新公告仍然开着。 [loom/src/client/live/EmployeeSetup.tsx:83](../loom/src/client/live/EmployeeSetup.tsx#L83) · [loom/src/client/live/EmployeeSetup.tsx:98](../loom/src/client/live/EmployeeSetup.tsx#L98) · [loom/src/client/live/Releases.tsx:45](../loom/src/client/live/Releases.tsx#L45) · [loom/src/client/live/ui.tsx:12](../loom/src/client/live/ui.tsx#L12)

**验证。** 在 jsdom 挂载真实任务抽屉组件和更新公告组件。焦点位于公告时按 Esc，下层抽屉消失，公告仍在，页面滚动恢复。

## 验证范围与限制

- 根项目和 Loom 前端的 TypeScript 检查通过。Loom 前端测试、桌面端单元测试，以及运行时、录音、飞书同步、工作台刷新和产物投递的专项测试通过。
- 隔离环境禁止绑定回环端口。自建同步、公司产品 HTTP 和飞书多维表格 HTTP 中依赖回环监听的用例超时。PostgreSQL 用例缺少隔离测试数据库而跳过。`pnpm` 不可用，类型检查和测试直接调用项目已安装的工具。当前快照缺少可用的 Git 元数据，报告行号以工作区源码为准。
- poteto-mode 的 **Prove It Works** 要求核对实际行为，此处用合成输入运行真实组件并检查返回值和持久状态。**Fix Root Causes** 用于把症状追到首次出错的位置，例如追到飞书历史重建错误地使用了上传批次上限。**Minimize Reader Load** 用于保留每项发现中能解释影响的入口和关键判断。
- 当前环境没有独立待办工具。评论和契约审查使用 Codex 子代理。跨供应商复核缺少可用模型，所选技能的会话记录核对要求访问项目目录之外，因此两步均未执行。

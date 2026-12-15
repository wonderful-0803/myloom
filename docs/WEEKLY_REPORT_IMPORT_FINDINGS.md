# 周报导入失败调查

## 复现与原因

用合成 TXT 周报复现了「拾序暂时无法整理这份报告，请稍后重新导入。」。正文包含可逐字核对的项目进展，未标注报告周期或下一步。测试通过周报导入服务和后台作业调用拾序的 DSH 适配器，模拟模型提交空的 `period`，以及缺省或为 `null` 的 `next`。 [回归用例](../tests/dsh-state/company.spec.ts#L58)

原校验允许省略 `period`，但要求传入的字符串至少四个字符，同时要求每条进展的 `next` 都是字符串。模型按提示留空时，提交工具会拒绝整份结果。拾序结束时缺少已提交的结构化结果，后台作业将导入标为失败并显示通用提示。 [提交工具](../src/state/native.ts#L286) · [失败处理](../src/state/group-summaries.ts#L739)

## 修复

导入接受空周期，并把缺省或为 `null` 的下一步保存为空字符串。看板仍从原文提取并核对周期与进展引文，缺少可用周期时显示「导入的周报」。修复前，合成用例进入失败状态并显示反馈中的文案。修复后，同一用例发布两条有原文依据的进展，周期和下一步均保持空白。 [导入校验](../src/state/group-summaries.ts#L63) · [引文核对](../src/state/group-summaries.ts#L649) · [周期显示](../src/state/group-summaries.ts#L719)

## 验证与交接

- 类型检查和后端构建通过。导入、公司 DSH 适配器、群总结和多维表格的可运行后端用例共 42 项通过。导入弹窗和个人看板的前端用例共 4 项通过。
- 宿主发布门禁应使用隔离 PostgreSQL 并允许运行回环 HTTP 测试，完整执行 `pnpm check`。沙箱禁止监听回环端口，且本次未配置隔离 PostgreSQL。相关测试包括 [导入与授权](../tests/state-contract/report-import.spec.ts#L49)、[看板与群权限](../tests/state-contract/groups.spec.ts#L393)、[多维表格授权](../tests/state-contract/summary-base.spec.ts#L270) 和 [公司 DSH 回归](../tests/dsh-state/company.spec.ts#L57)。
- 本次使用合成材料和替身模型。原出错周报和导入方式尚未提供，原始事件及真实飞书和模型链路待复验。

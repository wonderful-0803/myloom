# 群录音与会议纪要

公司工作空间按自主处理模式接收群录音。试点使用百炼 `qwen-audio-3.1-asr-flash-filetrans`，可选本机 SenseVoice。云端失败不会自动切换服务。

## 使用流程

在已登记的群选择「自动执行」，工作空间会处理之后收到的新录音，纪要发回原话题。转写服务与录音处理记录可在「设置 → 监听与服务 → 群录音纪要」查看。选「仅观察」只核验并记录符合条件的录音，不下载、不启动任务，也不发消息。选「已关闭」停止自动录音处理。切换模式不重放此前已观察或已补读的历史录音。

任意群成员发送语音或支持的录音附件时，Loom 用机器人身份读取原消息，核验群、发件人、资源键和消息状态。只有原生 audio 消息或有音频扩展名的原生 file 消息会进入录音流程。文本中出现的文件键不授予访问权。

自动处理由当前工作空间授权，附件的实际发送者单独记录。任务授权成员可在工作台暂停或接管，也可在原话题回复对应录音“取消”。旧版已入队、仍依赖确认的录音继续使用原委托和确认状态。

核验通过后建立普通 Loom 任务，可查看进展、暂停、接管和读取版本化报告。受控转写工具只接收任务绑定的录音。转写保留时间戳，说话人匿名编号无法用于认定真实姓名。Worker 必须分页读完整份转写后才能提交定稿，纪要中的决定、负责人和截止时间缺依据时标待确认。

录音纪要统一交付可编辑的 Word 附件。正文包含讨论重点、明确决定、待办和待确认项，保留录音时间引用，事项较多时可用表格。Loom 校验正文并生成 DOCX，普通群成员与任务授权成员发送的录音走同一条链路。`tests/state-contract/recordings.spec.ts` 验证两种身份的文件均按此标准回到各自原话题，普通群成员仍需相应授权才能查看或接管任务。

文字转写稿仍走既有文字任务规则；单纯分享文字不自动视为要求生成纪要。

## 服务配置

百炼模式需要 Node、`ffmpeg` / `ffprobe`，不需要本地 ASR 模型。由服务器管理员配置以下环境变量，不在聊天或网页中粘贴密钥：

```ini
LOOM_ASR_PROVIDER=bailian
LOOM_ASR_MODEL=qwen-audio-3.1-asr-flash-filetrans
LOOM_ASR_API_KEY_FILE=/var/lib/loom/asr.key
LOOM_ASR_ENDPOINT=https://dashscope.aliyuncs.com/api/v1
```

凭据文件归服务账号所有、权限 0600。端点只接受已支持的百炼 HTTPS 地址。录音处理授权绑定当时的工作空间和实际转写服务，服务或模型变更后旧的授权失效。

试点使用官方 SDK 对应的私有临时上传协议：上传策略为 private；百炼 API Key 只发往配置中的百炼 API，上传和结果下载不携带该 Key。OSS 主机和结果 URL 限制为供应商 HTTPS 域名，不跟随重定向。临时 URL 按官方 48 小时有效期管理，不宣称已从供应商立即删除音频。正式企业部署需换成公司受管私有 OSS，明确存储清理、数据处理与留存策略；官方也不建议临时上传空间用于生产或高并发。

服务重启或工具重试时，有实际 task_id 的任务继续查询；提交结果不明时不自动再提交。暂停、撤权会停止本机后续操作和结果发布，已经提交的云端任务可能继续计算；不能宣称已取消云端计算或撤回已经发出的报告。

本地可选模式设 `LOOM_ASR_PROVIDER=local`、`LOOM_ASR_PYTHON` 和 `LOOM_ASR_MODEL_DIR`；模型目录需要 `model.int8.onnx`、`tokens.txt`、`silero_vad.onnx`，使用 sherpa-onnx 2.0.1 与 numpy 2.2.6。模型和运行时独立部署，不打入用户安装包。

## 边界与验收

单份录音不超过 80 MB / 2 小时；本群滚动 24 小时最多创建 6 个录音任务，单次转写墙钟上限 30 分钟。多声道音频在本机合并后送入识别，避免只取第一声道遗漏发言。解码拒绝网络协议及播放列表格式，不提供通用文件工具。超限、空白或识别不完整时报告受阻，不截断后冒充完整纪要。

临时音频正常完成或失败后删除。转写、来源哈希及工作空间授权依据持久保存。转写读取、提交定稿与发送报告前复核原消息。群自主处理模式改为仅观察或关闭后，自动任务不能继续转写或发出排队的报告。已有转写和报告的访问仍受本群任务及来源权限限制。

实现：`src/app/meetings.ts`、`src/asr-bailian.ts`、`src/audio.ts`、`src/meeting-delegation.ts`，复用 `delegations.ts`、`resources.ts`、`sessions.ts`、`artifacts.ts`、`result-delivery.ts` 及 Loom 委托页。

隔离测试：`tests/meetings.spec.ts`、`tests/asr-bailian.spec.ts`、`loom/src/client/live/MeetingDelegation.test.tsx`。覆盖同意、主人身份、群／原线程、重复消息、取消、过期、撤权、暂停、来源变更、正文分页门禁、云任务接续与密钥隔离。测试中的飞书和模型外部操作使用替身，不等于真实群验收。

真实服务验证：一体机已用实际百炼凭据通过 private 上传、异步 task_id、轮询和结果读回，5.592 秒官方中文音频转写为“开放时间早上9点至下午5点。”，含时间戳与匿名说话人。单独本地 SenseVoice 也识别同一示例，但未启用于公司服务。该示例只验证服务连接，后续真实群验收单独记录。

实际公司服务已于 16:50 升级并启用「群录音会议纪要」，仅 Harness研究小小组，保留用户选定的四位主人。委托页已读回服务配置与生效回执，部署版本、备份及证据见 [SERVER_DEPLOYMENT.md](SERVER_DEPLOYMENT.md)。

参考：[百炼 Filetrans 官方 API](https://help.aliyun.com/zh/model-studio/qwen-audio-asr-filetrans-http-api)、已查阅的官方 dashscope 2.0.3 SDK `resources/_oss_upload.py`；[可选本地识别 API](https://k2-fsa.github.io/sherpa/onnx/sense-voice/python-api.html)。

## 真实群验收（2026-11-06 16:54–16:59）

Yoyo 无 @ 上传 2441.492 秒 m4a，机器人只在原线程询问一次。登登在同一话题确认，建立任务 `4e157ffba56ffff6014905e87753fcf8`；表明已选择的不同主人可以提供录音与确认，并非仅管理者自己的上传可触发。百炼异步任务成功，保存 20,984 字符带时间戳转写，Worker 分页全文读取后提交 v1，约 141 秒发出附件。

登登在原线程补充“是不是有点太简略了”，沿用同一任务生成详版 v2，v1 保留。两份报告均由飞书原生接口读回并实际下载，分别与 Loom 保存版本 SHA-256 一致；来源、确认和附件群及原线程均一致。本轮无工具失败，但不把这一观测值当作性能保证。

证据：服务器 `/var/lib/loom/acceptance/recording-live-verification.json`、`recording-live-v2-verification.json`，开发机同名文件位于 `.artifacts/aibox-deploy/`，管理页截图 `recording-delegation-live-done.png`。证据只公开元数据／哈希，不把会议正文写入版本库。实际已验证来源、授权链路、全文读取与版本交付；完整语音识别准确率、匿名说话人归属和纪要语义仍由参会人核对。原生语音消息、真实执行中取消／撤权及企业资料留存仍需进一步验收。

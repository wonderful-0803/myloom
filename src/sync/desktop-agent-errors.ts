export const desktopAgentMessages = {
  'desktop-codex-only': '这版桌面连接器支持 Codex。请返回偏好设置选择 Codex 后再连接。',
  'desktop-codex-missing': '未找到支持此连接器的 Codex CLI。请安装适配的客户端并登录后重试。',
  'desktop-windows-network': 'Windows 的专用连接规则未启用。请联系管理员运行安装包内的连接器设置，再重试。',
  'desktop-isolation-failed': '本机 Codex 的隔离检查未通过。请在 Loom 桌面端查看本机连接器的配置。',
  'desktop-model-failed': '本机 Codex 已启动，但模型连接未通过。请先在本机 Codex CLI 中验证登录和网络。',
} as const

/** A bounded error shown by the local one-click page without raw CLI output. */
export class DesktopAgentSetupError extends Error {
  readonly issue: keyof typeof desktopAgentMessages
  constructor(issue: keyof typeof desktopAgentMessages) {
    super(desktopAgentMessages[issue])
    this.issue = issue
  }
}

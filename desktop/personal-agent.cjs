'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { app, BrowserWindow, dialog, Menu, nativeImage, powerMonitor, safeStorage, shell, Tray } = require('electron')
const { privateDirectory } = require('./private-files.cjs')

/** Company configuration is local to the app bundle and never comes from a pairing request. */
function companyConfig() {
  const file = path.join(__dirname, 'personal-agent-config.json')
  const value = app.isPackaged ? JSON.parse(fs.readFileSync(file, 'utf8')) : {
    origin: process.env.LOOM_DESKTOP_WORKBENCH_ORIGIN,
    ca: process.env.LOOM_DESKTOP_WORKBENCH_CA_FILE && fs.readFileSync(process.env.LOOM_DESKTOP_WORKBENCH_CA_FILE, 'utf8'),
  }
  const origin = new URL(value.origin)
  if (origin.protocol !== 'https:' || origin.origin !== value.origin || value.ca && typeof value.ca !== 'string')
    throw new Error('请使用公司提供的 Loom 连接器配置。')
  return { origin: origin.origin, ca: value.ca }
}

async function messageBox(options) {
  if (process.platform !== 'darwin') return dialog.showMessageBox(options)
  // A macOS alert with no parent runs synchronously and cannot be cancelled
  // by an expired one-use code or the desktop lifecycle.
  const parent = new BrowserWindow({ title: options.title, width: 450, height: 200, resizable: false, minimizable: false,
    show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  parent.show()
  try { return await dialog.showMessageBox(parent, options) }
  finally { if (!parent.isDestroyed()) parent.destroy() }
}

async function run() {
  const config = companyConfig()
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统凭据存储不可用。请登录电脑并解锁系统钥匙串。')
  const binary = process.platform === 'win32' ? 'loom-agent-supervisor.exe' : 'loom-agent-supervisor'
  const bundle = app.isPackaged ? path.join(__dirname, 'desktop-personal-agent.mjs')
    : path.join(__dirname, '..', 'lib', 'desktop-personal-agent.mjs')
  const supervisor = path.join(app.isPackaged ? __dirname : path.join(__dirname, 'dist', 'native-agent'), binary)
  const { startDesktopPersonalAgent } = await import(pathToFileURL(bundle).href)
  const dataDir = path.join(app.getPath('userData'), 'device')
  let stop, state = '正在启动', wanted = true, quitting = false, exited = false, statusOpen = false
  let lifecycle = Promise.resolve()
  const trayFile = process.platform === 'darwin' ? 'trayTemplate.png' : 'icon.png'
  const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', trayFile))
  if (process.platform === 'darwin') icon.setTemplateImage(true)
  const tray = new Tray(icon)
  // The deployed workbench and the renamed Personal Agent settings share this entry.
  const open = () => void shell.openExternal(config.origin + '/orchestrator/loom/#settings-codex-worker')
  async function show() {
    if (statusOpen || quitting) return
    statusOpen = true
    try {
      const answer = await messageBox({ type: 'info', title: 'Loom · 个人 Agent', message: state,
        detail: config.origin, buttons: ['打开工作台', '关闭'], defaultId: 0, cancelId: 1, noLink: true })
      if (answer.response === 0 && !quitting) open()
    } finally { statusOpen = false }
  }

  function render() {
    tray.setToolTip('Loom · 个人 Agent · ' + state)
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开 Loom 工作台', click: open },
      { label: state, enabled: false },
      { label: '查看连接器状态', click: show },
      { label: '重试连接器', enabled: !quitting, click: () => reconcile(true) },
      { type: 'separator' },
      { label: '退出个人 Agent 连接器', click: () => app.quit() },
    ]))
  }

  function reconcile(restart = false) {
    lifecycle = lifecycle.then(async () => {
      if (stop && (restart || !wanted)) { await stop(); stop = undefined }
      if (wanted && !stop) {
        try {
          const connector = await startDesktopPersonalAgent({
            ...config, supervisor, dataDir,
            privateDirectory: async directory => { privateDirectory(directory, directory === dataDir) },
            encrypt: text => safeStorage.encryptString(text),
            decrypt: data => safeStorage.decryptString(data),
            async confirm(group, member, origin, signal) {
              if (quitting || !wanted) return false
              const answer = await messageBox({
                type: 'question', title: 'Loom · 连接本机 Codex',
                message: `为「${group.replace(/\s+/g, ' ')}」连接这台电脑上的 Codex？`,
                detail: `飞书账号：${member.replace(/\s+/g, ' ')}\n工作台：${origin}\n\n启用派发后，Friday 会使用此电脑登录的 Codex 处理已授权的群任务，结果发回原话题。`,
                buttons: ['取消', '连接这台电脑'], defaultId: 0, cancelId: 0, noLink: true, signal,
              })
              return wanted && !quitting && answer.response === 1
            },
          })
          stop = connector.stop
          state = '连接器已就绪'
        } catch (error) {
          state = error.code === 'EADDRINUSE' ? '本机配对端口已被占用' : '连接器未就绪，请检查安装和系统配置'
        }
      }
      if (!wanted && !quitting) state = '连接器已暂停'
      if (!quitting) render()
    })
    return lifecycle
  }

  tray.on('click', show)
  app.on('window-all-closed', () => {})
  app.on('activate', show)
  app.on('second-instance', show)
  powerMonitor.on('suspend', () => { wanted = false; void reconcile(true) })
  powerMonitor.on('resume', () => { if (!quitting) { wanted = true; void reconcile() } })
  app.on('before-quit', event => {
    if (exited) return
    event.preventDefault()
    if (quitting) return
    quitting = true
    wanted = false
    // Wait for the native supervisor to stop the CLI before the app exits.
    void reconcile().finally(() => { exited = true; tray.destroy(); app.quit() })
  })
  render()
  await reconcile()
  show()
}

module.exports = { run }

#!/usr/bin/env node
import { AppGroupAdmins, AccessDenied, CliFeishuBase, CodexWorkerDirectory, FeishuLogin, GroupSummaries } from '../lib/state.js'
/** Explicit multi-group company launcher. One bot connection, one native root per persisted workspace. */
import { employeeRuntime } from './company-employee-runtime.mjs'
import { parseArgs } from 'node:util'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { readFile, lstat, realpath, mkdir, open } from 'node:fs/promises'
import { dirname, resolve, join, isAbsolute } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { profileModules, verifyProfileImports } from './company-profile-modules.mjs'
import { PostgresStateStore, ProductAccess, CliFeishuWire, GroupEventBroker, CompanyGroups, CompanyCapacity, CompanyGatewayHost, PersonalMemory, MemoryPrivacyJournal, productHttp, groupCompanyConfig, initializeCompany } from '../lib/state.js'
const { values } = parseArgs({ options: { profile: { type: 'string' }, 'harness-root': { type: 'string' }, 'groups-home': { type: 'string' }, help: { type: 'boolean' } } })
const app = resolve(dirname(fileURLToPath(import.meta.url)), '..'), roots = [], lifetime = new AbortController()
let store, groups, employees, memory, summaries, restoring, http, brokerRun, gatewayHost, stopping
async function stop() {
  return stopping ??= (async () => {
    lifetime.abort(); await restoring; await summaries?.stop()
    await Promise.allSettled([brokerRun, employees?.close(), memory?.stop(), groups?.close(), gatewayHost?.stop(), new Promise(done => http ? http.close(done) : done())])
    for (const root of roots.reverse()) { await root.get('loomCompany')?.stop().catch(() => {}); await root.fiber.dispose().catch(() => {}) }
    await store?.close()
  })()
}
async function privateInput(path) {
  if (!isAbsolute(path ?? '')) throw Error('Explicit absolute private input required')
  const info = await lstat(path)
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > 2000000 || await realpath(path) !== resolve(path)) throw Error('Private owned canonical input required')
  return JSON.parse(await readFile(path, 'utf8'))
}
async function directory(path) {
  await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() || info.mode & 0o077 || info.uid !== process.getuid?.() || await realpath(path) !== resolve(path)) throw Error('Private owned canonical directory required')
}
async function fixed(path, value) {
  try { const file = await open(path, 'wx', 0o600); try { await file.writeFile(JSON.stringify(value)); await file.sync() } finally { await file.close() } }
  catch (error) { if (error.code !== 'EEXIST' || JSON.stringify(await privateInput(path)) !== JSON.stringify(value)) throw Error('Existing group config differs; explicit migration required') }
}
try {
  if (values.help) console.log('company-groups-server --profile /private/existing-company-profile.json --harness-root /reviewed/dsh --groups-home /private/company-groups\nBuild first. Explicitly replaces the single-group launcher; stop the old source first. Existing primary SQL scope and histories remain unchanged. New groups are registered in the authenticated workbench. No auto-discovery or auto-authorization.')
  else {
    const profile = values.profile, harness = values['harness-root'], home = values['groups-home']
    if (![profile, harness, home].every(value => isAbsolute(value ?? ''))) throw Error('Explicit reviewed paths required')
    await directory(home); const original = await privateInput(profile)
    // These roots execute Agents only. Loom's own product HTTP serves the client once.
    // rc.3's client package inventory cannot compose our multiple server entry modules in secondary roots.
    for (const id of ['modules', 'client-hmr']) { const row = original.find(row => row.id === id); if (row) row.disabled = true }
    for (const [id, file] of [['loom-native-state', 'dsh-state.js'], ['loom-native-metadata', 'dsh-metadata.js'], ['loom-company-entry', 'company.js']]) {
      const entry = original.find(row => row.id === id)
      if (!entry || entry.disabled || await realpath(entry.name) !== await realpath(join(app, 'lib', file))) throw Error('Profile must select this reviewed application release')
    }
    await profileModules(profile, app); await verifyProfileImports(original, profile, harness)
    const entry = original.find(row => row.id === 'loom-company-entry'), primaryConfig = await privateInput(entry?.config?.configFile)
    if (primaryConfig.nativeState !== 'external' || !/^LOOM_[A-Z0-9_]+$/.test(primaryConfig.databaseUrlEnv)) throw Error('External native state required')
    const scope = { tenantId: primaryConfig.tenantId, spaceId: primaryConfig.spaceId }
    store = await PostgresStateStore.open({ connectionString: process.env[primaryConfig.databaseUrlEnv] })
    const access = new ProductAccess(primaryConfig.installationId), config = await store.transaction(scope, tx => access.configuration(tx))
    if (!config.group) throw Error('Existing primary group required')
    const wire = new CliFeishuWire({ cli: primaryConfig.cli, appId: config.installation.appId, botId: config.installation.botId, name: config.installation.name, brand: 'feishu' })
    await wire.verify(AbortSignal.timeout(60000))
    const broker = new GroupEventBroker(wire, { store, scope, access, appId: config.installation.appId, botId: config.installation.botId }), capacity = new CompanyCapacity(2, 1)
    const runningScopes = new Set(), workspaces = new Map(), privateRoots = new Map()
    const pilot = primaryConfig.origin.startsWith('https://') && ['feishu','feishu-workbench'].includes(primaryConfig.loginMode ?? 'feishu-workbench')
    const workerDirectory = pilot ? new CodexWorkerDirectory(store, scope) : undefined
    let workspacesRestored = !pilot, primary
    const foreground = async () => {
      if (!workspacesRestored) return true
      const backgrounds = ['personal.dream', 'workspace.dream']
      if (memory && await store.transaction(memory.scope, tx => tx.jobs.hasForeground(backgrounds))) return true
      for (const spaceId of runningScopes) if (await store.transaction({ ...scope, spaceId }, tx => tx.jobs.hasForeground(backgrounds))) return true
      return false
    }
    if (pilot) memory = new PersonalMemory({ store, portal: scope, appId: config.installation.appId, tenantKey: config.installation.tenantKey, capacity,
      privacy: await MemoryPrivacyJournal.open(join(home, 'personal-memory-privacy')),
      foreground,
      complete: input => primary.completePersonal(input),
      source: async origin => {
        const workflow = workspaces.get(origin.spaceId)
        if (workflow) return workflow.source(origin)
        const direct = (await memory.directBindings()).find(binding => binding.spaceId === origin.spaceId)
        if (direct && !(await memory.directSetting(direct.identity))?.enabled) return
        throw Error('Workspace authorization is temporarily unavailable')
      },
      task: (identity, spaceId, id) => workspaces.get(spaceId)?.task(identity, id),
    })
    // A multi-group host has one Gateway identity and one TLS listener. The
    // group servers register their StateStore scopes against it; they never
    // create or bind another listener of their own.
    if (primaryConfig.gateway) gatewayHost = await CompanyGatewayHost.open(primaryConfig.gateway, store)
    const require = createRequire(join(harness, 'package.json'))
    const [{ boot }, { provideCmdline }] = await Promise.all(['@deepseek-ai/dsh-app-boot', '@deepseek-ai/dsh-cmdline'].map(name => import(pathToFileURL(require.resolve(name)).href)))
    async function startGroup(record, primary = false, employee, direct) {
      let selected = profile
      if (primary) {
        const folder = join(home, 'primary'); await directory(folder)
        selected = join(folder, 'profile.json'); await profileModules(selected, app, true); await fixed(selected, original)
      }
      if (!primary) {
        const folder = join(home, record.spaceId); await directory(folder)
        const native = join(folder, 'native'), scratch = join(folder, 'compute'); await directory(native); await directory(scratch)
        // The host owns the single TLS Gateway and its device registry; groups never inherit either.
        const cfg = groupCompanyConfig(primaryConfig, { spaceId: record.spaceId, attachmentHome: native, scratch })
        if (record.operator) Object.assign(cfg, { workerTools: {}, blobRoot: join(folder, 'blobs') })
        if (direct) Object.assign(cfg, { workerTools: {}, blobRoot: join(folder, 'blobs') })
        if (employee) Object.assign(cfg, { installationId: employee.installationId, workerTools: {}, cli: 'lark-cli', blobRoot: join(folder, 'blobs') })
        const metadata = original.find(row => row.id === 'loom-native-metadata'), contract = await privateInput(metadata.config.contractFile)
        await fixed(join(folder, 'config.json'), cfg); await fixed(join(folder, 'environment.json'), contract)
        const rows = structuredClone(original), get = id => { const row = rows.find(row => row.id === id); if (!row) throw Error('Reviewed company profile entry missing'); return row }
        get('loom-native-state').config.spaceId = record.spaceId
        get('loom-native-metadata').config.contractFile = join(folder, 'environment.json')
        get('loom-company-entry').config.configFile = join(folder, 'config.json')
        get('storage-json').config.root = join(scratch, 'unrelated-cache')
        get('attachment-local').config.dshHome = native
        selected = join(folder, 'profile.json'); await profileModules(selected, app, true); await verifyProfileImports(rows, selected, harness); await fixed(selected, rows)
      }
      const source = employee?.broker ?? broker
      const view = source.subscribe(record.chatId, direct?.actor)
      const authority = pilot ? { memory: () => memory, since: record.since ?? config.group.since,
        active: direct?.active, identity: async actor => {
          if (employee && actor !== employee.operator || direct && actor !== direct.actor) return
          return { actor: employee?.portalOwner ?? actor, tenantKey: config.installation.tenantKey }
        } } : undefined
      let root
      try {
        root = await boot('loom-company-group', selected, [], host => {
          provideCmdline(host, { args: ['--no-open'], exit: () => { throw Error('Unexpected CLI exit') } })
          host.provide('loomCompanyHost', { wire: view, capacity, foreground, memoryAuthority: authority, direct, workerDirectory,
            ...(!employee && !direct && primaryConfig.sharedContext?.spaceId === record.spaceId ? { sharedContext: primaryConfig.sharedContext } : {}),
            ...(!employee && !direct && primaryConfig.teamProjects?.spaceId === record.spaceId ? { teamProjects: primaryConfig.teamProjects } : {}),
            ...(direct ? {} : employee ? { appSecret: employee.appSecret, contextSince: employee.since } : record.operator ? { contextSince: record.since } : gatewayHost ? { gatewayHost } : {}) })
        }, new URL('../package.json', import.meta.url).href)
        const server = root.get('loomCompany'); if (!server) throw Error('Company group entry did not activate')
        if (server.product.options.workspaceMemory) console.log(`Workspace memory enabled for ${record.spaceId}`)
        runningScopes.add(record.spaceId)
        if (server.memoryWorkflow) workspaces.set(record.spaceId, server.memoryWorkflow)
        roots.push(root)
        return server
      } catch (error) { source.forget(record.chatId); await root?.get('loomCompany')?.stop().catch(() => {}); await root?.fiber.dispose().catch(() => {}); throw error }
    }
    primary = await startGroup({ spaceId: scope.spaceId, chatId: config.group.chatId }, true)
    const admission = pilot ? new AppGroupAdmins(wire, config.installation.appId, config.installation.operator) : undefined
    groups = await CompanyGroups.open({ store, primary, wire, admission, factory: record => startGroup(record) })
    if (pilot) {
      employees = await employeeRuntime({ home, directory, store, scope, config, origin: primaryConfig.origin, verifier: primary.workbenchHttpControl(), startGroup, signal: lifetime.signal })
    }
    async function privateWorkspace(binding) {
      lifetime.signal.throwIfAborted()
      let pending = privateRoots.get(binding.spaceId)
      if (!pending) {
        pending = (async () => {
          const { identity, since, chatId, spaceId } = binding, actor = identity.actor, directScope = { ...scope, spaceId }
          const setting = () => memory.directSetting(identity)
          const direct = { chatId, actor, active: async () => !!(await setting())?.enabled }
          if (!await store.transaction(directScope, tx => tx.get('settings', 'current'))) {
            await initializeCompany(store, directScope, { ...config.installation, operator: actor, since }, {
              paused: false,
              sources: { github: { enabled: false }, feishu: { enabled: true, config: { ownerOnly: true, directMessages: true, otherChats: 'none', chats: [] } } },
              policy: { rules: [
                { id: 'office-summary', name: '工作总结、纪要与文档', enabled: true, instruction: '仅处理本人在私聊明确委托的文字撰写、总结和纪要。按照授权材料整理，本次指令优先，结果只回本人。' },
                { id: 'office-data', name: '数据汇总', enabled: true, instruction: '仅处理本人明确提供的数据，保留统计口径和可核对依据。' },
                { id: 'office-research', name: '资料查阅', enabled: true, instruction: '整理本人明确提供的资料。外部检索仅使用后端现有已授权工具。' },
              ], sources: { feishu: { allowed: [{ id: actor }] } } },
              eval: { ...config.settings.eval, mode: 'auto' },
              executor: { ...config.settings.executor, maxWorkers: 1 },
            })
          }
          await memory.syncDirectGrant(binding)
          return startGroup({ chatId, spaceId, since }, false, undefined, direct)
        })().catch(error => { privateRoots.delete(binding.spaceId); throw error })
        privateRoots.set(binding.spaceId, pending)
      }
      return pending
    }
    if (pilot) broker.direct = async trigger => {
      const identity = { actor: trigger.actor.id, tenantKey: config.installation.tenantKey }
      const binding = await memory.bindDirect(identity, String(trigger.meta.chatId), trigger.at)
      if (binding) await privateWorkspace(binding)
    }
    const privateProduct = pilot ? async identity => {
      if (!(await memory.directSetting(identity))?.enabled) return
      const binding = await memory.directBinding(identity)
      if (binding) return (await privateWorkspace(binding)).product
    } : undefined
    if (pilot) {
      const summaryDirectory = async (identity, installation) => {
        if (identity.tenantKey !== config.installation.tenantKey) throw new AccessDenied('总结委托仅在当前企业内可用。')
        if (installation === 'shared') return { actor: identity.actor, workspaces: groups }
        if (!employees || (await employees.service.status(identity)).phase === 'bot') throw new AccessDenied('没有可用的独立机器人。')
        return employees.service.directory(identity)
      }
      const login = new FeishuLogin({ appId: config.installation.appId, redirectUri: primaryConfig.origin + '/auth/callback', appSecret: async () => {
        const secret = process.env[primaryConfig.appSecretEnv]
        if (!secret) throw new AccessDenied('Feishu login secret reference not configured')
        return secret
      } })
      const baseKey = process.env.LOOM_SUMMARY_BASE_KEY
      const base = baseKey ? { key: baseKey, login, origin: primaryConfig.origin, template: process.env.LOOM_SUMMARY_BASE_TEMPLATE,
        cli: new CliFeishuBase(process.env.LOOM_SUMMARY_BASE_CLI ?? primaryConfig.cli, config.installation.appId) } : undefined
      summaries = new GroupSummaries({ store, scope: { ...scope, spaceId: 'loom-personal-summaries' }, ready: () => workspacesRestored,
        documents: login, base,
        turn: input => primary.groupSummary(input), directory: {
          choices: async identity => (await Promise.all(['shared','mine'].map(async installation => {
            try {
              const { actor, workspaces } = await summaryDirectory(identity, installation)
              const directory = await workspaces.list(actor)
              return directory.groups.filter(group => group.enabled).map(group => ({ workspace: group.spaceId, name: group.name, installation }))
            } catch (error) { if (error instanceof AccessDenied) return []; throw error }
          }))).flat(),
          resolve: async (identity, source) => {
            const { actor, workspaces } = await summaryDirectory(identity, source.installation)
            return { actor, product: await workspaces.resolve(actor, source.workspace) }
          },
        },
      })
    }
    const handler = productHttp({ product: primary.product, sessions: primary.sessions.withMembership(actor => groups.authorize(actor), { allowIdentity: true }), origin: primaryConfig.origin,
      assets: join(app, 'loom/dist/client'), operatorLogin: primaryConfig.loginMode === 'ssh-operator', localOperator: primaryConfig.loginMode === 'local-operator', workspaces: groups, admission, employees: employees?.service, memory, summaries,
      privateProduct, gateway: primary.gatewayHttpControl(), workbench: primary.workbenchHttpControl(), teamProjects: () => groups.teamProjects(), workerDirectory })
    http = createServer((req, res) => {
      if (req.url === '/readyz') {
        if (req.headers.host !== new URL(primaryConfig.origin).host) { res.writeHead(403); res.end(); return }
        const ready = broker.ready && ['ready', 'paused'].includes(primary.sourceHealth)
        res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify({ ready, source: primary.sourceHealth, botConnected: broker.ready })); return
      }
      void handler(req, res)
    }); http.requestTimeout = 30000; http.headersTimeout = 10000; http.maxHeadersCount = 50
    await new Promise((resolve, reject) => { http.once('error', reject); http.listen(primaryConfig.port, '127.0.0.1', resolve) })
    brokerRun = broker.run(lifetime.signal)
    if (pilot) restoring = (async () => {
      try {
        await employees?.service.restore()
        for (const binding of await memory.directBindings()) if ((await memory.directSetting(binding.identity))?.enabled) {
          await privateWorkspace(binding).catch(() => console.error('Private workspace restore requires retry'))
        }
      } catch { console.error('Employee workspace restore requires retry') }
      finally { workspacesRestored = true }
    })()
    memory?.start()
    summaries?.start()
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void stop().then(() => { process.exitCode = 0 }, () => { process.exitCode = 1 }) })
    console.log('Loom multi-group host started; independent scopes, shared bot stream and bounded compute.')
  }
} catch {
  await stop().catch(() => {})
  console.error('Multi-group company startup failed. Check private configuration and service logs; no fallback listener was started.'); process.exitCode = 1
}

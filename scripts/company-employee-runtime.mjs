/** Private profile per employee installation. Keep the company bot's wrapper and environment out of child processes. */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CliFeishuWire, CompanyGroups, FeishuLogin, GroupEventBroker, PersonalInstallations, ProductAccess, groupSettings, initializeCompany } from '../lib/state.js'

function configure(cli, args, env, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(cli, args, { env, stdio: ['pipe','ignore','ignore'], signal: AbortSignal.timeout(60000) })
    child.once('error', () => reject(Error('Personal CLI could not start')))
    child.once('close', code => code === 0 ? resolve() : reject(Error('Personal CLI configuration failed')))
    child.stdin.on('error', () => {}); child.stdin.end(input)
  })
}

export async function employeeRuntime({ home, directory, store, scope, config, origin, verifier, startGroup, signal }) {
  const root = join(home, 'employee-installations'); await directory(root)
  const vault = join(root, 'secrets'); await directory(vault)
  const secretPath = ref => {
    if (!/^[a-f0-9-]{36}$/.test(ref)) throw Error('Invalid private credential reference')
    return join(vault, ref)
  }
  const secrets = {
    async save(value) { const ref = randomUUID(); await writeFile(secretPath(ref), value, { mode: 0o600, flag: 'wx' }); return ref },
    read: ref => readFile(secretPath(ref), 'utf8'),
    remove: ref => unlink(secretPath(ref)).catch(error => { if (error.code !== 'ENOENT') throw error }),
  }
  const wires = new Map(), active = new Set(), runs = new Set()
  async function prepare(bot) {
    const { installation } = bot, folder = join(root, installation.id); await directory(folder)
    const configDir = join(folder, 'cli'); await directory(configDir)
    const env = { HOME: folder, PATH: process.env.PATH, LANG: 'C.UTF-8', LARKSUITE_CLI_CONFIG_DIR: configDir,
      XDG_CONFIG_HOME: join(folder, 'config'), XDG_DATA_HOME: join(folder, 'data'),
      LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' }
    const cli = 'lark-cli'
    await configure(cli, ['config','init','--brand','feishu','--app-id',installation.appId,'--app-secret-stdin'], env, await secrets.read(bot.secretRef) + '\n')
    await configure(cli, ['config','strict-mode','bot','--global'], env)
    const wire = new CliFeishuWire({ cli, ...installation, brand: 'feishu' }, env)
    await wire.verify(AbortSignal.timeout(60000))
    return wire
  }
  const service = new PersonalInstallations({ store, scope, portalAppId: config.installation.appId, verifier, secrets,
    login: (appId, appSecret) => new FeishuLogin({ appId, appSecret, redirectUri: origin + '/auth/callback' }),
    wire(bot) {
      const key = bot.installation.id
      if (!wires.has(key)) wires.set(key, prepare(bot).catch(error => { wires.delete(key); throw error }))
      return wires.get(key)
    },
    async start(bot, wire) {
      signal.throwIfAborted()
      const { group, mode } = bot.first, installation = bot.installation, firstScope = { ...scope, spaceId: group.spaceId }
      if (!await store.transaction(firstScope, tx => tx.get('settings','current'))) {
        await initializeCompany(store, firstScope, installation, groupSettings(group, installation.operator, [{ id: installation.operator }], mode, config.settings))
      }
      const broker = new GroupEventBroker(wire, { store, scope: firstScope, access: new ProductAccess(installation.id), appId: installation.appId, botId: installation.botId })
      const boot = record => startGroup(record, false, { broker, installationId: installation.id, appSecret: () => secrets.read(bot.secretRef), since: record.since, portalOwner: bot.owner, operator: installation.operator })
      const primary = await boot(group)
      try {
        const groups = await CompanyGroups.open({ store, primary, wire, factory: boot })
        if (signal.aborted) { await groups.close(); signal.throwIfAborted() }
        active.add(groups)
        const run = broker.run(signal); runs.add(run); void run.catch(() => console.error('Employee bot stream stopped', installation.id)).finally(() => runs.delete(run))
        return groups
      } catch (error) { await primary.stop(); throw error }
    },
  })
  const sweep = () => service.expirePending().catch(() => console.error('Employee setup credential expiry requires retry'))
  void sweep()
  const timer = setInterval(sweep, 300000); timer.unref()
  signal.addEventListener('abort', () => clearInterval(timer), { once: true })
  return { service, close: () => Promise.allSettled([...runs, ...Array.from(active, groups => groups.close())]) }
}

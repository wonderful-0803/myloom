import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defineConfig } from 'tsdown'
// `?raw` imports a file as its text, as Vite and vitest do; tsdown refuses `.css` ids without @tsdown/css, so this loads them.
const raw = { name: 'raw',
  resolveId: (source: string, importer?: string) => source.endsWith('?raw') && importer ? resolve(dirname(importer), source) : undefined,
  load: (id: string) => id.endsWith('?raw') ? { code: `export default ${JSON.stringify(readFileSync(id.slice(0, -4), 'utf8'))}`, moduleType: 'js' as const }
    : undefined }
export default defineConfig([
  { entry: { index: 'src/index.ts', execution: 'src/execution/index.ts', runner: 'src/execution/runner/index.ts', state: 'src/state/index.ts', company: 'src/company.ts', 'dsh-state': 'src/dsh-state.ts', 'dsh-metadata': 'src/dsh-metadata.ts', 'github-watch': 'src/sources/github.ts', 'feishu-watch': 'src/sources/feishu.ts', 'personal-setup': 'src/personal-setup.ts', 'sync-server': 'src/sync/server.ts', 'sync-mcp': 'src/sync/mcp.ts', 'shared-context-mcp': 'src/sync/shared-context-mcp.ts', 'shared-context-open': 'src/sync/shared-context-open.ts', 'sync-core': 'src/sync/index.ts' }, outDir: 'lib', format: 'esm', fixedExtension: false, platform: 'node', target: 'es2024', dts: true, clean: true, deps: { neverBundle: [/^@deepseek-ai\//, 'zod', 'proper-lockfile'] } },
  { name: 'team-project-mcp', entry: { 'team-project-mcp': 'src/sync/team-project-mcp.ts' }, outDir: 'lib', format: 'esm', platform: 'node',
    target: 'node22.19.0', dts: false, clean: false, deps: { alwaysBundle: [/.*/] }, outputOptions: { entryFileNames: 'team-project-mcp.mjs' } },
  { name: 'team-project-local', entry: { 'team-project-local': 'src/sync/shared-context-open.ts' }, outDir: 'lib', format: 'esm', platform: 'node',
    target: 'node22.19.0', dts: false, clean: false, deps: { alwaysBundle: [/.*/] }, outputOptions: { entryFileNames: 'team-project-local.mjs' } },
  { name: 'desktop-personal-agent', entry: { 'desktop-personal-agent': 'src/sync/desktop-personal-agent.ts' }, outDir: 'lib', format: 'esm', platform: 'node',
    target: 'node22.19.0', dts: false, clean: false, deps: { alwaysBundle: [/.*/] }, outputOptions: { entryFileNames: 'desktop-personal-agent.mjs' } },
  { entry: { 'document-worker': 'src/document-worker.ts' }, outDir: 'lib', format: 'esm', fixedExtension: false, platform: 'node', target: 'es2024', dts: false, clean: false, deps: { alwaysBundle: [/.*/] } },
  { entry: { client: 'src/client/index.tsx' }, outDir: 'lib', format: 'cjs', platform: 'browser', dts: false, clean: false, plugins: [raw],
    deps: { neverBundle: ['react', 'react/jsx-runtime', 'react-dom'] },
    outputOptions: { entryFileNames: 'client.js', banner: 'window.__ModuleLoader__.load({ id: "dsh-superagent", factory: (require) => {', footer: 'return module.exports; } });', intro: 'var module = { exports: {} }; var exports = module.exports;' } },
])

/**
 * 测试启动器：自动将 @deepseek-ai/* peerDependencies 解析到本机正在使用的 dsh desk（app.asar）或 DSH 安装目录，
 * 无需在工作区 node_modules 塞入易腐坏的静态拷贝，保证离线单测始终对齐当前真实宿主版本。
 */
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { discoverDshInstallation, splitAsarPath } from '../sync-presets.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const defaultFiles = [join(here, 'handoff.test.mjs'), join(here, 'v2-upgrade.test.mjs')]
const forwardedArgs = process.argv.slice(2)
const hasExplicitFile = forwardedArgs.some((arg) => !arg.startsWith('-') && /\.(?:m?js|ts)$/.test(arg))
const testArgs = hasExplicitFile ? forwardedArgs : [...forwardedArgs, ...defaultFiles]

const found = discoverDshInstallation()
if (found === undefined) {
  console.error('dsh-compact-codex: 未能定位本机 dsh desk 安装目录（可通过 DSH_INSTALL_DIR 或 DSH_CHECKOUT 指定）。')
  process.exit(1)
}

const inAsar = splitAsarPath(found.nodeModulesDir) !== null
const runtimeExe = inAsar ? found.electronExe : process.execPath
if (!runtimeExe) {
  console.error(`dsh-compact-codex: 检测到 ASAR 宿主 ${found.nodeModulesDir}，但未找到对应的 Electron 可执行文件（可设置 DSH_NODE_EXECUTABLE）。`)
  process.exit(1)
}

const anchorPkgUrl = pathToFileURL(join(found.nodeModulesDir, '@deepseek-ai/dsh/package.json')).href
const hookSource = [
  `const anchor = ${JSON.stringify(anchorPkgUrl)};`,
  'export async function resolve(specifier, context, nextResolve) {',
  '  if (specifier.startsWith("@deepseek-ai/")) {',
  '    return nextResolve(specifier, { ...context, parentURL: anchor });',
  '  }',
  '  return nextResolve(specifier, context);',
  '}'
].join('\n')
const registerScript = `import { register } from "node:module"; register(${JSON.stringify('data:text/javascript;base64,' + Buffer.from(hookSource, 'utf8').toString('base64'))});`
const registerUrl = 'data:text/javascript;base64,' + Buffer.from(registerScript, 'utf8').toString('base64')

const child = spawnSync(runtimeExe, ['--import', registerUrl, '--test', ...testArgs], {
  cwd: root,
  stdio: 'inherit',
  env: inAsar ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env
})
process.exit(child.status ?? 1)

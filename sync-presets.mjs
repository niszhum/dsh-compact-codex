/**
 * 从官方 bundle 的 preset 声明生成本包的 cordis.patch.yml。
 *
 * 为什么要生成而不是手写：preset 声明是 `@deepseek-ai/dsh-agent-preset` 插件的完整
 * `config.plugins` 列表，而 loader 的 patch 语义是**整体替换目标行的 config**，
 * 无法按 id 命中列表内部的某一行。所以要改压缩后端，只能把整份列表原样搬过来、
 * 只动那一行。手抄会随 dsh 升级腐坏，故由本脚本负责重放。
 *
 * 特性：
 * 1. 动态从 `@deepseek-ai/dsh-web-app/package.json` 的 `dsh.bundle.patch` 发现官方预设列表；
 * 2. 显式排除纯聊天模式 `chat.patch.yml`（`preset-chat` 仅放行极简网页工具，不需要替换压缩后端）；
 * 3. 原生支持直读桌面端 `app.asar` 与已解包目录（普通 Node.js 与 Electron 均可直接运行）；
 * 4. 防静默失效：官方改名压缩后端时立即报错；已有 `config:` 块时安全合并而非重复键。
 *
 * dsh 升级后重跑一次即可重新对齐：
 *   node ./sync-presets.mjs
 *   或指定桌面宿主：DSH_CHECKOUT="D:\soft\dsh desk\resources\app.asar\dsh" node ./sync-presets.mjs
 *
 * @module dsh-compact-codex/sync-presets
 */

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/** 显式排除的官方预设：纯聊天模式 preset-chat 保持官方原生配置，不替换为本插件。 */
export const EXCLUDED_PRESETS = Object.freeze(new Set(['chat.patch.yml']))

/** 被替换的压缩后端模块名。 */
export const BACKEND_FROM = "'@deepseek-ai/dsh-compaction-basic'"
/** 替换成的模块名，即本包。 */
export const BACKEND_TO = "'dsh-compact-codex'"

/** 缓存已解析的 ASAR 头部索引，避免重复读盘。 */
const asarIndexCache = new Map()

/**
 * 把指向 `.asar` 内部的路径拆成 `{ asarFile, innerPath }`；普通路径返回 null。
 * @param {string} targetPath
 * @returns {{ asarFile: string, innerPath: string } | null}
 */
export function splitAsarPath(targetPath) {
  const normalized = String(targetPath ?? '').replace(/\\/g, '/')
  const match = /^(.*?\.asar)(?:\/(.*))?$/i.exec(normalized)
  if (match === null) return null
  return { asarFile: match[1], innerPath: (match[2] ?? '').replace(/^\/+|\/+$/g, '') }
}

function loadAsarIndex(asarFile) {
  const hit = asarIndexCache.get(asarFile)
  if (hit !== undefined) return hit
  const fd = openSync(asarFile, 'r')
  try {
    const head = Buffer.alloc(16)
    if (readSync(fd, head, 0, 16, 0) < 16) {
      throw new Error(`Invalid ASAR archive header: ${asarFile}`)
    }
    const headerSize = head.readUInt32LE(4)
    const jsonLen = head.readUInt32LE(12)
    const jsonBuf = Buffer.alloc(jsonLen)
    if (readSync(fd, jsonBuf, 0, jsonLen, 16) < jsonLen) {
      throw new Error(`Truncated ASAR header JSON: ${asarFile}`)
    }
    const entry = { header: JSON.parse(jsonBuf.toString('utf8')), baseOffset: 8 + headerSize }
    asarIndexCache.set(asarFile, entry)
    return entry
  } finally {
    closeSync(fd)
  }
}

function resolveAsarNode(asarFile, innerPath) {
  if (!existsSync(asarFile)) return null
  const { header, baseOffset } = loadAsarIndex(asarFile)
  const parts = innerPath === '' ? [] : innerPath.split('/').filter(Boolean)
  let node = header
  for (const part of parts) {
    if (node === null || typeof node !== 'object' || node.files === undefined || node.files[part] === undefined) return null
    node = node.files[part]
  }
  return { node, baseOffset }
}

function useVirtualAsar(targetPath) {
  return process.versions.electron === undefined ? splitAsarPath(targetPath) : null
}

export function pathExistsCompat(targetPath) {
  const asar = useVirtualAsar(targetPath)
  if (asar === null) return existsSync(targetPath)
  return resolveAsarNode(asar.asarFile, asar.innerPath) !== null
}

export function readTextCompat(targetPath) {
  const asar = useVirtualAsar(targetPath)
  if (asar === null) return readFileSync(targetPath, 'utf8')
  const found = resolveAsarNode(asar.asarFile, asar.innerPath)
  if (found === null || found.node.offset === undefined) {
    throw new Error(`ASAR 内找不到文件：${targetPath}`)
  }
  const size = Number(found.node.size)
  const offset = found.baseOffset + Number(found.node.offset)
  const buf = Buffer.alloc(size)
  const fd = openSync(asar.asarFile, 'r')
  try {
    const got = readSync(fd, buf, 0, size, offset)
    if (got < size) throw new Error(`ASAR 文件读取不完整：${targetPath}`)
  } finally {
    closeSync(fd)
  }
  return buf.toString('utf8')
}

export function listDirCompat(targetDir) {
  const asar = useVirtualAsar(targetDir)
  if (asar === null) return readdirSync(targetDir)
  const found = resolveAsarNode(asar.asarFile, asar.innerPath)
  if (found === null || found.node.files === undefined) {
    throw new Error(`ASAR 内找不到目录：${targetDir}`)
  }
  return Object.keys(found.node.files)
}

/**
 * 动态发现官方 preset 声明文件（优先遵循 dsh-web-app/package.json 的 dsh.bundle.patch 顺序）。
 * @param {string} webAppDir
 * @returns {{ presetsDir: string, included: string[], excluded: string[], version: string | undefined }}
 */
export function discoverPresetFiles(webAppDir) {
  const presetsDir = join(webAppDir, 'presets')
  if (!pathExistsCompat(presetsDir)) {
    throw new Error(
      `找不到官方 preset 声明目录：${presetsDir}\n请先建立 node_modules 联接，或用 DSH_CHECKOUT 指向 dsh 的 resources/app.asar/dsh（或 resources/app/dsh）`
    )
  }
  let ordered = []
  let version
  const pkgPath = join(webAppDir, 'package.json')
  if (pathExistsCompat(pkgPath)) {
    const pkg = JSON.parse(readTextCompat(pkgPath))
    if (typeof pkg.version === 'string') version = pkg.version
    const patches = Array.isArray(pkg?.dsh?.bundle?.patch) ? pkg.dsh.bundle.patch : []
    for (const entry of patches) {
      if (typeof entry !== 'string') continue
      const norm = entry.replace(/\\/g, '/').replace(/^\.\//, '')
      const m = /^presets\/([^/]+\.patch\.yml)$/.exec(norm)
      if (m !== null && !ordered.includes(m[1])) ordered.push(m[1])
    }
  }
  // 兜底：补入目录里存在但未出现在 package.json 里的 preset 补丁
  const onDisk = listDirCompat(presetsDir)
    .filter((name) => name.endsWith('.patch.yml'))
    .sort()
  for (const name of onDisk) {
    if (!ordered.includes(name)) ordered.push(name)
  }
  const included = []
  const excluded = []
  for (const name of ordered) {
    if (EXCLUDED_PRESETS.has(name)) excluded.push(name)
    else included.push(name)
  }
  return { presetsDir, included, excluded, version }
}

/**
 * 把注入配置挂到压缩后端那一行的 config 上；若该行下方已有 config: 块，则安全合并键值而非产出重复键。
 * @param {string} block - 反缩进后的 entry 列表文本。
 * @param {Record<string, unknown> | undefined} injected - preset-config.json 读出的键值对。
 * @param {string} backendTo - 目标压缩后端模块名字符串。
 * @returns {string}
 */
export function injectConfig(block, injected, backendTo = BACKEND_TO) {
  if (injected === undefined || injected === null) return block
  const entries = Object.entries(injected)
  if (entries.length === 0) return block
  const lines = block.replace(/\r\n?/g, '\n').split('\n')
  const at = lines.findIndex((line) => line.trimEnd().endsWith(`name: ${backendTo}`))
  if (at === -1) return block
  const indent = /^(\s*)/.exec(lines[at])[1]
  const childIndent = `${indent}  `

  // 检查紧随其后是否已经存在同缩进层级的 config: 块
  let nextIdx = at + 1
  while (nextIdx < lines.length && lines[nextIdx].trim() === '') nextIdx += 1
  if (nextIdx < lines.length && lines[nextIdx] === `${indent}config:`) {
    let blockEnd = nextIdx + 1
    while (blockEnd < lines.length) {
      const line = lines[blockEnd]
      if (line.trim() === '') { blockEnd += 1; continue }
      if (!line.startsWith(childIndent)) break
      blockEnd += 1
    }
    const existingRange = lines.slice(nextIdx + 1, blockEnd)
    for (const [key, value] of entries) {
      const formatted = `${childIndent}${key}: ${JSON.stringify(value)}`
      const keyPrefix = `${childIndent}${key}:`
      const existingPos = existingRange.findIndex((line) => line.startsWith(keyPrefix))
      if (existingPos !== -1) existingRange[existingPos] = formatted
      else existingRange.push(formatted)
    }
    lines.splice(nextIdx + 1, blockEnd - (nextIdx + 1), ...existingRange)
    return lines.join('\n')
  }

  const rendered = [
    `${indent}config:`,
    ...entries.map(([key, value]) => `${childIndent}${key}: ${JSON.stringify(value)}`)
  ]
  lines.splice(at + 1, 0, ...rendered)
  return lines.join('\n')
}

/**
 * 把 bundle patch 里 `- insert:` 之下的四空格缩进块反缩进成顶层 entry 列表。
 * @param {string} source - patch 文件全文。
 * @param {string} file - 文件名，仅用于报错。
 * @returns {string}
 */
export function liftInsertBlock(source, file) {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const start = lines.findIndex((line) => line === '- insert:')
  if (start === -1) throw new Error(`${file}: no top-level "- insert:" block`)
  const body = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') {
      body.push('')
      continue
    }
    if (!line.startsWith(' ')) break
    if (!line.startsWith('    ')) throw new Error(`${file}: unexpected indentation at line ${index + 1}`)
    body.push(line.slice(4))
  }
  while (body.length > 0 && body[body.length - 1] === '') body.pop()
  return body.join('\n')
}

/**
 * 解析官方 dsh-web-app 目录并生成完整的 cordis.patch.yml 文本与报告。
 * @param {{ webAppDir: string, injected?: Record<string, unknown>, carrierOff?: boolean }} options
 */
export function generatePatch({ webAppDir, injected, carrierOff = false }) {
  const { presetsDir, included, excluded, version } = discoverPresetFiles(webAppDir)
  const sections = []
  const report = []
  let replacedCount = 0

  for (const presetFile of included) {
    const source = readTextCompat(join(presetsDir, presetFile))
    const lifted = liftInsertBlock(source, presetFile)
    if (!lifted.includes('@deepseek-ai/dsh-agent-preset')) {
      throw new Error(`${presetFile}: lifted block declares no agent preset`)
    }
    const swapped = lifted.includes(BACKEND_FROM)
    if (swapped) {
      if (lifted.split(BACKEND_FROM).length !== 2) {
        throw new Error(`${presetFile}: expected exactly one compaction backend row`)
      }
      replacedCount += 1
    } else if (lifted.includes('@deepseek-ai/dsh-compaction')) {
      throw new Error(`${presetFile}: found unknown compaction package name (expected ${BACKEND_FROM}); upstream may have renamed it`)
    }
    const output = swapped ? injectConfig(lifted.replace(BACKEND_FROM, BACKEND_TO), injected, BACKEND_TO) : lifted
    sections.push(`# --- ${presetFile} ---\n\n${output}`)
    report.push(
      `${presetFile}: ${swapped ? `replaced compaction backend${injected === undefined ? '' : ' + injected config'}` : 'no compaction group, kept as-is'}`
    )
  }

  if (replacedCount === 0) {
    throw new Error(`No preset replaced ${BACKEND_FROM}; refusing to emit a silent no-op cordis.patch.yml`)
  }

  for (const skipped of excluded) {
    report.push(`${skipped}: explicitly excluded (pure chat mode kept on upstream compaction)`)
  }

  const excludedLine = excluded.length > 0
    ? `# 已显式排除纯聊天模式：${excluded.join(', ')}（preset-chat 保持官方原生配置，不替换为本插件）。`
    : '# 未发现需要排除的纯聊天模式预设。'
  const sourceVersionLine = version !== undefined ? `# 生成来源：@deepseek-ai/dsh-web-app@${version}` : '# 生成来源：@deepseek-ai/dsh-web-app'

  const header = [
    '# dsh-compact-codex 的 bundle patch —— 由 sync-presets.mjs 生成，请勿手改。',
    sourceVersionLine,
    '#',
    '# 每个覆盖的 preset 声明行的 config 被完整重述，只把 compression group 里的',
    '# compaction-basic 换成 dsh-compact-codex。同组的 command-compact 与',
    '# tool-result-pruner 保持原样：前者只依赖抽象 seam，会自动跟随新后端；',
    '# 后者必须留在同一 isolate realm 内，基类要靠 ctx.get(\'toolResultPruner\') 读它。',
    excludedLine,
    '#',
    '# dsh 升级后重跑：node ./sync-presets.mjs',
    ''
  ].join('\n')

  const hostSection = [
    '# --- 宿主层：客户端载体行（本包的 dsh.client 声明靠这一行被扫到）---',
    '',
    '- insert:',
    '    - id: compact-codex-client-anchor',
    `      name: ${BACKEND_TO}`
  ].join('\n')

  if (!carrierOff) {
    sections.push(hostSection)
    report.push('宿主层: inserted compact-codex-client-anchor')
  }

  const content = `${header}\n${sections.join('\n\n')}\n`
  return { content, report, included, excluded, replacedCount, version }
}

/**
 * 自动探测本机正在使用的 dsh desk（app.asar）或源码检出的 node_modules 根目录。
 * @returns {{ nodeModulesDir: string, electronExe?: string } | undefined}
 */
export function discoverDshInstallation() {
  const candidates = []
  if (process.env.DSH_CHECKOUT && process.env.DSH_CHECKOUT.trim() !== '') {
    const base = process.env.DSH_CHECKOUT.trim()
    candidates.push({ nm: join(base, 'node_modules') })
    candidates.push({ nm: resolve(base, '..') })
  }
  if (process.env.DSH_INSTALL_DIR && process.env.DSH_INSTALL_DIR.trim() !== '') {
    candidates.push({ nm: resolve(process.env.DSH_INSTALL_DIR.trim(), '../..'), exe: process.env.DSH_NODE_EXECUTABLE })
  }
  if (process.env.DSH_NODE_EXECUTABLE && process.env.DSH_NODE_EXECUTABLE.trim() !== '') {
    const exe = process.env.DSH_NODE_EXECUTABLE.trim()
    candidates.push({ nm: join(dirname(exe), 'resources/app.asar/dsh/node_modules'), exe })
  }
  const deskRoots = [
    'D:/soft/dsh desk',
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs/DeepSeek Harness') : '',
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs/dsh-desktop') : '',
    process.env.ProgramFiles ? join(process.env.ProgramFiles, 'DeepSeek Harness') : ''
  ].filter(Boolean)
  for (const root of deskRoots) {
    const exe = join(root, 'DeepSeek Harness.exe')
    candidates.push({ nm: join(root, 'resources/app.asar/dsh/node_modules'), exe: existsSync(exe) ? exe : undefined })
  }
  for (const item of candidates) {
    if (pathExistsCompat(join(item.nm, '@deepseek-ai/dsh/package.json'))) {
      let exe = item.exe && existsSync(item.exe) ? item.exe : undefined
      if (!exe) {
        const asar = splitAsarPath(item.nm)
        if (asar) {
          const guessed = join(dirname(dirname(asar.asarFile)), 'DeepSeek Harness.exe')
          if (existsSync(guessed)) exe = guessed
        }
      }
      return { nodeModulesDir: item.nm, electronExe: exe }
    }
  }
  return undefined
}

function resolveDefaultWebAppDir() {
  if (process.env.DSH_CHECKOUT !== undefined && process.env.DSH_CHECKOUT.trim() !== '') {
    const base = process.env.DSH_CHECKOUT.trim()
    const nested = join(base, 'node_modules/@deepseek-ai/dsh-web-app')
    return pathExistsCompat(nested) ? nested : base
  }
  const found = discoverDshInstallation()
  if (found !== undefined) {
    const webApp = join(found.nodeModulesDir, '@deepseek-ai/dsh-web-app')
    if (pathExistsCompat(webApp)) return webApp
  }
  return join(here, 'node_modules/@deepseek-ai/dsh-web-app')
}

const isMain = process.argv[1] !== undefined && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])
if (isMain) {
  const webAppDir = resolveDefaultWebAppDir()
  const configPath = join(here, 'preset-config.json')
  const injected = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : undefined
  const carrierOff = process.env.DSH_COMPACT_CODEX_CARRIER === '0'
  const result = generatePatch({ webAppDir, injected, carrierOff })
  const outPath = join(here, 'cordis.patch.yml')
  writeFileSync(outPath, result.content, 'utf8')
  for (const line of result.report) console.log(line)
  console.log(
    carrierOff
      ? '【应急模式：已去掉载体行，客户端半侧不加载，桌面端必定可启动】'
      : '【正常模式：含载体行，客户端半侧生效】'
  )
  console.log(`wrote ${outPath}`)
}

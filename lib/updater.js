/**
 * 插件 npm 新版本检查器与 Host RPC 通道。
 *
 * 设计原则：
 * 1. 只在根锚点（compact-codex-client-anchor）挂载，绝不向模型上下文注入任何内容；
 * 2. npm 双源并行检查（registry.npmjs.org 官方主源 + registry.npmmirror.com 国内镜像源），择优取严格更高 SemVer；
 * 3. 内置 6 小时成功缓存、15 分钟失败冷却、并发请求去重与严格超时取消，绝不阻塞宿主或刷屏报错。
 *
 * @module dsh-compact-codex/updater
 */

import { readFileSync } from 'node:fs'
import { subscribeUiState, uiState } from './config.js'

export const UPDATE_RPC_CHANNEL = '/compact-codex'
export const UPDATE_RPC_METHOD = 'update-check'
export const NPM_PACKAGE_NAME = 'dsh-compact-codex'
export const NPM_REGISTRY_ORIGIN = 'https://registry.npmjs.org'
export const NPM_MIRROR_ORIGIN = 'https://registry.npmmirror.com'
export const NPM_REGISTRY_URL = `${NPM_REGISTRY_ORIGIN}/${NPM_PACKAGE_NAME}/latest`
export const NPM_MIRROR_URL = `${NPM_MIRROR_ORIGIN}/${NPM_PACKAGE_NAME}/latest`
export const NPM_PACKAGE_URL = `https://www.npmjs.com/package/${NPM_PACKAGE_NAME}`
export const NPM_VERSION_URL_PREFIX = `${NPM_PACKAGE_URL}/v/`
export const DEFAULT_UPDATE_COMMAND = `dsh plugin --profile desktop add ${NPM_PACKAGE_NAME}@latest`
export const UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000
export const UPDATE_ERROR_TTL_MS = 15 * 60 * 1000
export const UPDATE_TIMEOUT_MS = 8_000
export const UPDATE_STARTUP_DELAY_MS = 3_000

const ALLOWED_NPM_HOSTS = new Set(['www.npmjs.com', 'npmjs.com', 'npmmirror.com', 'www.npmmirror.com'])

let cachedPkgMeta

function readInstalledPackageMeta() {
  if (cachedPkgMeta !== undefined) return cachedPkgMeta
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    const name = typeof pkg?.name === 'string' && pkg.name.trim() !== '' ? pkg.name.trim() : NPM_PACKAGE_NAME
    const version = typeof pkg?.version === 'string' && pkg.version.trim() !== '' ? pkg.version.trim() : '0.0.0'
    cachedPkgMeta = { name, version }
    return cachedPkgMeta
  } catch {
    return { name: NPM_PACKAGE_NAME, version: '0.0.0' }
  }
}

/** 从同包 package.json 读取当前已安装版本号（单一事实源）。 */
export function readInstalledVersion() {
  return readInstalledPackageMeta().version
}

/** 从同包 package.json 读取 npm 包名（单一事实源）。 */
export function readInstalledPackageName() {
  return readInstalledPackageMeta().name
}

/** 构造 npm 注册表 latest 元数据查询地址。 */
export function buildRegistryLatestUrl(origin, packageName = NPM_PACKAGE_NAME) {
  const base = String(origin || NPM_REGISTRY_ORIGIN).replace(/\/+$/, '')
  const encoded = String(packageName || NPM_PACKAGE_NAME).split('/').map(encodeURIComponent).join('/')
  return `${base}/${encoded}/latest`
}

/** 构造 npm 包详情页或指定版本详情页地址。 */
export function buildPackageUrl(packageName = NPM_PACKAGE_NAME, version) {
  const encoded = String(packageName || NPM_PACKAGE_NAME).split('/').map(encodeURIComponent).join('/')
  if (typeof version === 'string' && version.trim() !== '') {
    return `https://www.npmjs.com/package/${encoded}/v/${encodeURIComponent(version.trim())}`
  }
  return `https://www.npmjs.com/package/${encoded}`
}

/** 构造面向 DSH desktop profile 的默认 npm 更新命令。 */
export function buildUpdateCommand(packageName = NPM_PACKAGE_NAME) {
  const pkg = String(packageName || NPM_PACKAGE_NAME).trim() || NPM_PACKAGE_NAME
  return `dsh plugin --profile desktop add ${pkg}@latest`
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

/** 解析 SemVer 2.0.0 字符串；非法返回 undefined。 */
export function parseSemver(raw) {
  if (typeof raw !== 'string') return undefined
  const match = SEMVER_RE.exec(raw.trim())
  if (match === null) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  const pre = match[4] ? match[4].split('.').filter(Boolean) : []
  return {
    major,
    minor,
    patch,
    pre,
    normalized: `${major}.${minor}.${patch}${pre.length > 0 ? '-' + pre.join('.') : ''}`
  }
}

/** 严格按 SemVer 2.0.0 比较两版本：a > b 返回 1，a < b 返回 -1，相等返回 0，任一非法返回 null。 */
export function compareSemver(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (pa === undefined || pb === undefined) return null
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0
  if (pa.pre.length === 0) return 1
  if (pb.pre.length === 0) return -1
  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i += 1) {
    const sa = pa.pre[i]
    const sb = pb.pre[i]
    if (sa === undefined) return -1
    if (sb === undefined) return 1
    if (sa === sb) continue
    const na = /^\d+$/.test(sa)
    const nb = /^\d+$/.test(sb)
    if (na && nb) return Number(sa) > Number(sb) ? 1 : -1
    if (na !== nb) return na ? -1 : 1
    return sa > sb ? 1 : -1
  }
  return 0
}

/** 限制外跳链接仅允许 https 协议下的 npm / npmmirror 包页面域名，拦截恶意协议与域绕过。 */
export function sanitizePackageUrl(raw, fallback = NPM_PACKAGE_URL) {
  if (typeof raw !== 'string' || raw.trim() === '') return fallback
  try {
    const u = new URL(raw.trim())
    if (u.protocol !== 'https:' || !ALLOWED_NPM_HOSTS.has(u.hostname)) return fallback
    if (!u.pathname.startsWith('/package/')) return fallback
    return u.href
  } catch {
    return fallback
  }
}

/** 提炼简洁纯文本说明摘要（客户端以纯文本节点渲染，杜绝 HTML 注入）。 */
export function summarizeReleaseNotes(body, maxChars = 280) {
  if (typeof body !== 'string') return ''
  const lines = body
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^#{1,6}\s+/, '').replace(/^[-*+]\s+/, '· ').trim())
    .filter((line) => line.length > 0 && !line.startsWith('```'))
  if (lines.length === 0) return ''
  const joined = lines.slice(0, 4).join(' / ')
  return joined.length > maxChars ? joined.slice(0, maxChars - 1).trimEnd() + '…' : joined
}

/** 从 npm /latest 或 packument（含 dist-tags.latest）响应中提取标准化版本元数据。 */
export function extractNpmVersionMeta(data) {
  if (data === null || typeof data !== 'object') return undefined
  const rawDirect = typeof data.version === 'string' ? data.version : undefined
  const rawTag = typeof data['dist-tags']?.latest === 'string' ? data['dist-tags'].latest : undefined
  const rawVer = rawDirect ?? rawTag
  const parsed = parseSemver(rawVer)
  if (parsed === undefined) return undefined
  const versionEntry = rawTag && data.versions && typeof data.versions === 'object'
    ? (data.versions[rawTag] ?? data.versions[parsed.normalized])
    : undefined
  const description = typeof versionEntry?.description === 'string'
    ? versionEntry.description
    : (typeof data.description === 'string' ? data.description : '')
  let publishedAt = null
  if (data.time && typeof data.time === 'object') {
    const t = data.time[rawVer] ?? data.time[parsed.normalized] ?? data.time.modified
    if (typeof t === 'string' && t.trim() !== '') publishedAt = t.trim()
  }
  if (publishedAt === null && typeof data.modified === 'string' && data.modified.trim() !== '') {
    publishedAt = data.modified.trim()
  }
  return { parsed, description, publishedAt }
}

/** 合并 npmjs 官方主源与 npmmirror 镜像源结果，择取最高合法版本并判定是否可更新。 */
export function mergeNpmVersionSources(currentVersion, npmData, mirrorData, packageName = NPM_PACKAGE_NAME) {
  const pkgName = typeof packageName === 'string' && packageName.trim() !== '' ? packageName.trim() : NPM_PACKAGE_NAME
  const curParsed = parseSemver(currentVersion)
  const normalizedCurrent = curParsed ? curParsed.normalized : String(currentVersion || '0.0.0')
  const npmMeta = extractNpmVersionMeta(npmData)
  const mirrorMeta = extractNpmVersionMeta(mirrorData)

  if (npmMeta === undefined && mirrorMeta === undefined) return undefined

  let chosen = npmMeta
  let source = 'npm'
  if (chosen === undefined) {
    chosen = mirrorMeta
    source = 'npmmirror'
  } else if (mirrorMeta !== undefined) {
    const diff = compareSemver(mirrorMeta.parsed.normalized, chosen.parsed.normalized)
    if (diff !== null && diff > 0) {
      chosen = mirrorMeta
      source = 'npmmirror'
    } else if (diff === 0) {
      chosen = {
        parsed: chosen.parsed,
        description: chosen.description || mirrorMeta.description,
        publishedAt: chosen.publishedAt ?? mirrorMeta.publishedAt
      }
    }
  }

  const latestVersion = chosen.parsed.normalized
  const cmp = curParsed ? compareSemver(latestVersion, curParsed.normalized) : null
  const hasUpdate = cmp !== null && cmp > 0
  const baseUrl = buildPackageUrl(pkgName)
  const packageUrl = sanitizePackageUrl(buildPackageUrl(pkgName, hasUpdate ? latestVersion : undefined), baseUrl)

  return {
    status: hasUpdate ? 'update-available' : 'up-to-date',
    currentVersion: normalizedCurrent,
    latestVersion,
    hasUpdate,
    packageName: pkgName,
    packageUrl,
    releaseName: hasUpdate ? `${pkgName}@${latestVersion}` : '',
    releaseNotes: summarizeReleaseNotes(chosen.description),
    publishedAt: chosen.publishedAt,
    source,
    updateCommand: buildUpdateCommand(pkgName),
    error: null
  }
}

async function fetchJsonWithTimeout(fetchImpl, url, headers, timeoutMs, externalSignal) {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
  timer.unref?.()
  const onAbort = () => controller.abort()
  if (externalSignal) {
    if (externalSignal.aborted) { clearTimeout(timer); throw new Error('aborted') }
    externalSignal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    const res = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal })
    if (!res || !res.ok) {
      const code = res && typeof res.status === 'number' ? res.status : 'unknown'
      throw new Error(`HTTP ${code}`)
    }
    return await res.json()
  } catch (err) {
    if (timedOut) throw new Error(`timeout after ${timeoutMs}ms`)
    throw err
  } finally {
    clearTimeout(timer)
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort)
  }
}

function raceCallerSignal(promise, signal, onAborted) {
  if (!signal) return promise
  if (signal.aborted) return Promise.resolve(onAborted())
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(onAborted())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (val) => { signal.removeEventListener('abort', onAbort); resolve(val) },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err) }
    )
  })
}

/** 创建带内存缓存、失败退避与并发去重的 npm 新版本检查器。 */
export function createUpdateChecker(options = {}) {
  const packageName = options.packageName ?? readInstalledPackageName()
  const currentVersion = options.currentVersion ?? readInstalledVersion()
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const now = options.now ?? (() => Date.now())
  const cacheTtlMs = options.cacheTtlMs ?? UPDATE_CACHE_TTL_MS
  const errorTtlMs = options.errorTtlMs ?? UPDATE_ERROR_TTL_MS
  const timeoutMs = options.timeoutMs ?? UPDATE_TIMEOUT_MS
  const npmRegistryUrl = options.npmRegistryUrl ?? buildRegistryLatestUrl(NPM_REGISTRY_ORIGIN, packageName)
  const npmMirrorUrl = options.npmMirrorUrl ?? buildRegistryLatestUrl(NPM_MIRROR_ORIGIN, packageName)
  const defaultPackageUrl = buildPackageUrl(packageName)
  const defaultUpdateCommand = options.updateCommand ?? buildUpdateCommand(packageName)
  const isEnabled = options.isEnabled ?? (() => true)
  const onUpdateAvailable = options.onUpdateAvailable

  let snapshot = {
    status: 'idle',
    currentVersion,
    latestVersion: null,
    hasUpdate: false,
    packageName,
    packageUrl: defaultPackageUrl,
    releaseName: '',
    releaseNotes: '',
    publishedAt: null,
    checkedAt: null,
    source: null,
    updateCommand: defaultUpdateCommand,
    error: null
  }
  let inFlight = null
  let activeController = null
  let lastNotifiedVersion = null
  let disposed = false

  function isCacheFresh() {
    if (snapshot.checkedAt === null) return false
    const ttl = snapshot.status === 'error' ? errorTtlMs : cacheTtlMs
    return now() - snapshot.checkedAt < ttl
  }

  function getSnapshot() {
    if (!isEnabled() && snapshot.status === 'idle') {
      return { ...snapshot, status: 'disabled', hasUpdate: false }
    }
    return { ...snapshot }
  }

  async function check({ force = false, signal } = {}) {
    if (disposed || signal?.aborted) return getSnapshot()
    if (!force && !isEnabled()) {
      return { ...snapshot, status: 'disabled', hasUpdate: false }
    }
    if (!force && isCacheFresh()) return { ...snapshot }
    if (!force && inFlight !== null) return raceCallerSignal(inFlight, signal, getSnapshot)
    if (typeof fetchImpl !== 'function') {
      snapshot = { ...snapshot, status: 'error', hasUpdate: false, checkedAt: now(), error: '当前运行环境不支持 fetch' }
      return { ...snapshot }
    }

    const run = (async () => {
      const runController = new AbortController()
      activeController = runController
      const headers = {
        'User-Agent': `${packageName}/${currentVersion}`,
        Accept: 'application/json'
      }
      try {
        const [npmRes, mirrorRes] = await Promise.allSettled([
          fetchJsonWithTimeout(fetchImpl, npmRegistryUrl, headers, timeoutMs, runController.signal),
          fetchJsonWithTimeout(fetchImpl, npmMirrorUrl, headers, timeoutMs, runController.signal)
        ])
        if (disposed || runController.signal.aborted) return getSnapshot()
        const npmData = npmRes.status === 'fulfilled' ? npmRes.value : null
        const mirrorData = mirrorRes.status === 'fulfilled' ? mirrorRes.value : null
        const merged = mergeNpmVersionSources(currentVersion, npmData, mirrorData, packageName)
        const checkedAt = now()
        if (merged === undefined) {
          const npmErr = npmRes.status === 'rejected' ? String(npmRes.reason?.message || npmRes.reason) : null
          const mirrorErr = mirrorRes.status === 'rejected' ? String(mirrorRes.reason?.message || mirrorRes.reason) : null
          const errParts = []
          if (npmErr) errParts.push(`npmjs: ${npmErr}`)
          if (mirrorErr) errParts.push(`npmmirror: ${mirrorErr}`)
          const bothNotFound = npmErr === 'HTTP 404' && mirrorErr === 'HTTP 404'
          const errorMsg = bothNotFound
            ? `npm 尚未发布 ${packageName}（npmjs: HTTP 404；npmmirror: HTTP 404）`
            : (errParts.length > 0 ? errParts.join('；').slice(0, 200) : '无法从 npm 解析远端版本号')
          snapshot = {
            ...snapshot,
            status: 'error',
            hasUpdate: false,
            checkedAt,
            error: errorMsg
          }
          return { ...snapshot }
        }
        snapshot = { ...merged, updateCommand: defaultUpdateCommand, checkedAt }
        if (snapshot.hasUpdate && snapshot.latestVersion && snapshot.latestVersion !== lastNotifiedVersion) {
          lastNotifiedVersion = snapshot.latestVersion
          try { onUpdateAvailable?.({ ...snapshot }) } catch {}
        }
        return { ...snapshot }
      } finally {
        if (activeController === runController) activeController = null
        if (inFlight === run) inFlight = null
      }
    })()

    inFlight = run
    return raceCallerSignal(run, signal, getSnapshot)
  }

  function dispose() {
    disposed = true
    try { activeController?.abort() } catch {}
    activeController = null
    inFlight = null
  }

  return { getSnapshot, check, dispose }
}

/** 在宿主锚点行挂载后台静默 npm 巡检与 /compact-codex 官方 RPC 通道。 */
export function registerUpdateNotifier(ctx, options = {}) {
  if (ctx === undefined || ctx === null) return undefined
  const isEnabled = options.isEnabled ?? (() => uiState.values.checkUpdates !== false)
  const checker = createUpdateChecker({
    ...options,
    isEnabled,
    onUpdateAvailable(snap) {
      try {
        const log = typeof ctx.logger === 'function' ? ctx.logger('dsh-compact-codex') : undefined
        log?.info?.(`发现 npm 新版本 v${snap.latestVersion}（当前 v${snap.currentVersion}，来源 ${snap.source}），可在「设置 → 插件」更新、前往 ${snap.packageUrl} 查看或执行：${snap.updateCommand}`)
      } catch {}
      options.onUpdateAvailable?.(snap)
    }
  })

  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection', 'webServer'], (scope) => {
      const rpc = scope?.connection?.rpc
      if (rpc === undefined || typeof rpc.handle !== 'function') return
      if (options.autoStart !== false && typeof scope.effect === 'function') {
        const delayMs = options.startupDelayMs ?? UPDATE_STARTUP_DELAY_MS
        const intervalMs = options.pollIntervalMs ?? UPDATE_CACHE_TTL_MS
        scope.effect(() => {
          let closed = false
          const kick = () => {
            if (closed || !isEnabled()) return
            checker.check({ force: false }).catch(() => {})
          }
          const firstTimer = setTimeout(kick, delayMs)
          firstTimer.unref?.()
          const repeatTimer = setInterval(kick, intervalMs)
          repeatTimer.unref?.()
          const offUi = subscribeUiState(() => {
            if (!closed && isEnabled() && checker.getSnapshot().checkedAt === null) kick()
          })
          return () => {
            closed = true
            clearTimeout(firstTimer)
            clearInterval(repeatTimer)
            offUi()
            checker.dispose()
          }
        }, 'dsh-compact-codex: update-notifier')
      }
      rpc.handle(UPDATE_RPC_CHANNEL, async (method, payload, signal, peer) => {
        if (peer?.principal?.kind !== 'owner') {
          return {
            ok: false,
            error: {
              code: 'compact-codex/forbidden',
              message: 'Update check requires owner access.'
            }
          }
        }
        if (method !== UPDATE_RPC_METHOD) {
          return {
            ok: false,
            error: {
              code: 'compact-codex/unknown-method',
              message: `Unknown method: ${String(method)}`
            }
          }
        }
        const force = payload?.force === true
        const cachedOnly = payload?.cachedOnly === true
        const cur = checker.getSnapshot()
        if (cachedOnly && cur.checkedAt !== null) {
          return { ok: true, value: cur }
        }
        const next = await checker.check({ force, signal })
        return { ok: true, value: next }
      })
    })
  }

  return checker
}

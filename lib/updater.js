/**
 * 插件新版本检查器与 Host RPC 通道。
 *
 * 设计原则：
 * 1. 只在根锚点（compact-codex-client-anchor）挂载，绝不向模型上下文注入任何内容；
 * 2. 双源并行检查（raw package.json 抗匿名限流 + GitHub Releases API 补充更新日志与直达链接），择优取严格更高 SemVer；
 * 3. 内置 6 小时成功缓存、15 分钟失败冷却、并发请求去重与严格超时取消，绝不阻塞宿主或刷屏报错。
 *
 * @module dsh-compact-codex/updater
 */

import { readFileSync } from 'node:fs'
import { subscribeUiState, uiState } from './config.js'

export const UPDATE_RPC_CHANNEL = '/compact-codex'
export const UPDATE_RPC_METHOD = 'update-check'
export const REPO_SLUG = 'niszhum/dsh-compact-codex'
export const REPO_URL = `https://github.com/${REPO_SLUG}`
export const RELEASES_URL = `${REPO_URL}/releases`
export const RAW_PACKAGE_URL = `https://raw.githubusercontent.com/${REPO_SLUG}/main/package.json`
export const LATEST_RELEASE_URL = `https://api.github.com/repos/${REPO_SLUG}/releases/latest`
export const DEFAULT_UPDATE_COMMAND = 'git pull --ff-only && npm run sync'
export const UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000
export const UPDATE_ERROR_TTL_MS = 15 * 60 * 1000
export const UPDATE_TIMEOUT_MS = 8_000
export const UPDATE_STARTUP_DELAY_MS = 3_000

let cachedInstalledVersion

/** 从同包 package.json 读取当前已安装版本号（单一事实源）。 */
export function readInstalledVersion() {
  if (cachedInstalledVersion !== undefined) return cachedInstalledVersion
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    if (typeof pkg?.version === 'string' && pkg.version.trim() !== '') {
      cachedInstalledVersion = pkg.version.trim()
      return cachedInstalledVersion
    }
  } catch {}
  return '0.0.0'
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

/** 限制外跳链接仅允许 https://github.com/ 域名，拦截恶意协议注入。 */
export function sanitizeReleaseUrl(raw, fallback = RELEASES_URL) {
  if (typeof raw !== 'string' || raw.trim() === '') return fallback
  try {
    const u = new URL(raw.trim())
    if (u.protocol !== 'https:' || u.hostname !== 'github.com') return fallback
    return u.href
  } catch {
    return fallback
  }
}

/** 提炼简洁纯文本更新摘要（客户端以纯文本节点渲染，杜绝 HTML 注入）。 */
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

/** 合并 raw package.json 与 GitHub Releases 两路结果，择取最高合法版本并判定是否可更新。 */
export function mergeRemoteVersionSources(currentVersion, pkgData, releaseData) {
  const curParsed = parseSemver(currentVersion)
  const normalizedCurrent = curParsed ? curParsed.normalized : String(currentVersion || '0.0.0')
  const pkgVer = typeof pkgData?.version === 'string' ? parseSemver(pkgData.version) : undefined
  const relTag = typeof releaseData?.tag_name === 'string' ? parseSemver(releaseData.tag_name) : undefined

  if (pkgVer === undefined && relTag === undefined) return undefined

  let best = pkgVer
  let source = 'package.json'
  if (relTag !== undefined && (best === undefined || compareSemver(relTag.normalized, best.normalized) >= 0)) {
    best = relTag
    source = 'github-release'
  }

  const cmp = curParsed ? compareSemver(best.normalized, curParsed.normalized) : null
  const hasUpdate = cmp !== null && cmp > 0
  const useReleaseMeta = relTag !== undefined && compareSemver(relTag.normalized, best.normalized) === 0

  return {
    status: hasUpdate ? 'update-available' : 'up-to-date',
    currentVersion: normalizedCurrent,
    latestVersion: best.normalized,
    hasUpdate,
    releaseUrl: useReleaseMeta ? sanitizeReleaseUrl(releaseData?.html_url, RELEASES_URL) : REPO_URL,
    repoUrl: REPO_URL,
    releaseName: useReleaseMeta && typeof releaseData?.name === 'string' ? releaseData.name.trim().slice(0, 140) : '',
    releaseNotes: useReleaseMeta ? summarizeReleaseNotes(releaseData?.body) : '',
    publishedAt: useReleaseMeta && typeof releaseData?.published_at === 'string' ? releaseData.published_at : null,
    source,
    updateCommand: DEFAULT_UPDATE_COMMAND,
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

/** 创建带内存缓存、失败退避与并发去重的新版本检查器。 */
export function createUpdateChecker(options = {}) {
  const currentVersion = options.currentVersion ?? readInstalledVersion()
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const now = options.now ?? (() => Date.now())
  const cacheTtlMs = options.cacheTtlMs ?? UPDATE_CACHE_TTL_MS
  const errorTtlMs = options.errorTtlMs ?? UPDATE_ERROR_TTL_MS
  const timeoutMs = options.timeoutMs ?? UPDATE_TIMEOUT_MS
  const rawPackageUrl = options.rawPackageUrl ?? RAW_PACKAGE_URL
  const latestReleaseUrl = options.latestReleaseUrl ?? LATEST_RELEASE_URL
  const isEnabled = options.isEnabled ?? (() => true)
  const onUpdateAvailable = options.onUpdateAvailable

  let snapshot = {
    status: 'idle',
    currentVersion,
    latestVersion: null,
    hasUpdate: false,
    releaseUrl: RELEASES_URL,
    repoUrl: REPO_URL,
    releaseName: '',
    releaseNotes: '',
    publishedAt: null,
    checkedAt: null,
    source: null,
    updateCommand: DEFAULT_UPDATE_COMMAND,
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
        'User-Agent': `dsh-compact-codex/${currentVersion}`,
        Accept: 'application/json'
      }
      try {
        const [pkgRes, relRes] = await Promise.allSettled([
          fetchJsonWithTimeout(fetchImpl, rawPackageUrl, headers, timeoutMs, runController.signal),
          fetchJsonWithTimeout(fetchImpl, latestReleaseUrl, { ...headers, Accept: 'application/vnd.github+json' }, timeoutMs, runController.signal)
        ])
        if (disposed || runController.signal.aborted) return getSnapshot()
        const pkgData = pkgRes.status === 'fulfilled' ? pkgRes.value : null
        const relData = relRes.status === 'fulfilled' ? relRes.value : null
        const merged = mergeRemoteVersionSources(currentVersion, pkgData, relData)
        const checkedAt = now()
        if (merged === undefined) {
          const errParts = []
          if (pkgRes.status === 'rejected') errParts.push(`package.json: ${pkgRes.reason?.message || pkgRes.reason}`)
          if (relRes.status === 'rejected') errParts.push(`releases: ${relRes.reason?.message || relRes.reason}`)
          snapshot = {
            ...snapshot,
            status: 'error',
            hasUpdate: false,
            checkedAt,
            error: errParts.length > 0 ? errParts.join('；').slice(0, 200) : '无法解析远端版本号'
          }
          return { ...snapshot }
        }
        snapshot = { ...merged, checkedAt }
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

/** 在宿主锚点行挂载后台静默巡检与 /compact-codex 官方 RPC 通道。 */
export function registerUpdateNotifier(ctx, options = {}) {
  if (ctx === undefined || ctx === null) return undefined
  const isEnabled = options.isEnabled ?? (() => uiState.values.checkUpdates !== false)
  const checker = createUpdateChecker({
    ...options,
    isEnabled,
    onUpdateAvailable(snap) {
      try {
        const log = typeof ctx.logger === 'function' ? ctx.logger('dsh-compact-codex') : undefined
        log?.info?.(`发现新版本 v${snap.latestVersion}（当前 v${snap.currentVersion}），请前往 ${snap.releaseUrl} 查看或在插件目录执行：${snap.updateCommand}`)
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

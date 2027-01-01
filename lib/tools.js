/**
 * 账本持久化 IO、换窗门禁、以及四个模型工具：new_context / ledger_append / ledger_read / history。
 *
 * @module dsh-compact-codex/tools
 */

import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  DEFAULT_LEDGER_TAIL_STEPS,
  DEFAULT_LEDGER_TEXT_CHARS,
  DEFAULT_NEW_CONTEXT_COOLDOWN_STEPS,
  DEFAULT_HANDOFF_REQUESTS,
  SOURCE_KIND,
  SYSTEM_PROMPT_ORDER,
  SYSTEM_PROMPT_RETIREMENT,
  SYSTEM_PROMPT_SECTION,
  SYSTEM_PROMPT_TEXT,
  liveEngineSetting
} from './config.js'
import {
  distillProjectNotes,
  hasFreshEntry,
  prepareAppend,
  renderEntries,
  renderHome,
  renderSummary,
  searchEntries,
  stampEntry,
  tailOf
} from './ledger.js'
import {
  buildCallIndex,
  clip,
  computeAutoSnapshot,
  estimateTokens,
  invalidateDigest,
  isSelfReferentialResultEvent,
  isUserMessageEvent,
  personRequestsOf,
  prepareHandoffPayload,
  recentSuccessfulToolsOf,
  registerDigestInvalidator,
  sessionDigestOf,
  textOfContent,
  windowOf
} from './handoff.js'
import { clearSessionReminderState, deferredPressure, stripInjectedPluginMessages } from './reminder.js'

const MAX_ANCHOR_FILE_BYTES = 2 * 1024 * 1024
const MAX_ANCHOR_MATCH_CHARS = 300
const BINARY_PROBE_BYTES = 8192
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const HISTORY_DEFAULT_LIMIT = 20
const HISTORY_MAX_LIMIT = 50
const HISTORY_DEFAULT_LENGTH = 8000
const HISTORY_MAX_LENGTH = 30000
const HISTORY_EXCERPT_PAD = 80

/** 规范化 session id 为安全的目录名：拦截 "."、".."、空串与 Windows 保留设备名。 */
export function safeSessionId(id) {
  let cleaned = String(id ?? '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128)
  if (cleaned === '' || /^\.+$/.test(cleaned) || WINDOWS_RESERVED_NAME.test(cleaned)) {
    cleaned = `session_${cleaned.replace(/\./g, '_') || 'unnamed'}`
  }
  return cleaned
}

/** DSH 数据根路径：优先 DSH_HOME 环境变量，默认 ~/.dsh。 */
export function ledgerPath(session) {
  const base = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh')
  return join(base, 'dsh-compact-codex', 'sessions', safeSessionId(session?.id), 'ledger.jsonl')
}

/** 读取某会话的全部账本条目（坏行与畸形对象静默过滤，文件不存在返回空数组）。 */
export function readLedger(session) {
  let raw
  try {
    raw = readFileSync(ledgerPath(session), 'utf8')
  } catch {
    return []
  }
  const entries = []
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === '') continue
    try {
      const parsed = JSON.parse(line)
      if (
        parsed === null
        || typeof parsed !== 'object'
        || Array.isArray(parsed)
        || typeof parsed.task_id !== 'string'
        || typeof parsed.status !== 'string'
        || typeof parsed.text !== 'string'
      ) continue
      if (parsed.anchors !== undefined) {
        parsed.anchors = Array.isArray(parsed.anchors)
          ? parsed.anchors.filter((a) => a !== null && typeof a === 'object' && !Array.isArray(a) && typeof a.path === 'string' && typeof a.match === 'string')
          : []
      }
      entries.push(parsed)
    } catch {}
  }
  return entries
}

/** 原子落盘全部账本条目：先写临时文件并 fsync，再重试 rename，避免半写或 Windows 瞬态锁破坏 JSONL。 */
export function writeLedger(session, entries) {
  const path = ledgerPath(session)
  const tmp = `${path}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`
  let fd
  try {
    const body = entries.map((entry) => JSON.stringify(entry)).join('\n') + (entries.length > 0 ? '\n' : '')
    mkdirSync(dirname(path), { recursive: true })
    fd = openSync(tmp, 'w')
    writeSync(fd, body, 0, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    let lastErr
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        renameSync(tmp, path)
        lastErr = undefined
        break
      } catch (err) {
        lastErr = err
        const code = err?.code
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw err
      }
    }
    if (lastErr !== undefined) throw lastErr
    return true
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd) } catch {} }
    try { rmSync(tmp, { force: true }) } catch {}
    throw new Error(`账本写入失败（${path}）：${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 按需立即将自动快照写入账本（供测试与外部调用）。 */
export function writeAutoSnapshot(session, tailSteps = DEFAULT_LEDGER_TAIL_STEPS) {
  const entries = readLedger(session)
  const { entries: next, appended } = computeAutoSnapshot(session, entries, tailSteps)
  if (appended === undefined) return undefined
  writeLedger(session, next)
  return appended
}

/** 账本主页：交给新窗口的那一页。 */
export function ledgerHomeOf(session, options) {
  const entries = readLedger(session)
  if (entries.length === 0) return ''
  return renderHome(
    { window: windowOf(session) + 1, entries, requests: [] },
    { maxTokens: Math.floor((options?.maxTokens ?? 20_000) * 0.65), estimateTokens }
  )
}

/**
 * 换窗门槛：账本够不够新。
 * 1. 本窗口在最新一次用户请求之后手动记过账（系统自动快照不算）；
 * 2. 最近一次记账之后的非自指工具结果不超过 tailSteps 个。
 */
export function ledgerGate(session, tailSteps = DEFAULT_LEDGER_TAIL_STEPS) {
  const entries = readLedger(session)
  const digest = sessionDigestOf(session)
  const window = digest.compactions + 1
  const latest = digest.requests[digest.requests.length - 1]
  if (latest !== undefined && digest.lastCompactionSeq > latest.seq) return undefined
  if (entries.length === 0) {
    if (deferredPressure.get(session) === 'await-ledger') {
      return '账本还不新：本窗口已触发换窗提醒但尚未写入任何账本记录。请先用 ledger_append 记下当前进度、下一步和完成判据，再换窗口。'
    }
    const calls = buildCallIndex(session, digest)
    const tail = tailOf(entries, digest.events, window, digest.lastCompactionSeq, {
      skipEvent: (event) => isSelfReferentialResultEvent(session, event, calls)
    })
    if (tail.steps > tailSteps) {
      const range = tail.from === undefined || tail.to === undefined ? '' : `（#${tail.from}–#${tail.to}）`
      return `账本还不新：当前还没有任何账本记录，本窗口已有 ${tail.steps} 个工具结果没有记进账本${range}。请先用 ledger_append 写明这些步骤的结论、下一步和完成判据，再换窗口。`
    }
    return undefined
  }
  if (!hasFreshEntry(entries, latest?.ts ?? 0, window)) {
    return '账本还不新：这个窗口里在最近一次用户请求之后还没有记过账。请先用 ledger_append 把已完成并有依据的进度、下一步和待改位置记进账本，再换窗口。'
  }
  const calls = buildCallIndex(session, digest)
  const tail = tailOf(entries, digest.events, window, digest.lastCompactionSeq, {
    skipEvent: (event) => isSelfReferentialResultEvent(session, event, calls)
  })
  if (tail.steps > tailSteps) {
    const range = tail.from === undefined || tail.to === undefined ? '' : `（#${tail.from}–#${tail.to}）`
    return `账本还不新：最近一次记账（#L${tail.entrySeq}）之后又有 ${tail.steps} 个工具结果没有记进账本${range}。请先用 ledger_append 写明这些步骤的结论、下一步和待改位置，再换窗口。`
  }
  return undefined
}

/** 检查路径是否落在允许根目录之内（大小写不敏感适配 Windows）。 */
function isWithinRoot(targetPath, rootDir) {
  if (typeof rootDir !== 'string' || rootDir.trim() === '') return false
  const resolvedTarget = resolve(targetPath)
  const resolvedRoot = resolve(rootDir)
  const rel = process.platform === 'win32'
    ? relative(resolvedRoot.toLowerCase(), resolvedTarget.toLowerCase())
    : relative(resolvedRoot, resolvedTarget)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

const realpathNative = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync

function resolveRealRoot(rootDir) {
  if (typeof rootDir !== 'string' || rootDir.trim() === '') return undefined
  try { return realpathNative(rootDir) } catch { return resolve(rootDir) }
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 检测文件内容是否含 NUL 字节，快速拦截图片/音频/压缩包等二进制文件。 */
function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, BINARY_PROBE_BYTES)
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true
  }
  return false
}

/** 空白/换行折叠容错匹配（仅在至少 2 个空白分词段时启用，安全无回溯风险）。 */
function findWhitespaceNormalizedMatches(content, match, maxHits = 6) {
  const parts = String(match ?? '').trim().split(/\s+/).filter(Boolean)
  if (parts.length < 2 || parts.length > 40) return []
  const re = new RegExp(parts.map(escapeRegExp).join('\\s+'), 'g')
  const hits = []
  let found
  while (hits.length < maxHits && (found = re.exec(content)) !== null) {
    hits.push({ index: found.index, text: found[0] })
    if (found[0].length === 0) re.lastIndex += 1
    else re.lastIndex = found.index + 1
  }
  return hits
}

/** 给定文件文本与字符偏移量，计算 1-based 行号。 */
function lineNumberAt(content, offset) {
  let line = 1
  for (let i = 0; i < offset && i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1
  }
  return line
}

/** 在找不到精确 match 时，按词元重叠寻找最接近的 1–2 行作为修正提示。 */
function findClosestLines(content, match, maxHints = 2) {
  const tokens = match
    .toLowerCase()
    .split(/[^a-z0-9_\u4e00-\u9fa5]+/)
    .filter((tok) => tok.length >= 2)
  if (tokens.length === 0) return []
  const uniq = [...new Set(tokens)].slice(0, 12)
  const lines = content.split(/\r?\n/)
  const scored = []
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    if (raw.trim() === '') continue
    const lower = raw.toLowerCase()
    let score = 0
    for (const tok of uniq) {
      if (lower.includes(tok)) score += 1
    }
    if (score > 0) {
      scored.push({ line: i + 1, score, preview: clip(raw, 60) })
    }
  }
  scored.sort((a, b) => b.score - a.score || a.line - b.line)
  return scored.slice(0, maxHints).map(({ line, preview }) => ({ line, preview }))
}

/**
 * 安全校验磁盘锚点：
 * - 支持相对路径按 cwd（或允许根目录首位）自动解析为绝对路径；
 * - 限制在工作区根目录或临时目录内（经 realpath 穿透 symlink/junction 防宿主任意路径探测 oracle）；
 * - 仅允许普通文本文件且体积 <= 2MB（拦截目录、二进制文件与大文件）；
 * - 精确匹配未命中时做一次空白/换行容错匹配，唯一命中即自动回填磁盘真实原文；
 * - ambiguous 返回命中行号，no-match 返回最接近的 1–2 行提示。
 */
export function checkAnchorOnDisk(anchor, allowedRoots, options = {}) {
  const rawPath = typeof anchor?.path === 'string' ? anchor.path.trim() : ''
  if (rawPath === '') {
    return { status: 'invalid-path' }
  }
  const roots = Array.isArray(allowedRoots) && allowedRoots.length > 0
    ? allowedRoots
    : [process.cwd(), tmpdir()]
  const baseCwd = typeof options?.cwd === 'string' && options.cwd.trim() !== '' ? options.cwd : roots[0]
  const targetPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(baseCwd, rawPath)
  if (!roots.some((root) => isWithinRoot(targetPath, root))) {
    return { status: 'outside-workspace' }
  }
  // 解析物理真实路径（穿透 Windows junction 与 POSIX symlink），彻底阻断工作区内链接指向外部文件
  let realTarget
  try {
    realTarget = realpathNative(targetPath)
  } catch {
    return { status: 'missing-file', resolvedPath: targetPath }
  }
  const realRoots = roots.map(resolveRealRoot).filter(Boolean)
  if (!realRoots.some((root) => isWithinRoot(realTarget, root))) {
    return { status: 'outside-workspace' }
  }
  let stat
  try {
    stat = statSync(realTarget)
  } catch {
    return { status: 'missing-file', resolvedPath: targetPath }
  }
  if (!stat.isFile()) return { status: 'invalid-path', resolvedPath: targetPath }
  if (stat.size > MAX_ANCHOR_FILE_BYTES) return { status: 'too-large', resolvedPath: targetPath }

  let buf
  try {
    buf = readFileSync(realTarget)
  } catch {
    return { status: 'missing-file', resolvedPath: targetPath }
  }
  if (isBinaryBuffer(buf)) return { status: 'binary-file', resolvedPath: targetPath }
  const content = buf.toString('utf8')
  const match = typeof anchor.match === 'string' ? anchor.match : ''
  const first = content.indexOf(match)
  if (first === -1) {
    const normHits = findWhitespaceNormalizedMatches(content, match)
    if (normHits.length === 1 && normHits[0].text.length <= MAX_ANCHOR_MATCH_CHARS) {
      return {
        status: 'ok',
        resolvedPath: targetPath,
        canonicalMatch: normHits[0].text,
        line: lineNumberAt(content, normHits[0].index),
        normalized: true
      }
    }
    if (normHits.length >= 2) {
      const canonical = normHits[0].text.length <= MAX_ANCHOR_MATCH_CHARS ? normHits[0].text : match
      return {
        status: 'ambiguous',
        resolvedPath: targetPath,
        canonicalMatch: canonical,
        lines: normHits.map((h) => lineNumberAt(content, h.index)),
        normalized: true
      }
    }
    return { status: 'no-match', resolvedPath: targetPath, hints: findClosestLines(content, match) }
  }
  const second = content.indexOf(match, first + 1)
  if (second !== -1) {
    const lines = [lineNumberAt(content, first), lineNumberAt(content, second)]
    let cursor = second + 1
    while (lines.length < 6) {
      const next = content.indexOf(match, cursor)
      if (next === -1) break
      lines.push(lineNumberAt(content, next))
      cursor = next + 1
    }
    return { status: 'ambiguous', resolvedPath: targetPath, lines }
  }
  return { status: 'ok', resolvedPath: targetPath, line: lineNumberAt(content, first) }
}

const CHECKPOINT_PREAMBLE =
  'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'

/** 按宿主基类 frameSummary 的口径估算带框交接信息的 token，仅用于后台可行性预检，绝不向模型暴露数字。 */
function framedCheckpointTokens(meter, handoffText) {
  if (typeof meter?.estimateMessage !== 'function') return undefined
  return meter.estimateMessage({
    role: 'user',
    content: [
      { type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n<compacted-summary>` },
      { type: 'text', text: handoffText },
      { type: 'text', text: '</compacted-summary>' }
    ]
  })
}

/** 换窗可行性预检：估算带框交接信息与将被替换表面的体积，避免小窗口先报成功、消费阶段才报错。 */
function previewContextReset(ctx, engine, session, hooks = {}) {
  const meter = ctx?.tokenMeter
  const options = engine?.handoffOptions
  if (typeof meter?.measure !== 'function' || options === undefined) return undefined
  try {
    const fullOptions = {
      ...options,
      ledgerTailSteps: liveEngineSetting(engine, 'ledgerTailSteps', DEFAULT_LEDGER_TAIL_STEPS),
      calibrateEstimate: liveEngineSetting(engine, 'calibrateEstimate', true) === true
    }
    const { handoff } = prepareHandoffPayload(session, fullOptions, {
      readLedger,
      cacheState: hooks.cacheStateOf?.(session)
    })
    const framed = framedCheckpointTokens(meter, handoff.text)
    if (framed === undefined) return undefined
    const nodes = session.surface.nodes
    const head = session.eventAt(nodes[0])
    const startIdx = head?.type === 'system/message' ? 1 : 0
    const measurement = meter.measure(session)
    const shadowed = (measurement.nodes ?? []).slice(startIdx).reduce((total, node) => total + (Number(node.tokens) || 0), 0)
    return { framed, shadowed }
  } catch {
    return undefined
  }
}

/** 注册 `new_context` 主动换窗工具与消费步钩子（失败通知严格去数字脱敏，换窗后剥离同一步旧提醒）。 */
export function registerNewContextTool(ctx, engine, hooks = {}) {
  const pending = new WeakMap()
  const tool = {
    name: 'new_context',
    host: 'independent',
    description: 'Start a new context window. Does not clear, reset, or otherwise affect environment state.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['detail'],
        properties: { detail: { type: 'string' } }
      },
      render: (_args, value) => [{ type: 'text', text: value.detail }]
    },
    async execute(_args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('new_context requires an owning agent session')
      const session = agent.session
      const nodes = session.surface.nodes
      if (nodes.length < 2) {
        return { detail: 'There is no earlier history to replace yet.' }
      }
      const digest = sessionDigestOf(session)
      const sinceCompaction = digest.lastCompactionSeq === 0 ? Number.POSITIVE_INFINITY : digest.stepsSinceCompaction
      const cooldown = liveEngineSetting(engine, 'newContextCooldownSteps', DEFAULT_NEW_CONTEXT_COOLDOWN_STEPS)
      // 冷却步数仅限制窗口尚未到点时的主动换窗；一旦插件已发换窗提醒（armed/await-ledger）或实测已达阈值，必须豁免步数冷却防止左右手死锁
      const pressurePhase = deferredPressure.get(session)
      let pressureDue = pressurePhase === 'await-ledger' || pressurePhase === 'armed'
      if (!pressureDue && typeof engine?.reachedThreshold === 'function') {
        try {
          pressureDue = (await engine.reachedThreshold(agent, exec?.signal)) === true
        } catch {}
      }
      if (!pressureDue && sinceCompaction < cooldown) {
        return {
          detail: 'Context window was just reset; continue working in this window before starting another one.'
        }
      }
      const tailSteps = liveEngineSetting(engine, 'ledgerTailSteps', DEFAULT_LEDGER_TAIL_STEPS)
      const gateReason = ledgerGate(session, tailSteps)
      if (gateReason !== undefined) {
        throw new Error(`暂不换窗：${gateReason}`)
      }
      const headEvent = session.eventAt(nodes[0])
      const startIdx = headEvent !== undefined && headEvent.type === 'system/message' ? 1 : 0
      const endIdx = nodes.length - 1
      if (endIdx <= startIdx) {
        return { detail: 'There is no earlier history to replace yet.' }
      }
      const feasibility = previewContextReset(ctx, engine, session, hooks)
      if (feasibility !== undefined && feasibility.framed >= feasibility.shadowed) {
        return {
          detail: 'This window is still too short to reset: the handoff checkpoint would not be smaller than the history it replaces. The window was NOT reset. Continue the current work in this window.'
        }
      }
      pending.set(session, digest.lastCompactionSeq)
      return { detail: 'A new context window will start without summarizing conversation history.' }
    }
  }

  ctx.inject(['tools'], (inner) => {
    inner.tools.register(tool)
  })

  const failNotice = (decision, error) => {
    // 核心红线：绝不把底层 error.message（可能含 estimated framed tokens 等数字）拼进模型消息
    const raw = error instanceof Error ? error.message : String(error ?? '')
    const reasonHint = /not smaller|shorter/i.test(raw)
      ? ' (handoff checkpoint is not smaller than the shadowed content)'
      : ''
    const notice = `new_context failed${reasonHint}: the window was NOT reset. The conversation history is still in this window; continue working here and do not assume a fresh window.`
    return {
      ...decision,
      messages: [
        ...(decision.messages ?? []),
        createUserMessage({
          content: [{ type: 'text', text: notice }],
          source: { kind: SOURCE_KIND, form: 'snapshot', sections: [{ name: SOURCE_KIND, text: notice }] }
        })
      ]
    }
  }

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (signal?.aborted || decision.kind === 'reject') return decision
    const session = agent.session
    const expectedCompaction = pending.get(session)
    if (expectedCompaction === undefined) return decision
    pending.delete(session)

    const currentCompaction = sessionDigestOf(session).lastCompactionSeq
    if (currentCompaction !== expectedCompaction) {
      return stripInjectedPluginMessages(decision)
    }

    const nodes = session.surface.nodes
    const headEvent = session.eventAt(nodes[0])
    const startIdx = headEvent !== undefined && headEvent.type === 'system/message' ? 1 : 0
    const endIdx = nodes.length - 1
    if (endIdx <= startIdx) {
      return failNotice(decision)
    }

    try {
      if (signal?.aborted) return decision
      hooks.markResetReason?.(session, 'new-context')
      await engine.compactRegion(nodes[startIdx], nodes[endIdx], agent, signal)
      invalidateDigest(session)
      clearSessionReminderState(session)
      hooks.onWindowReset?.(session)
      return stripInjectedPluginMessages(decision)
    } catch (error) {
      hooks.clearResetReason?.(session)
      console.error(`dsh-compact-codex: new_context 换窗失败: ${String(error)}`)
      return failNotice(decision, error)
    }
  }, { prepend: true })

  ctx.on('agent/disposed', ({ agent }) => {
    if (agent?.session !== undefined) pending.delete(agent.session)
  })
}

/** 注册账本工具 `ledger_append` / `ledger_read`。 */
export function registerLedgerTools(ctx) {
  const contextOf = (session, maxTextChars, entries, exec) => {
    const wdService = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : undefined
    const remoteHost = typeof wdService?.host === 'function' ? wdService.host(session) : undefined
    const wdCwd = typeof wdService?.get === 'function' ? wdService.get(session) : undefined
    const headerCwd = typeof session?.header?.cwd === 'string' && session.header.cwd.trim() !== '' ? session.header.cwd : undefined
    const maybeCwd = exec?.cwd ?? exec?.agent?.options?.cwd ?? wdCwd ?? headerCwd ?? session?.cwd
    const hasSessionCwd = typeof maybeCwd === 'string' && maybeCwd.trim() !== ''
    const cwd = hasSessionCwd ? maybeCwd : process.cwd()
    const allowedRoots = hasSessionCwd
      ? [...new Set([maybeCwd, ...(headerCwd ? [headerCwd] : []), tmpdir()])]
      : [process.cwd(), tmpdir()]
    return {
      entries,
      eventAt: (seq) => {
        try { return session.eventAt?.(seq) } catch { return undefined }
      },
      isUserMessage: (seq) => isUserMessageEvent(session, seq),
      maxTextChars,
      checkAnchor: (anchor) => (remoteHost !== undefined ? { status: 'remote-host', resolvedPath: anchor?.path } : checkAnchorOnDisk(anchor, allowedRoots, { cwd })),
      recentTools: () => recentSuccessfulToolsOf(session, 5)
    }
  }

  const appendTool = {
    name: 'ledger_append',
    host: 'independent',
    description:
      '向任务账本追加一条记录。这是你自己的义务，不是等谁来提醒：完成一个阶段、定下一个方案、查出一处坑，都在当时写一条。'
      + 'task_id 标识任务（字母/数字/下划线/点/短横线），status 取 in_progress / done / superseded / blocked，'
      + 'text 写清这一步要点（最多 3000 字符，超长会自动截断保存；建议拆成多条），title 最多 200 字符，done_when 写可判定的验收条件（最多 600 字符）。'
      + '标 done 时在 evidence 里填证明完成的成功工具结果编号（支持 tool/result 与 PTC 内层工具的 #seq）；不确定编号可先查 history，或省略 evidence 自动关联本窗口最近一条成功工具结果。'
      + '未完成任务必须写 next_step。anchors 可选，仅在后续需改具体源码位置时写 1–3 个（支持工作区相对路径或绝对路径，match 写源码原文，note 可选）；已完成任务、图片与目录不必填 anchors。'
      + '试过并且失败的路径也写进 text 并标明「不要重做」。next_step / done_when / anchors 省略表示沿用上一条，传空字符串或空数组表示清空。'
      + '换窗口会丢掉没记进账本的东西：账本是唯一完整穿过换窗的地方。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['task_id', 'title', 'status', 'text'],
      properties: {
        task_id: { type: 'string' },
        title: { type: 'string' },
        status: { type: 'string', enum: ['in_progress', 'done', 'superseded', 'blocked'] },
        text: { type: 'string' },
        next_step: { type: 'string' },
        done_when: { type: 'string' },
        superseded_by: { type: 'string' },
        request_ref: { type: 'integer' },
        evidence: { type: 'array', items: { type: 'integer' } },
        anchors: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['path', 'match'],
            properties: {
              path: { type: 'string' },
              match: { type: 'string' },
              note: { type: 'string' }
            }
          }
        }
      }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['detail'],
        properties: { detail: { type: 'string' } }
      },
      render: (_args, value) => [{ type: 'text', text: value.detail }]
    },
    async execute(args, exec) {
      const session = exec.agent?.session
      if (session === undefined) throw new Error('ledger_append requires an owning agent session')
      const entries = readLedger(session)
      const { problems, notices, normalized } = prepareAppend(args, contextOf(session, DEFAULT_LEDGER_TEXT_CHARS, entries, exec))
      if (problems.length > 0) {
        throw new Error(`未写入账本：\n${problems.map((line) => `- ${line}`).join('\n')}`)
      }
      const digest = sessionDigestOf(session)
      const latestReq = digest.requests[digest.requests.length - 1]
      const nextSeq = entries.reduce((top, item) => Math.max(top, Number(item.seq) || 0), 0) + 1
      const entry = stampEntry(normalized, {
        seq: nextSeq,
        ts: Date.now(),
        window: digest.compactions + 1,
        through: session.seq,
        defaultRequestSeq: latestReq?.seq ?? 0
      })
      writeLedger(session, [...entries, entry])
      const refNote = entry.request_ref > 0 ? `，对应请求 #${entry.request_ref}` : ''
      const noticeBlock = notices.length > 0 ? `\n提示：\n${notices.map((line) => `- ${line}`).join('\n')}` : ''
      return { detail: `已记录 #L${entry.seq}${refNote}。${noticeBlock}` }
    }
  }

  const readTool = {
    name: 'ledger_read',
    host: 'independent',
    description:
      '读任务账本。接手一个已有任务、或刚换完窗口时先读它：view 为 home（默认，跨窗口的账本总览：进行中 / 受阻的任务与它们的下一步、完成判据）、'
      + 'current（只列本窗口里新记的条目，刚换窗还没记账时为空）、search（在全部条目的标题、正文、下一步、完成判据、锚点与证据里按词搜索）、'
      + 'summary（所有任务的最新终态速览）、或 notes（从已完成任务提炼的只读经验备忘）；给 query 同样按词搜索全部条目。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        view: { type: 'string', enum: ['home', 'current', 'search', 'summary', 'notes'] },
        query: { type: 'string' }
      }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['detail'],
        properties: { detail: { type: 'string' } }
      },
      render: (_args, value) => [{ type: 'text', text: value.detail }]
    },
    async execute(args, exec) {
      const session = exec.agent?.session
      if (session === undefined) throw new Error('ledger_read requires an owning agent session')
      const entries = readLedger(session)
      const curWindow = windowOf(session)
      const view = typeof args?.query === 'string' && args.query.trim() !== '' ? 'search' : (args?.view ?? 'home')
      if (view === 'search') {
        const q = typeof args?.query === 'string' ? args.query.trim() : ''
        if (q === '') return { detail: '请提供要搜索的关键词 query。' }
        const hit = searchEntries(entries, q)
        return { detail: hit.length === 0 ? `账本里没有匹配「${q}」的条目。` : renderEntries(hit) }
      }
      if (view === 'current') {
        const current = entries.filter((entry) => entry.window === curWindow)
        return { detail: current.length === 0 ? `当前第 ${curWindow} 个窗口里还没有账本条目。` : renderEntries(current) }
      }
      if (view === 'summary') {
        return { detail: renderSummary(entries) }
      }
      if (view === 'notes') {
        const notes = distillProjectNotes(entries)
        return { detail: notes === '' ? '还没有已完成的任务可提炼为经验备忘。' : notes }
      }
      if (entries.length === 0) return { detail: `账本里还没有条目。当前是第 ${curWindow} 个窗口。` }
      return {
        detail: renderHome(
          { window: curWindow, entries, requests: personRequestsOf(session, DEFAULT_HANDOFF_REQUESTS) },
          { maxTokens: 8000, estimateTokens }
        )
      }
    }
  }

  ctx.inject(['tools'], (inner) => {
    inner.tools.register(appendTool)
    inner.tools.register(readTool)
  })
}

/** history 行索引缓存：同 session.seq 零成本复用，长会话从全量 O(N) 降至 O(1)。 */
const historyRowCache = new WeakMap()
registerDigestInvalidator((session) => historyRowCache.delete(session))

/**
 * 把会话事件整理成 history 可检索/可读取的行列表。
 * 适配宿主 0.3.0-rc.2 PTC：除常规 tool/result 外，同步索引 tool/ptc-dispatch（内层工具名、结构化参数与 diffs 路径）。
 * 使用按 scannedCount 增量追加索引：长会话持续推进时只扫描新增事件，复杂度 O(ΔN)。
 */
export function historyRowsOf(session) {
  const cached = historyRowCache.get(session)
  if (cached !== undefined && cached.atSeq === session.seq) return cached.rows

  const events = session.snapshotEvents?.() ?? []
  const canResume = cached !== undefined
    && session.seq >= cached.atSeq
    && events.length >= cached.scannedCount
    && (cached.scannedCount === 0 || (events[cached.scannedCount - 1] === cached.lastScannedEvent && events[cached.scannedCount - 1]?.seq === cached.lastScannedSeq))

  const calls = canResume ? cached.calls : new Map()
  const rows = canResume ? cached.rows : []
  let currentWindow = canResume ? cached.currentWindow : 1
  const startIndex = canResume ? cached.scannedCount : 0

  for (let i = startIndex; i < events.length; i += 1) {
    const event = events[i]
    if (event.type === 'assistant/message') {
      const callList = []
      for (const block of event.data?.message?.content ?? []) {
        if (block?.type === 'tool-call' && typeof block.id === 'string') {
          const argsStr = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? '')
          calls.set(block.id, { name: block.name, args: argsStr })
          callList.push({ name: block.name, arguments: argsStr })
        }
      }
      const text = textOfContent(event.data?.message?.content)
      if (text.trim() !== '' || callList.length > 0) {
        const argsText = callList.length === 1
          ? callList[0].arguments
          : (callList.length > 1 ? JSON.stringify(callList) : '')
        rows.push({
          seq: event.seq,
          window: currentWindow,
          role: 'assistant',
          ...(callList.length === 1 ? { tool: callList[0].name } : {}),
          ...(argsText !== '' ? { args: argsText } : {}),
          text: text.trim() !== '' ? text : `[tool calls: ${callList.map((c) => c.name).join(', ')}]`
        })
      }
      continue
    }
    if (event.type === 'compaction/end' && event.data?.error === undefined) {
      currentWindow += 1
      continue
    }
    if (event.type === 'user/message') {
      const kind = event.data?.source?.kind
      if (kind !== 'user') continue
      const text = textOfContent(event.data?.content)
      if (text.trim() === '') continue
      rows.push({ seq: event.seq, window: currentWindow, role: 'user', text })
    } else if (event.type === 'tool/result') {
      const msg = event.data?.message
      const call = calls.get(msg?.toolCallId)
      const text = textOfContent(msg?.content)
      const diffs = event.data?.meta?.diffs ?? []
      const path = diffs.find((d) => typeof d?.path === 'string' && d.path !== '')?.path
      rows.push({
        seq: event.seq,
        window: currentWindow,
        role: 'tool',
        tool: call?.name ?? 'tool',
        args: call?.args ?? '',
        path,
        isError: msg?.isError === true,
        text
      })
    } else if (event.type === 'tool/ptc-dispatch') {
      const d = event.data
      if (d === undefined || d === null) continue
      const diffs = d.meta?.diffs ?? []
      const diffPath = diffs.find((item) => typeof item?.path === 'string' && item.path !== '')?.path
      const argPath = typeof d.arguments?.file_path === 'string' ? d.arguments.file_path : (typeof d.arguments?.path === 'string' ? d.arguments.path : undefined)
      let argsText = ''
      try { argsText = typeof d.arguments === 'string' ? d.arguments : JSON.stringify(d.arguments ?? {}) } catch {}
      rows.push({
        seq: event.seq,
        window: currentWindow,
        role: 'tool',
        tool: typeof d.name === 'string' ? d.name : 'ptc',
        args: argsText,
        path: diffPath ?? argPath,
        isError: d.isError === true,
        text: textOfContent(d.content)
      })
    }
  }
  historyRowCache.set(session, {
    atSeq: session.seq,
    scannedCount: events.length,
    lastScannedSeq: events.length > 0 ? events[events.length - 1].seq : undefined,
    lastScannedEvent: events.length > 0 ? events[events.length - 1] : undefined,
    currentWindow,
    calls,
    rows
  })
  return rows
}

function renderHistoryHit(row, excerpt) {
  const toolPart = row.role === 'tool' ? ` [${row.tool}]` : ''
  const pathPart = row.path ? ` (${row.path})` : ''
  const errPart = row.isError ? '（失败）' : ''
  const body = excerpt === '' ? '（空）' : excerpt
  return `- \`#${row.seq}\` W${row.window} ${row.role}${toolPart}${pathPart}${errPart}：${body}`
}

export function searchHistoryRows(rows, raw = {}) {
  const needle = typeof raw.query === 'string' ? raw.query.trim().toLowerCase() : ''
  const wantedRole = typeof raw.role === 'string' ? raw.role : undefined
  const wantedWindow = Number.isInteger(raw.window) ? raw.window : undefined
  const toolName = typeof raw.tool_name === 'string' && raw.tool_name.trim() !== '' ? raw.tool_name.trim() : undefined
  const pathNeedle = typeof raw.path === 'string' && raw.path.trim() !== '' ? raw.path.trim().replace(/\\/g, '/').toLowerCase() : undefined
  const limit = Math.min(HISTORY_MAX_LIMIT, Math.max(1, Number.isInteger(raw.limit) ? raw.limit : HISTORY_DEFAULT_LIMIT))

  const hits = []
  for (let i = rows.length - 1; i >= 0 && hits.length < limit; i -= 1) {
    const row = rows[i]
    if (wantedRole !== undefined && row.role !== wantedRole) continue
    if (wantedWindow !== undefined && row.window !== wantedWindow) continue
    if (toolName !== undefined && row.tool !== toolName) continue
    if (pathNeedle !== undefined) {
      if (typeof row.path !== 'string' || !row.path.replace(/\\/g, '/').toLowerCase().includes(pathNeedle)) continue
    }
    let excerpt
    if (needle === '') {
      excerpt = clip((row.text || '').replace(/\s+/g, ' '), 160)
    } else {
      const fields = [
        { text: row.text || '', kind: 'text' },
        { text: row.args || '', kind: 'input' },
        { text: row.tool || '', kind: 'tool' },
        { text: row.path || '', kind: 'path' }
      ]
      let at = -1
      let field
      for (const candidate of fields) {
        at = candidate.text.toLowerCase().indexOf(needle)
        if (at !== -1) { field = candidate; break }
      }
      if (field === undefined) continue
      const from = Math.max(0, at - HISTORY_EXCERPT_PAD)
      const to = Math.min(field.text.length, at + needle.length + HISTORY_EXCERPT_PAD)
      const marked = field.kind === 'text' ? '' : `（命中${field.kind === 'input' ? '调用参数' : field.kind === 'tool' ? '工具名' : '路径'}）`
      excerpt = `${marked}${field.text.slice(from, to).replace(/\s+/g, ' ')}`
    }
    hits.push(renderHistoryHit(row, excerpt))
  }
  if (hits.length === 0) {
    return needle === ''
      ? '没有匹配。'
      : `没有匹配「${raw.query}」。可以换一个词，或去掉 role / window / tool_name / path 过滤再试。`
  }
  const head = hits.length >= limit
    ? `返回 ${hits.length} 条（已达到上限 ${limit}，可能还有更早的；要看更多请调大 limit）`
    : `返回 ${hits.length} 条`
  return [head, ...hits].join('\n')
}

export function readHistoryRow(rows, raw = {}) {
  const seq = raw.seq
  if (!Number.isInteger(seq)) return '请提供整数历史编号 seq。'
  const row = rows.find((item) => item.seq === seq)
  if (row === undefined) return `历史里没有 #${seq} 这条可见记录（它可能是系统内部事件，或编号不存在）。`
  const field = raw.field === 'input' ? 'input' : 'text'
  const full = field === 'input' ? (row.args ?? '') : (row.text ?? '')
  if (full === '') {
    return field === 'input' ? `#${seq} 没有调用参数。` : `#${seq} 正文为空。`
  }
  const offset = Math.max(0, Number.isInteger(raw.offset) ? raw.offset : 0)
  const length = Math.min(HISTORY_MAX_LENGTH, Math.max(1, Number.isInteger(raw.length) ? raw.length : HISTORY_DEFAULT_LENGTH))
  const slice = full.slice(offset, offset + length)
  const rest = full.length - (offset + slice.length)
  const tail = rest > 0 ? `\n……（还有 ${rest} 字符，传入 offset: ${offset + slice.length} 继续读）` : ''
  const label = field === 'input' ? '调用参数' : '原文'
  const toolTag = row.tool ? ` [${row.tool}]` : ''
  return `#${seq} W${row.window} ${row.role}${toolTag} ${label}（${offset}–${offset + slice.length}/${full.length}）：\n${slice}${tail}`
}

/** 注册 `history` 历史检索/回读工具。 */
export function registerHistoryTool(ctx) {
  const tool = {
    name: 'history',
    host: 'independent',
    description:
      '检索或读取完整历史。action 为 search 时按条件查历史编号，为 read 时按编号读原文。'
      + '交接信息与工具结果里形如 #123 的就是历史编号。读原文时 field 填 input 可以看到那次工具调用的完整参数（完整命令、搜索模式、子任务原文）。'
      + '**之前跑过的命令、读过的文件，输出都在历史里**：需要时先 search 再 read，不要重跑同样的探测命令。'
      + '搜索默认返回最新若干条；不指定 role 就查全部角色。window 是第几次上下文窗口（换窗会把编号区间切成若干窗口，按它搜可以只看某个窗口里发生的事）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['search', 'read'] },
        query: { type: 'string' },
        role: { type: 'string', enum: ['user', 'assistant', 'tool'] },
        tool_name: { type: 'string' },
        path: { type: 'string' },
        window: { type: 'integer' },
        limit: { type: 'integer' },
        seq: { type: 'integer' },
        field: { type: 'string', enum: ['text', 'input'] },
        offset: { type: 'integer' },
        length: { type: 'integer' }
      }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['detail'],
        properties: { detail: { type: 'string' } }
      },
      render: (_args, value) => [{ type: 'text', text: value.detail }]
    },
    async execute(args, exec) {
      const session = exec.agent?.session
      if (session === undefined) throw new Error('history requires an owning agent session')
      const rows = historyRowsOf(session)
      if (args?.action === 'read') return { detail: readHistoryRow(rows, args) }
      return { detail: searchHistoryRows(rows, args) }
    }
  }

  ctx.inject(['tools'], (inner) => {
    inner.tools.register(tool)
  })
}

/** 向当前作用域的 systemPrompt 注册本插件自包含的常驻行为指引（可选注入，卸载自动退场）。 */
export function registerSystemPromptGuidance(ctx) {
  if (typeof ctx?.inject !== 'function') return
  ctx.inject(['systemPrompt'], (inner) => {
    if (typeof inner?.systemPrompt?.section !== 'function') return
    inner.systemPrompt.section({
      name: SYSTEM_PROMPT_SECTION,
      order: SYSTEM_PROMPT_ORDER,
      text: SYSTEM_PROMPT_TEXT,
      interpolate: false,
      retirement: SYSTEM_PROMPT_RETIREMENT
    })
  })
}

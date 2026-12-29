/**
 * 会话摘要、换窗交接信息拼装、PTC 写路径识别与阶梯式弹性裁剪。
 *
 * @module dsh-compact-codex/handoff
 */

import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { DEFAULT_HANDOFF_ACTIONS, DEFAULT_HANDOFF_FILES, DEFAULT_HANDOFF_TOKENS, DEFAULT_LEDGER_TAIL_STEPS, LEDGER_FORMAT_RULES, resolveSummaryTarget } from './config.js'
import { appendAutoSnapshot, isAutoEntry, renderHome } from './ledger.js'
import { calibrateTokens } from './cache.js'

const ACTION_INPUT_CHARS = 120
const ACTION_HEAD_CHARS = 160
const REPLY_CHARS = 600
const ORIGIN_REQUEST_CHARS = 2400
const LATEST_REQUEST_CHARS = 1200
const REQUEST_INDEX_LIMIT = 40
const REQUEST_INDEX_CHARS = 160

const OPENING_LEDGER_LINE =
  '> 换窗会丢掉没记进账本的东西：接手前先用 `ledger_read` 看清「进行中 / 受阻的任务」和它们的下一步。'

const OPENING_NO_LEDGER_LINE =
  '> **本窗口没有留下账本记录**：下面这些由会话记录拼装而成，没有经过提炼，也说不清「做到哪一步、还差什么」。动手前先按 `#编号` 用 `history` `read` 确认原文，不要凭这份拼装件直接改代码。'

export function handoffOpening(hasLedger) {
  return [
    '# 上下文交接',
    '',
    '> 这是**由代码从会话记录里拼出的**交接信息，不是模型写的摘要。上一个窗口的对话正文已不在上下文里。',
    '> 条目上的 `#编号` 是会话事件编号，用 history 工具回查原文——会话记录保留完整历史，包括被压缩遮蔽的部分。',
    '> **之前跑过的命令、读过的文件，输出都在历史里**：先 `history` 的 `search` 按命令或文件名找，再按 `#编号` `read` 读原文（命令的完整原文加 `field: "input"`），不要重跑同样的探测命令。',
    hasLedger ? OPENING_LEDGER_LINE : OPENING_NO_LEDGER_LINE,
    '> 「最近的动作」里列出且成功的步骤已经做过，不要重做；不在列表里的动作，先按命令或文件名用 history 查证，再决定要不要重跑。'
  ].join('\n')
}

export const HANDOFF_FOOTER = [
  '---',
  '',
  '继续之前先确认三件事：「任务起点」是这条任务最初的原话，也是验收基准；「用户请求轨迹」里的每一条都是用户后来提的，与起点冲突时以更晚的那条为准；账本里写了完成判据的任务，判据满足之前不算做完。',
  '不确定某条要求是哪一次提的，就按轨迹里的 `#编号` 用 history 查原文，不要凭印象重做已经完成的部分。',
  '然后接着用户最后的请求继续，不要重新开始一个已完成的任务。'
].join('\n')

export const SELF_REFERENTIAL_TOOLS = new Set(['new_context', 'ledger_append', 'ledger_read', 'history', 'ledger_distill'])
const WRITE_TOOL_NAMES = new Set(['write', 'edit', 'apply_patch', 'multi_edit', 'create_file', 'str_replace'])

export const NEW_CONTEXT_RESULT_MARKERS = [
  'A new context window will start without summarizing conversation history.',
  'There is no earlier history to replace yet.'
]

/** 换窗触发原因的人类与模型可读说明（纯语义标签，严禁含任何 token 预算或窗口上限数字）。 */
export const RESET_REASON_LABELS = Object.freeze({
  'cold-switch': '冷缓存自动换窗（空闲超过缓存有效期，主动开启新窗口以减少整段重算）',
  'new-context': '模型主动换窗（new_context）',
  'post-turn': '回合尾空闲静默换窗',
  overflow: '上下文溢出自动兜底换窗',
  'model-switch': '切换模型前自动换窗',
  pressure: '上下文压力兜底换窗',
  manual: '手动执行换窗（/compact）'
})

/** 抽出内容块里的所有文本，拼成一段。 */
export function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** 压成单行后截断：避免一条长输出撑爆交接列表。 */
export function clip(text, max) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  return `${flat.slice(0, max - 1)}…`
}

/** 粗估一段文本的 token 数，与 dsh 的 tokenMeter（每 token 约 4 字节 UTF-8）一致；支持可选后台校准。 */
export function estimateTokens(text, cacheState, calibrate = false) {
  const base = Math.ceil(Buffer.byteLength(String(text ?? ''), 'utf8') / 4)
  return calibrate ? calibrateTokens(base, cacheState, true) : base
}

/** 从工具调用的原始参数里摘出最能说明"做了什么"的一段。 */
export function summarizeArguments(rawArguments) {
  if (rawArguments !== null && typeof rawArguments === 'object') {
    for (const key of ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'description']) {
      const value = rawArguments[key]
      if (typeof value === 'string' && value.trim() !== '') return clip(value, ACTION_INPUT_CHARS)
    }
    const first = Object.entries(rawArguments).find(([, value]) => typeof value === 'string' && value.trim() !== '')
    return first === undefined ? '' : clip(`${first[0]}=${first[1]}`, ACTION_INPUT_CHARS)
  }
  if (typeof rawArguments !== 'string' || rawArguments.trim() === '') return ''
  let parsed
  try {
    parsed = JSON.parse(rawArguments)
  } catch {
    return clip(rawArguments, ACTION_INPUT_CHARS)
  }
  if (parsed === null || typeof parsed !== 'object') return clip(String(parsed), ACTION_INPUT_CHARS)
  return summarizeArguments(parsed)
}

/** 提取 JS/TS 代码片段中实际调用的全部 PTC tools.<name>(...) / tools["<name>"](...) 工具名（跳过注释与普通字符串）。 */
export function extractPtcCalledTools(source) {
  if (typeof source !== 'string' || source === '') return []
  const names = []
  const n = source.length
  let i = 0
  const tplDepth = []
  const isIdentChar = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_' || c === '$'
  const skipWs = (pos) => { while (pos < n && /\s/.test(source[pos])) pos += 1; return pos }
  const skipOptionalChainAndParen = (pos) => {
    let p = skipWs(pos)
    if (source[p] === '?' && source[p + 1] === '.') p = skipWs(p + 2)
    return p < n && source[p] === '('
  }
  const skipTemplateLiteral = (pos) => {
    let p = pos
    while (p < n) {
      if (source[p] === '\\') { p += 2; continue }
      if (source[p] === '$' && source[p + 1] === '{') { tplDepth.push(0); return p + 2 }
      if (source[p] === '`') return p + 1
      p += 1
    }
    return p
  }
  while (i < n) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === '/' && next === '/') {
      i += 2; while (i < n && source[i] !== '\n') i += 1; continue
    }
    if (ch === '/' && next === '*') {
      i += 2; while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i += 1; i += 2; continue
    }
    if (ch === '\'' || ch === '"') {
      const q = ch; i += 1
      while (i < n) {
        if (source[i] === '\\') { i += 2; continue }
        if (source[i] === q) { i += 1; break }
        i += 1
      }
      continue
    }
    if (ch === '`') { i = skipTemplateLiteral(i + 1); continue }
    if (tplDepth.length > 0) {
      if (ch === '{') tplDepth[tplDepth.length - 1] += 1
      else if (ch === '}') {
        if (tplDepth[tplDepth.length - 1] === 0) { tplDepth.pop(); i = skipTemplateLiteral(i + 1); continue }
        tplDepth[tplDepth.length - 1] -= 1
      }
    }
    if (
      ch === 't' && source.slice(i, i + 5) === 'tools'
      && (i === 0 || (!isIdentChar(source[i - 1]) && source[i - 1] !== '.'))
      && !isIdentChar(source[i + 5] ?? '')
    ) {
      let p = skipWs(i + 5)
      if (source[p] === '?' && source[p + 1] === '.') p = skipWs(p + 2)
      if (source[p] === '.') {
        p = skipWs(p + 1)
        const start = p
        while (p < n && isIdentChar(source[p])) p += 1
        if (p > start && skipOptionalChainAndParen(p)) {
          names.push(source.slice(start, p))
          i = p
          continue
        }
      } else if (source[p] === '[') {
        p = skipWs(p + 1)
        const q = source[p]
        if (q === '\'' || q === '"') {
          p += 1
          let lit = ''
          while (p < n && source[p] !== q) {
            if (source[p] === '\\' && p + 1 < n) { lit += source[p + 1]; p += 2; continue }
            lit += source[p]; p += 1
          }
          if (source[p] === q) {
            p = skipWs(p + 1)
            if (source[p] === ']' && lit !== '' && skipOptionalChainAndParen(p + 1)) {
              names.push(lit)
              i = p + 1
              continue
            }
          }
        }
      }
    }
    i += 1
  }
  return names
}

/** 这次调用是不是 PTC 里的纯自指动作：仅当至少调用了一个工具且全部调用均属自指工具集时才返回 true。 */
export function isSelfReferentialCall(rawArguments, toolName) {
  if (typeof toolName === 'string' && WRITE_TOOL_NAMES.has(toolName)) return false
  const isPureSelfRefCode = (code) => {
    const called = extractPtcCalledTools(code)
    return called.length > 0 && called.every((name) => SELF_REFERENTIAL_TOOLS.has(name))
  }
  if (rawArguments !== null && typeof rawArguments === 'object' && !Array.isArray(rawArguments)) {
    return typeof rawArguments.code === 'string' ? isPureSelfRefCode(rawArguments.code) : false
  }
  if (typeof rawArguments !== 'string') return false
  const trimmed = rawArguments.trim()
  if (trimmed === '') return false
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (typeof parsed.code === 'string') {
        return isPureSelfRefCode(parsed.code)
      }
      return false
    }
  } catch {
    // 非 JSON：视为直接传入的 JS/TS 代码片段
  }
  return isPureSelfRefCode(rawArguments)
}

/** 从某次调用的开括号位置出发，找到匹配闭括号内的参数文本（正确跳过字符串字面量）。 */
function sliceCallArgs(source, openParenIndex) {
  let depth = 0
  let quote = null
  let escaped = false
  const maxScan = Math.min(source.length, openParenIndex + 8000)
  for (let i = openParenIndex; i < maxScan; i += 1) {
    const ch = source[i]
    if (quote !== null) {
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return source.slice(openParenIndex, i + 1)
    }
  }
  return source.slice(openParenIndex, Math.min(source.length, openParenIndex + 600))
}

/** 从解码后的补丁文本或代码片段里提取写文件路径。 */
function extractWritePathsFromText(text, push) {
  if (typeof text !== 'string' || text === '') return
  // 1. apply_patch 补丁头（严格按真实换行截断，避免吞掉整段补丁）
  for (const found of text.matchAll(/\*\*\* (?:Update|Add|Move to) File: +([^\r\n]+)/g)) {
    push(found[1].trim())
  }
  for (const found of text.matchAll(/\*\*\* Move to: +([^\r\n]+)/g)) {
    push(found[1].trim())
  }
  // 2. PTC SDK 写调用：只提取当前写调用括号内的参数，绝不横扫后续 tools.read 路径
  const callPattern = /\btools\.(?:write|edit|apply_patch|multi_edit|create_file|str_replace)\s*\(/g
  const pathPattern = /(?:file_path|path|filename)\s*[:=]\s*['"]([^'"\r\n]+)['"]/g
  for (const call of text.matchAll(callPattern)) {
    const openIdx = (call.index ?? 0) + call[0].length - 1
    const argSlice = sliceCallArgs(text, openIdx)
    for (const found of argSlice.matchAll(pathPattern)) push(found[1])
  }
}

/**
 * 从一次调用里能认出的、被写过的文件路径。
 * 先解包 JSON（包括 run_code.code 与 apply_patch.input），再按写调用精确提取。
 */
export function filePathsOf(rawArguments) {
  const paths = []
  const push = (value) => {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed !== '') paths.push(trimmed)
    }
  }
  const extractFromObj = (obj) => {
    if (obj === null || typeof obj !== 'object') return false
    let handled = false
    const isDirectWrite = ['content', 'old_string', 'new_string', 'patch', 'edits'].some((key) => obj[key] !== undefined)
    if (isDirectWrite) {
      handled = true
      for (const key of ['file_path', 'path']) push(obj[key])
      for (const edit of Array.isArray(obj.edits) ? obj.edits : []) push(edit?.path)
      if (typeof obj.patch === 'string') extractWritePathsFromText(obj.patch, push)
    }
    if (typeof obj.input === 'string') {
      handled = true
      extractWritePathsFromText(obj.input, push)
    }
    if (typeof obj.code === 'string') {
      handled = true
      extractWritePathsFromText(obj.code, push)
    }
    return handled
  }

  if (rawArguments !== null && typeof rawArguments === 'object') {
    extractFromObj(rawArguments)
    return [...new Set(paths)]
  }
  if (typeof rawArguments !== 'string' || rawArguments === '') return []

  let handledJson = false
  try {
    const parsed = JSON.parse(rawArguments)
    if (parsed !== null && typeof parsed === 'object') {
      handledJson = extractFromObj(parsed)
    }
  } catch {
    // 非 JSON：裸代码或裸补丁文本
  }
  if (!handledJson) {
    extractWritePathsFromText(rawArguments, push)
  }
  return [...new Set(paths)]
}

/** 会话摘要缓存：同一 session.seq 下 O(1) 复用，彻底取代易过期的二级 windowCache。 */
const digestCache = new WeakMap()
const digestInvalidators = new Set()

/** 允许其他模块（如 history 行索引缓存）在摘要失效时同步清缓存，避免模块循环依赖。 */
export function registerDigestInvalidator(fn) {
  if (typeof fn === 'function') digestInvalidators.add(fn)
}

export function sessionDigestOf(session) {
  const cached = digestCache.get(session)
  if (cached !== undefined && cached.atSeq === session.seq) return cached
  let rawEvents = []
  try {
    rawEvents = session.snapshotEvents?.() ?? []
  } catch {
    rawEvents = []
  }
  const canResume = cached !== undefined
    && session.seq >= cached.atSeq
    && rawEvents.length >= cached.scannedCount
    && (cached.scannedCount === 0 || (rawEvents[cached.scannedCount - 1] === cached.lastScannedEvent && rawEvents[cached.scannedCount - 1]?.seq === cached.lastScannedSeq))

  const out = canResume
    ? cached
    : {
        atSeq: session.seq,
        scannedCount: 0,
        lastScannedSeq: undefined,
        lastScannedEvent: undefined,
        compactions: 0,
        lastCompactionSeq: 0,
        stepEventsSinceCompaction: 0,
        assistantTurnsSinceCompaction: 0,
        stepsSinceCompaction: 0,
        requests: [],
        events: [],
        ptcDispatches: []
      }
  const startIdx = canResume ? cached.scannedCount : 0
  try {
    for (let i = startIdx; i < rawEvents.length; i += 1) {
      const event = rawEvents[i]
      out.events.push({ type: event.type, seq: event.seq, ts: event.time ?? 0 })
      if (event.type === 'compaction/end' && event.data?.error === undefined) {
        out.compactions += 1
        out.lastCompactionSeq = event.seq
        out.stepEventsSinceCompaction = 0
        out.assistantTurnsSinceCompaction = 0
      } else if (event.type === 'step/end' || event.type === 'step/start') {
        if (event.type === 'step/end') out.stepEventsSinceCompaction += 1
      } else if (event.type === 'assistant/message') {
        out.assistantTurnsSinceCompaction += 1
      }
      if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
        const text = textOfContent(event.data?.content)
        if (text.trim() !== '') out.requests.push({ seq: event.seq, text, ts: event.time ?? 0 })
      }
      if (event.type === 'tool/ptc-dispatch') {
        out.ptcDispatches.push(event)
      }
    }
  } catch {
    // 离线假 session 兜底
  }
  out.atSeq = session.seq
  out.scannedCount = rawEvents.length
  out.lastScannedEvent = rawEvents.length > 0 ? rawEvents[rawEvents.length - 1] : undefined
  out.lastScannedSeq = out.lastScannedEvent?.seq
  out.stepsSinceCompaction = out.stepEventsSinceCompaction > 0 ? out.stepEventsSinceCompaction : out.assistantTurnsSinceCompaction
  digestCache.set(session, out)
  return out
}

/** 当前窗口号（1 起步）：直接基于 sessionDigestOf(session)，永不陈旧。 */
export function windowOf(session) {
  return sessionDigestOf(session).compactions + 1
}

export function invalidateDigest(session) {
  digestCache.delete(session)
  for (const fn of digestInvalidators) {
    try { fn(session) } catch {}
  }
}

export function personRequestsOf(session, limit) {
  return sessionDigestOf(session).requests.slice(-limit)
}

export function allPersonRequests(session) {
  return sessionDigestOf(session).requests
}

export function isUserMessageEvent(session, seq) {
  const event = session?.eventAt?.(seq)
  return event?.type === 'user/message' && event.data?.source?.kind === 'user'
}

/** 构建当前窗口 toolCallId → 调用信息的映射，用于识别自指工具结果。 */
export function buildCallIndex(session, digest) {
  const calls = new Map()
  for (const event of digest.events) {
    if (event.type !== 'assistant/message') continue
    for (const block of session.eventAt?.(event.seq)?.data?.message?.content ?? []) {
      if (block?.type === 'tool-call' && typeof block.id === 'string') {
        calls.set(block.id, { name: block.name, arguments: block.arguments })
      }
    }
  }
  return calls
}

/** 判断某条 tool/result 是否属于自指流程动作（ledger_* / history / new_context）。 */
export function isSelfReferentialResultEvent(session, event, calls) {
  if (event?.type !== 'tool/result') return false
  const full = session.eventAt?.(event.seq)
  const msg = full?.data?.message
  const call = calls.get(msg?.toolCallId)
  if (call !== undefined && (SELF_REFERENTIAL_TOOLS.has(call.name) || isSelfReferentialCall(call.arguments, call.name))) return true
  const text = textOfContent(msg?.content)
  if (NEW_CONTEXT_RESULT_MARKERS.some((marker) => text.includes(marker))) return true
  return false
}

/**
 * 列出本窗口内最近的成功且非自指的工具结果（旧→新，涵盖常规 tool/result 与 PTC tool/ptc-dispatch）。
 * 用于在换窗提醒末尾与 ledger_append 报错提示中给出可直接引用的 #seq，消除 done 证据盲区。
 * 仅含事件编号、工具名与短参数摘要，绝不包含任何 token 预算数字。
 */
export function recentSuccessfulToolsOf(session, limit = 5) {
  if (session === undefined || session === null) return []
  const digest = sessionDigestOf(session)
  if (!Array.isArray(digest.events) || digest.events.length === 0) return []
  const calls = buildCallIndex(session, digest)
  const seen = new Set()
  const hits = []
  for (const event of digest.events) {
    if (event.seq <= digest.lastCompactionSeq) continue
    if (event.type === 'tool/result') {
      const full = session.eventAt?.(event.seq)
      if (full?.data?.message?.isError === true) continue
      if (isSelfReferentialResultEvent(session, event, calls)) continue
      if (seen.has(event.seq)) continue
      seen.add(event.seq)
      const call = calls.get(full?.data?.message?.toolCallId)
      const name = typeof call?.name === 'string' && call.name !== '' ? call.name : 'tool'
      const brief = call === undefined ? '' : clip(summarizeArguments(call.arguments), 48)
      hits.push({ seq: event.seq, name, brief })
    } else if (event.type === 'tool/ptc-dispatch') {
      const full = session.eventAt?.(event.seq)
      const data = full?.data
      if (data === undefined || data === null || data.isError === true) continue
      const name = typeof data.name === 'string' && data.name !== '' ? data.name : 'ptc'
      if (SELF_REFERENTIAL_TOOLS.has(name)) continue
      if (seen.has(event.seq)) continue
      seen.add(event.seq)
      const brief = clip(summarizeArguments(data.arguments), 48)
      hits.push({ seq: event.seq, name, brief })
    }
  }
  const cap = Number.isInteger(limit) && limit > 0 ? limit : 5
  return hits.slice(-cap)
}

/** 该窗口里 seq 最大的一条账本记录（手动或自动快照均含覆盖点）。 */
function latestLedgerEntry(entries, window) {
  let latest
  for (const entry of entries) {
    if (entry.window === window && (latest === undefined || entry.seq > latest.seq)) latest = entry
  }
  return latest
}

/**
 * 最近一条记账之后、尚未记进账本的真实工具结果（旧→新），供换窗前自动快照归档。
 * 修复点：
 * 1. 先跳过自指流程动作再计步数，避免 ledger_read/history/new_context 催生空快照；
 * 2. 超过上限时保留「最新」limit 条（而非旧版保留最旧 25 条丢弃最新步骤）；
 * 3. limit 支持动态即时配置 ledgerTailSteps。
 */
export function unloggedStepsOf(session, entries, limit = DEFAULT_LEDGER_TAIL_STEPS) {
  const digest = sessionDigestOf(session)
  const window = digest.compactions + 1
  const latest = latestLedgerEntry(entries, window)
  const calls = buildCallIndex(session, digest)
  const allBriefs = []
  for (const event of digest.events) {
    if (event.type !== 'tool/result' || event.seq <= digest.lastCompactionSeq) continue
    if (latest !== undefined) {
      const isCovered = typeof latest.through === 'number' ? event.seq <= latest.through : event.ts <= latest.ts
      if (isCovered) continue
    }
    if (isSelfReferentialResultEvent(session, event, calls)) continue
    const full = session.eventAt?.(event.seq)
    const call = calls.get(full?.data?.message?.toolCallId)
    const resultText = textOfContent(full?.data?.message?.content)
    const input = call === undefined ? '' : summarizeArguments(call.arguments)
    const label = call === undefined ? '' : `${call.name}${input === '' ? '' : `：${input}`}`
    const fallback = clip(resultText, ACTION_HEAD_CHARS)
    const brief = label === '' ? (fallback === '' ? `工具结果（按 \`#${event.seq}\` 用 history 回查）` : fallback) : label
    allBriefs.push({ seq: event.seq, ts: event.ts, brief: clip(brief, ACTION_HEAD_CHARS) })
  }
  const cap = Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_LEDGER_TAIL_STEPS
  return {
    steps: allBriefs.length,
    briefs: allBriefs.slice(-cap)
  }
}

/** 渲染用户请求轨迹段：上限可按阶梯裁剪动态收紧。 */
export function renderRequestTrail(requests, limit = REQUEST_INDEX_LIMIT) {
  if (requests.length === 0) return ''
  const shown = requests.slice(-limit)
  const dropped = requests.length - shown.length
  return [
    '## 用户请求轨迹（旧→新，按编号用 history 回查原文）',
    ...(dropped > 0 ? [`（更早还有 ${dropped} 条请求未列出；用 history 的 search 按词回查）`] : []),
    ...shown.map((record) => `- \`#${record.seq}\` ${clip(record.text, REQUEST_INDEX_CHARS)}`)
  ].join('\n')
}

/** 向 files Map 写入并刷新插入顺序：保证最近改动的排在末尾，不被 slice(-N) 误裁。 */
function touchFile(files, path, seq) {
  if (typeof path !== 'string' || path.trim() === '') return
  const clean = path.trim()
  files.delete(clean)
  files.set(clean, seq)
}

/**
 * 把会话当前表面与本窗口 PTC 分发记录整理成交接信息，并返回结构化元数据。
 * 采用多档阶梯式弹性裁剪，替代旧版超 1 token 就整段丢弃动作与文件的悬崖裁剪。
 */
export function buildHandoff(session, options, extras = {}) {
  const maxTokens = options?.maxTokens ?? DEFAULT_HANDOFF_TOKENS
  const maxActions = options?.actions ?? DEFAULT_HANDOFF_ACTIONS
  const maxFiles = options?.files ?? DEFAULT_HANDOFF_FILES
  const ledgerEntries = Array.isArray(extras.ledgerEntries) ? extras.ledgerEntries : undefined
  const fixedLedgerText = options?.ledger
  const cacheState = extras.cacheState
  const calibrate = extras.calibrate === true
  const measureText = (text) => estimateTokens(text, cacheState, calibrate)
  const resetReason = typeof extras.resetReason === 'string' && Object.prototype.hasOwnProperty.call(RESET_REASON_LABELS, extras.resetReason)
    ? extras.resetReason
    : null
  const resetReasonLabel = resetReason !== null ? RESET_REASON_LABELS[resetReason] : null
  const reasonLine = resetReasonLabel !== null ? `触发方式：${resetReasonLabel}。` : ''

  const digest = sessionDigestOf(session)
  const actions = []
  const files = new Map()
  let lastReply

  // 1. 扫当前窗口表面节点（动作、最后回复、常规 diffs / 参数写路径）
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event === undefined) continue
    const data = event.data
    if (event.type === 'assistant/message') {
      const content = data.message?.content ?? []
      const text = textOfContent(content).trim()
      if (text !== '') lastReply = { seq, text }
      for (const block of content) {
        if (block?.type === 'tool-call') {
          actions.push({
            seq,
            callSeq: seq,
            callId: block.id,
            name: block.name,
            input: summarizeArguments(block.arguments),
            isSelfReferential: SELF_REFERENTIAL_TOOLS.has(block.name) || isSelfReferentialCall(block.arguments, block.name),
            paths: filePathsOf(block.arguments)
          })
        }
      }
    } else if (event.type === 'tool/result') {
      const message = data.message
      const callId = message?.toolCallId
      const fullText = textOfContent(message?.content)
      for (let index = actions.length - 1; index >= 0; index -= 1) {
        if (actions[index].callId === callId) {
          // 指向对应 tool/result 的 seq，使模型可用 history read #seq (含 field:'input') 精确还原每条命令参数与输出
          actions[index].seq = seq
          actions[index].isError = message?.isError === true
          actions[index].head = clip(fullText, ACTION_HEAD_CHARS)
          if (NEW_CONTEXT_RESULT_MARKERS.some((marker) => fullText.includes(marker))) actions[index].isSelfReferential = true
          break
        }
      }
      const diffs = data.meta?.diffs ?? []
      if (diffs.length > 0) {
        for (const diff of diffs) touchFile(files, diff?.path, seq)
      } else if (message?.isError !== true) {
        const written = actions.find((item) => item.callId === callId)
        for (const path of written?.paths ?? []) touchFile(files, path, seq)
      }
    }
  }

  // 2. 适配宿主 0.3.0-rc.2 PTC：消费本窗口 tool/ptc-dispatch.meta.diffs 与结构化写调用
  for (const ptc of digest.ptcDispatches) {
    if (ptc.seq <= digest.lastCompactionSeq) continue
    const d = ptc.data
    if (d === undefined || d === null) continue
    const diffs = d.meta?.diffs ?? []
    if (diffs.length > 0) {
      for (const diff of diffs) touchFile(files, diff?.path, ptc.seq)
    } else if (d.isError !== true && WRITE_TOOL_NAMES.has(d.name)) {
      for (const path of filePathsOf(d.arguments)) touchFile(files, path, ptc.seq)
    }
  }

  const visibleActions = actions.filter((action) => action.isSelfReferential !== true)
  const allRequests = allPersonRequests(session)
  const origin = allRequests[0]
  const latest = allRequests.length > 1 ? allRequests[allRequests.length - 1] : undefined
  const middleRequests = allRequests.slice(1, latest === undefined ? allRequests.length : -1)

  const originSection = origin === undefined
    ? ''
    : ['## 任务起点（首个请求，原话）', `- \`#${origin.seq}\` ${clip(origin.text, ORIGIN_REQUEST_CHARS)}`].join('\n')
  const latestSection = latest === undefined
    ? ''
    : ['## 最新请求（原话）', `- \`#${latest.seq}\` ${clip(latest.text, LATEST_REQUEST_CHARS)}`].join('\n')
  const replySection = lastReply === undefined
    ? ''
    : [`## 上一次助手的最后回复（\`#${lastReply.seq}\`）`, clip(lastReply.text, REPLY_CHARS)].join('\n')

  const joined = (...parts) => parts.filter((part) => part !== '').join('\n\n')

  const renderActionSection = (limit) => {
    if (limit <= 0 || visibleActions.length === 0) return ''
    const recent = visibleActions.slice(-limit)
    const dropped = visibleActions.length - recent.length
    return [
      '## 最近的动作（旧→新）',
      ...(dropped > 0
        ? [`（列表已截断：只保留最近 ${recent.length} 条，更早还有 ${dropped} 个动作未列出；需要判断某步是否已做过，先用 history search 查，不要凭这里的缺失下结论）`]
        : []),
      ...recent.map((action) => {
        const input = action.input === '' ? '' : ` ${action.input}`
        const failed = action.isError === true ? '（失败）' : ''
        const head = action.head === undefined ? '' : `：${action.head}`
        return `- \`#${action.seq}\` **${action.name}**${input}${failed}${head}`
      })
    ].join('\n')
  }

  const renderFileSection = (limit) => {
    if (limit <= 0 || files.size === 0) return ''
    const recent = [...files].slice(-limit)
    return [
      '## 文件工作集（最近被改动的）',
      ...recent.map(([path, seq]) => `- \`${path}\`（\`#${seq}\`）`)
    ].join('\n')
  }

  const buildLedgerText = (notesCharsLimit, budgetCap) => {
    if (ledgerEntries !== undefined) {
      if (ledgerEntries.length === 0) return ''
      return renderHome(
        { window: digest.compactions + 2, entries: ledgerEntries, requests: [] },
        { maxTokens: budgetCap, windowNotesChars: notesCharsLimit, estimateTokens: measureText }
      )
    }
    return typeof fixedLedgerText === 'string' ? fixedLedgerText : ''
  }

  // 先算保底骨架，按真实剩余预算动态分配账本空间（不再用大于 maxTokens 的硬下限）
  const skeletonBase = joined(handoffOpening(true), latestSection, replySection, originSection, HANDOFF_FOOTER)
  const skeletonTokens = measureText(skeletonBase)
  const remainingForLedger = Math.max(0, maxTokens - skeletonTokens)
  const dynamicLedgerBudget = Math.max(
    Math.min(400, Math.floor(maxTokens * 0.45)),
    Math.floor(remainingForLedger * 0.72)
  )

  // 多档阶梯式弹性降级：先柔和缩条数，绝不超 1 token 就把动作与文件整段剃光
  const tiers = [
    { actions: maxActions, files: maxFiles, trail: REQUEST_INDEX_LIMIT, notesChars: 6000, ledgerCap: dynamicLedgerBudget },
    { actions: Math.min(maxActions, 6), files: Math.min(maxFiles, 6), trail: 20, notesChars: 3000, ledgerCap: Math.floor(dynamicLedgerBudget * 0.85) },
    { actions: Math.min(maxActions, 3), files: Math.min(maxFiles, 4), trail: 10, notesChars: 1500, ledgerCap: Math.floor(dynamicLedgerBudget * 0.7) },
    { actions: 0, files: Math.min(maxFiles, 4), trail: 10, notesChars: 1500, ledgerCap: Math.floor(dynamicLedgerBudget * 0.65) },
    { actions: 0, files: 0, trail: 10, notesChars: 1200, ledgerCap: Math.floor(dynamicLedgerBudget * 0.6) },
    { actions: 0, files: 0, trail: 0, notesChars: 1000, ledgerCap: Math.floor(dynamicLedgerBudget * 0.55), truncatedNote: true }
  ]

  let chosenText = ''
  let chosenTier = tiers[tiers.length - 1]
  let chosenLedger = ''
  for (const tier of tiers) {
    const ledgerText = buildLedgerText(tier.notesChars, tier.ledgerCap)
    const hasLedger = ledgerText !== ''
    const headSection = hasLedger ? `${LEDGER_FORMAT_RULES}\n\n${ledgerText}` : ''
    const opening = handoffOpening(hasLedger)
    const actionSec = renderActionSection(tier.actions)
    const fileSec = renderFileSection(tier.files)
    const trailSec = tier.trail > 0 ? renderRequestTrail(middleRequests, tier.trail) : ''
    const omittedParts = []
    if (visibleActions.length > tier.actions) omittedParts.push('较早动作')
    if (files.size > tier.files) omittedParts.push('部分文件')
    if (middleRequests.length > tier.trail) omittedParts.push('较早请求轨迹')
    const tailNote = tier.truncatedNote
      ? `（交接信息内容过长，已省略：${omittedParts.length > 0 ? omittedParts.join('、') : '部分细节'}；需要核对时请用 history 回查）`
      : ''
    const candidate = joined(opening, reasonLine, latestSection, replySection, headSection, actionSec, fileSec, trailSec, originSection, tailNote, HANDOFF_FOOTER)
    chosenText = candidate
    chosenTier = tier
    chosenLedger = ledgerText
    if (measureText(candidate) <= maxTokens) break
  }
  // 硬预算兜底：即使在极小 handoffTokens 或大量活跃任务下，也保证最终交接文本严格落在 maxTokens 内
  if (measureText(chosenText) > maxTokens && maxTokens > 0) {
    const hardNote = '（交接信息受预算上限硬裁剪，动作、文件与部分长段已精简；完整上下文请用 ledger_read 与 history 回查）'
    let curReply = replySection
    let curOrigin = originSection
    let curLatest = latestSection
    let curOpening = null
    let curReason = reasonLine
    let curFooter = HANDOFF_FOOTER
    const tryAssemble = (ledCap) => {
      const lt = ledCap > 0 ? buildLedgerText(200, ledCap) : ''
      const hl = lt !== ''
      const hs = hl ? `${LEDGER_FORMAT_RULES}\n\n${lt}` : ''
      const op = curOpening !== null ? curOpening : handoffOpening(hl)
      const txt = joined(op, curReason, curLatest, curReply, hs, curOrigin, hardNote, curFooter)
      return { txt, lt }
    }
    for (const ratio of [0.35, 0.2, 0.1, 0]) {
      const res = tryAssemble(Math.floor(maxTokens * ratio))
      chosenText = res.txt
      chosenLedger = res.lt
      if (measureText(chosenText) <= maxTokens) break
    }
    if (measureText(chosenText) > maxTokens && curReply !== '') {
      curReply = ''
      const res = tryAssemble(Math.floor(maxTokens * 0.2))
      chosenText = res.txt
      chosenLedger = res.lt
    }
    if (measureText(chosenText) > maxTokens) {
      // 先收缩样板开场与尾注，优先保住最新请求、账本与任务起点
      curOpening = '# 上下文交接'
      curReason = ''
      curFooter = '---\n继续之前先核对任务起点、最新请求与账本，必要时用 history 查原文。'
      for (const ratio of [0.3, 0.15, 0]) {
        const res = tryAssemble(Math.floor(maxTokens * ratio))
        chosenText = res.txt
        chosenLedger = res.lt
        if (measureText(chosenText) <= maxTokens) break
      }
    }
    if (measureText(chosenText) > maxTokens && origin !== undefined) {
      curOrigin = ['## 任务起点（首个请求，原话）', `- \`#${origin.seq}\` ${clip(origin.text, 200)}`].join('\n')
      const res = tryAssemble(0)
      chosenText = res.txt
      chosenLedger = res.lt
    }
    if (measureText(chosenText) > maxTokens && latest !== undefined) {
      curLatest = ['## 最新请求（原话）', `- \`#${latest.seq}\` ${clip(latest.text, 200)}`].join('\n')
      const res = tryAssemble(0)
      chosenText = res.txt
      chosenLedger = res.lt
    }
    if (measureText(chosenText) > maxTokens) {
      // 极低预算兜底：去掉样板注释，保底留住最新请求与任务起点
      chosenText = joined('# 上下文交接', curLatest, curOrigin)
    }
    chosenTier = { ...chosenTier, actions: 0, files: 0, trail: 0 }
  }

  const shownActions = chosenTier.actions > 0 ? visibleActions.slice(-chosenTier.actions) : []
  const shownFiles = chosenTier.files > 0 ? [...files].slice(-chosenTier.files) : []
  const shownTrail = chosenTier.trail > 0 ? middleRequests.slice(-chosenTier.trail) : []

  return {
    text: chosenText,
    structured: {
      version: 2,
      window: digest.compactions + 2,
      prevWindow: digest.compactions + 1,
      resetReason,
      resetReasonLabel,
      hasLedger: chosenLedger !== '',
      latest: latest ? { seq: latest.seq, text: clip(latest.text, LATEST_REQUEST_CHARS) } : null,
      reply: lastReply ? { seq: lastReply.seq, text: clip(lastReply.text, REPLY_CHARS) } : null,
      actions: shownActions.map((a) => ({ seq: a.seq, name: a.name, input: a.input, isError: a.isError === true, head: a.head ?? '' })),
      files: shownFiles.map(([path, seq]) => ({ path, seq })),
      trailCount: middleRequests.length,
      trail: shownTrail.map((r) => ({ seq: r.seq, text: clip(r.text, REQUEST_INDEX_CHARS) })),
      origin: origin ? { seq: origin.seq, text: clip(origin.text, ORIGIN_REQUEST_CHARS) } : null
    }
  }
}

/** 兼容既有签名的纯文本入口。 */
export function assembleHandoff(session, options, extras) {
  return buildHandoff(session, options, extras).text
}

/** 把未记账真实进度落盘为单槽自动快照（调用方应仅在换窗确认前/后按安全时机触发）。 */
export function computeAutoSnapshot(session, entries, tailSteps = DEFAULT_LEDGER_TAIL_STEPS) {
  const { steps, briefs } = unloggedStepsOf(session, entries, tailSteps)
  if (steps === 0) return { entries, appended: undefined }
  const digest = sessionDigestOf(session)
  return appendAutoSnapshot(entries, briefs, {
    seq: entries.reduce((top, item) => Math.max(top, Number(item.seq) || 0), 0) + 1,
    ts: Date.now(),
    window: digest.compactions + 1,
    through: session.seq,
    requestRef: digest.requests[digest.requests.length - 1]?.seq
  }, steps)
}

/** 共享无副作用交接构建器：previewContextReset 与 resetSummary 共用同一份口径（自动快照 + 校准 + tailSteps）。 */
export function prepareHandoffPayload(session, options, helpers) {
  const rawEntries = helpers.readLedger(session)
  // 先在内存中拼入本次自动快照用于渲染交接信息，等换窗提交成功后再落盘，防止失败污染账本
  const { entries: effectiveEntries, appended } = computeAutoSnapshot(
    session,
    rawEntries,
    options.ledgerTailSteps ?? DEFAULT_LEDGER_TAIL_STEPS
  )
  const handoff = buildHandoff(session, options, {
    ledgerEntries: effectiveEntries,
    cacheState: helpers.cacheState,
    calibrate: options.calibrateEstimate === true,
    resetReason: helpers.resetReason
  })
  return { handoff, effectiveEntries, appended }
}

/** 换窗摘要构建器：不发模型请求，也不在提交成功前提前把自动快照写脏磁盘。 */
export function resetSummary(config, agent, options, helpers) {
  const target = resolveSummaryTarget(config, agent, helpers?.answeredRoute)
  if (target === undefined) throw new Error('no provider/model available for context reset: set both summarization fields, route one request, or set both AgentOptions fields')
  const { handoff, effectiveEntries, appended } = prepareHandoffPayload(agent.session, options, helpers)
  const summary = [deepFreeze({ type: 'text', text: handoff.text })]
  return {
    summary,
    provider: target.provider,
    model: target.model,
    maxTokens: config.maxTokens,
    pendingSnapshotEntries: appended ? effectiveEntries : undefined
  }
}

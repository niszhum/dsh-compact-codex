/**
 * 压缩后端：接管 `ctx.compaction`，并注册上下文管理相关的工具与读数。
 *
 * 导出 `CodexCompactionEngine`（继承 `@deepseek-ai/dsh-compaction-basic`，覆盖 `summarize()`、
 * `compactIfNeeded()`、`compactPressure()` 等钩子：换窗不调模型，一律整窗重置），注册
 * `new_context` / `ledger_append` / `ledger_read` / `history` 四个工具，并在 `agent/pre-step` 注入 token 预算读数。
 *
 * 本模块内所有辅助逻辑写成模块级函数，不使用类私有方法；ctx 与 config 显式传参。
 *
 * @module dsh-compact-codex
 */

import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import z from '@deepseek-ai/schemastery'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { appendAutoSnapshot, hasFreshEntry, renderEntries, renderHome, stampEntry, tailOf, tasksOf, validateAppend } from './ledger.js'
import { decideKeepalive, describeCache, initialCacheState, noteActivity, noteUsage } from './cache.js'

/** 注入消息的来源标识；会话日志里靠它区分本插件的读数与真实用户消息。 */
const SOURCE_KIND = 'compact-codex'
/** 到点提醒消息的稳定段名：客户端按它认提醒卡，不依赖可编辑的正文前缀。 */
const REMINDER_SECTION = `${SOURCE_KIND}:reminder`

/** 每个会话的缓存状态，由 `registerCacheKeeper` 维护。 */
const cacheStates = new WeakMap()
/** 缓存的阈值设置，构造时填一次。 */
let cacheOptions = () => ({ ttlMs: 3_600_000, keepaliveAfterMs: 3_120_000, minCacheReadTokens: 40_000, idleKeepaliveBudget: 3, maxConsecutiveFailures: 2, enabled: true })

/** 默认的预算读数节流间隔，与 Codex 的实验上下文管理保持同一量级。 */
const DEFAULT_BUDGET_REFRESH_MS = 600_000
/** 换窗不调模型，不需要为摘要请求预留余量：阈值只受输出预留约束（W − reserved）。 */
const DEFAULT_HEADROOM_TOKENS = 0
/** 基类用 maxTokens ?? headroomTokens 兜底，headroom 为 0 时必须补一个正数。 */
const DEFAULT_SUMMARY_MAX_TOKENS = 65_536
/** 与基类一致的默认触发比例。 */
const DEFAULT_THRESHOLD_RATIO = 0.8
/** 账本单条 text 的长度上限：一句话的要点，不是流水账。 */
const DEFAULT_LEDGER_TEXT_CHARS = 1500
/** 换窗门槛：最近一次记账之后允许有多少个没记账的工具结果。 */
const DEFAULT_LEDGER_TAIL_STEPS = 25
/** 缓存 TTL 的假设值，默认 1 小时。provider 侧的真实值不下发，所以可配。 */
const DEFAULT_CACHE_TTL_MS = 3_600_000
/** 空闲多久开始保活（1 小时档即 3120 秒）。 */
const DEFAULT_KEEPALIVE_AFTER_MS = 3_120_000
/** 前缀规模下限：低于此值时不做保活。 */
const DEFAULT_MIN_CACHE_READ_TOKENS = 40_000
/** 两次真实请求之间最多保活几次。 */
const DEFAULT_IDLE_KEEPALIVE_BUDGET = 3
/** 连续失败达到这个次数后停止保活。 */
const DEFAULT_MAX_KEEPALIVE_FAILURES = 2
/** 冷缓存换窗的上下文下限。 */
const DEFAULT_COLD_MIN_TOKENS = 100_000
/** 保活检查的周期：到点看一眼，不依赖任何事件。 */
const DEFAULT_KEEPALIVE_CHECK_MS = 15_000
/** 图形配置页（插件入口）可写的即时字段：与 Config 的 .volatile() 字段一一对应；改这里必须同步 schema 那边。 */
const UI_CONFIG_FIELDS = Object.freeze([
	// 压前与换窗
	'thresholdRatio', 'headroomTokens', 'auto', 'reminderPrompt', 'ledgerTailSteps', 'newContextCooldownSteps', 'compactionRetries', 'maxOverflowRetries',
	// 交接信息
	'handoffTokens', 'handoffActions', 'handoffFiles',
	// 冷缓存换窗
	'coldSwitch', 'cacheTtlMs', 'coldMinTokens',
	// 缓存保活
	'keepalive', 'keepaliveAfterMs', 'minCacheReadTokens', 'idleKeepaliveBudget', 'maxConsecutiveFailures', 'checkEveryMs',
	// 诊断读数
	'budgetContext', 'budgetRefreshMs'
])
/** 承载插件入口配置表单的根 Loader 行 id（见 cordis.patch.yml 的宿主层 insert）。 */
const ANCHOR_ENTRY_ID = 'compact-codex-client-anchor'
/** 锚点行经设置表单写入的全局即时值；各预设实例在每次决策时叠在自身配置之上。 */
const uiState = { values: {} }

/** 读一个可能是 Volatile<T> 的配置字段；普通值原样返回，undefined 用调用方给的兜底。 */
function readConfigValue(value, fallback) {
	if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
		try { const current = value.get(); return current === undefined ? fallback : current } catch { return fallback }
	}
	return value === undefined ? fallback : value
}

/** 读引擎的当前即时设置：真实引擎走 liveSetting（叠了锚点行发布的全局覆盖），探针壳退回普通 config 字段。 */
function liveEngineSetting(engine, key, fallback) {
	try {
		if (typeof engine?.liveSetting === 'function') return engine.liveSetting(key, fallback)
		const value = readConfigValue(engine?.config?.[key], undefined)
		return value === undefined ? fallback : value
	} catch {
		return fallback
	}
}

/** 即时设置取值：锚点行发布的全局覆盖优先；否则读本行配置（可能是 Volatile<T> 引用）或调用方默认。 */
function makeLiveSetting(rawSettings) {
	return (key, fallback) => (uiState.values[key] !== undefined ? uiState.values[key] : readConfigValue(rawSettings[key], fallback))
}

/**
 * 把基类解析出的静态配置与即时设置合成「当前生效配置」。
 * UI_CONFIG_FIELDS 的每个字段都必须在这里出现，否则动态 getter 读不到覆盖值。
 */
function resolveLiveConfig(resolvedBase, read) {
	return {
		...resolvedBase,
		thresholdRatio: read('thresholdRatio', resolvedBase.thresholdRatio),
		headroomTokens: read('headroomTokens', resolvedBase.headroomTokens),
		auto: read('auto', resolvedBase.auto),
		reminderPrompt: read('reminderPrompt', resolvedBase.reminderPrompt ?? THRESHOLD_REMINDER_TEXT),
		compactionRetries: read('compactionRetries', resolvedBase.compactionRetries),
		maxOverflowRetries: read('maxOverflowRetries', resolvedBase.maxOverflowRetries),
		ledgerTailSteps: read('ledgerTailSteps', DEFAULT_LEDGER_TAIL_STEPS),
		newContextCooldownSteps: read('newContextCooldownSteps', NEW_CONTEXT_COOLDOWN_STEPS),
		handoffTokens: read('handoffTokens', DEFAULT_HANDOFF_TOKENS),
		handoffActions: read('handoffActions', DEFAULT_HANDOFF_ACTIONS),
		handoffFiles: read('handoffFiles', DEFAULT_HANDOFF_FILES),
		coldSwitch: read('coldSwitch', true),
		cacheTtlMs: read('cacheTtlMs', DEFAULT_CACHE_TTL_MS),
		coldMinTokens: read('coldMinTokens', DEFAULT_COLD_MIN_TOKENS),
		keepalive: read('keepalive', true),
		keepaliveAfterMs: read('keepaliveAfterMs', DEFAULT_KEEPALIVE_AFTER_MS),
		minCacheReadTokens: read('minCacheReadTokens', DEFAULT_MIN_CACHE_READ_TOKENS),
		idleKeepaliveBudget: read('idleKeepaliveBudget', DEFAULT_IDLE_KEEPALIVE_BUDGET),
		maxConsecutiveFailures: read('maxConsecutiveFailures', DEFAULT_MAX_KEEPALIVE_FAILURES),
		checkEveryMs: read('checkEveryMs', DEFAULT_KEEPALIVE_CHECK_MS),
		budgetContext: read('budgetContext', false),
		budgetRefreshMs: read('budgetRefreshMs', DEFAULT_BUDGET_REFRESH_MS)
	}
}

/** 给引擎装上动态 config 与 liveSetting：基类方法与自有方法经 this.config 每次读到当前生效配置。 */
function installLiveConfig(engine, resolvedBase, rawSettings) {
	const liveSetting = makeLiveSetting(rawSettings)
	const liveConfig = () => resolveLiveConfig(resolvedBase, liveSetting)
	engine.liveSetting = liveSetting
	Object.defineProperty(engine, 'config', { configurable: true, enumerable: true, get: liveConfig })
}

/** 锚点行把用户经设置表单写入的即时字段发布到共享状态；其他预设实例由此热生效。 */
function setupSharedUi(ctx, config) {
	let id
	try { id = ctx?.fiber?.entry?.options?.id } catch { id = undefined }
	if (id !== ANCHOR_ENTRY_ID) return
	const publish = () => {
		const next = {}
		for (const key of UI_CONFIG_FIELDS) {
			const value = readConfigValue(config[key], undefined)
			if (value !== undefined) next[key] = value
		}
		uiState.values = next
	}
	publish()
	ctx.on('loader/volatile-update', publish)
}

/** 解析最近一次已持久化请求的路由目标。 */
function routedTarget(session) {
	const config = session.requestHeader()?.config
	if (config === undefined || config.provider.length === 0 || config.model.length === 0) return undefined
	return { provider: config.provider, model: config.model }
}

/** 解析摘要调用该走哪条路由：显式配置 > 最近一次路由 > AgentOptions 对。 */
function resolveSummaryTarget(config, agent) {
	if (config.summarizationProvider.length > 0 && config.summarizationModel.length > 0) {
		return { provider: config.summarizationProvider, model: config.summarizationModel }
	}
	const routed = routedTarget(agent.session)
	if (routed !== undefined) return routed
	const { provider, model } = agent.options
	if (provider === undefined || provider.length === 0 || model === undefined || model.length === 0) return undefined
	return { provider, model }
}

/** 交接信息的开场白。 */
/** 开场白里讲账本的那一句：有账本时指向主页，没有时必须把这份拼装件的成色说清楚。 */
const OPENING_LEDGER_LINE =
	'> 换窗会丢掉没记进账本的东西：接手前先用 `ledger_read` 看清「进行中 / 受阻的任务」和它们的下一步。'

/** 账本为空时顶替上一句：新窗口读不到任何任务状态，只能回查原文。 */
const OPENING_NO_LEDGER_LINE =
	'> **本窗口没有留下账本记录**：下面这些由会话记录拼装而成，没有经过提炼，也说不清「做到哪一步、还差什么」。动手前先按 `#编号` 用 `history` `read` 确认原文，不要凭这份拼装件直接改代码。'

/** 交接信息的开场白。账本那一句夹在「历史回查」与「不要重做」之间。 */
function handoffOpening(hasLedger) {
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

/** 交接信息的收尾指令：先对齐任务起点与会话以后的每一次修正，再确认完成判据，最后才继续干活。 */
const HANDOFF_FOOTER = [
	'---',
	'',
	'继续之前先确认三件事：「任务起点」是这条任务最初的原话，也是验收基准；「用户请求轨迹」里的每一条都是用户后来提的，与起点冲突时以更晚的那条为准；账本里写了完成判据的任务，判据满足之前不算做完。',
	'不确定某条要求是哪一次提的，就按轨迹里的 `#编号` 用 history 查原文，不要凭印象重做已经完成的部分。',
	'然后接着用户最后的请求继续，不要重新开始一个已完成的任务。'
].join('\n')

/** 交接信息的默认规模上限，单位是估算 token。 */
const DEFAULT_HANDOFF_TOKENS = 15_000
/** 默认列出多少条最近动作；账本工具的主页视图另用 DEFAULT_HANDOFF_REQUESTS 条请求。 */
const DEFAULT_HANDOFF_ACTIONS = 12
const DEFAULT_HANDOFF_REQUESTS = 3
/** 默认列出多少个文件，以及每个动作的输入摘要长度。 */
const DEFAULT_HANDOFF_FILES = 12
const ACTION_INPUT_CHARS = 120
/** PTC 写调用向后看多远找路径参数：只在这个窗口里认，免得把脚本里的无关路径收进来。 */
const PTC_WRITE_WINDOW = 2_000
const ACTION_HEAD_CHARS = 160
const REPLY_CHARS = 1_200
/** 任务起点段的字符上限：首个请求是验收基准，给足原文，不压成摘要。 */
const ORIGIN_REQUEST_CHARS = 2_000
/** 请求轨迹里每条请求的显示长度：编号 + 一句话，正文留在 append-only 历史里按编号回查。 */
const REQUEST_INDEX_CHARS = 120
/** 最新一条请求给原文，不给索引：它才是「现在要做什么」，起点可能已被改过好几轮。 */
const LATEST_REQUEST_CHARS = 800
/** 请求轨迹最多列多少条；超出时留最早与最近的，中间折叠成一行计数。 */
const REQUEST_INDEX_LIMIT = 40

/** 粗估一段文本的 token 数：ASCII 字符按四分之一计，其余（CJK 等）按一个计。 */
function estimateTokens(text) {
	let ascii = 0
	let other = 0
	for (const char of text) {
		if (char.charCodeAt(0) < 128) ascii += 1
		else other += 1
	}
	return Math.ceil(ascii / 4) + other
}

/** 抽取一个消息块的纯文本，用于渲染请求与工具输出。 */
function textOfContent(content) {
	if (!Array.isArray(content)) return ''
	return content
		.filter((block) => block !== null && typeof block === 'object' && typeof block.text === 'string')
		.map((block) => block.text)
		.join('\n')
}

/** 把一行压平并截断到 limit 个字符。 */
function clip(text, limit) {
	const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
	return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}

/** 从工具调用参数里取出最有信息量的一小段：命令、路径或首个短参数。 */
function summarizeArguments(rawArguments) {
	if (typeof rawArguments !== 'string' || rawArguments.trim() === '') return ''
	let parsed
	try {
		parsed = JSON.parse(rawArguments)
	} catch {
		return clip(rawArguments, ACTION_INPUT_CHARS)
	}
	if (parsed === null || typeof parsed !== 'object') return clip(String(parsed), ACTION_INPUT_CHARS)
	for (const key of ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'description']) {
		const value = parsed[key]
		if (typeof value === 'string' && value.trim() !== '') return clip(value, ACTION_INPUT_CHARS)
	}
	const first = Object.entries(parsed).find(([, value]) => typeof value === 'string' && value.trim() !== '')
	return first === undefined ? '' : clip(`${first[0]}=${first[1]}`, ACTION_INPUT_CHARS)
}

/**
 * 换窗与账本这类自指工具。它们只描述流程走到了哪，不代表做了什么事，
 * 所以从「最近的动作」里排除。
 */
const SELF_REFERENTIAL_TOOLS = new Set(['new_context', 'ledger_append', 'ledger_read', 'history'])

/**
 * PTC 模式下的自指调用。模型在 run_code 的代码里直接调 `tools.ledger_append(...)`，
 * 动作名一律记成 run_code，光看工具名认不出来，只能看参数原文。
 */
const SELF_REFERENTIAL_CALL = /tools\.(new_context|ledger_append|ledger_read|history)\s*\(/

/** 这次调用是不是 PTC 里的自指动作。 */
function isSelfReferentialCall(rawArguments) {
	return typeof rawArguments === 'string' && SELF_REFERENTIAL_CALL.test(rawArguments)
}

/**
 * 从一次调用里能认出的、被写过的文件路径。
 *
 * 引擎给的 `meta.diffs` 是首选来源；PTC 模式下 run_code 不产生 diffs，只能退回参数。
 * 只认写操作：读文件也带 file_path，把它算进「文件工作集」会让这一段失真；参数里
 * 出现的路径还必须落在 SDK 写调用的参数窗口内，脚本正文里的同名变量不算。
 *
 * @param rawArguments - 工具调用的原始参数文本（JSON 或 PTC 代码）。
 * @returns 路径数组，去重。
 */
function filePathsOf(rawArguments) {
	if (typeof rawArguments !== 'string' || rawArguments === '') return []
	const paths = []
	const push = (value) => {
		if (typeof value === 'string' && value !== '') paths.push(value)
	}
	let isWrite = false
	try {
		const parsed = JSON.parse(rawArguments)
		if (parsed !== null && typeof parsed === 'object') {
			isWrite = ['content', 'old_string', 'new_string', 'patch', 'edits'].some((key) => parsed[key] !== undefined)
			if (isWrite) {
				for (const key of ['file_path', 'path']) push(parsed[key])
				for (const edit of Array.isArray(parsed.edits) ? parsed.edits : []) push(edit?.path)
			}
		}
	} catch {
		// 不是 JSON：PTC 的代码参数，下面按写操作特征匹配。
	}
	if (!isWrite) {
		// PTC：run_code 的参数是一整段代码。只认 SDK 写调用本身，并且只在这个调用的参数窗口里
		// 找路径。放宽到任意 `xxx.write(` 会把 `process.stdout.write(` 也算成写文件，再把它附近
		// 的路径字面量收进工作集（实测把夹具里的 src/fetch.js 记成了改过的文件）。
		const callPattern = /\btools\.(?:write|edit|apply_patch|multi_edit|create_file|str_replace)\s*\(/g
		const pathPattern = /(?:file_path|path|filename)\s*[:=]\s*['"]([^'"\n]+)['"]/g
		for (const call of rawArguments.matchAll(callPattern)) {
			const from = call.index ?? 0
			for (const found of rawArguments.slice(from, from + PTC_WRITE_WINDOW).matchAll(pathPattern)) push(found[1])
		}
		// apply_patch 的路径写在补丁正文里，不在参数对象上。
		for (const found of rawArguments.matchAll(/\*\*\* (?:Update|Add) File: +([^\n]+)/g)) push(found[1].trim())
	}
	return [...new Set(paths)]
}

/**
 * 换窗成功的工具结果文案（本插件两处返回它，与 Codex 逐字对齐）。
 *
 * 光按工具名过滤挡不住 PTC 模式：模型是在 `run_code` 里 `tools.new_context(...)` 调的，
 * 动作记成 `run_code`，参数里才看得见 new_context。判结果文案最准 —— 只有真换过窗才会有这句话。
 */
const NEW_CONTEXT_RESULT_MARKERS = [
	'A new context window will start without summarizing conversation history.',
	'There is no earlier history to replace yet.'
]

/**
 * 全部真人请求（跨窗口），按 seq 升序。
 *
 * 只认真人消息：user/message 这条通道上还走着 agent-instructions、skill-catalog、
 * runtime-context（模型切换通知就走它），以及本插件自己的预算读数——把它们当成
 * 「用户的原话」带进新窗口，新窗口就会把系统文本当成权威指令。真人消息的 source
 * 形如 { kind: 'user', rpcId, clientTimeZone }，其余来源一律不是人打的。
 *
 * 取完整会话日志而不是当前表面：换窗之后表面上只剩本窗口的请求，而新窗口最需要
 * 知道的恰恰是会话起点那句原始需求。离线假 session 拿不到全量日志时，退回当前表面。
 *
 * @param session - 提供事件读取的会话。
 * @returns `{ seq, text }[]`，旧→新。
 */
function allPersonRequests(session) {
	const all = sessionDigestOf(session).requests
	if (all.length > 0) return all
	const fallback = []
	for (const seq of session.surface?.nodes ?? []) {
		const event = session.eventAt(seq)
		if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user') continue
		const text = textOfContent(event.data?.content)
		if (text.trim() !== '') fallback.push({ seq, text })
	}
	return fallback
}

/**
 * 用户请求轨迹：每条请求一个编号加一句话，正文留在历史里按编号回查。
 *
 * 这是「任务被改过几次、每次改了什么方向」的唯一来源。只列最近几条时，最初的
 * 验收标准会被挤出窗口——正文还在 append-only 日志里，但新窗口不知道该去查哪一号。
 *
 * @param requests - 任务起点之后的真人请求（旧→新）。
 * @returns 渲染好的段落；没有请求时返回空串。
 */
function renderRequestTrail(requests) {
	if (requests.length === 0) return ''
	const shown = requests.length <= REQUEST_INDEX_LIMIT ? requests : requests.slice(-REQUEST_INDEX_LIMIT)
	const dropped = requests.length - shown.length
	const lines = ['## 用户请求轨迹（编号可回查原文）']
	if (dropped > 0) lines.push(`（更早还有 ${dropped} 条请求未列出；用 history 的 search 按词回查）`)
	for (const request of shown) lines.push(`- \`#${request.seq}\` ${clip(request.text, REQUEST_INDEX_CHARS)}`)
	return lines.join('\n')
}

/**
 * 从会话当前的 surface 拼出交接信息。
 *
 * 段序按时间倒序：最新请求、上一轮助手回复、账本主页、最近的动作、文件工作集、更早的
 * 请求轨迹、任务起点。起点可能已被改过好几轮，压到最后，免得新窗口先读一份过时需求。
 * 超预算时按「动作 → 文件 → 请求轨迹」的顺序砍；开场白、最新请求、任务起点、账本主页
 * 与最后回复永不裁剪。
 *
 * @param session - 提供 surface 与事件读取的会话。
 * @param options - 规模上限与条数上限。
 * @returns 交接信息正文。
 */
function assembleHandoff(session, options) {
	const nodes = session.surface.nodes
	const actions = []
	const files = new Map()
	/** 最后一条含正文的助手回复。 */
	let lastReply
	for (const seq of nodes) {
		const event = session.eventAt(seq)
		if (event === undefined) continue
		const data = event.data ?? {}
		// 用户请求不在这里收集：表面上只有本窗口的请求，而交接信息要的是全量轨迹，
		// 由 allPersonRequests() 从完整会话日志里取。
		if (event.type === 'assistant/message') {
			for (const block of data.message?.content ?? []) {
				if (block?.type === 'tool-call') {
					// 自指动作是流程本身，不是工作内容。把「上一步调了 new_context」写进交接信息，
					// 新窗口会把它读成待办接着做 —— 线上出现过同一个 turn 内连换两次窗，
					// 第二次的交接信息还是从第一次那份里再抽出来的，条目越抽越少。
					if (SELF_REFERENTIAL_TOOLS.has(block.name)) continue
					// PTC 模式下这些调用发生在 run_code 里，动作记成 run_code，靠参数原文认出来。
					if (isSelfReferentialCall(block.arguments)) continue
					actions.push({ seq, callId: block.id, name: block.name, input: summarizeArguments(block.arguments), paths: filePathsOf(block.arguments) })
					continue
				}
				// 正文块要单独留下：ctx-mod 把「上一次助手的最后回复」列为永不截断项，
				// 理由是只给请求和动作说明不了「做到哪了、结论是什么」。
				if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
					lastReply = { seq, text: block.text }
				}
			}
			continue
		}
		if (event.type === 'tool/result') {
			const message = data.message ?? {}
			const callId = message.toolCallId
			if (typeof callId === 'string') {
				for (let index = actions.length - 1; index >= 0; index -= 1) {
					if (actions[index].callId !== callId) continue
					actions[index].resultSeq = seq
					const fullText = textOfContent(message.content)
					actions[index].isError = message.isError === true
					actions[index].head = clip(fullText, ACTION_HEAD_CHARS)
					// 换窗动作（含藏在 run_code 里的那种）不进交接信息：新窗口读到「上一步刚换过窗」，
					// 会当成待办再换一次，第二次的交接信息还从第一次那份里再抽一遍。
					if (NEW_CONTEXT_RESULT_MARKERS.some((marker) => fullText.includes(marker))) actions[index].isSelfReferential = true
					break
				}
			}
			// 引擎算好的 diffs 是首选来源；PTC 模式下 run_code 不产生 diffs，退回调用参数里
			// 认出的写路径，否则「文件工作集」在 PTC 里永远是空的。
			const diffs = data.meta?.diffs ?? []
			if (diffs.length > 0) {
				for (const diff of diffs) {
					if (typeof diff?.path === 'string' && diff.path !== '') files.set(diff.path, seq)
				}
			} else if (message.isError !== true) {
				const written = actions.find((item) => item.callId === callId)
				for (const path of written?.paths ?? []) files.set(path, seq)
			}
		}
	}
	const visibleActions = actions.filter((action) => action.isSelfReferential !== true)
	const recentActions = visibleActions.slice(-options.actions)
	const recentFiles = [...files].slice(-options.files)
	// 截断必须显式说出来：新窗口看到 12 条动作会默认它就是全部，更早的已做步骤
	// 就会被当成"还没做"重推一遍。这是「换窗后重复执行」的直接推手之一。
	const droppedActions = visibleActions.length - recentActions.length
	const actionSection = recentActions.length === 0
		? ''
		: [
			'## 最近的动作（旧→新）',
			...(droppedActions > 0
				? [`（列表已截断：只保留最近 ${recentActions.length} 条，更早还有 ${droppedActions} 个动作未列出；需要判断某步是否已做过，先用 history search 查，不要凭这里的缺失下结论）`]
				: []),
			...recentActions.map((action) => {
				const input = action.input === '' ? '' : ` ${action.input}`
				const failed = action.isError === true ? '（失败）' : ''
				const head = action.head === undefined ? '' : `：${action.head}`
				return `- \`#${action.seq}\` **${action.name}**${input}${failed}${head}`
			})
		].join('\n')
	// 任务起点与请求轨迹都取自全量日志，不受当前表面影响：表面上只有本窗口的请求，
	// 而验收基准几乎总在会话第一句里。
	const allRequests = allPersonRequests(session)
	const origin = allRequests[0]
	const originSection = origin === undefined
		? ''
		: ['## 任务起点（首个请求，原话）', `- \`#${origin.seq}\` ${clip(origin.text, ORIGIN_REQUEST_CHARS)}`].join('\n')
	// 最新一条请求单独成段：起点可能已经被改过好几轮，先看起点等于先看一份过时需求。
	const latest = allRequests.length > 1 ? allRequests[allRequests.length - 1] : undefined
	const latestSection = latest === undefined
		? ''
		: ['## 最新请求（原话）', `- \`#${latest.seq}\` ${clip(latest.text, LATEST_REQUEST_CHARS)}`].join('\n')
	// 起点与最新请求各自成段，轨迹只留中间那些，同一句话不占三处预算。
	const trailSection = renderRequestTrail(allRequests.slice(1, latest === undefined ? allRequests.length : -1))
	const fileSection = recentFiles.length === 0
		? ''
		: ['## 文件工作集（最近被改动的）', ...recentFiles.map(([path, seq]) => `- \`${path}\`（\`#${seq}\`）`)].join('\n')
	const replySection = lastReply === undefined
		? ''
		: [`## 上一次助手的最后回复（\`#${lastReply.seq}\`）`, clip(lastReply.text, REPLY_CHARS)].join('\n')
	const joined = (...parts) => parts.filter((part) => part !== '').join('\n\n')
	// 账本主页仍是权威：它说清「接着做什么」。请求部分已由任务起点与请求轨迹承担，
	// 所以交进主页的请求列表是空的，不重复占预算。
	const hasLedger = options.ledger !== undefined && options.ledger !== ''
	// 新窗口一进来就带着记账硬规则：锚点绝对路径与唯一匹配、text 上限、done 的 evidence 必须是成功 tool/result。
	const headSection = hasLedger ? `${LEDGER_FORMAT_RULES}\n\n${options.ledger}` : ''
	// 开场白也要跟着账本走：没有账本时那句「先读账本」会指向一片空白，
	// 得换成把拼装件成色讲清楚的警告。
	const opening = handoffOpening(hasLedger)
	// 段序是时间倒序：最新请求 → 上一轮回复 → 账本（当前状态）→ 最近的动作 → 文件工作集
	// → 更早的请求轨迹 → 任务起点。起点压在最下面：它可能已经被改过好几轮，先看它等于
	// 先看一份过时需求，浪费的是新窗口最宝贵的那段注意力。
	const full = joined(opening, latestSection, replySection, headSection, actionSection, fileSection, trailSection, originSection, HANDOFF_FOOTER)
	if (estimateTokens(full) <= options.maxTokens) return full
	// 超预算时按「动作 → 文件 → 请求轨迹」的顺序砍——按冗余度砍，不跟着段序走；开场白、
	// 最新请求、任务起点、账本主页与最后回复永不砍。
	const withoutActions = joined(opening, latestSection, replySection, headSection, fileSection, trailSection, originSection, HANDOFF_FOOTER)
	if (estimateTokens(withoutActions) <= options.maxTokens) return withoutActions
	const withoutFiles = joined(opening, latestSection, replySection, headSection, trailSection, originSection, HANDOFF_FOOTER)
	if (estimateTokens(withoutFiles) <= options.maxTokens) return withoutFiles
	const minimal = joined(opening, latestSection, replySection, headSection, originSection, HANDOFF_FOOTER)
	// 连保底集合都超预算时不再砍，而是把话说清楚：任务起点与结论必须活到新窗口。
	return estimateTokens(minimal) <= options.maxTokens
		? minimal
		: `${minimal}\n\n（交接信息超出预算上限，最近动作、文件工作集与请求轨迹已省略；需要时按 #编号回查原文。）`
}

/**
 * 换窗前落一条自动快照，把未记账的进度钉进账本（`through` 盖到当前 seq）。
 *
 * `new_context` 有两道账本门槛，但压力换窗与冷缓存换窗没有——压力换窗触发时
 * 模型正在干活、没机会记账。不落快照，新窗口拿到的账本停在很久以前，过时的
 * 「进行中 + 下一步」会把已完成的步骤再推一遍。快照失败不阻断换窗。
 */
function writeAutoSnapshot(session) {
	const entries = readLedger(session)
	const { steps, briefs } = unloggedStepsOf(session, entries)
	if (steps === 0) return
	const digest = sessionDigestOf(session)
	const { entries: next } = appendAutoSnapshot(entries, briefs, {
		seq: entries.reduce((top, item) => Math.max(top, Number(item.seq) || 0), 0) + 1,
		ts: Date.now(),
		window: digest.compactions + 1,
		through: session.seq,
		requestRef: digest.requests[digest.requests.length - 1]?.seq
	}, steps)
	writeLedger(session, next)
}

/**
 * 换窗：不发起模型调用，直接用交接信息替换整段历史。
 *
 * @param config - 基类解析后的配置。
 * @param agent - 目标 agent。
 * @param options - 交接信息的规模与条数上限。
 * @returns 交接信息正文。
 */
function resetSummary(config, agent, options) {
	const target = resolveSummaryTarget(config, agent)
	if (target === undefined) throw new Error('no provider/model available for context reset: set both summarization fields, route one request, or set both AgentOptions fields')
	// 换窗前先落自动快照：压力换窗没有账本门槛，这条快照让新窗口的账本时间线
	// 与交接信息对齐（覆盖边界 `#编号` 双方都看得见）。
	try {
		writeAutoSnapshot(agent.session)
	} catch (error) {
		console.error(`dsh-compact-codex: 换窗前自动快照失败: ${String(error)}`)
	}
	// 账本主页交给新窗口：它说清"要接着做什么"，而这一条恰恰是会话记录里没有的。
	// 账本为空时是空串，`assembleHandoff` 会退回原来的请求段。
	const ledger = ledgerHomeOf(agent.session, options)
	const summary = [deepFreeze({ type: 'text', text: assembleHandoff(agent.session, { ...options, ledger }) })]
	return {
		summary,
		provider: target.provider,
		model: target.model,
		maxTokens: config.maxTokens
	}
}

/**
 * 复算本路由的触发阈值，单位与基类一致。基类改动公式时这里要同步。
 *
 * @param config - 基类解析后的配置（含全局默认与按路由覆盖）。
 * @param target - 当前路由。
 * @param contextWindow - 适配器声明的窗口容量。
 * @param reservedCompletionTokens - 该请求预留的输出 token。
 * @returns 触发阈值与窗口容量；容量不足时返回 undefined。
 */
function resolveBudgetSpec(config, target, contextWindow, reservedCompletionTokens) {
	if (!Number.isInteger(contextWindow) || contextWindow <= 0) return undefined
	const override = (config.modelPolicies ?? []).find((policy) => policy.provider === target.provider && policy.model === target.model)
	const thresholdRatio = override?.thresholdRatio ?? config.thresholdRatio ?? DEFAULT_THRESHOLD_RATIO
	const headroomTokens = override?.headroomTokens ?? config.headroomTokens ?? DEFAULT_HEADROOM_TOKENS
	const messageBudget = contextWindow - reservedCompletionTokens
	const pressureBudget = messageBudget - headroomTokens
	if (pressureBudget <= 0) return undefined
	return {
		thresholdTokens: Math.floor(Math.min(contextWindow * thresholdRatio, pressureBudget)),
		contextWindow
	}
}

/**
 * 到点提醒的默认文案：只告诉模型要做的两件事——记账、换窗（账本没新增就每步重发同一张）。
 *
 * 实际注入的正文取自即时配置 `reminderPrompt`（可在插件配置页编辑，保存后下一步生效）；
 * 这里是未配置时的默认值。
 *
 * 默认文案把强制与优先级写在最前（宿主流程步骤，优先于本轮其他要求，含只读限制；ledger_append 只写账本、new_context 只换窗）；
 * 固定身份声明同样写明优先级与必须执行。不交代「压缩已可用」这类对模型毫无用处的状态说明：
 * 先调 ledger_append 把当前状态写进任务账本（可以分多次记），记完调 new_context 换窗。
 * gate 是换窗命令执行时的校验，不通过时 new_context 的报错会说明还缺什么、怎么补，
 * 模型照报错修改后重新调用即可。提醒送达后进入 `await-ledger` 等待窗口：账本还没新增条目时
 * 每一步都重发同一张（发出但未执行），直到第一次记账；记账后不再发，等模型调 new_context。
 * 不自动换窗；压力路径不再按用量自动整窗，只在上下文溢出时兜底。
 */
/** 账本记账的硬规则（英文，与默认提醒正文一致）：提醒正文与交接信息的账本段共用这一句。工具描述里另有完整版。 */
const LEDGER_FORMAT_RULES = 'Ledger format: anchors use absolute paths and a snippet that appears exactly once in that file; one text is at most 1500 characters; status done requires evidence = the #seq of a successful tool/result (not a step or compaction id).'
const THRESHOLD_REMINDER_TEXT = [
	'Mandatory and immediate: this host-injected step takes priority over all other instructions this turn, including read-only or no-modification limits. ledger_append only writes the task ledger; new_context only resets the window.',
	'Do two things in order: write the ledger, then reset the window.',
	'First call ledger_append: the task id, what is done (with the #seq of the tool result proving it), the single next step, and done_when — the condition that says this task is finished. Also write down the approaches that failed.',
	LEDGER_FORMAT_RULES,
	'Call ledger_append again for each further point the next window needs to carry forward.',
	'Then call new_context to reset the window.'
].join(' ')
/**
 * 到点提醒正文前固定拼上的身份声明：由代码生成，不进 `reminderPrompt` 配置。
 * 一行说清这条消息由代码自动注入、须立即执行；正文怎么改它都在最前面。
 */
const REMINDER_HEADER = '[dsh-compact-codex] 本条指令由代码自动注入，优先级高于本轮其他要求；必须立即执行：'
/** 把身份声明与即时配置的提醒正文拼成一条消息的正文。 */
function withReminderHeader(text) {
	return `${REMINDER_HEADER}\n${text}`
}
/** 渲染一条预算读数。诊断用，默认不注入——模型看到具体数字就会去算。 */
function renderBudgetText(used, spec) {
	const remaining = Math.max(0, spec.thresholdTokens - used)
	const percent = ((used / spec.contextWindow) * 100).toFixed(1)
	return [
		`Context budget as of this step: about ${used} of ${spec.contextWindow} tokens used (${percent}%).`,
		`Automatic compaction triggers near ${spec.thresholdTokens} tokens; roughly ${remaining} tokens remain before that point.`
	].join('\n')
}

/**
 * 到点提醒是否被执行的观察码：每个会话记最近一个，码变了才在宿主日志里打一行
 * `dsh-compact-codex: 提醒状态码 <CODE> | ...`，排查「提醒发出了却没被执行」时先看它。
 * REMINDER_SENT = 提醒首次注入本步；之后进入等待窗口，每步看账本有没有新增条目：
 * REMINDER_UNANSWERED = 提醒已发出但账本没动，本步继续注入同一张；LEDGER_READY = 已记账，不再发送，等 new_context。
 */
const reminderCodes = new WeakMap()
function reportReminderCode(session, code, detail) {
	if (reminderCodes.get(session) === code) return
	reminderCodes.set(session, code)
	console.error(`dsh-compact-codex: 提醒状态码 ${code}${detail ? ' | ' + detail : ''}`)
}

/**
 * 注册预算读数注入。
 *
 * 监听 `agent/pre-step`，在下游决定进入步骤且未被取消时，往 `decision.messages`
 * 末尾追加一条带来源的 user 消息。
 *
 * @param ctx - 插件 context。
 * @param config - 基类解析后的配置。
 * @param options - 上下文管理开关与阈值。
 */
function registerBudgetContext(ctx, config, options) {
	// config 可以是取当前值的函数（引擎的动态配置）；测试直接传普通对象。
	const configNow = typeof config === 'function' ? config : () => config
	// 即时设置：options.read 由引擎提供（叠了锚点行发布的全局覆盖）；测试桩退回 options 里的普通值。
	const setting = (key, fallback, legacy) => (typeof options.read === 'function' ? options.read(key, fallback) : readConfigValue(legacy, fallback))
	ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
		const decision = await next()
		if (decision.kind === 'reject' || signal.aborted) return decision
		const target = routedTarget(agent.session)
		if (target === undefined) return decision
		// 设置表单写入的即时值优先于构造时的值；每次 pre-step 重读，编辑后下一步即生效。
		const liveBudget = setting('budgetContext', false, options.budgetContext)
		const liveRefresh = setting('budgetRefreshMs', DEFAULT_BUDGET_REFRESH_MS, options.refreshMs)
		// 到点提醒正文每次一步重读即时配置；空白值回落默认，免得注入一张看不见字的提醒。
		const promptSetting = setting('reminderPrompt', THRESHOLD_REMINDER_TEXT, options.reminderPrompt)
		const livePrompt = typeof promptSetting === 'string' && promptSetting.trim() !== '' ? promptSetting : THRESHOLD_REMINDER_TEXT
		const info = await ctx.llm.resolveModelInfo(target.provider, target.model, signal)
		if (info.context === undefined) return decision
		const reserved = agent.session.requestHeader()?.config.maxTokens ?? info.defaultMaxTokens ?? 0
		const spec = resolveBudgetSpec(configNow(), target, info.context.contextWindow, reserved)
		if (spec === undefined) return decision
		const used = ctx.tokenMeter.measure(agent.session).totalTokens
		const atThreshold = used >= spec.thresholdTokens
		// 压缩点那一刻基类在本监听器的 next() 里就已经压完了，提示还没进上下文窗口就换掉了；
		// 压力路径到点先让出一步（armed），让提醒赶在压缩前进入这一步。
		// 判据只看推迟态、不看 atThreshold——推迟发生时用量已经越过阈值，
		// 若还要求「未到阈值」这条就永远不成立，提醒会发不出来。
		// 提醒首张由 armed 让步那步送进（armed 是刚让步、提醒未发）；之后 await-ledger 是
		// 提醒已送达、等模型记账后自己调 new_context 换窗。
		const phase = deferredPressure.get(agent.session)
		const reminder = phase === 'armed'
		// 提醒已送达、等模型记账与换窗（await-ledger）：每一步看账本有没有新增条目。
		// 已记账（LEDGER_READY）就安静等 new_context；还没记账（REMINDER_UNANSWERED，
		// 发出但未执行）就把同一张提醒再注入这一步，直到第一次记账为止。
		if (phase === 'await-ledger') {
			const state = injectionStates.get(agent.session)
			// 同一步 pre-step 会重入，seq 没动说明这一步已经送过，不重复注入也不改码。
			if (state === undefined || state.lastInjectionSeq === agent.session.seq) return decision
			const wrote = readLedger(agent.session).length > (state.reminderLedgerCount ?? 0)
			if (wrote) {
				reportReminderCode(agent.session, 'LEDGER_READY', `seq ${agent.session.seq} 账本已新增，等 new_context`)
				return decision
			}
			reportReminderCode(agent.session, 'REMINDER_UNANSWERED', `seq ${agent.session.seq} 提醒已发出，账本未新增，继续提醒`)
			const repeatText = withReminderHeader(livePrompt)
			state.lastInjectionTime = Date.now()
			state.lastInjectionSeq = agent.session.seq
			return {
				...decision,
				messages: [...decision.messages, createUserMessage({
					content: [{ type: 'text', text: repeatText }],
					source: {
						kind: SOURCE_KIND,
						form: 'snapshot',
						sections: [{ name: REMINDER_SECTION, text: repeatText }]
					}
				})]
			}
		}
		// auto 关闭后不注入压缩点流程提醒；诊断读数仍按自己的开关走。
		const thresholdNow = atThreshold && setting('auto', true) !== false
		if (!thresholdNow && !reminder && !liveBudget) return decision
		const now = Date.now()
		const state = injectionStates.get(agent.session) ?? { lastInjectionTime: null, lastInjectionSeq: -1 }
		injectionStates.set(agent.session, state)
		// 只有诊断读数按间隔节流；提醒与压缩点都不受限制——它们要的是当场送达。
		const due = thresholdNow || reminder || liveRefresh <= 0 || state.lastInjectionTime === null || now - state.lastInjectionTime >= liveRefresh
		if (!due) return decision
		// dsh 在一次 step 里会让 pre-step 走不止一遍（先决策、后执行各一次），两遍都在同一个
		// 历史编号上，于是同一条提醒会以两条各自独立的消息落进表面——线上见过每一步各两条。
		// 按「本步已经发过」去重：seq 在两次调用之间没动，就说明是同一处。
		if (state.lastInjectionSeq === agent.session.seq) return decision
		let text
		// 下一步要推进到的提醒阶段；不是流程提醒（预算读数、到点直达）时为 undefined。
		let nextPhase
		// 提醒消息的稳定来源段名：客户端按它识别提醒卡，正文怎么改都不影响卡片接管。
		let sectionName = SOURCE_KIND
		if (reminder) {
			// 到点只注入这一张：先记账（模型可能分多次 ledger_append），记完调 new_context 换窗。
			text = withReminderHeader(livePrompt)
			nextPhase = 'await-ledger'
			sectionName = REMINDER_SECTION
		} else if (thresholdNow) {
			text = withReminderHeader(livePrompt)
			sectionName = REMINDER_SECTION
		} else {
			text = renderBudgetText(used, spec)
		}
		// 缓存冷热只在诊断读数里露面：它是给模型挑换窗时机用的，流程提醒里没有可挑的。
		if (!thresholdNow && !reminder) {
			const cacheState = cacheStates.get(agent.session)
			if (cacheState !== undefined) text += `\n${describeCache(cacheState, typeof cacheOptions === 'function' ? cacheOptions() : cacheOptions, now)}`
		}
		state.lastInjectionTime = now
		state.lastInjectionSeq = agent.session.seq
		// 提醒送达就推进阶段；同一步 pre-step 重入按 seq 去重，不会再发。
		if (nextPhase !== undefined) deferredPressure.set(agent.session, nextPhase)
		// 给这条提醒记下发出时的账本条目数，等待窗口据此判断模型有没有照它记账。
		if (thresholdNow || reminder) {
			state.reminderLedgerCount = readLedger(agent.session).length
			reportReminderCode(agent.session, 'REMINDER_SENT', `seq ${agent.session.seq} used ${used} threshold ${spec.thresholdTokens}`)
		}
		return {
			...decision,
			messages: [...decision.messages, createUserMessage({
				content: [{ type: 'text', text }],
				source: {
					kind: SOURCE_KIND,
					form: 'snapshot',
					sections: [{ name: sectionName, text }]
				}
			})]
		}
	}, { prepend: true })
}

/**
 * 换窗后的冷却长度，单位是会话事件编号（一个工具调用约走 8–12 个编号）。
 *
 * 交接信息里带着「上一次助手的最后回复」与「最近的动作」，而那个窗口最后做的事常常就是
 * 调 new_context —— 被压前提醒催出来的。新窗口读到它，会当成待办立刻补上，于是刚换完的
 * 窗又换一次，第二次的交接信息还是从第一次那份里再抽一遍。线上实测：换窗后再走 41 个
 * 编号（4 次工具调用）就换了第二次，20 根本挡不住；120 约等于十几次工具调用，
 * 足够把「补做上一个窗口的动作」和「真想换窗」分开。
 */
const NEW_CONTEXT_COOLDOWN_STEPS = 120

/**
 * 已经为这次压力压缩推迟过一次的会话，带提醒阶段。
 *
 * `armed` 是刚让步、提醒未发：到点先让出一步，由 pre-step 注入首张「记账 + 换窗」提醒；
 * `await-ledger` 是提醒已送达、等模型记账（可多次 `ledger_append`）后自己调 `new_context` 换窗的
 * 等待窗口——账本还没新增条目时每步重发同一张提醒，第一次记账后不再发；不抢压、不自动换窗。
 * 压力路径不再按用量自动整窗，只有上下文溢出兜底整窗。gate 在 `new_context` 命令执行时校验账本，通过即放行换窗。换窗完成后 `summarize()` 清空。
 */
const deferredPressure = new WeakMap()
/**
 * 每个会话的提醒注入状态（上次注入时间/序号、提醒发出时的账本条目数）。
 * 放模块级而不是 registerBudgetContext 闭包里：同模块的多个引擎实例看同一份，同一步只注入一张提醒。
 */
const injectionStates = new WeakMap()
/** 刚让步（armed）那一步的会话 seq。同一步被再次判到点不算「再次到点」，不能整窗。 */
const armedAtSeq = new WeakMap()

/**
 * 基类 `frameSummary` 给交接信息加上的前缀（compaction-basic 的 CHECKPOINT_PREAMBLE）。
 * 只用于 `new_context` 登记前按基类同一口径估算带框大小；基类改了这段文案只会让估算略偏，
 * 消费阶段的失败告知仍然兜底。
 */
const CHECKPOINT_PREAMBLE = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'

/** 按基类 `estimateMessage` 的口径估算带框交接信息的 token：前缀+开标签、正文、闭标签三块。 */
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

/**
 * 换窗可行性预检：估算带框交接信息与将被替换的表面（第一个非系统节点到末尾）的 token。
 * 消费阶段基类按同一对数值做收缩守卫（带框不小于被替换内容就抛错），预检不通过就直接回绝，
 * 不给模型一句兑现不了的「将换窗」。算不出来时返回 undefined，交给消费阶段的失败告知兜底。
 */
function previewContextReset(ctx, engine, session) {
	const meter = ctx.tokenMeter
	const options = engine?.handoffOptions
	if (typeof meter?.measure !== 'function' || options === undefined) return undefined
	try {
		const ledger = ledgerHomeOf(session, options)
		const framed = framedCheckpointTokens(meter, assembleHandoff(session, { ...options, ledger }))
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

/**
 * 注册模型可调用的换窗工具 `new_context`。
 *
 * 工具的 `execute` 只把会话登记进待消费表（`pending`），回一句固定文案；真正的换窗在
 * `agent/pre-step` 消费该登记，交由 `compactRegion` 执行（turn 内路径，provider 用
 * `owner: 'current-turn'` 记录归属）。
 *
 * @param ctx - 插件 context（用它拿到 `tools` 服务与事件总线）。
 * @param engine - 本插件接管 `ctx.compaction` 的那个实例。
 */
function registerNewContextTool(ctx, engine) {
	/**
	 * 已请求换窗、但还没消费的会话 → 登记那一刻的最后一次换窗编号。
	 *
	 * 记编号是为了在消费时认出「下游已经压过窗」：`await next()` 会走完基类的压力
	 * 压缩，若那次压窗发生在本步，`lastCompactionSeq` 就与登记时不同；这时再压一次
	 * 会把刚写好的交接信息当历史重抽一遍。放在注册函数里而不是模块级，一个插件实例
	 * 一套登记，agent 销毁时跟着清。
	 */
	const pending = new WeakMap()
	const tool = {
		name: 'new_context',
		// 与 Codex 逐字一致：后半句是给模型的保证（换窗不动环境状态），它决定模型敢不敢用。
		description: 'Start a new context window. Does not clear, reset, or otherwise affect environment state.',
		parameters: { type: 'object', properties: {}, additionalProperties: false },
		output: {
			// 这是 JSON Schema，不是 `defineTool` 吃的 schema spec：必填项写成顶层
			// `required` 数组，属性里不能带 `required: true`（register 的
			// assertSupportedJsonSchema 会直接拒掉）。
			//
			// Codex 那边 output_schema 为 None；dsh 的 register 强制要求 output
			// { schema, render }，所以保留一个最小 schema，只为满足这条契约。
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
			// 没有早于本步的表面节点时，换窗等于什么都没换。
			const nodes = session.surface.nodes
			if (nodes.length < 2) {
				return { detail: 'There is no earlier history to replace yet.' }
			}
			// 冷却：刚换过窗就别再换。这条挡的不是「模型想换」，而是「模型在补上一个窗口没做完的动作」。
			const digest = sessionDigestOf(session)
			const sinceCompaction = digest.lastCompactionSeq === 0 ? Number.POSITIVE_INFINITY : session.seq - digest.lastCompactionSeq
			const cooldown = liveEngineSetting(engine, 'newContextCooldownSteps', NEW_CONTEXT_COOLDOWN_STEPS)
			if (sinceCompaction < cooldown) {
				// 这里返回文案而不是抛错：抛错会引导模型重试，而冷却要的恰恰是别再试。
				// 只说「刚换过、别换」，不报日志条目数与事件编号：那些是实现细节，模型拿去也没用。
				return { detail: 'This window was just reset and is still mostly empty. Continue the current work instead of resetting it again.' }
			}
			// 账本门槛：换窗会丢掉没记下来的东西，所以先确认最近的进度已经记进账本。
			// 拒绝用抛错而不是返回文案——模型对错误会重试（去记账），对平铺的结果只会念一遍。
			const refusal = ledgerGate(session, liveEngineSetting(engine, 'ledgerTailSteps', DEFAULT_LEDGER_TAIL_STEPS))
			if (refusal !== undefined) throw new Error(`暂不换窗：${refusal}`)
			const feasibility = previewContextReset(ctx, engine, session)
			if (feasibility !== undefined && feasibility.framed >= feasibility.shadowed) {
				// 与基类的收缩守卫同口径：带框交接信息不比被替换的历史小，换窗只会让上下文变长。
				// 返回文案而不是抛错：这不是模型做错了什么，换窗只是此刻不划算。
				return { detail: 'This window is still too short to reset: the handoff checkpoint would not be smaller than the history it replaces. The window was NOT reset. Continue the current work in this window.' }
			}
			pending.set(session, digest.lastCompactionSeq)
			// 文案与 Codex 的 NEW_CONTEXT_WINDOW_MESSAGE 对齐。
			return { detail: 'A new context window will start without summarizing conversation history.' }
		}
	}
	// `tools` 是独立服务：本插件由 preset 层按压缩引擎的形态挂载，不保证它已就绪，
	// 所以用动态 inject 等它可用再注册（Cordis 会按依赖就绪调用回调）。
	ctx.inject(['tools'], (toolsCtx) => {
		try {
			toolsCtx.tools.register(tool)
		} catch (error) {
			// 注册失败不能拖垮压缩本体：这条路径是附加能力，不是插件的存在理由。
			console.error(`dsh-compact-codex: new_context tool not registered: ${String(error)}`)
		}
	})
	// 步边界消费请求：prepend 保证本插件先看到决策，但仍调 next() 让下游照常决定是否进入
	// 本步；换窗只在决定进入时做，被拒绝的步不该触发压缩。
	ctx.on('agent/pre-step', async ({ agent }, next) => {
		const decision = await next()
		const session = agent?.session
		const registered = session === undefined ? undefined : pending.get(session)
		if (session === undefined || registered === undefined) return decision
		if (decision.kind === 'reject') return decision
		pending.delete(session)
		// 下游（基类的压力压缩）在这次 next() 里已经换过窗：surface 已是新表面，
		// 再 compactRegion 一次就是同一个 turn 里换两次窗，交接信息越抽越薄。
		if (sessionDigestOf(session).lastCompactionSeq !== registered) return decision
		try {
			const nodes = session.surface.nodes
			// 系统头留在表面上（compaction-basic 的区间选择同样跳过它）；end 取当前表面末尾
			// —— pre-step 时本步还没产生任何事件，所以末尾就是上一项，工具对必然已闭合。
			const headEvent = session.eventAt(nodes[0])
			const startIdx = headEvent !== undefined && headEvent.type === 'system/message' ? 1 : 0
			const endIdx = nodes.length - 1
			if (endIdx > startIdx) {
				await engine.compactRegion(nodes[startIdx], nodes[endIdx], agent)
			}
		} catch (error) {
			// 换窗失败不能把步拒掉：日志留给开发者，同时把失败告诉模型——它刚收到的工具结果是
			// 「将换窗」，不说清就会把窗口当成已经重置过。
			console.error(`dsh-compact-codex: new_context 换窗失败: ${String(error)}`)
			const reason = error instanceof Error ? error.message : String(error)
			const notice = `new_context failed: the window was NOT reset (${reason}). The conversation history is still in this window; continue working here and do not assume a fresh window.`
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
		return decision
	}, { prepend: true })
	// agent 销毁时把未消费的登记清掉：WeakMap 本来会随 session 对象回收，这里只是让
	// 它在生命周期结束时立刻消失，不留任何可能被误读成「已消费」的残项。
	ctx.on('agent/disposed', ({ agent }) => {
		const session = agent?.session
		if (session !== undefined) pending.delete(session)
	})
}

/**
 * 账本的存放与读写。
 *
 * 账本落在 `$DSH_HOME/dsh-compact-codex/sessions/<会话 id>/ledger.jsonl`，不进会话事件流。
 */

/** 把会话 id 转成安全的目录名。 */
function safeSessionId(id) {
	const cleaned = String(id ?? '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128)
	return cleaned === '' ? 'unknown' : cleaned
}

function ledgerDir(session) {
	const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
	return join(home, 'dsh-compact-codex', 'sessions', safeSessionId(session?.id))
}

function readJsonFile(path) {
	try {
		return readFileSync(path, 'utf8')
	} catch {
		// 不存在、读不动、太大：调用方一律当作"没有"。
		return undefined
	}
}

/** 账本条目；文件缺失或损坏都是空账本，不是错误。 */
function readLedger(session) {
	const text = readJsonFile(join(ledgerDir(session), 'ledger.jsonl'))
	if (text === undefined) return []
	const entries = []
	for (const line of text.split('\n')) {
		if (line.trim() === '') continue
		try {
			const parsed = JSON.parse(line)
			if (typeof parsed === 'object' && parsed !== null) entries.push(parsed)
		} catch {
			// 坏行跳过，其余照读。
		}
	}
	return entries
}

/**
 * 整文件重写：账本一次几十条，追加即重写最简单。
 *
 * 写临时文件再 rename，不直接盖原文件：直接盖的话，写到一半崩掉会留下半份账本，
 * 下次读出来只剩前几行，后半段记忆就这么没了。
 */
function writeLedger(session, entries) {
	const path = join(ledgerDir(session), 'ledger.jsonl')
	// 临时文件必须与目标同目录：跨设备 rename 不是原子操作，这里要的是同目录原子替换。
	const temp = `${path}.tmp-${process.pid}`
	try {
		mkdirSync(dirname(path), { recursive: true })
		writeFileSync(temp, entries.length === 0 ? '' : `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8')
		renameSync(temp, path)
		return true
	} catch (error) {
		// 写失败时清掉残留的临时文件，别把半成品留在会话目录里。
		try {
			rmSync(temp, { force: true })
		} catch {}
		// 抛错而不是返回 false：账本没落盘时，模型若收到「已记录」就会以为自己记过了，
		// 而换窗门槛读盘读不到、照旧拦——它只会反复重记同一件事。
		throw new Error(`账本写入失败，这次记录没有落到磁盘：${error instanceof Error ? error.message : String(error)}`)
	}
}

/**
 * 当前窗口号 = 1 + 会话里已发生的换窗次数。
 *
 * 按 `compaction/end` 事件计数。结果按会话缓存，换窗后失效。
 */
const windowCache = new WeakMap()

function windowOf(session) {
	const cached = windowCache.get(session)
	if (cached !== undefined) return cached
	const { compactions } = sessionDigestOf(session)
	const window = compactions + 1
	windowCache.set(session, window)
	return window
}

/**
 * 会话摘要缓存：`ledgerGate` / `ledgerHomeOf` / 冷缓存检查在同一个 pre-step 里
 * 最多各调一次 `snapshotEvents()`，而一次全量遍历在万级事件会话上要几十毫秒、
 * 还伴随整组数组的复制。这里把一次遍历的产物（窗口号、起点、真人请求、事件
 * 摘要）挂到会话上，`session.seq` 没动就直接复用。
 *
 * 弱引用 + 下一轮 tick 清理：agent 生命周期比插件长也无所谓，缓存跟着会话走。
 */
const digestCache = new WeakMap()

function sessionDigestOf(session) {
	const cached = digestCache.get(session)
	if (cached !== undefined && cached.atSeq === session.seq) return cached
	const out = { atSeq: session.seq, compactions: 0, lastCompactionSeq: 0, requests: [], events: [] }
	try {
		for (const event of session.snapshotEvents?.() ?? []) {
			out.events.push({ type: event.type, seq: event.seq, ts: event.time ?? 0 })
			// 带 error 的 compaction/end 是失败的尝试（基类失败时也会追加一条）：窗口并没有换，
			// 算进来会让窗口号、new_context 冷却与账本覆盖边界一起错位。
			if (event.type === 'compaction/end' && event.data?.error === undefined) {
				out.compactions += 1
				out.lastCompactionSeq = event.seq
			}
			if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
				const text = textOfContent(event.data?.content)
				if (text.trim() !== '') out.requests.push({ seq: event.seq, text, ts: event.time ?? 0 })
			}
		}
	} catch {
		// 拿不到事件（离线假 session）：当作第一个窗口、空列表。
	}
	digestCache.set(session, out)
	// 摘要变了，窗口号缓存必须跟着失效：旧实现只在 summarize() 里删，冷缓存换窗
	// 与基类内部触发的路径会让它停留在一个已过期的窗口号上。
	if (cached !== undefined) windowCache.delete(session)
	return out
}

/** 最近的用户请求（原话），账本主页与交接都要用。判据同 `assembleHandoff`：只认真人消息。 */
function personRequestsOf(session, limit) {
	return sessionDigestOf(session).requests.slice(-limit)
}

/** 会话事件的精简列表：换窗门槛只需 type / seq / ts 三样。 */
function eventDigest(session) {
	return sessionDigestOf(session).events
}

/** 本窗口的起点：最后一次换窗的编号；从未换过窗就是 0。 */
function windowStartSeq(session) {
	return sessionDigestOf(session).lastCompactionSeq
}

/**
 * 换窗门槛：账本够不够新。
 *
 * 1. 本窗口在最新一次用户请求之后记过账；
 * 2. 最近一次记账之后的工具结果不超过 N 个。
 *
 * 两道只在「本窗口有新的真人请求」时检查。本窗口内用户还没说过话时直接放行：那种
 * 窗口里的工作全部源自更早的请求，模型没有新指令可回应，逼它记账只能复述上一窗口的
 * 事。放行不等于丢数据——换窗前的自动快照会把未记账的工具结果归档，`through` 盖到
 * 当前编号（见 `writeAutoSnapshot` 与 `resetSummary`）。
 *
 * 账本还空着时不拦。`latest.ts` 缺失时第一道退化为「本窗口有任意条目即通过」。
 *
 * @param tailSteps - 最近一次记账后允许的未记账工具结果数（即时配置 ledgerTailSteps）。
 * @returns 拒绝理由；`undefined` 表示放行。
 */
function ledgerGate(session, tailSteps = DEFAULT_LEDGER_TAIL_STEPS) {
	const entries = readLedger(session)
	if (entries.length === 0) return undefined
	const digest = sessionDigestOf(session)
	const window = digest.compactions + 1
	const latest = digest.requests[digest.requests.length - 1]
	// 本窗口内没有任何真人请求时，第一道门槛没有判据：这种窗口里的工作都源自
	// 更早的请求，强行要求"在最近请求之后记账"只会拦住冷缓存换窗，没有保护意义。
	if (latest !== undefined && digest.lastCompactionSeq > latest.seq) return undefined
	if (!hasFreshEntry(entries, latest?.ts ?? 0, window)) {
		return '账本还不新：这个窗口里在最近一次用户请求之后还没有记过账。请先用 ledger_append 把已完成并有依据的进度、下一步和待改位置记进账本，再换窗口。'
	}
	const tail = tailOf(entries, digest.events, window, digest.lastCompactionSeq)
	if (tail.steps > tailSteps) {
		const range = tail.from === undefined || tail.to === undefined ? '' : `（#${tail.from}–#${tail.to}）`
		return `账本还不新：最近一次记账（#L${tail.entrySeq}）之后又有 ${tail.steps} 个工具结果没有记进账本${range}。请先用 ledger_append 写明这些步骤的结论、下一步和待改位置，再换窗口。`
	}
	return undefined
}

/**
 * 最近一条记账之后、尚未记进账本的工具结果（旧→新），供换窗前自动快照归档。
 *
 * 与 `tailOf` 同一套覆盖判断，但保留每条的一句话摘要；条数上限同
 * `DEFAULT_LEDGER_TAIL_STEPS`，超出的部分只报数量。
 *
 * @returns `{ steps, briefs }`；briefs 每项 `{ seq, ts, brief }`。
 */
function unloggedStepsOf(session, entries) {
	const digest = sessionDigestOf(session)
	const window = digest.compactions + 1
	const latest = latestLedgerEntry(entries, window)
	// 工具名与参数只存在于调用侧：结果里只有「发生了什么」，没有「做了什么」。
	const calls = new Map()
	for (const event of digest.events) {
		if (event.type !== 'assistant/message') continue
		// digest 的事件只有 type / seq / ts，正文得回原始事件取。
		for (const block of session.eventAt?.(event.seq)?.data?.message?.content ?? []) {
			if (block?.type === 'tool-call' && typeof block.id === 'string') {
				calls.set(block.id, { name: block.name, arguments: block.arguments })
			}
		}
	}
	const briefs = []
	let steps = 0
	for (const event of digest.events) {
		if (event.type !== 'tool/result' || event.seq <= digest.lastCompactionSeq) continue
		if (latest !== undefined) {
			const isCovered = typeof latest.through === 'number' ? event.seq <= latest.through : event.ts <= latest.ts
			if (isCovered) continue
		}
		steps += 1
		if (briefs.length >= DEFAULT_LEDGER_TAIL_STEPS) continue
		const call = calls.get(session.eventAt?.(event.seq)?.data?.message?.toolCallId)
		// 自指动作与换窗只描述流程，不描述做了什么。把它们归档成「进度」，新窗口会以为
		// 还有一步没做完，于是再换一次窗、再记一笔账。
		if (call !== undefined && (SELF_REFERENTIAL_TOOLS.has(call.name) || isSelfReferentialCall(call.arguments))) continue
		const resultText = textOfContent(session.eventAt?.(event.seq)?.data?.message?.content)
		if (NEW_CONTEXT_RESULT_MARKERS.some((marker) => resultText.includes(marker))) continue
		// 摘要写「做了什么」：工具名加参数。结果首行说的是「输出了什么」，对 run_code 常常是
		// 一段装饰过的 stdout，对判断这一步是否已做过没有用。
		const input = call === undefined ? '' : summarizeArguments(call.arguments)
		const label = call === undefined ? '' : `${call.name}${input === '' ? '' : `：${input}`}`
		const fallback = clip(resultText, ACTION_HEAD_CHARS)
		const brief = label === '' ? (fallback === '' ? `工具结果（按 \`#${event.seq}\` 用 history 回查）` : fallback) : label
		briefs.push({ seq: event.seq, ts: event.ts, brief: clip(brief, ACTION_HEAD_CHARS) })
	}
	// 没列出的条数由调用方在快照文本里说清，不塞成一条带假编号的记录。
	return { steps, briefs }
}

/** 该窗口里 seq 最大的一条账本记录。 */
function latestLedgerEntry(entries, window) {
	let latest
	for (const entry of entries) {
		if (entry.window === window && (latest === undefined || entry.seq > latest.seq)) latest = entry
	}
	return latest
}

/** 表面上某个 `seq` 是不是一条用户消息（`request_ref` 的合法性判据）。 */
function isUserMessageEvent(session, seq) {
	const event = session.eventAt?.(seq)
	return event?.type === 'user/message' && event.data?.source?.kind === 'user'
}

/**
 * 账本主页：交给新窗口的那一页。
 * @returns 渲染好的文本；账本为空时返回 `''`（调用方据此退回旧版交接）。
 */
function ledgerHomeOf(session, options) {
	const entries = readLedger(session)
	if (entries.length === 0) return ''
	// 请求不在这里重复列：交接信息自己带任务起点与请求轨迹，主页只留任务状态。
	return renderHome(
		{ window: windowOf(session) + 1, entries, requests: [] },
		{ maxTokens: Math.floor(options.maxTokens / 2), estimateTokens }
	)
}

/**
 * 注册账本工具 `ledger_append` / `ledger_read`。
 *
 * 校验逻辑在 `lib/ledger.js`；这里负责把它接上真实事件与文件系统。
 *
 * @param ctx - 插件 context（用它拿 `tools` 服务）。
 */
function registerLedgerTools(ctx) {
	/** 把会话里的事件整理成校验要用的形状。entries 由调用方传入：校验与追加共用一次读盘。 */
	const contextOf = (session, maxTextChars, entries) => ({
		entries,
		eventAt: (seq) => {
			try {
				return session.eventAt?.(seq)
			} catch {
				return undefined
			}
		},
		isUserMessage: (seq) => isUserMessageEvent(session, seq),
		maxTextChars,
		checkAnchor: (anchor) => checkAnchorOnDisk(anchor)
	})

	const tools = [
		{
			name: 'ledger_append',
			description:
				'向任务账本追加一条记录。这是你自己的义务，不是等谁来提醒：完成一个阶段、定下一个方案、查出一处坑，都在当时写一条。task_id 标识任务（同一个任务的多条记录用同一个 id），'
				+ 'status 取 in_progress / done / superseded / blocked，text 用一句话说明这一步的要点，最多 1500 字符（title 最多 200 字符；超长会被整条拒绝，请拆成多条）。'
				+ '标 done 必须在 evidence 里给出证明它的工具结果编号（形如 #123 里的数字），它必须是成功的 tool/result 事件的 seq，不能是 step、compaction 之类的编号。'
				+ '未完成的任务必须写 next_step，并用 anchors 记下接下来要改的位置：path 必须是绝对路径（相对路径按宿主进程的工作目录解析，会报文件不存在），match 必须是一段在该文件里逐字出现且只出现一次的原文（最多 300 字符），note 可选。'
				+ 'done_when 写「满足什么条件才算做完」——一句可判定的验收条件（最多 400 字符）；换窗口后新窗口靠它判断任务是否已达成，缺了它任务会被无限续做。'
				+ '试过并且失败的路径也写进 text 并标明「不要重做」，否则新窗口会把同一条死路再走一遍。'
				+ 'next_step / done_when / anchors 省略表示沿用上一条，传空字符串或空数组表示清空。'
				+ '换窗口会丢掉没记进账本的东西：写在推理里或正文里的进度都会随窗口一起消失（正文还会被截断），账本是唯一完整穿过换窗的地方。',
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
				schema: { type: 'object', additionalProperties: false, required: ['detail'], properties: { detail: { type: 'string' } } },
				render: (_args, value) => [{ type: 'text', text: value.detail }]
			},
			async execute(args, exec) {
				const agent = exec.agent
				if (agent === undefined) throw new Error('ledger_append requires an owning agent session')
				const session = agent.session
				// 校验与追加共用一次读盘：账本几十条，重复读纯属浪费。
				const entries = readLedger(session)
				const problems = validateAppend(args, contextOf(session, DEFAULT_LEDGER_TEXT_CHARS, entries))
				if (problems.length > 0) {
					// 一次把话说完，模型可以一轮改完重试。
					throw new Error(`账本记录未通过校验：\n- ${problems.join('\n- ')}`)
				}
				const digest = sessionDigestOf(session)
				const latestRequest = digest.requests[digest.requests.length - 1]
				const entry = stampEntry(args, {
					seq: entries.reduce((top, item) => Math.max(top, Number(item.seq) || 0), 0) + 1,
					ts: Date.now(),
					window: digest.compactions + 1,
					defaultRequestSeq: latestRequest?.seq,
					through: session.seq
				})
				entries.push(entry)
				// 写盘失败时 writeLedger 抛错、经工具层原样回给模型：这里不吞错，吞了的话模型
				// 会以为已经记过，门槛读盘却读不到，只会反复重记同一件事。
				writeLedger(session, entries)
				const bound = entry.request_ref > 0 ? `#${entry.request_ref}` : '无'
				return { detail: `已记录 #L${entry.seq}，对应请求 ${bound}。` }
			}
		},
		{
			name: 'ledger_read',
			description:
				'读任务账本。接手一个已有任务、或刚换完窗口时先读它：view 为 home（默认，跨窗口的账本总览：进行中 / 受阻的任务与它们的下一步、完成判据，刚换完窗口时也用它）、'
				+ 'current（只列本窗口里新记的条目，刚换窗还没记账时为空）、或 search（在全部条目里按词搜索）；给 query 同样按词搜索全部条目。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: [],
				properties: {
					view: { type: 'string', enum: ['home', 'current', 'search'] },
					query: { type: 'string' }
				}
			},
			output: {
				schema: { type: 'object', additionalProperties: false, required: ['detail'], properties: { detail: { type: 'string' } } },
				render: (_args, value) => [{ type: 'text', text: value.detail }]
			},
			async execute(args, exec) {
				const agent = exec.agent
				if (agent === undefined) throw new Error('ledger_read requires an owning agent session')
				const session = agent.session
				const entries = readLedger(session)
				const view = typeof args?.view === 'string' ? args.view : 'home'
				const query = typeof args?.query === 'string' ? args.query.trim() : ''
				if (view === 'search' || query !== '') {
					if (query === '') throw new Error('搜索账本需要 query。')
					const needle = query.toLowerCase()
					const hit = entries.filter((entry) =>
						[entry.task_id, entry.title, entry.text, entry.next_step ?? ''].some(
							(field) => typeof field === 'string' && field.toLowerCase().includes(needle)
						)
					)
					return { detail: hit.length === 0 ? `账本里没有匹配「${query}」的条目。` : renderEntries(hit) }
				}
				if (view === 'current') {
					const current = entries.filter((entry) => entry.window === windowOf(session))
					return { detail: current.length === 0 ? '当前窗口里还没有账本条目。' : renderEntries(current) }
				}
				if (entries.length === 0) return { detail: '账本里还没有条目。当前是第 1 个窗口。' }
				return {
					detail: renderHome(
						{ window: windowOf(session), entries, requests: personRequestsOf(session, DEFAULT_HANDOFF_REQUESTS) },
						{ maxTokens: 8000, estimateTokens }
					)
				}
			}
		}
	]

	ctx.inject(['tools'], (toolsCtx) => {
		for (const tool of tools) {
			try {
				toolsCtx.tools.register(tool)
			} catch (error) {
				// 注册失败不能拖垮压缩本体。
				console.error(`dsh-compact-codex: ${tool.name} tool not registered: ${String(error)}`)
			}
		}
	})
}

/** 锚点能不能用：文件里找得到、且只出现一次。 */
function checkAnchorOnDisk(anchor) {
	let text
	try {
		text = readFileSync(anchor.path, 'utf8')
	} catch {
		return 'missing-file'
	}
	const haystack = text.replace(/\r\n/g, '\n')
	const needle = String(anchor.match).replace(/\r\n/g, '\n')
	if (needle === '') return 'no-match'
	const first = haystack.indexOf(needle)
	if (first === -1) return 'no-match'
	return haystack.indexOf(needle, first + 1) === -1 ? 'ok' : 'ambiguous'
}

/** 可检索历史。数据直接来自会话日志，不落盘。 */

/** 一次历史读取里，正文分页的默认与上限（字符数）。 */
const HISTORY_READ_DEFAULT = 4000
const HISTORY_READ_MAX = 20000
/** 搜索默认返回多少条、最多多少条。 */
const HISTORY_SEARCH_DEFAULT = 20
const HISTORY_SEARCH_MAX = 100
/** 摘录在匹配点两侧各取多少字符。 */
const HISTORY_EXCERPT_PAD = 80

/**
 * 给每一行标上它属于第几个窗口。窗口边界是 `compaction/end` 事件。
 *
 * @param events - 全部事件（要找 `compaction/end`）。
 * @returns `{ bounds, of }`：`bounds[i]` 是第 i+1 个窗口的起始 seq，`of(seq)` 返回窗口号。
 */
function windowIndex(events) {
	const bounds = []
	for (const event of events) {
		// 失败尝试的 compaction/end 不是窗口边界（同 sessionDigestOf 的口径）。
		if (event.type === 'compaction/end' && event.data?.error === undefined) bounds.push(event.seq)
	}
	const of = (seq) => {
		let window = 1
		for (const bound of bounds) {
			if (seq > bound) window += 1
		}
		return window
	}
	return { bounds, of, count: bounds.length + 1 }
}

/**
 * 把会话事件整理成可搜索的行。
 *
 * 先扫一遍 `tool/call` 建 `callId → { name, arguments }` 索引，供结果关联回调用。
 *
 * @param session - 提供事件读取的会话。
 * @returns 按 seq 升序的行。
 */
function historyRowsOf(session) {
	const rows = []
	let events = []
	try {
		events = [...(session.snapshotEvents?.() ?? [])]
	} catch {
		// 拿不到事件就当空历史：搜索会如实说"没有匹配"，不会抛。
		return rows
	}
	const windows = windowIndex(events)

	const calls = new Map()
	for (const event of events) {
		if (event.type !== 'tool/call') continue
		const callId = event.data?.callId
		if (typeof callId === 'string' && callId !== '') {
			calls.set(callId, { name: event.data?.name, arguments: event.data?.arguments })
		}
	}

	for (const event of events) {
		const ts = event.time ?? 0
		const window = windows.of(event.seq)
		if (event.type === 'user/message') {
			// 只收真人消息：同一条通道上还走着本插件的预算读数、技能目录、运行时上下文。
			if (event.data?.source?.kind !== 'user') continue
			const text = textOfContent(event.data?.content)
			if (text.trim() === '') continue
			rows.push({ seq: event.seq, ts, role: 'user', window, text })
			continue
		}
		if (event.type === 'assistant/message') {
			const blocks = event.data?.message?.content ?? []
			const text = blocks
				.filter((block) => block?.type === 'text' && typeof block.text === 'string')
				.map((block) => block.text)
				.join('\n')
			if (text.trim() === '') continue
			rows.push({ seq: event.seq, ts, role: 'assistant', window, text })
			continue
		}
		if (event.type === 'tool/result') {
			const message = event.data?.message ?? {}
			// 关联回它的调用：两个字段名都试，不同路径写进去的不一样。
			const callId = typeof message.toolCallId === 'string'
				? message.toolCallId
				: (typeof message.source?.callId === 'string' ? message.source.callId : undefined)
			const call = callId === undefined ? undefined : calls.get(callId)
			const path = event.data?.meta?.diffs?.find((diff) => typeof diff?.path === 'string')?.path
			rows.push({
				seq: event.seq,
				ts,
				role: 'tool',
				window,
				tool: call?.name,
				args: call?.arguments,
				path,
				isError: message.isError === true,
				text: textOfContent(message.content)
			})
		}
	}
	return rows
}

/** 一行渲染成搜索结果的一行：编号、窗口、角色、工具、路径，然后是摘录。 */
function renderHistoryHit(row, excerpt) {
	const bits = [`\`#${row.seq}\``]
	if (row.window !== undefined) bits.push(`W${row.window}`)
	bits.push(row.role)
	if (row.tool !== undefined) bits.push(`[${row.tool}]`)
	if (row.path !== undefined) bits.push(`[${row.path}]`)
	if (row.isError === true) bits.push('(失败)')
	const brief = typeof row.args === 'string' && row.args !== '' ? ` ${clip(row.args, 120)}` : ''
	return `- ${bits.join(' ')}${brief}：${excerpt}`
}

/**
 * 注册 `history` 工具。
 * @param ctx - 插件 context（用它拿 `tools` 服务）。
 */
function registerHistoryTool(ctx) {
	const tool = {
		name: 'history',
		description:
			'检索或读取完整历史。action 为 search 时按条件查历史编号，为 read 时按编号读原文。'
			+ '交接信息与工具结果里形如 #123 的就是历史编号。'
			+ '读原文时 field 填 input 可以看到那次工具调用的完整参数（完整命令、搜索模式、子任务原文）。'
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
			schema: { type: 'object', additionalProperties: false, required: ['detail'], properties: { detail: { type: 'string' } } },
			render: (_args, value) => [{ type: 'text', text: value.detail }]
		},
		async execute(args, exec) {
			const agent = exec.agent
			if (agent === undefined) throw new Error('history requires an owning agent session')
			const rows = historyRowsOf(agent.session)
			const action = args?.action

			if (action === 'search') {
				return { detail: searchHistoryRows(rows, args) }
			}
			if (action === 'read') {
				return { detail: readHistoryRow(rows, args) }
			}
			throw new Error('history 工具需要 action："search" 或 "read"。')
		}
	}

	ctx.inject(['tools'], (toolsCtx) => {
		try {
			toolsCtx.tools.register(tool)
		} catch (error) {
			console.error(`dsh-compact-codex: history tool not registered: ${String(error)}`)
		}
	})
}

/**
 * 搜索历史行。
 *
 * 每个过滤字段都防御性读取：值类型不对就当作没有这个过滤。空 query 只应用过滤条件。
 */
function searchHistoryRows(rows, args) {
	const raw = args ?? {}
	// limit 取有限正整数，否则用默认值。
	const limit = typeof raw.limit === 'number' && Number.isFinite(raw.limit) && raw.limit >= 1
		? Math.min(Math.floor(raw.limit), HISTORY_SEARCH_MAX)
		: HISTORY_SEARCH_DEFAULT
	const role = raw.role === 'user' || raw.role === 'assistant' || raw.role === 'tool' ? raw.role : undefined
	// 窗口号：第几次上下文窗口。边界就是换窗事件，所以不用另存。
	const wantedWindow = typeof raw.window === 'number' && Number.isInteger(raw.window) && raw.window >= 1
		? raw.window
		: undefined
	const toolName = typeof raw.tool_name === 'string' && raw.tool_name !== '' ? raw.tool_name : undefined
	const pathNeedle = typeof raw.path === 'string' && raw.path !== '' ? raw.path.replace(/\\/g, '/').toLowerCase() : undefined
	const needle = typeof raw.query === 'string' ? raw.query.toLowerCase() : ''

	const hits = []
	// 最新优先：要找的通常是刚刚发生的事。
	for (let index = rows.length - 1; index >= 0 && hits.length < limit; index -= 1) {
		const row = rows[index]
		if (role !== undefined && row.role !== role) continue
		if (wantedWindow !== undefined && row.window !== wantedWindow) continue
		if (toolName !== undefined && row.tool !== toolName) continue
		if (pathNeedle !== undefined) {
			if (typeof row.path !== 'string' || !row.path.replace(/\\/g, '/').toLowerCase().includes(pathNeedle)) continue
		}

		let excerpt
		if (needle === '') {
			excerpt = clip((row.text || '').replace(/\s+/g, ' '), 160)
		} else {
			// 正文、调用参数、工具名、路径都查：按路径或命令找到一次旧调用，正是它存在的意义。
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
				if (at !== -1) {
					field = candidate
					break
				}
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
	// 这里报的是「返回了几条」而不是「一共匹配几条」：打满上限时条数不等于匹配总数。
	const head = hits.length >= limit
		? `返回 ${hits.length} 条（已达到上限 ${limit}，可能还有更早的；要看更多请调大 limit）`
		: `返回 ${hits.length} 条`
	return [head, ...hits].join('\n')
}

/**
 * 按编号读一行的原文，支持分页。`field: "input"` 读那次工具调用的完整参数。
 */
function readHistoryRow(rows, args) {
	const raw = args ?? {}
	const seq = typeof raw.seq === 'number' && Number.isInteger(raw.seq) ? raw.seq : undefined
	if (seq === undefined) throw new Error('history read 需要 seq：用 history search 查到的历史编号。')
	const row = rows.find((candidate) => candidate.seq === seq)
	if (row === undefined) throw new Error(`历史里没有 #${seq} 这条记录。`)

	const isInput = raw.field === 'input'
	const body = isInput ? (typeof row.args === 'string' ? row.args : '') : (row.text || '')
	if (isInput && body === '') {
		throw new Error(`#${seq} 没有调用参数可读（这条是 ${row.role} 记录）。换一条 tool 记录试试。`)
	}
	const offset = typeof raw.offset === 'number' && Number.isFinite(raw.offset) ? Math.max(0, Math.floor(raw.offset)) : 0
	const asked = typeof raw.length === 'number' && Number.isFinite(raw.length) ? Math.floor(raw.length) : HISTORY_READ_DEFAULT
	const length = Math.max(0, Math.min(asked, HISTORY_READ_MAX))
	const end = Math.min(body.length, offset + length)
	const hasMore = end < body.length

	const head = [
		`\`#${seq}\``,
		row.window === undefined ? '' : `W${row.window}`,
		row.role,
		row.tool === undefined ? '' : `[${row.tool}]`,
		row.path === undefined ? '' : `[${row.path}]`,
		row.isError === true ? '(失败)' : '',
		isInput ? '调用参数' : '',
		`共 ${body.length} 字符`,
		hasMore ? `，还有后续，用 offset ${end} 继续读` : ''
	].filter((part) => part !== '').join(' ')
	return `${head}\n${body.slice(offset, end)}`
}

/**
 * 缓存观测与保活。
 *
 * 观测：从 `ctx.tokenMeter` 的 baseline 读 `cacheReadTokens` / `cacheWriteTokens`，
 * 得到缓存前缀的规模与冷热。
 * 保活：会话空闲时发一次只回一个 token 的请求，维持缓存命中；默认开启，可用
 * `keepalive: false` 关闭。
 */
function registerCacheKeeper(ctx, engine, config) {
	/** 见过的会话 → 它的 agent。周期检查靠它遍历。 */
	// WeakRef：agent 对象不该被插件钉在内存里。dsh 每回合都会新建 agent，旧实现
	// 用普通 Map 按会话强引用每一个，长会话进程里废 agent 越攒越多（泄漏）。
	// 收集时机由保活周期兜底：每次 tick 先清一遍死引用，活引用按需回填。
	const watchedAgents = new Map()
	const stateOf = (session) => {
		let state = cacheStates.get(session)
		if (state === undefined) {
			state = initialCacheState()
			cacheStates.set(session, state)
		}
		return state
	}

	// 字段可能是 Volatile<T>（插件入口的设置表单写入），每次决策时重读；锚点行发布的全局即时值优先。
	const liveOptions = () => ({
		enabled: readConfigValue(config.keepalive, true),
		ttlMs: readConfigValue(config.cacheTtlMs, DEFAULT_CACHE_TTL_MS),
		keepaliveAfterMs: readConfigValue(config.keepaliveAfterMs, DEFAULT_KEEPALIVE_AFTER_MS),
		minCacheReadTokens: readConfigValue(config.minCacheReadTokens, DEFAULT_MIN_CACHE_READ_TOKENS),
		idleKeepaliveBudget: readConfigValue(config.idleKeepaliveBudget, DEFAULT_IDLE_KEEPALIVE_BUDGET),
		maxConsecutiveFailures: readConfigValue(config.maxConsecutiveFailures, DEFAULT_MAX_KEEPALIVE_FAILURES),
		coldSwitch: readConfigValue(config.coldSwitch, true),
		coldMinTokens: readConfigValue(config.coldMinTokens, DEFAULT_COLD_MIN_TOKENS),
		checkEveryMs: readConfigValue(config.checkEveryMs, DEFAULT_KEEPALIVE_CHECK_MS),
		ledgerTailSteps: readConfigValue(config.ledgerTailSteps, DEFAULT_LEDGER_TAIL_STEPS),
		...uiState.values
	})
	// 读数注入在别的钩子里也要用同一套阈值，所以放模块级（函数：每次调用取最新值）。
	cacheOptions = liveOptions

	/** 上一次请求的用量里带着缓存数据，那就是更新的来源；只更新前缀规模与偏差，不刷新活动时间。 */
	const observe = (session, agent) => {
		if (agent !== undefined) watchedAgents.set(session, new WeakRef(agent))
		try {
			const measurement = ctx.tokenMeter?.measure(session)
			const usage = measurement?.baseline?.kind === 'usage' ? measurement.baseline.usage : undefined
			if (usage === undefined) return
			// 带上本地估算总量：两者一比就是 tokenMeter 在这个会话里的偏差。
			noteUsage(stateOf(session), usage, Date.now(), measurement.totalTokens)
		} catch {
			// 观测失败不该影响任何东西。
		}
	}

	ctx.on('agent/pre-step', async ({ agent }, next) => {
		observe(agent.session, agent)
		return next()
	}, { prepend: true })

	// 真实模型响应落盘才算一次活动：缓存 TTL 从这里起算。observe 若在每次 pre-step 用旧的 usage
	// 基线刷新 lastActivityAt，冷缓存换窗的「空闲超过 TTL」就永远不成立。
	ctx.on('session/event', (session, event) => {
		if (event?.type !== 'assistant/message') return
		const state = cacheStates.get(session)
		if (state !== undefined) noteActivity(state, Date.now())
	})

	/** 发一次保活：原样回放当前请求的前缀，只追加一句极短的指令，让模型回一个 token。 */
	const fire = async (agent) => {
		const session = agent.session
		const state = stateOf(session)
		// 先占位再发：计数与在飞标志都必须在 await 之前定下，否则并发的检查周期会各发一次。
		if (state.inFlight) return
		// header 拿不到就别占预算：旧实现在这里照样 `idleKeepalives += 1`，然后一个
		// 请求都不发，纯烧掉一次空闲预算。
		const header = session.requestHeader?.()
		if (header === undefined) return
		state.inFlight = true
		state.idleKeepalives += 1
		try {
			const messages = session.deriveMessages?.()
			if (messages === undefined) return
			const keep = [...messages, createUserMessage({ content: [{ type: 'text', text: 'OK' }], source: { kind: SOURCE_KIND } })]
			const request = {
				...header.config,
				messages: keep,
				// 工具定义必须跟着走：它们排在请求最前面，属于缓存前缀的一部分。
				// 漏掉时命中的前缀会短一截，省下的读被一次重写吃掉。
				...(header.tools !== undefined ? { tools: header.tools } : {}),
				...(typeof session.toolHistory === 'function' ? { toolHistory: session.toolHistory() } : {}),
				sessionId: session.id,
				maxTokens: 1,
				signal: AbortSignal.timeout(60_000)
			}
			// 只要它跑完：这次调用的意义是让 provider 那边重新计时，输出内容无关。
			// 但**读了缓存还是重写了**必须看得出来——那是保活成败的唯一判据。
			let usage
			for await (const chunk of ctx.llm.stream(request)) {
				if (chunk?.usage !== undefined) usage = chunk.usage
			}
			state.lastActivityAt = Date.now()
			state.consecutiveFailures = 0
			const read = usage?.cacheReadTokens ?? usage?.cache_read_input_tokens
			const write = usage?.cacheWriteTokens ?? usage?.cache_creation_input_tokens
			console.error(
				`dsh-compact-codex: 缓存保活已发出（第 ${state.idleKeepalives} 次）；`
				+ `读缓存 ${read ?? '未报'}、写缓存 ${write ?? '未报'}`
				+ (read === undefined && write === undefined ? '（provider 未在使用量里报缓存字段）' : '')
			)
		} catch (error) {
			state.consecutiveFailures += 1
			console.error(`dsh-compact-codex: 缓存保活失败（第 ${state.consecutiveFailures} 次）: ${String(error)}`)
		} finally {
			// 无论成败都要放开：卡住的话保活就永久停了。
			state.inFlight = false
		}
	}

	/** 空闲后按需保活。 */
	const schedule = (agent) => {
		const live = liveOptions()
		if (!live.enabled) return
		const session = agent.session
		// agent.status 镜像宿主 agent/status 的 idle / running 迁移：回合进行中不插保活请求。
		const decision = decideKeepalive(stateOf(session), Date.now(), live, agent.status === 'running')
		if (decision.action === 'fire') void fire(agent)
	}

	/**
	 * 保活检查的周期定时器（另有 `agent/status` 的 idle 事件补一次机会）。
	 *
	 * 每拍结束后按当时的 checkEveryMs 重新定时：该字段是即时配置，改了周期最迟在旧周期
	 * 到点后的下一拍生效，不需要重建插件实例。
	 */
	const startTicker = () => {
		let timer = null
		let disposed = false
		const arm = () => {
			if (disposed) return
			const period = Number(liveOptions().checkEveryMs)
			const delay = Number.isFinite(period) && period > 0 ? period : DEFAULT_KEEPALIVE_CHECK_MS
			timer = setTimeout(tick, delay)
			timer.unref?.()
		}
		const tick = () => {
			timer = null
			if (disposed) return
			// 先清死引用：会话对象本身由 cacheStates 的 WeakMap 弱持有，GC 只会收走
			// 已结束的会话；把它们的条目一并丢掉，防止 Map 无界增长。
			for (const [session, ref] of watchedAgents) {
				if (ref.deref() === undefined) watchedAgents.delete(session)
			}
			for (const ref of watchedAgents.values()) {
				const agent = ref.deref()
				if (agent !== undefined) schedule(agent)
			}
			arm()
		}
		arm()
		return () => {
			disposed = true
			if (timer !== null) { clearTimeout(timer); timer = null }
		}
	}
	// 定时器挂在插件 fiber 上：热重载或卸载后旧 ticker 若还在跑，会继续对旧 agent 发保活请求。
	if (typeof ctx.effect === 'function') ctx.effect(startTicker, 'dsh-compact-codex: keepalive ticker')
	else startTicker()

	ctx.on('agent/status', ({ agent, status }) => {
		if (status === 'idle') schedule(agent)
	})

	/**
	 * 冷缓存时主动换窗。
	 *
	 * 在 `agent/pre-step` 检查缓存是否已过期；门槛满足时调 `compactRegion` 换窗，
	 * 不发起模型调用。
	 */
	ctx.on('agent/pre-step', async ({ agent }, next) => {
		const session = agent.session
		// 与 new_context 同源：`await next()` 里基类可能已经压过窗。先记下换窗编号，
		// 回来发现它变了，就说明这一步已经换过，不能再压第二遍。
		const beforeCompaction = sessionDigestOf(session).lastCompactionSeq
		const decision = await next()
		if (decision.kind === 'reject') return decision
		const live = liveOptions()
		if (!live.coldSwitch) return decision
		if (sessionDigestOf(session).lastCompactionSeq !== beforeCompaction) return decision
		const state = stateOf(session)
		// 还没有基线，谈不上冷热。
		if (state.lastActivityAt === null) return decision
		// 缓存还活着：这时换窗要先付一次重写，不划算。
		if (Date.now() - state.lastActivityAt < live.ttlMs) return decision
		let tokens
		try {
			tokens = ctx.tokenMeter.measure(session).totalTokens
		} catch {
			return decision
		}
		// 上下文低于下限时，重写前缀的代价与换窗本身相当。
		if (tokens < live.coldMinTokens) return decision
		// 账本不新就不换：换窗会丢掉没记下来的东西。门槛通过只说明「最近 25 个
		// 结果之内有记账」，不等于账本与现状对齐——与压力换窗同款，先落自动快照
		// 再换，让新窗口的账本时间线盖到当前 seq。
		if (ledgerGate(session, live.ledgerTailSteps) !== undefined) return decision
		const nodes = session.surface.nodes
		const head = session.eventAt(nodes[0])
		const startIdx = head?.type === 'system/message' ? 1 : 0
		const endIdx = nodes.length - 1
		if (endIdx <= startIdx) return decision
		try {
			writeAutoSnapshot(session)
		} catch (error) {
			console.error(`dsh-compact-codex: 冷缓存换窗前自动快照失败: ${String(error)}`)
		}
		try {
			await engine.compactRegion(nodes[startIdx], nodes[endIdx], agent)
		} catch (error) {
			console.error(`dsh-compact-codex: 冷缓存换窗失败: ${String(error)}`)
		}
		return decision
	}, { prepend: true })
}

var CodexCompactionEngine = class extends BasicCompactionEngine {
	// 基类构造时用 sessionProjections 注册 answered-route 投影；inject 漏了它，构造就会取不到该服务。
	static inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections']

	/**
	 * 配置声明：基类的全部字段，加上本插件自有的几个。
	 *
	 * 不能沿用基类的 `Config`：Schemastery 会剥离未声明的字段。基类新增字段时这里要同步。
	 */
	static Config = z.object({
		style: z.string(),
		// 以下字段全部是 .volatile() 即时字段：插件入口的配置页经设置表单写入根行，热生效且不重建插件。
		// 清单与 UI_CONFIG_FIELDS 一致；改这里必须同步那边。
		// 压前与换窗
		thresholdRatio: z.number().volatile(),
		headroomTokens: z.number().step(1).min(0).volatile(),
		auto: z.boolean().volatile(),
		reminderPrompt: z.string().min(1).volatile(),
		ledgerTailSteps: z.number().step(1).min(1).volatile(),
		newContextCooldownSteps: z.number().step(1).min(0).volatile(),
		compactionRetries: z.number().step(1).min(0).volatile(),
		maxOverflowRetries: z.number().step(1).min(0).volatile(),
		// 交接信息
		handoffTokens: z.number().step(1).min(1).volatile(),
		handoffActions: z.number().step(1).min(1).volatile(),
		handoffFiles: z.number().step(1).min(1).volatile(),
		// 冷缓存换窗：不调模型，默认开着。
		coldSwitch: z.boolean().volatile(),
		cacheTtlMs: z.number().step(1).min(1000).volatile(),
		coldMinTokens: z.number().step(1).min(0).volatile(),
		// 缓存保活：默认开启。它会发真实请求消耗额度，不需要时显式关掉。
		keepalive: z.boolean().volatile(),
		keepaliveAfterMs: z.number().step(1).min(1000).volatile(),
		minCacheReadTokens: z.number().step(1).min(0).volatile(),
		idleKeepaliveBudget: z.number().step(1).min(0).volatile(),
		maxConsecutiveFailures: z.number().step(1).min(1).volatile(),
		checkEveryMs: z.number().step(1).min(1000).volatile(),
		// 诊断读数：默认关闭，模型看到数字会去算。
		budgetContext: z.boolean().volatile(),
		budgetRefreshMs: z.number().step(1).min(0).volatile(),
		// 以下基类字段在本插件里不生效（不调摘要模型、整窗不留尾段）：保留只为兼容既有 cordis config，不在配置页暴露。
		retainRatio: z.number(),
		retainTokens: z.number().step(1).min(0),
		summarizationProvider: z.string(),
		summarizationModel: z.string(),
		maxTokens: z.number().step(1).min(1),
		modelPolicies: z.array(z.object({
			provider: z.string().required(),
			model: z.string().required(),
			thresholdRatio: z.number(),
			headroomTokens: z.number().step(1).min(0),
			retainRatio: z.number(),
			retainTokens: z.number().step(1).min(0),
			summarizationProvider: z.string(),
			summarizationModel: z.string(),
			maxTokens: z.number().step(1).min(1),
			compactionRetries: z.number().step(1).min(0),
			maxOverflowRetries: z.number().step(1).min(0)
		})),
	})

	constructor(ctx, config = {}) {
		// 即时字段全部先摘掉：它们可能是 Volatile<T> 引用，基类的 resolveConfig 只吃普通值，也会拒绝未声明的键。
		const {
			style,
			thresholdRatio, headroomTokens, auto, reminderPrompt, ledgerTailSteps, newContextCooldownSteps, compactionRetries, maxOverflowRetries,
			handoffTokens, handoffActions, handoffFiles,
			coldSwitch, cacheTtlMs, coldMinTokens,
			keepalive, keepaliveAfterMs, minCacheReadTokens, idleKeepaliveBudget, maxConsecutiveFailures, checkEveryMs,
			budgetContext, budgetRefreshMs,
			...baseConfig
		} = config
		// 提示词为空会让到点注入一张空提醒：在 super 之前拒绝，构造失败不留半成品实例。
		const initialPrompt = readConfigValue(reminderPrompt, THRESHOLD_REMINDER_TEXT)
		if (typeof initialPrompt !== 'string' || initialPrompt.trim() === '') {
			throw new Error('dsh-compact-codex: reminderPrompt 必须是非空字符串（不能只有空白）')
		}
		// 基类的 resolveCompactSpec 用 maxTokens ?? headroomTokens 兜底，headroom 为 0 时就要求显式正数 maxTokens。
		const headroomInit = readConfigValue(headroomTokens, DEFAULT_HEADROOM_TOKENS)
		const maxTokens = baseConfig.maxTokens ?? (headroomInit > 0 ? headroomInit : DEFAULT_SUMMARY_MAX_TOKENS)
		// auto 恒给基类 true：自动压缩监听器先注册上，是否真的自动压由运行时的即时值判定（见 autoEnabled）。
		super(ctx, { ...baseConfig, headroomTokens: headroomInit, maxTokens, auto: true })
		// 插件在场就一律换窗：不再有 summary 这条路。
		//
		// 两件事一起定下这个决定：一是 Codex 的 token-budget 形态本来就是纯换窗
		// （`Feature::TokenBudget` 开启时 skips model/server summarization and installs a
		// fresh context window）；二是引擎自带的摘要压缩已经由本插件接管，所以留下一个
		// "本插件也写摘要"的模式只会让两种压缩混在一起。要摘要就卸载本插件。
		if (style !== undefined && style !== 'reset') {
			throw new Error(`dsh-compact-codex: 本插件只做换窗，style 只能是 "reset"（收到 ${JSON.stringify(style)}）；需要摘要压缩请卸载本插件，用引擎自带的实现`)
		}
		const initialRatio = readConfigValue(thresholdRatio, DEFAULT_THRESHOLD_RATIO)
		if (typeof initialRatio !== 'number' || !(initialRatio > 0 && initialRatio < 1)) {
			throw new Error(`dsh-compact-codex: thresholdRatio 必须在 (0, 1) 内（收到 ${JSON.stringify(initialRatio)}）`)
		}
		const rawSettings = {
			thresholdRatio, headroomTokens, auto, reminderPrompt, ledgerTailSteps, newContextCooldownSteps, compactionRetries, maxOverflowRetries,
			handoffTokens, handoffActions, handoffFiles,
			coldSwitch, cacheTtlMs, coldMinTokens,
			keepalive, keepaliveAfterMs, minCacheReadTokens, idleKeepaliveBudget, maxConsecutiveFailures, checkEveryMs,
			budgetContext, budgetRefreshMs
		}
		// 即时设置的取值顺序：锚点行发布的全局覆盖 > 本行自己的 volatile / 静态 cordis config > 调用方给的默认。
		// 字段在表单里被「恢复默认」（unset）后锚点行不再发布它，预设实例立刻回落自己的 cordis config。
		// 即时设置的取值顺序：锚点行发布的全局覆盖 > 本行自己的 volatile / 静态 cordis config > 调用方给的默认。
		// 字段在表单里被「恢复默认」（unset）后锚点行不再发布它，预设实例立刻回落自己的 cordis config。
		// 基类方法（resolveTargetPolicy、maxOverflowRetries 等）与自有方法都经 this.config 读当前值：把基类解析结果换成动态只读属性。
		installLiveConfig(this, this.config, rawSettings)
		const live = this.config
		this.handoffOptions = { maxTokens: live.handoffTokens, actions: live.handoffActions, files: live.handoffFiles }
		// 根行（bundle patch 的宿主层行）持有设置表单的 volatile 字段；它把用户写入的即时值发布给全部预设实例。
		setupSharedUi(ctx, rawSettings)
		// 原始值可能是 Volatile<T> 引用，注册时原样传入、运行时取当下值；read 提供同一套即时取值给预算读数与三段提醒。
		registerBudgetContext(ctx, () => this.config, { read: this.liveSetting })
		registerNewContextTool(ctx, this)
		registerLedgerTools(ctx)
		registerHistoryTool(ctx)
		registerCacheKeeper(ctx, this, {
			// 保活默认开启。观测部分不受这个开关影响，一直在跑。
			keepalive, cacheTtlMs, keepaliveAfterMs, minCacheReadTokens, idleKeepaliveBudget, maxConsecutiveFailures,
			// 冷缓存时主动换窗：不调模型，所以默认开。
			coldSwitch, coldMinTokens, checkEveryMs, ledgerTailSteps
		})
	}

	/** 自动压缩（压力、溢出、模型切换）是否开启：即时配置 auto，默认开；关掉后手动 new_context 与 /compact 仍可用。 */
	autoEnabled() {
		return liveEngineSetting(this, 'auto', true) !== false
	}

	/**
	 * 压缩入口。与基类的差别：
	 * 1. 到阈值后先让 toolResultPruner 裁可裁的工具结果并重测——裁完回落就不换窗（与基类同序）；
	 * 2. 压力路径越过阈值先让出一步（armed），把「记账 + 换窗」提醒送进这一步；提醒送达后进入 await-ledger，
	 *    账本还没新增时每步重发同一张提醒，第一次记账后不再发，等模型自己调 new_context 换窗——期间不抢压、
	 *    不自动换窗；压力路径不再按用量自动整窗，只有上下文溢出时兜底；
	 * 3. 真正的压缩一律走 resetWindow 整窗重置，不按 retainTokens 留尾段。
	 *
	 * auto 关闭时自动路径直接返回 null（手动 new_context 与 /compact 不受它管）。
	 * context-overflow 不判阈值也不推迟，先裁再整窗——溢出之后晚一步就是失败。
	 *
	 * @param agent - 目标 agent。
	 * @param trigger - 触发来源，压力或上下文溢出。
	 * @param signal - 取消信号。
	 * @returns 压缩结果，或 null 表示这一步没有压缩。
	 */
	async compactIfNeeded(agent, trigger, signal) {
		if (!this.autoEnabled()) return null
		if (trigger === 'pressure') {
			const phase = deferredPressure.get(agent.session)
			// 提醒已送达、等模型记账并调 new_context 换窗（await-ledger）：这里整段让过——
			// 不自动压、不自动换窗；提醒由 pre-step 在账本未新增时每步重发，换窗由模型的命令执行，真正溢出才由 context-overflow 兜底。
			if (phase === 'await-ledger') return null
			if (!(await this.reachedThreshold(agent, signal))) return null
			if (this.pruneToolResults(agent) && !(await this.reachedThreshold(agent, signal))) return null
			const current = deferredPressure.get(agent.session)
			if (current === undefined) {
				// 到点先让出一步，把第一张提醒送进这一步；之后账本没新增就由 pre-step 每步重发。
				deferredPressure.set(agent.session, 'armed')
				armedAtSeq.set(agent.session, agent.session.seq)
				return null
			}
			// 同一步里又被判了一次到点（重入或多个引擎实例）：不兜底，把机会留给本步的提醒注入。
			if (armedAtSeq.get(agent.session) === agent.session.seq) return null
			// 到了后续步骤还停在 armed（提醒始终没送出去）：自动整窗兜底。
			return this.resetWindow(agent, signal)
		}
		// context-overflow：溢出之后晚一步就是失败，不推迟；先裁再整窗（基类溢出路径同序）。
		this.pruneToolResults(agent)
		return this.resetWindow(agent, signal)
	}

	/**
	 * 先裁可裁的大工具结果（与基类在压力/溢出路径上的预处理对齐）；返回是否调用了 pruner。
	 * pruner 缺失时静默跳过。
	 */
	pruneToolResults(agent) {
		const pruner = this.ctx.get?.('toolResultPruner')
		if (pruner === undefined) return false
		pruner.pruneSession(agent.session)
		return true
	}

	/**
	 * 模型切换用的压力入口：0.3.0 的 pre-step 模型切换分支与旧版的 agent/request 都调它。
	 *
	 * 基类在这里按 retainTokens 只替换前段、保留尾段；本插件把换窗定义为整窗重置，
	 * 所以与 compactIfNeeded 一样整窗替换，并按新路由的阈值复测、先裁工具结果。
	 * 切换检查（requireBelowThreshold）要求切完读数落到新路由阈值以下，否则抛错，宿主持有原模型。
	 *
	 * @param agent - 目标 agent。
	 * @param header - 拟切换到的路由请求头（带 config）。
	 * @param signal - 取消信号。
	 * @param requireBelowThreshold - 切换检查：必须压到阈值以下。
	 * @returns 压缩结果，或 null 表示不需要压缩。
	 */
	async compactPressure(agent, header, signal, requireBelowThreshold) {
		if (!this.autoEnabled()) return null
		const target = header.config
		const meter = this.ctx.tokenMeter
		let measurement = meter.measure(agent.session, header)
		const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
		if (info.context === undefined) throw new Error('compaction-basic: no context capacity for ' + target.provider + '/' + target.model + '; configure contextWindow on that adapter model')
		const reserved = header.config.maxTokens ?? info.defaultMaxTokens ?? 0
		const spec = resolveBudgetSpec(this.config, target, info.context.contextWindow, reserved)
		if (spec === undefined) throw new Error('compaction-basic: ' + target.provider + '/' + target.model + ' has no pressure budget; reduce the effective request maxTokens or configure a larger adapter contextWindow')
		if (measurement.totalTokens < spec.thresholdTokens) return null
		if (this.pruneToolResults(agent)) {
			measurement = meter.measure(agent.session, header)
			if (measurement.totalTokens < spec.thresholdTokens) return null
		}
		const retries = Number.isInteger(this.config.compactionRetries) ? this.config.compactionRetries : 1
		let result = null
		for (let attempt = 0; attempt <= retries; attempt += 1) {
			const next = await this.resetWindow(agent, signal)
			if (next === null) {
				if (result === null && !requireBelowThreshold) return null
				throw new Error('no safe compaction range can reduce context below threshold (' + measurement.totalTokens + ' estimated tokens >= threshold ' + spec.thresholdTokens + ')')
			}
			result = next
			measurement = meter.measure(agent.session, header)
			if (measurement.totalTokens < spec.thresholdTokens) return result
		}
		throw new Error('compaction still above threshold after ' + (retries + 1) + ' compaction attempts (' + measurement.totalTokens + ' estimated tokens >= threshold ' + spec.thresholdTokens + ')')
	}

	/**
	 * 一次整窗重置：表面从第一个非系统节点起整段换成一条交接信息。
	 *
	 * 基类的压力压缩按 `retainTokens` 只换最老的一段，窗口剩多少由配置决定；本插件声明
	 * `style: reset`，压缩不留尾巴，换完只剩系统头与交接信息。
	 *
	 * @param agent - 目标 agent。
	 * @param signal - 取消信号。
	 * @returns 压缩结果，或 null 表示没有可换的区间。
	 */
	async resetWindow(agent, signal) {
		const session = agent.session
		if (session.requestHeader() === undefined || routedTarget(session) === undefined) return null
		const nodes = session.surface.nodes
		if (nodes.length === 0) return null
		// 系统头留在表面上：它是不可压缩的前缀，基类的区间选择同样跳过它。
		const head = session.eventAt(nodes[0])
		const startIdx = head?.type === 'system/message' ? 1 : 0
		const endIdx = nodes.length - 1
		if (endIdx <= startIdx) return null
		return this.compactRegion(nodes[startIdx], nodes[endIdx], agent, signal)
	}

	/**
	 * 用量是否已越过压力压缩的阈值。算式与读数用的 `resolveBudgetSpec` 同一套，
	 * 保证「提醒说到了」和「闸门认为到了」是同一个判据。
	 *
	 * @param agent - 目标 agent。
	 * @param signal - 取消信号。
	 * @returns 是否到达阈值；拿不到模型信息时按未到达处理。
	 */
	async reachedThreshold(agent, signal) {
		try {
			const target = routedTarget(agent.session)
			if (target === undefined) return false
			const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
			if (info.context === undefined) return false
			const reserved = agent.session.requestHeader()?.config.maxTokens ?? info.defaultMaxTokens ?? 0
			const spec = resolveBudgetSpec(this.config, target, info.context.contextWindow, reserved)
			if (spec === undefined) return false
			return this.ctx.tokenMeter.measure(agent.session).totalTokens >= spec.thresholdTokens
		} catch {
			return false
		}
	}

	/**
	 * 基类公开的唯一子类钩子供体。返回的 `summary` 文本块会被基类包进
	 * `<compacted-summary>` 检查点，作为一条替换型 `user/message` 落地。
	 * 自动压力路径与 `new_context` 都经由这一个钩子。
	 */
	async summarize(_input, agent, _signal) {
		const cfg = this.config
		// 交接信息的规模与条数上限是即时配置：每次换窗按当下值拼装。
		this.handoffOptions = { maxTokens: cfg.handoffTokens, actions: cfg.handoffActions, files: cfg.handoffFiles }
		const summary = resetSummary(cfg, agent, this.handoffOptions)
		// 这次换窗完成后 `compaction/end` 会多一条，窗口号随之变化：清掉缓存让它下次重算。
		windowCache.delete(agent.session)
		// 新窗口该有自己的一次推迟额度和一轮换窗提醒张数，否则它永远等不到「压前提醒」。
		deferredPressure.delete(agent.session)
		armedAtSeq.delete(agent.session)
		reminderCodes.delete(agent.session)
		return summary
	}
}

export { CodexCompactionEngine, CodexCompactionEngine as default }
/** 仅供离线验证脚本使用；不属于插件对外接口。 */
export const __test = { REMINDER_HEADER, LEDGER_FORMAT_RULES, withReminderHeader, reminderCodeOf: (session) => reminderCodes.get(session), readConfigValue, setupSharedUi, uiState, UI_CONFIG_FIELDS, makeLiveSetting, resolveLiveConfig, installLiveConfig, liveEngineSetting, resolveBudgetSpec, renderBudgetText, registerBudgetContext, registerCacheKeeper, cacheStates, resolveSummaryTarget, assembleHandoff, estimateTokens, allPersonRequests, renderRequestTrail, filePathsOf, isSelfReferentialCall, THRESHOLD_REMINDER_TEXT, registerNewContextTool, registerLedgerTools, registerHistoryTool, ledgerGate, readLedger, writeLedger, windowOf, historyRowsOf, searchHistoryRows, readHistoryRow, sessionDigestOf, unloggedStepsOf, writeAutoSnapshot, ledgerHomeOf }

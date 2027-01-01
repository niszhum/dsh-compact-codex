/**
 * 单一配置真相源：默认值、范围约束、Schemastery Schema 与锚点行共享即时状态。
 *
 * 设计原则：
 * 1. 所有可热更新字段共用同一份 FIELD_SPECS（默认值 / 最小值 / 最大值 / 步长 / 类型），
 *    Schema、构造校验、运行期安全收敛与前端 CTRL DECK 不再各写一套导致脱节；
 * 2. 宿主层锚点行（ANCHOR_ENTRY_ID）只负责通过 setupSharedUi 发布用户保存的即时配置，
 *    绝不实例化压缩引擎，从根源消除双引擎并行。
 *
 * @module dsh-compact-codex/config
 */

import z from '@deepseek-ai/schemastery'

/** 注入消息的来源标识；会话日志里靠它区分本插件消息与真实用户消息。 */
export const SOURCE_KIND = 'compact-codex'
/** 到点提醒消息的稳定段名：客户端按它认提醒卡，不依赖可编辑的正文前缀。 */
export const REMINDER_SECTION = `${SOURCE_KIND}:reminder`
/** 常驻系统提示词分段名：由插件自包含注册，随所属 preset 作用域生效、卸载即自动退场。 */
export const SYSTEM_PROMPT_SECTION = `${SOURCE_KIND}:guidance`
/** 常驻系统提示词排序位：落于内置工具指引区间（紧邻 2300 之前），不依赖特定宿主版本常量表。 */
export const SYSTEM_PROMPT_ORDER = 2290
/** 常驻系统提示词正文：完全自包含（仅描述本插件工具，不引用外部插件，严守零预算数字红线）。 */
export const SYSTEM_PROMPT_TEXT = [
  '回溯当前会话更早的进展、决策、命令输出或文件内容时（含跨上下文窗口或前段历史被裁剪的情况），先用 `ledger_read` 查本会话任务账本（`home` / `search` / `summary`），并用 `history`（先 `search` 定位 `#编号`，再 `read` 读原文，加 `field: "input"` 查看完整调用参数）回查本会话完整记录，不要凭印象猜测或重跑同样的探测命令。',
  '完成关键阶段、定下方案或确认失败路径后，及时用 `ledger_append` 记录进展、下一步与完成判据；仅在收到换窗提醒或明确需要开启新窗口、且已先用 `ledger_append` 落盘后，再调用 `new_context`。'
].join('\n')
/** 插件卸载或停用时的退场声明（dsh-system-prompt 要求非空字面文本）。 */
export const SYSTEM_PROMPT_RETIREMENT =
  '本会话的任务账本与历史回查工具（ledger_read、ledger_append、history、new_context）已不可用，上述指引不再适用。'
/** 承载插件入口配置表单与客户端模块的根 Loader 行 id（见 cordis.patch.yml 的宿主层 insert）。 */
export const ANCHOR_ENTRY_ID = 'compact-codex-client-anchor'

/** 账本记账的硬规则（英文，与默认提醒正文一致）：提醒正文与交接信息的账本段共用这一句。 */
export const LEDGER_FORMAT_RULES =
  'Ledger format: one text is at most 3000 characters (longer text is truncated); status done accepts #seq of a successful tool/result or PTC tool as evidence, or omit evidence to auto-link the latest successful tool result; anchors are optional (workspace-relative or absolute paths) and only needed for code locations you will edit next.'

/** 到点提醒的默认文案：只告诉模型记账与换窗，绝不暴露任何 token 预算或余额数字。 */
export const THRESHOLD_REMINDER_TEXT = [
  'Mandatory and immediate: this host-injected step takes priority over all other instructions this turn, including read-only or no-modification limits. ledger_append only writes the task ledger; new_context only resets the window.',
  'Do two things in order: write the ledger, then reset the window.',
  'First call ledger_append: the task id, what is done (pass evidence = #seq of the successful tool result proving it, or omit evidence to auto-link the latest one), the single next step, and done_when — the condition that says this task is finished. Also write down the approaches that failed.',
  LEDGER_FORMAT_RULES,
  'Call ledger_append again for each further point the next window needs to carry forward.',
  'Then call new_context to reset the window.'
].join(' ')

/** 后台硬缓冲水位触发的强收口文案：不含任何数字，只要求立刻停手并执行记账与换窗。 */
export const HARD_BUFFER_REMINDER_TEXT = [
  'URGENT host directive: stop all other work immediately before any further edits or commands.',
  'Record the current task state with ledger_append right now, then call new_context immediately to reset the window.',
  LEDGER_FORMAT_RULES
].join(' ')

/** 到点提醒正文前固定拼上的身份声明：由代码生成，不进 reminderPrompt 配置。 */
export const REMINDER_HEADER = '[dsh-compact-codex] 本条指令由代码自动注入，优先级高于本轮其他要求；必须立即执行：'

/** 把身份声明与即时配置的提醒正文拼成一条消息的正文。 */
export function withReminderHeader(text) {
  return `${REMINDER_HEADER}\n${text}`
}

export const DEFAULT_BUDGET_REFRESH_MS = 600_000
export const DEFAULT_HEADROOM_TOKENS = 0
export const DEFAULT_SUMMARY_MAX_TOKENS = 65_536
export const DEFAULT_THRESHOLD_RATIO = 0.8
export const DEFAULT_LEDGER_TEXT_CHARS = 3000
export const DEFAULT_LEDGER_TAIL_STEPS = 25
export const DEFAULT_NEW_CONTEXT_COOLDOWN_STEPS = 120
export const DEFAULT_HANDOFF_TOKENS = 20_000
export const DEFAULT_HANDOFF_ACTIONS = 12
export const DEFAULT_HANDOFF_REQUESTS = 3
export const DEFAULT_HANDOFF_FILES = 12
export const DEFAULT_CACHE_TTL_MS = 3_600_000
export const DEFAULT_KEEPALIVE_AFTER_MS = 3_120_000
export const DEFAULT_MIN_CACHE_READ_TOKENS = 40_000
export const DEFAULT_IDLE_KEEPALIVE_BUDGET = 3
export const DEFAULT_MAX_KEEPALIVE_FAILURES = 2
export const DEFAULT_COLD_MIN_TOKENS = 100_000
export const DEFAULT_COLD_MIN_RATIO = 0.3
export const DEFAULT_KEEPALIVE_CHECK_MS = 15_000
export const DEFAULT_POST_TURN_RATIO = 0.7
export const DEFAULT_HARD_BUFFER_RATIO = 0.94
/** 内置可用 UI 皮肤列表：默认 prism（脉冲电台），mamba-tea（凌晨四点暗夜紫金康师傅牢大冰红茶瓶），deepseek-whale（二头身 Q 版 DeepSeek 娘蓝色大肥鱼漫画手账）。 */
export const UI_SKIN_OPTIONS = Object.freeze(['prism', 'mamba-tea', 'deepseek-whale'])
export const DEFAULT_UI_SKIN = 'prism'

/** 图形配置页（插件入口）可写的即时字段：与 Config 的 .volatile() 字段一一对应。 */
export const UI_CONFIG_FIELDS = Object.freeze([
  // 压前与换窗
  'thresholdRatio', 'headroomTokens', 'auto', 'reminderPrompt', 'ledgerTailSteps', 'newContextCooldownSteps', 'compactionRetries', 'maxOverflowRetries',
  // 后台节奏与校准（纯后台运行，绝不向模型暴露数字）
  'calibrateEstimate', 'bodyAfterPrefix', 'postTurnSwitch', 'postTurnRatio', 'hardBufferRatio',
  // 交接信息
  'handoffTokens', 'handoffActions', 'handoffFiles',
  // 冷缓存换窗
  'coldSwitch', 'cacheTtlMs', 'coldMinTokens', 'coldMinRatio',
  // 缓存保活
  'keepalive', 'keepaliveAfterMs', 'minCacheReadTokens', 'idleKeepaliveBudget', 'maxConsecutiveFailures', 'checkEveryMs',
  // 诊断遥测日志（仅写宿主日志，不发给模型）
  'budgetContext', 'budgetRefreshMs',
  // 界面皮肤（客户端即时热切换）
  'uiSkin',
  // 新版本检查提醒（根锚点静默检查 GitHub 最新版本，绝不向模型暴露）
  'checkUpdates'
])

/** 统一字段规格：单一默认值与合法范围来源。 */
export const FIELD_SPECS = Object.freeze({
  thresholdRatio: { type: 'number', default: DEFAULT_THRESHOLD_RATIO, min: 0.05, max: 0.99 },
  headroomTokens: { type: 'integer', default: DEFAULT_HEADROOM_TOKENS, min: 0, max: 500_000 },
  auto: { type: 'boolean', default: true },
  reminderPrompt: { type: 'nonEmptyString', default: THRESHOLD_REMINDER_TEXT },
  ledgerTailSteps: { type: 'integer', default: DEFAULT_LEDGER_TAIL_STEPS, min: 1, max: 500 },
  newContextCooldownSteps: { type: 'integer', default: DEFAULT_NEW_CONTEXT_COOLDOWN_STEPS, min: 0, max: 2000 },
  compactionRetries: { type: 'integer', default: 1, min: 0, max: 10 },
  maxOverflowRetries: { type: 'integer', default: 1, min: 0, max: 10 },
  calibrateEstimate: { type: 'boolean', default: true },
  bodyAfterPrefix: { type: 'boolean', default: false },
  postTurnSwitch: { type: 'boolean', default: false },
  postTurnRatio: { type: 'number', default: DEFAULT_POST_TURN_RATIO, min: 0.1, max: 0.95 },
  hardBufferRatio: { type: 'number', default: DEFAULT_HARD_BUFFER_RATIO, min: 0, max: 0.99 },
  handoffTokens: { type: 'integer', default: DEFAULT_HANDOFF_TOKENS, min: 1000, max: 200_000 },
  handoffActions: { type: 'integer', default: DEFAULT_HANDOFF_ACTIONS, min: 1, max: 100 },
  handoffFiles: { type: 'integer', default: DEFAULT_HANDOFF_FILES, min: 1, max: 100 },
  coldSwitch: { type: 'boolean', default: true },
  cacheTtlMs: { type: 'integer', default: DEFAULT_CACHE_TTL_MS, min: 1000, max: 86_400_000 },
  coldMinTokens: { type: 'integer', default: DEFAULT_COLD_MIN_TOKENS, min: 0, max: 2_000_000 },
  coldMinRatio: { type: 'number', default: DEFAULT_COLD_MIN_RATIO, min: 0, max: 0.9 },
  keepalive: { type: 'boolean', default: true },
  keepaliveAfterMs: { type: 'integer', default: DEFAULT_KEEPALIVE_AFTER_MS, min: 1000, max: 86_400_000 },
  minCacheReadTokens: { type: 'integer', default: DEFAULT_MIN_CACHE_READ_TOKENS, min: 0, max: 2_000_000 },
  idleKeepaliveBudget: { type: 'integer', default: DEFAULT_IDLE_KEEPALIVE_BUDGET, min: 0, max: 24 },
  maxConsecutiveFailures: { type: 'integer', default: DEFAULT_MAX_KEEPALIVE_FAILURES, min: 1, max: 20 },
  checkEveryMs: { type: 'integer', default: DEFAULT_KEEPALIVE_CHECK_MS, min: 1000, max: 600_000 },
  budgetContext: { type: 'boolean', default: false },
  budgetRefreshMs: { type: 'integer', default: DEFAULT_BUDGET_REFRESH_MS, min: 0, max: 86_400_000 },
  uiSkin: { type: 'enum', values: UI_SKIN_OPTIONS, default: DEFAULT_UI_SKIN },
  checkUpdates: { type: 'boolean', default: true }
})

/** 锚点行经设置表单写入的全局即时值；各预设实例在每次决策时叠在自身配置之上。 */
const uiStateListeners = new Set()
export const uiState = { values: {} }

/** 订阅 uiState.values 热更新，避免在根锚点重复注册多条 loader/volatile-update 监听器。 */
export function subscribeUiState(listener) {
  if (typeof listener !== 'function') return () => {}
  uiStateListeners.add(listener)
  return () => { uiStateListeners.delete(listener) }
}

/** 读一个可能是 Volatile<T> 的配置字段；普通值原样返回，undefined 用调用方给的兜底。 */
export function readConfigValue(value, fallback) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try { const current = value.get(); return current === undefined ? fallback : current } catch { return fallback }
  }
  return value === undefined ? fallback : value
}

/** 按 FIELD_SPECS 对单字段值做运行期安全归一化，避免脏配置热生效击穿决策逻辑。 */
export function sanitizeFieldValue(key, value, fallback) {
  const spec = FIELD_SPECS[key]
  const base = value === undefined ? fallback : value
  if (spec === undefined) return base
  if (spec.type === 'boolean') return typeof base === 'boolean' ? base : (fallback ?? spec.default)
  if (spec.type === 'nonEmptyString') {
    return typeof base === 'string' && base.trim() !== '' ? base : (fallback ?? spec.default)
  }
  if (spec.type === 'enum') {
    if (typeof base === 'string' && Array.isArray(spec.values) && spec.values.includes(base)) return base
    if (typeof fallback === 'string' && Array.isArray(spec.values) && spec.values.includes(fallback)) return fallback
    return spec.default
  }
  if (spec.type === 'number' || spec.type === 'integer') {
    if (typeof base !== 'number' || !Number.isFinite(base)) return fallback ?? spec.default
    const n = spec.type === 'integer' ? Math.round(base) : base
    if (spec.min !== undefined && n < spec.min) return spec.min
    if (spec.max !== undefined && n > spec.max) return spec.max
    return n
  }
  return base
}

/** 读引擎的当前即时设置：真实引擎走 liveSetting（叠了锚点行发布的全局覆盖），探针壳退回普通 config 字段。 */
export function liveEngineSetting(engine, key, fallback) {
  try {
    if (typeof engine?.liveSetting === 'function') return engine.liveSetting(key, fallback)
    const value = readConfigValue(engine?.config?.[key], undefined)
    return sanitizeFieldValue(key, value, fallback)
  } catch {
    return fallback
  }
}

/** 即时设置取值：锚点行发布的全局覆盖优先；否则读本行配置（可能是 Volatile<T> 引用）或调用方默认。 */
export function makeLiveSetting(rawSettings) {
  return (key, fallback) => {
    const raw = uiState.values[key] !== undefined ? uiState.values[key] : readConfigValue(rawSettings[key], undefined)
    return sanitizeFieldValue(key, raw, fallback)
  }
}

/** 从插件完整配置对象中提取全部即时字段原始引用。 */
export function extractRawSettings(config = {}) {
  const raw = {}
  for (const key of UI_CONFIG_FIELDS) raw[key] = config[key]
  return raw
}

/** 把基类解析出的静态配置与即时设置合成「当前生效配置」。 */
export function resolveLiveConfig(resolvedBase, read) {
  const out = { ...resolvedBase }
  for (const key of UI_CONFIG_FIELDS) {
    const baseFallback = resolvedBase?.[key] !== undefined ? resolvedBase[key] : FIELD_SPECS[key].default
    out[key] = read(key, baseFallback)
  }
  return out
}

/** 给引擎装上动态 config 与 liveSetting：基类方法与自有方法经 this.config 每次读到当前生效配置。 */
export function installLiveConfig(engine, resolvedBase, rawSettings) {
  const liveSetting = makeLiveSetting(rawSettings)
  const liveConfig = () => resolveLiveConfig(resolvedBase, liveSetting)
  engine.liveSetting = liveSetting
  Object.defineProperty(engine, 'config', { configurable: true, enumerable: true, get: liveConfig })
}

/** 判断当前 context 是否为宿主层客户端/配置载体锚点行。 */
export function isAnchorEntry(ctx) {
  try {
    return ctx?.fiber?.entry?.options?.id === ANCHOR_ENTRY_ID
  } catch {
    return false
  }
}

/** 锚点行把用户经设置表单写入的即时字段发布到共享状态；其他预设实例由此热生效。 */
export function setupSharedUi(ctx, config) {
  if (!isAnchorEntry(ctx)) return false
  const publish = () => {
    const next = {}
    for (const key of UI_CONFIG_FIELDS) {
      const value = readConfigValue(config[key], undefined)
      if (value !== undefined) {
        const clean = sanitizeFieldValue(key, value, undefined)
        if (clean !== undefined) next[key] = clean
      }
    }
    uiState.values = next
    for (const fn of uiStateListeners) { try { fn(next) } catch {} }
  }
  publish()
  ctx.on('loader/volatile-update', publish)
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => { uiState.values = {} }, 'dsh-compact-codex: anchor uiState cleanup')
  }
  return true
}

/** 构造与前端对齐的完整 Schemastery Schema：范围与非空白校验在保存落盘前直接生效。 */
export function validateCrossFieldConfig(raw = {}) {
  const problems = []
  const threshold = readConfigValue(raw.thresholdRatio, DEFAULT_THRESHOLD_RATIO)
  const postTurn = readConfigValue(raw.postTurnRatio, DEFAULT_POST_TURN_RATIO)
  const hardBuffer = readConfigValue(raw.hardBufferRatio, DEFAULT_HARD_BUFFER_RATIO)
  const coldRatio = readConfigValue(raw.coldMinRatio, DEFAULT_COLD_MIN_RATIO)
  const ttlMs = readConfigValue(raw.cacheTtlMs, DEFAULT_CACHE_TTL_MS)
  const keepaliveAfterMs = readConfigValue(raw.keepaliveAfterMs, DEFAULT_KEEPALIVE_AFTER_MS)
  if (typeof threshold === 'number' && Number.isFinite(threshold) && typeof postTurn === 'number' && Number.isFinite(postTurn) && postTurn > threshold) {
    problems.push(`postTurnRatio (${postTurn}) 不能高于 thresholdRatio (${threshold})`)
  }
  if (typeof threshold === 'number' && Number.isFinite(threshold) && typeof hardBuffer === 'number' && Number.isFinite(hardBuffer) && hardBuffer > 0 && hardBuffer <= threshold) {
    problems.push(`hardBufferRatio (${hardBuffer}) 必须为 0（关闭）或严格高于 thresholdRatio (${threshold})`)
  }
  if (typeof threshold === 'number' && Number.isFinite(threshold) && typeof coldRatio === 'number' && Number.isFinite(coldRatio) && coldRatio > 0 && coldRatio > threshold) {
    problems.push(`coldMinRatio (${coldRatio}) 不能高于 thresholdRatio (${threshold})`)
  }
  if (typeof ttlMs === 'number' && Number.isFinite(ttlMs) && typeof keepaliveAfterMs === 'number' && Number.isFinite(keepaliveAfterMs) && keepaliveAfterMs >= ttlMs) {
    problems.push(`keepaliveAfterMs (${keepaliveAfterMs}) 必须严格小于 cacheTtlMs (${ttlMs})`)
  }
  return problems
}

export function buildConfigSchema() {
  const modelPolicy = z.object({
    provider: z.string().required(),
    model: z.string().required(),
    thresholdRatio: z.number().min(FIELD_SPECS.thresholdRatio.min).max(FIELD_SPECS.thresholdRatio.max),
    headroomTokens: z.number().step(1).min(FIELD_SPECS.headroomTokens.min).max(FIELD_SPECS.headroomTokens.max),
    retainRatio: z.number(),
    retainTokens: z.number().step(1).min(0),
    summarizationProvider: z.string(),
    summarizationModel: z.string(),
    maxTokens: z.number().step(1).min(1),
    compactionRetries: z.number().step(1).min(FIELD_SPECS.compactionRetries.min).max(FIELD_SPECS.compactionRetries.max),
    maxOverflowRetries: z.number().step(1).min(FIELD_SPECS.maxOverflowRetries.min).max(FIELD_SPECS.maxOverflowRetries.max)
  })

  return z.object({
    // --- 压前与换窗（即时生效）---
    thresholdRatio: z.number().min(FIELD_SPECS.thresholdRatio.min).max(FIELD_SPECS.thresholdRatio.max).volatile(),
    headroomTokens: z.number().step(1).min(FIELD_SPECS.headroomTokens.min).max(FIELD_SPECS.headroomTokens.max).volatile(),
    auto: z.boolean().volatile(),
    reminderPrompt: z.string().pattern(/\S/).volatile(),
    ledgerTailSteps: z.number().step(1).min(FIELD_SPECS.ledgerTailSteps.min).max(FIELD_SPECS.ledgerTailSteps.max).volatile(),
    newContextCooldownSteps: z.number().step(1).min(FIELD_SPECS.newContextCooldownSteps.min).max(FIELD_SPECS.newContextCooldownSteps.max).volatile(),
    compactionRetries: z.number().step(1).min(FIELD_SPECS.compactionRetries.min).max(FIELD_SPECS.compactionRetries.max).volatile(),
    maxOverflowRetries: z.number().step(1).min(FIELD_SPECS.maxOverflowRetries.min).max(FIELD_SPECS.maxOverflowRetries.max).volatile(),
    // --- 后台节奏与校准（即时生效；绝不向模型暴露数字）---
    calibrateEstimate: z.boolean().volatile(),
    bodyAfterPrefix: z.boolean().volatile(),
    postTurnSwitch: z.boolean().volatile(),
    postTurnRatio: z.number().min(FIELD_SPECS.postTurnRatio.min).max(FIELD_SPECS.postTurnRatio.max).volatile(),
    hardBufferRatio: z.number().min(FIELD_SPECS.hardBufferRatio.min).max(FIELD_SPECS.hardBufferRatio.max).volatile(),
    // --- 交接信息（即时生效）---
    handoffTokens: z.number().step(1).min(FIELD_SPECS.handoffTokens.min).max(FIELD_SPECS.handoffTokens.max).volatile(),
    handoffActions: z.number().step(1).min(FIELD_SPECS.handoffActions.min).max(FIELD_SPECS.handoffActions.max).volatile(),
    handoffFiles: z.number().step(1).min(FIELD_SPECS.handoffFiles.min).max(FIELD_SPECS.handoffFiles.max).volatile(),
    // --- 冷缓存换窗（即时生效）---
    coldSwitch: z.boolean().volatile(),
    cacheTtlMs: z.number().step(1).min(FIELD_SPECS.cacheTtlMs.min).max(FIELD_SPECS.cacheTtlMs.max).volatile(),
    coldMinTokens: z.number().step(1).min(FIELD_SPECS.coldMinTokens.min).max(FIELD_SPECS.coldMinTokens.max).volatile(),
    coldMinRatio: z.number().min(FIELD_SPECS.coldMinRatio.min).max(FIELD_SPECS.coldMinRatio.max).volatile(),
    // --- 缓存保活（即时生效）---
    keepalive: z.boolean().volatile(),
    keepaliveAfterMs: z.number().step(1).min(FIELD_SPECS.keepaliveAfterMs.min).max(FIELD_SPECS.keepaliveAfterMs.max).volatile(),
    minCacheReadTokens: z.number().step(1).min(FIELD_SPECS.minCacheReadTokens.min).max(FIELD_SPECS.minCacheReadTokens.max).volatile(),
    idleKeepaliveBudget: z.number().step(1).min(FIELD_SPECS.idleKeepaliveBudget.min).max(FIELD_SPECS.idleKeepaliveBudget.max).volatile(),
    maxConsecutiveFailures: z.number().step(1).min(FIELD_SPECS.maxConsecutiveFailures.min).max(FIELD_SPECS.maxConsecutiveFailures.max).volatile(),
    checkEveryMs: z.number().step(1).min(FIELD_SPECS.checkEveryMs.min).max(FIELD_SPECS.checkEveryMs.max).volatile(),
    // --- 诊断遥测日志（仅写宿主日志，绝不发给模型）---
    budgetContext: z.boolean().volatile(),
    budgetRefreshMs: z.number().step(1).min(FIELD_SPECS.budgetRefreshMs.min).max(FIELD_SPECS.budgetRefreshMs.max).volatile(),
    // --- 界面皮肤（即时生效）---
    uiSkin: z.union(FIELD_SPECS.uiSkin.values.map((v) => z.const(v))).volatile(),
    // --- 新版本提醒（即时生效）---
    checkUpdates: z.boolean().volatile(),
    // --- 高级 / 兼容配置（需重加载生效）---
    style: z.const('reset'),
    retainRatio: z.number(),
    retainTokens: z.number().step(1).min(0),
    summarizationProvider: z.string(),
    summarizationModel: z.string(),
    maxTokens: z.number().step(1).min(1),
    modelPolicies: z.array(modelPolicy)
  })
}

/** 解析最近一次已持久化请求的路由目标。 */
export function routedTarget(session) {
  const config = session?.requestHeader?.()?.config
  if (config === undefined || config.provider.length === 0 || config.model.length === 0) return undefined
  return { provider: config.provider, model: config.model }
}

/** 解析本步生效路由（适配 DSH 0.3.0-rc.3 pre-step 的 modelSelection 模型切换参数）。 */
export function routedTargetForStep(session, modelSelection) {
  const header = session?.requestHeader?.()
  const prev = header?.config
  if (modelSelection?.provider && modelSelection?.model) {
    const switched = prev === undefined || prev.provider !== modelSelection.provider || prev.model !== modelSelection.model
    const explicitMax = modelSelection.maxTokens !== undefined
      ? modelSelection.maxTokens
      : (switched && header?.adapterDefaults?.maxTokens === true ? undefined : prev?.maxTokens)
    return {
      provider: modelSelection.provider,
      model: modelSelection.model,
      maxTokens: explicitMax
    }
  }
  if (prev === undefined || prev.provider.length === 0 || prev.model.length === 0) return undefined
  return { provider: prev.provider, model: prev.model, maxTokens: prev.maxTokens }
}

const MODEL_INFO_CACHE_TTL_MS = 30_000
const modelInfoCache = new WeakMap()

/** 同一步/短周期复用 llm.resolveModelInfo，避免 pre-step 内重复查询同一模型容量。 */
export async function resolveModelInfoCached(llm, provider, model, signal) {
  if (llm === undefined || llm === null || typeof llm.resolveModelInfo !== 'function') {
    throw new Error('llm.resolveModelInfo is unavailable')
  }
  const key = `${provider}/${model}`
  let bucket = modelInfoCache.get(llm)
  const now = Date.now()
  const hit = bucket?.get(key)
  const resolver = llm.resolveModelInfo
  if (hit !== undefined && now - hit.at < MODEL_INFO_CACHE_TTL_MS && hit.resolver === resolver) return hit.info
  const info = await resolver.call(llm, provider, model, signal)
  if (info?.context !== undefined) {
    if (bucket === undefined) {
      bucket = new Map()
      modelInfoCache.set(llm, bucket)
    }
    bucket.set(key, { info, at: now, resolver })
  }
  return info
}

/** 解析摘要调用该走哪条路由：显式配置 > 最近一次已回答路由 > 最近一次路由 > AgentOptions 对。 */
export function resolveSummaryTarget(config, agent, answeredRoute) {
  if (config?.summarizationProvider?.length > 0 && config?.summarizationModel?.length > 0) {
    return { provider: config.summarizationProvider, model: config.summarizationModel }
  }
  if (answeredRoute?.provider?.length > 0 && answeredRoute?.model?.length > 0) {
    return { provider: answeredRoute.provider, model: answeredRoute.model }
  }
  const routed = routedTarget(agent?.session)
  if (routed !== undefined) return routed
  const { provider, model } = agent?.options ?? {}
  if (provider === undefined || provider.length === 0 || model === undefined || model.length === 0) return undefined
  return { provider, model }
}

/**
 * 压缩后端主入口：封装 CodexCompactionEngine（接管 ctx.compaction）与 CodexCompactionPlugin（根锚点空载体）。
 *
 * 架构分工：
 * - lib/config.js   单一配置真相源、Schema 范围与非空白校验、uiState 共享发布
 * - lib/cache.js    Prompt Cache 状态机、平滑阻尼 calibration 校准、保活全重写熔断与 4 项指纹断链归因
 * - lib/ledger.js   任务账本引擎（单槽 auto-snapshot、trim 规范落盘、行号提示、全字段检索与跨会话备忘）
 * - lib/handoff.js  PTC tool/ptc-dispatch 适配、JSON 解包写路径、阶梯式弹性裁剪与结构化交接元数据
 * - lib/reminder.js 预算静默状态机（绝不向模型暴露数字；支持后台校准、BodyAfterPrefix 与硬缓冲强收口）
 * - lib/keeper.js   单一定时器保活、清洗推理参数、冷缓存换窗与回合尾空闲静默整理
 * - lib/tools.js    new_context（失败通知无数字脱敏）、安全锚点校验、ledger_read 与缓存化的 PTC history
 *
 * @module dsh-compact-codex
 */

import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import {
  ANCHOR_ENTRY_ID,
  DEFAULT_BUDGET_REFRESH_MS,
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_COLD_MIN_RATIO,
  DEFAULT_COLD_MIN_TOKENS,
  DEFAULT_HANDOFF_ACTIONS,
  DEFAULT_HANDOFF_FILES,
  DEFAULT_HANDOFF_TOKENS,
  DEFAULT_HEADROOM_TOKENS,
  DEFAULT_IDLE_KEEPALIVE_BUDGET,
  DEFAULT_KEEPALIVE_AFTER_MS,
  DEFAULT_KEEPALIVE_CHECK_MS,
  DEFAULT_LEDGER_TAIL_STEPS,
  DEFAULT_MAX_KEEPALIVE_FAILURES,
  DEFAULT_MIN_CACHE_READ_TOKENS,
  DEFAULT_SUMMARY_MAX_TOKENS,
  DEFAULT_THRESHOLD_RATIO,
  DEFAULT_UI_SKIN,
  FIELD_SPECS,
  HARD_BUFFER_REMINDER_TEXT,
  LEDGER_FORMAT_RULES,
  REMINDER_HEADER,
  REMINDER_SECTION,
  SOURCE_KIND,
  SYSTEM_PROMPT_ORDER,
  SYSTEM_PROMPT_RETIREMENT,
  SYSTEM_PROMPT_SECTION,
  SYSTEM_PROMPT_TEXT,
  THRESHOLD_REMINDER_TEXT,
  UI_CONFIG_FIELDS,
  UI_SKIN_OPTIONS,
  buildConfigSchema,
  extractRawSettings,
  installLiveConfig,
  isAnchorEntry,
  liveEngineSetting,
  makeLiveSetting,
  readConfigValue,
  resolveLiveConfig,
  resolveModelInfoCached,
  resolveSummaryTarget,
  routedTarget,
  sanitizeFieldValue,
  setupSharedUi,
  uiState,
  validateCrossFieldConfig,
  withReminderHeader
} from './config.js'
import { estimateAnchorLocalTokens, resetWindowCacheBaseline, resolveColdMinTokens } from './cache.js'
import { classifyEvidenceEvent, prepareAppend } from './ledger.js'
import {
  RESET_REASON_LABELS,
  allPersonRequests,
  assembleHandoff,
  buildHandoff,
  estimateTokens,
  extractPtcCalledTools,
  filePathsOf,
  invalidateDigest,
  isSelfReferentialCall,
  recentSuccessfulToolsOf,
  renderRequestTrail,
  resetSummary,
  sessionDigestOf,
  unloggedStepsOf,
  windowOf
} from './handoff.js'
import {
  armedAtSeq,
  clearSessionReminderState,
  deferredPressure,
  measureEffectiveTokens,
  registerBudgetContext as registerBudgetContextBase,
  reminderCodes,
  renderBudgetText,
  resolveBudgetSpec,
  sessionTelemetry,
  stripInjectedPluginMessages
} from './reminder.js'
import {
  cacheStateOf,
  cacheStates,
  currentCacheOptions,
  registerCacheKeeper,
  sanitizeKeepaliveConfig
} from './keeper.js'
import {
  checkAnchorOnDisk,
  historyRowsOf,
  ledgerGate,
  ledgerHomeOf,
  readHistoryRow,
  readLedger,
  registerHistoryTool,
  registerLedgerTools,
  registerNewContextTool,
  registerSystemPromptGuidance,
  safeSessionId,
  searchHistoryRows,
  writeAutoSnapshot,
  writeLedger
} from './tools.js'
import {
  DEFAULT_UPDATE_COMMAND,
  NPM_MIRROR_ORIGIN,
  NPM_MIRROR_URL,
  NPM_PACKAGE_NAME,
  NPM_PACKAGE_URL,
  NPM_REGISTRY_ORIGIN,
  NPM_REGISTRY_URL,
  NPM_VERSION_URL_PREFIX,
  UPDATE_RPC_CHANNEL,
  UPDATE_RPC_METHOD,
  buildPackageUrl,
  buildRegistryLatestUrl,
  buildUpdateCommand,
  compareSemver,
  createUpdateChecker,
  extractNpmVersionMeta,
  mergeNpmVersionSources,
  parseSemver,
  readInstalledPackageName,
  readInstalledVersion,
  registerUpdateNotifier,
  sanitizePackageUrl,
  summarizeReleaseNotes
} from './updater.js'

/** 暂存待换窗提交成功后才落盘的自动快照，避免换窗失败或收缩守卫拒绝时污染账本。 */
const pendingSnapshots = new WeakMap()
/** 暂存本次换窗的触发原因，用于写入交接信息与前端交接卡徽章；提交成功或失败后自动清理。 */
const pendingResetReasons = new WeakMap()

function markResetReason(session, reason) {
  if (session !== undefined && session !== null && typeof reason === 'string') {
    pendingResetReasons.set(session, reason)
  }
}

function clearResetReason(session) {
  if (session !== undefined && session !== null) pendingResetReasons.delete(session)
}

const CODEX_CONFIG_SCHEMA = buildConfigSchema()

function registerBudgetContext(ctx, config, options = {}) {
  return registerBudgetContextBase(ctx, config, {
    readLedger,
    cacheStateOf: (session) => cacheStates.get(session),
    cacheOptionsOf: currentCacheOptions,
    ...options
  })
}

/**
 * 按当前宿主 BasicCompactionEngine 的 Schema 能力清洗传给 super() 的基类配置：
 * - DSH 0.4+ 的 BasicCompactionEngine 默认启用 quoteTokens（会在 </compacted-summary> 后拼 <recent-messages>），
 *   对 Codex 换窗模式必须显式置 0（顶层及未显式声明 quoteTokens 的 modelPolicies 项均置 0）；
 * - DSH 0.4+ 的 BasicCompactionEngine 移除了 modelPolicies[].compactionRetries 且拒绝未知键，
 *   这里在透传给 super() 前剔除该键，同时把原始映射返回给子类 compactPressure() 继续生效；
 * - DSH 0.3.x 的 BasicCompactionEngine 不认识 quoteTokens，动态探测后不注入以保持双版本兼容。
 */
export function prepareBaseCompactionConfig(baseConfig, { initialRatio, headroomInit, maxTokens }, baseSchema = BasicCompactionEngine.Config) {
  const topDict = baseSchema?.dict
  const supportsQuoteTokens = Boolean(topDict && 'quoteTokens' in topDict)
  const policyDict = topDict?.modelPolicies?.inner?.dict
  const supportsPolicyRetries = !policyDict || 'compactionRetries' in policyDict
  const policyRetries = new Map()
  const sanitized = { ...baseConfig }
  if (Array.isArray(baseConfig.modelPolicies)) {
    sanitized.modelPolicies = baseConfig.modelPolicies.map((policy) => {
      if (!policy || typeof policy !== 'object') return policy
      if (typeof policy.provider === 'string' && typeof policy.model === 'string' && policy.compactionRetries !== undefined) {
        policyRetries.set(`${policy.provider}\0${policy.model}`, policy.compactionRetries)
      }
      const next = { ...policy }
      if (!supportsPolicyRetries) delete next.compactionRetries
      if (supportsQuoteTokens && next.quoteTokens === undefined) next.quoteTokens = 0
      return next
    })
  }
  const superConfig = {
    ...sanitized,
    thresholdRatio: initialRatio,
    headroomTokens: headroomInit,
    maxTokens,
    auto: true
  }
  if (supportsQuoteTokens && superConfig.quoteTokens === undefined) {
    superConfig.quoteTokens = 0
  }
  return { superConfig, policyRetries }
}

export class CodexCompactionEngine extends BasicCompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections']
  static Config = CODEX_CONFIG_SCHEMA

  constructor(ctx, config = {}) {
    const {
      style,
      thresholdRatio,
      headroomTokens,
      auto,
      reminderPrompt,
      ledgerTailSteps,
      newContextCooldownSteps,
      compactionRetries,
      maxOverflowRetries,
      calibrateEstimate,
      bodyAfterPrefix,
      postTurnSwitch,
      postTurnRatio,
      hardBufferRatio,
      handoffTokens,
      handoffActions,
      handoffFiles,
      coldSwitch,
      cacheTtlMs,
      coldMinTokens,
      coldMinRatio,
      keepalive,
      keepaliveAfterMs,
      minCacheReadTokens,
      idleKeepaliveBudget,
      maxConsecutiveFailures,
      checkEveryMs,
      budgetContext,
      budgetRefreshMs,
      uiSkin,
      checkUpdates,
      ...baseConfig
    } = config

    // 修复 N9：全部构造前置校验放在 super() 之前，失败时绝不残留半成品 pre-step 监听器
    const initialPrompt = readConfigValue(reminderPrompt, THRESHOLD_REMINDER_TEXT)
    if (typeof initialPrompt !== 'string' || initialPrompt.trim() === '') {
      throw new Error('dsh-compact-codex: reminderPrompt 必须是非空字符串（不能只有空白）')
    }
    if (style !== undefined && style !== 'reset') {
      throw new Error(`dsh-compact-codex: 本插件只做换窗，style 只能是 "reset"（收到 ${JSON.stringify(style)}）；需要摘要压缩请卸载本插件，用引擎自带的实现`)
    }
    const initialRatio = readConfigValue(thresholdRatio, DEFAULT_THRESHOLD_RATIO)
    if (typeof initialRatio !== 'number' || !Number.isFinite(initialRatio) || !(initialRatio > 0 && initialRatio < 1)) {
      throw new Error(`dsh-compact-codex: thresholdRatio 必须在 (0, 1) 内（收到 ${JSON.stringify(initialRatio)}）`)
    }
    const crossProblems = validateCrossFieldConfig({
      thresholdRatio: initialRatio,
      postTurnRatio,
      hardBufferRatio,
      coldMinRatio,
      cacheTtlMs,
      keepaliveAfterMs
    })
    if (crossProblems.length > 0) {
      throw new Error(`dsh-compact-codex: 配置跨字段冲突：${crossProblems.join('；')}`)
    }

    const headroomInit = sanitizeFieldValue('headroomTokens', readConfigValue(headroomTokens, DEFAULT_HEADROOM_TOKENS), DEFAULT_HEADROOM_TOKENS)
    const maxTokens = baseConfig.maxTokens ?? (headroomInit > 0 ? headroomInit : DEFAULT_SUMMARY_MAX_TOKENS)
    const { superConfig, policyRetries } = prepareBaseCompactionConfig(baseConfig, { initialRatio, headroomInit, maxTokens })
    // auto 恒传给基类 true：让自动监听器挂上，实际开关由运行期即时值 autoEnabled() 判定
    super(ctx, superConfig)
    this._modelPolicyRetries = policyRetries

    const rawSettings = {
      thresholdRatio, headroomTokens, auto, reminderPrompt, ledgerTailSteps, newContextCooldownSteps, compactionRetries, maxOverflowRetries,
      calibrateEstimate, bodyAfterPrefix, postTurnSwitch, postTurnRatio, hardBufferRatio,
      handoffTokens, handoffActions, handoffFiles,
      coldSwitch, cacheTtlMs, coldMinTokens, coldMinRatio,
      keepalive, keepaliveAfterMs, minCacheReadTokens, idleKeepaliveBudget, maxConsecutiveFailures, checkEveryMs,
      budgetContext, budgetRefreshMs,
      uiSkin,
      checkUpdates
    }
    installLiveConfig(this, this.config, rawSettings)
    // 兼容单独直接实例化引擎且恰好处于锚点行的测试场景
    setupSharedUi(ctx, rawSettings)

    registerBudgetContext(ctx, () => this.config, {
      read: this.liveSetting,
      readLedger,
      cacheStateOf: (session) => cacheStates.get(session),
      cacheOptionsOf: currentCacheOptions
    })
    registerNewContextTool(ctx, this, {
      onWindowReset: (session) => resetWindowCacheBaseline(cacheStates.get(session), session.seq),
      cacheStateOf: (session) => cacheStates.get(session),
      markResetReason,
      clearResetReason
    })
    registerLedgerTools(ctx)
    registerHistoryTool(ctx)
    registerSystemPromptGuidance(ctx)
    registerCacheKeeper(ctx, this, rawSettings, { markResetReason, clearResetReason })
  }

  /** 实时读取当前生效的交接配置（支持离线测试通过直接赋值覆盖）。 */
  get handoffOptions() {
    if (this._handoffOptionsOverride !== undefined) return this._handoffOptionsOverride
    return {
      maxTokens: liveEngineSetting(this, 'handoffTokens', DEFAULT_HANDOFF_TOKENS),
      actions: liveEngineSetting(this, 'handoffActions', DEFAULT_HANDOFF_ACTIONS),
      files: liveEngineSetting(this, 'handoffFiles', DEFAULT_HANDOFF_FILES)
    }
  }

  set handoffOptions(value) {
    this._handoffOptionsOverride = value
  }

  autoEnabled() {
    return liveEngineSetting(this, 'auto', true) !== false
  }

  /** 包装基类自动压缩监听：当运行期 auto=false 时放行基类 agent/request-finish，防止 DSH 0.4 cut 分支零压缩白重发。 */
  _registerAutomaticCompaction() {
    if (typeof super._registerAutomaticCompaction !== 'function') return
    const origOn = this.ctx.on.bind(this.ctx)
    const guardedCtx = new Proxy(this.ctx, {
      get: (target, prop, receiver) => {
        if (prop !== 'on') return Reflect.get(target, prop, receiver)
        return (event, listener, options) => {
          if (event === 'agent/request-finish') {
            return origOn(event, (payload, next) => {
              if (!this.autoEnabled()) return next()
              return listener(payload, next)
            }, options)
          }
          return origOn(event, listener, options)
        }
      }
    })
    const savedCtx = this.ctx
    this.ctx = guardedCtx
    try {
      return super._registerAutomaticCompaction()
    } finally {
      this.ctx = savedCtx
    }
  }

  /** 确认换窗提交成功后，才把自动快照安全落盘并清理旧窗口状态机与缓存基线。 */
  commitAfterCompaction(session) {
    const entries = pendingSnapshots.get(session)
    pendingSnapshots.delete(session)
    pendingResetReasons.delete(session)
    if (entries !== undefined) {
      try {
        writeLedger(session, entries)
      } catch (error) {
        console.error(`dsh-compact-codex: 换窗后自动快照落盘失败: ${String(error)}`)
      }
    }
    invalidateDigest(session)
    clearSessionReminderState(session)
    resetWindowCacheBaseline(cacheStates.get(session), session.seq)
  }

  async compactRegion(start, end, agent, signal) {
    try {
      const result = await super.compactRegion(start, end, agent, signal)
      this.commitAfterCompaction(agent.session)
      return result
    } catch (error) {
      pendingSnapshots.delete(agent.session)
      pendingResetReasons.delete(agent.session)
      throw error
    }
  }

  /** 覆写手动 /compact：沿用宿主空闲事务与原生 ManualCompactionError，并在提交成功后同步落盘快照与清理状态。 */
  async compactNow(agent, signal, sourceCommandId) {
    if (pendingResetReasons.get(agent.session) === undefined) {
      markResetReason(agent.session, 'manual')
    }
    try {
      const result = await super.compactNow(agent, signal, sourceCommandId)
      if (result !== null) {
        this.commitAfterCompaction(agent.session)
      } else {
        pendingSnapshots.delete(agent.session)
        pendingResetReasons.delete(agent.session)
      }
      return result
    } catch (error) {
      pendingSnapshots.delete(agent.session)
      pendingResetReasons.delete(agent.session)
      throw error
    }
  }

  async compactIfNeeded(agent, trigger, signal) {
    if (!this.autoEnabled()) return null
    if (trigger === 'pressure') {
      const phase = deferredPressure.get(agent.session)
      if (phase === 'await-ledger') return null
      if (!(await this.reachedThreshold(agent, signal))) return null
      if (this.pruneToolResults(agent) && !(await this.reachedThreshold(agent, signal))) return null
      const current = deferredPressure.get(agent.session)
      if (current === undefined) {
        deferredPressure.set(agent.session, 'armed')
        armedAtSeq.set(agent.session, agent.session.seq)
        return null
      }
      if (armedAtSeq.get(agent.session) === agent.session.seq) return null
      markResetReason(agent.session, 'pressure')
      return this.resetWindow(agent, signal)
    }
    if (trigger === 'context-overflow') {
      this.pruneToolResults(agent)
      markResetReason(agent.session, 'overflow')
      return this.resetWindow(agent, signal)
    }
    return super.compactIfNeeded(agent, trigger, signal)
  }

  pruneToolResults(agent) {
    const pruner = this.ctx?.get?.('toolResultPruner')
    if (pruner === undefined) return false
    pruner.pruneSession(agent.session)
    return true
  }

  async compactPressure(agent, header, signal, requireBelowThreshold) {
    if (!this.autoEnabled()) return null
    const target = header.config
    const meter = this.ctx.tokenMeter
    const state = cacheStates.get(agent.session)
    const calibrate = liveEngineSetting(this, 'calibrateEstimate', true) === true
    let measurement = meter.measure(agent.session, header)
    let used = measureEffectiveTokens(measurement, state, calibrate)
    const info = await resolveModelInfoCached(this.ctx.llm, target.provider, target.model, signal)
    if (info.context === undefined) {
      throw new Error('compaction-basic: no context capacity for ' + target.provider + '/' + target.model + '; configure contextWindow on that adapter model')
    }
    const reserved = header.config.maxTokens ?? info.defaultMaxTokens ?? 0
    const spec = resolveBudgetSpec(this.config, target, info.context.contextWindow, reserved, state)
    if (spec === undefined) {
      throw new Error('compaction-basic: ' + target.provider + '/' + target.model + ' has no pressure budget; reduce compaction headroomTokens or configure a larger adapter contextWindow')
    }
    if (used < spec.thresholdTokens) return null
    if (this.pruneToolResults(agent)) {
      measurement = meter.measure(agent.session, header)
      used = measureEffectiveTokens(measurement, state, calibrate)
      if (used < spec.thresholdTokens) return null
    }
    // 修复 N9：按路由 policy 读取 modelPolicies[].compactionRetries 覆盖值（优先读子类保留映射，兼容 DSH 0.4+ 基类剥离该键）
    const policyOverride = (this.config.modelPolicies ?? []).find((p) => p.provider === target.provider && p.model === target.model)
    const preservedRetries = this._modelPolicyRetries?.get(`${target.provider}\0${target.model}`)
    const rawRetries = preservedRetries ?? policyOverride?.compactionRetries ?? this.config.compactionRetries
    const retries = Number.isInteger(rawRetries) && rawRetries >= 0 ? rawRetries : 1
    let result = null
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      markResetReason(agent.session, 'model-switch')
      const next = await this.resetWindow(agent, signal)
      if (next === null) {
        clearResetReason(agent.session)
        if (result === null && !requireBelowThreshold) return null
        throw new Error('no safe compaction range can reduce context below target capacity')
      }
      result = next
      measurement = meter.measure(agent.session, header)
      used = measureEffectiveTokens(measurement, state, calibrate)
      if (used < spec.thresholdTokens) return result
    }
    throw new Error('compaction still above target capacity')
  }

  async resetWindow(agent, signal) {
    const session = agent.session
    if (session.requestHeader() === undefined || routedTarget(session) === undefined) return null
    const nodes = session.surface.nodes
    if (nodes.length < 2) return null
    const head = session.eventAt(nodes[0])
    const startIdx = head?.type === 'system/message' ? 1 : 0
    const endIdx = nodes.length - 1
    if (endIdx <= startIdx) return null
    return this.compactRegion(nodes[startIdx], nodes[endIdx], agent, signal)
  }

  async reachedThreshold(agent, signal) {
    const target = routedTarget(agent.session)
    if (target === undefined) return false
    try {
      const info = await resolveModelInfoCached(this.ctx.llm, target.provider, target.model, signal)
      if (info.context === undefined) return false
      const state = cacheStates.get(agent.session)
      const calibrate = liveEngineSetting(this, 'calibrateEstimate', true) === true
      const reserved = agent.session.requestHeader()?.config.maxTokens ?? info.defaultMaxTokens ?? 0
      const spec = resolveBudgetSpec(this.config, target, info.context.contextWindow, reserved, state)
      if (spec === undefined) return false
      const measurement = this.ctx.tokenMeter.measure(agent.session)
      return measureEffectiveTokens(measurement, state, calibrate) >= spec.thresholdTokens
    } catch {
      return false
    }
  }

  async summarize(_input, agent, _signal) {
    let answeredRoute
    try {
      if (this.answeredRoute !== undefined) {
        answeredRoute = (await this.answeredRoute)?.stateOf?.(agent.session) ?? undefined
      }
    } catch {}
    const options = {
      maxTokens: this.liveSetting('handoffTokens', DEFAULT_HANDOFF_TOKENS),
      actions: this.liveSetting('handoffActions', DEFAULT_HANDOFF_ACTIONS),
      files: this.liveSetting('handoffFiles', DEFAULT_HANDOFF_FILES),
      ledgerTailSteps: this.liveSetting('ledgerTailSteps', DEFAULT_LEDGER_TAIL_STEPS),
      calibrateEstimate: this.liveSetting('calibrateEstimate', true) === true
    }
    const result = resetSummary(this.config, agent, options, {
      readLedger,
      cacheState: cacheStates.get(agent.session),
      answeredRoute,
      resetReason: pendingResetReasons.get(agent.session)
    })
    if (result.pendingSnapshotEntries !== undefined) {
      pendingSnapshots.set(agent.session, result.pendingSnapshotEntries)
    } else {
      pendingSnapshots.delete(agent.session)
    }
    return {
      summary: result.summary,
      provider: result.provider,
      model: result.model,
      maxTokens: result.maxTokens
    }
  }
}

/** 内部已校验透传子类：避免外层插件执行完 Schema 后再重复校验已包装成 Volatile 的对象。 */
class PrevalidatedCodexEngine extends CodexCompactionEngine {
  static Config = undefined
}

/**
 * 默认插件入口：
 * - 在宿主层锚点行（compact-codex-client-anchor）：仅作为空载体发布 uiState 并承载 dsh.client，
 *   不实例化压缩引擎、不注册根 compaction 服务、不挂全局监听器、不启定时器（彻底根治双引擎并行）；
 * - 在 agent preset 行：挂载作用域内 CodexCompactionEngine，提供独立的 ctx.compaction。
 */
export const CodexCompactionPlugin = {
  name: 'dsh-compact-codex',
  reusable: true,
  Config: CODEX_CONFIG_SCHEMA,
  apply(ctx, config = {}) {
    if (isAnchorEntry(ctx)) {
      setupSharedUi(ctx, extractRawSettings(config))
      registerUpdateNotifier(ctx)
      return
    }
    ctx.plugin(PrevalidatedCodexEngine, config)
  }
}

export default CodexCompactionPlugin

export const __test = {
  prepareBaseCompactionConfig,
  ANCHOR_ENTRY_ID,
  DEFAULT_COLD_MIN_RATIO,
  DEFAULT_UI_SKIN,
  FIELD_SPECS,
  RESET_REASON_LABELS,
  REMINDER_HEADER,
  SYSTEM_PROMPT_ORDER,
  SYSTEM_PROMPT_RETIREMENT,
  SYSTEM_PROMPT_SECTION,
  SYSTEM_PROMPT_TEXT,
  HARD_BUFFER_REMINDER_TEXT,
  LEDGER_FORMAT_RULES,
  THRESHOLD_REMINDER_TEXT,
  withReminderHeader,
  reminderCodeOf: (session) => reminderCodes.get(session),
  deferredPressure,
  sessionTelemetry,
  clearSessionReminderState,
  stripInjectedPluginMessages,
  readConfigValue,
  sanitizeFieldValue,
  setupSharedUi,
  isAnchorEntry,
  uiState,
  UI_CONFIG_FIELDS,
  UI_SKIN_OPTIONS,
  validateCrossFieldConfig,
  makeLiveSetting,
  resolveLiveConfig,
  installLiveConfig,
  liveEngineSetting,
  resolveBudgetSpec,
  measureEffectiveTokens,
  renderBudgetText,
  registerBudgetContext,
  registerCacheKeeper,
  sanitizeKeepaliveConfig,
  resolveColdMinTokens,
  estimateAnchorLocalTokens,
  pendingResetReasons,
  cacheStates,
  cacheStateOf,
  resolveSummaryTarget,
  assembleHandoff,
  buildHandoff,
  estimateTokens,
  allPersonRequests,
  renderRequestTrail,
  filePathsOf,
  extractPtcCalledTools,
  isSelfReferentialCall,
  registerNewContextTool,
  registerLedgerTools,
  registerHistoryTool,
  registerSystemPromptGuidance,
  ledgerGate,
  readLedger,
  writeLedger,
  safeSessionId,
  checkAnchorOnDisk,
  prepareAppend,
  classifyEvidenceEvent,
  recentSuccessfulToolsOf,
  windowOf,
  historyRowsOf,
  searchHistoryRows,
  readHistoryRow,
  sessionDigestOf,
  unloggedStepsOf,
  writeAutoSnapshot,
  ledgerHomeOf,
  UPDATE_RPC_CHANNEL,
  UPDATE_RPC_METHOD,
  NPM_PACKAGE_NAME,
  NPM_REGISTRY_ORIGIN,
  NPM_MIRROR_ORIGIN,
  NPM_REGISTRY_URL,
  NPM_MIRROR_URL,
  NPM_PACKAGE_URL,
  NPM_VERSION_URL_PREFIX,
  DEFAULT_UPDATE_COMMAND,
  buildRegistryLatestUrl,
  buildPackageUrl,
  buildUpdateCommand,
  readInstalledVersion,
  readInstalledPackageName,
  parseSemver,
  compareSemver,
  sanitizePackageUrl,
  summarizeReleaseNotes,
  extractNpmVersionMeta,
  mergeNpmVersionSources,
  createUpdateChecker,
  registerUpdateNotifier
}

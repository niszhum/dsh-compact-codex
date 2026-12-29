/**
 * 预算静默状态机、后台水位计算与换窗前提醒注入。
 *
 * 核心红线：绝不向模型上下文注入任何 token 用量、百分比、剩余额度或窗口上限数字。
 * 所有诊断读数与校准倍率仅写宿主日志或供人类面板遥测使用。
 *
 * @module dsh-compact-codex/reminder
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  DEFAULT_BUDGET_REFRESH_MS,
  DEFAULT_HARD_BUFFER_RATIO,
  DEFAULT_HEADROOM_TOKENS,
  DEFAULT_POST_TURN_RATIO,
  DEFAULT_THRESHOLD_RATIO,
  HARD_BUFFER_REMINDER_TEXT,
  REMINDER_SECTION,
  SOURCE_KIND,
  THRESHOLD_REMINDER_TEXT,
  readConfigValue,
  resolveModelInfoCached,
  routedTargetForStep,
  sanitizeFieldValue,
  withReminderHeader
} from './config.js'
import { calibrateTokens, describeCache } from './cache.js'
import { recentSuccessfulToolsOf } from './handoff.js'

/** 压力触发推迟态：armed（刚让出一步、待送首张提醒）→ await-ledger（等待模型记账并换窗）。 */
export const deferredPressure = new WeakMap()
/** 进入 armed 时的会话 seq：用于识别同一步重入。 */
export const armedAtSeq = new WeakMap()
/** 每个会话的最近一条提醒观察码，变化时才写宿主日志。 */
export const reminderCodes = new WeakMap()
/** 每个会话最近一次注入提醒/日志的节流状态。 */
export const injectionStates = new WeakMap()
/** 是否已在本窗口送过后台硬缓冲强收口提醒。 */
export const hardBufferSent = new WeakMap()
/** 纯后台遥测快照（供宿主日志或面板查询，绝不进模型上下文）。 */
export const sessionTelemetry = new WeakMap()

/** 确认换窗成功后统一清空旧窗口的状态机标记。 */
export function clearSessionReminderState(session) {
  if (session === undefined || session === null) return
  deferredPressure.delete(session)
  armedAtSeq.delete(session)
  reminderCodes.delete(session)
  injectionStates.delete(session)
  hardBufferSent.delete(session)
}

/** 换窗成功后剥离同一步 pre-step 中内层提前塞进 decision.messages 的本插件旧提醒。 */
export function stripInjectedPluginMessages(decision) {
  if (!decision || !Array.isArray(decision.messages) || decision.messages.length === 0) return decision
  const filtered = decision.messages.filter((msg) => {
    const kind = msg?.source?.kind
    return kind !== SOURCE_KIND
  })
  if (filtered.length === decision.messages.length) return decision
  return { ...decision, messages: filtered }
}

/** 在提醒末尾动态附带本窗口最近可引用的成功工具编号（纯事件 #seq 与工具名，严禁含任何预算数字）。 */
function withVerifiableToolsHint(text, session) {
  const recent = recentSuccessfulToolsOf(session, 5)
  if (recent.length === 0) return text
  const list = recent.map((item) => `#${item.seq} [${item.name}]`).join(', ')
  return `${text}\nRecent verifiable tool results (for status=done evidence): ${list}.`
}

export function reportReminderCode(session, code, detail) {
  if (reminderCodes.get(session) === code) return
  reminderCodes.set(session, code)
  console.error(`dsh-compact-codex: 提醒状态码 ${code} | ${detail}`)
}

/**
 * 后台复算本路由的触发水位（主阈值、回合尾静默水位、隐式硬缓冲水位）。
 * 支持后台 BodyAfterPrefix 增量视角（按首轮实测 prefill 基线计净增长，同时受整窗硬顶钳制）。
 */
export function resolveBudgetSpec(config, target, contextWindow, reservedCompletionTokens, cacheState) {
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) return undefined
  const override = (config.modelPolicies ?? []).find((policy) => policy.provider === target.provider && policy.model === target.model)
  const thresholdRatio = override?.thresholdRatio ?? config.thresholdRatio ?? DEFAULT_THRESHOLD_RATIO
  const headroomTokens = override?.headroomTokens ?? config.headroomTokens ?? DEFAULT_HEADROOM_TOKENS
  const postTurnRatio = config.postTurnRatio ?? DEFAULT_POST_TURN_RATIO
  const hardBufferRatio = config.hardBufferRatio ?? DEFAULT_HARD_BUFFER_RATIO
  void reservedCompletionTokens
  // 对齐 DSH 0.4 compaction-pressure-trigger：压力预算仅扣除 headroomTokens，不再扣除请求输出上限。
  const pressureBudget = contextWindow - headroomTokens
  if (pressureBudget <= 0) return undefined

  let thresholdTokens = Math.floor(Math.min(contextWindow * thresholdRatio, pressureBudget))
  let postTurnTokens = Math.floor(Math.min(contextWindow * postTurnRatio, pressureBudget))
  let hardBufferTokens = hardBufferRatio > 0
    ? Math.floor(Math.min(contextWindow * hardBufferRatio, pressureBudget))
    : undefined

  const prefill = cacheState?.windowPrefillBaseline
  if (config.bodyAfterPrefix === true && typeof prefill === 'number' && prefill > 0 && prefill < pressureBudget) {
    const bodySpan = Math.max(0, pressureBudget - prefill)
    thresholdTokens = Math.floor(Math.min(prefill + bodySpan * thresholdRatio, pressureBudget))
    postTurnTokens = Math.floor(Math.min(prefill + bodySpan * postTurnRatio, pressureBudget))
    if (hardBufferRatio > 0) {
      hardBufferTokens = Math.floor(Math.min(prefill + bodySpan * hardBufferRatio, pressureBudget))
    }
  }

  if (postTurnTokens > thresholdTokens) postTurnTokens = thresholdTokens
  if (hardBufferTokens !== undefined && hardBufferTokens <= thresholdTokens) {
    hardBufferTokens = undefined
  }

  return {
    thresholdTokens,
    postTurnTokens,
    hardBufferTokens,
    pressureBudget,
    contextWindow,
    prefillBaseline: typeof prefill === 'number' ? prefill : null
  }
}

/** 计算后台有效用量：若启用 calibrateEstimate，则对本地估算（或实报基线后的未实测增量）按平滑校准比修正。 */
export function measureEffectiveTokens(measurement, cacheState, calibrate = true) {
  if (measurement === undefined || measurement === null) return 0
  const total = typeof measurement.totalTokens === 'number' ? measurement.totalTokens : 0
  if (!calibrate || cacheState?.calibration == null) return total
  if (measurement.baseline?.kind === 'usage') {
    const baseUsage = measurement.baseline.usage
    const baseExact = (baseUsage?.inputTokens ?? 0) + (baseUsage?.cacheReadTokens ?? 0) + (baseUsage?.cacheWriteTokens ?? 0)
    if (baseExact > 0 && total > baseExact) {
      const delta = total - baseExact
      return baseExact + calibrateTokens(delta, cacheState, true)
    }
    return total
  }
  return calibrateTokens(total, cacheState, true)
}

/** 仅供宿主日志与人类遥测面板使用的读数格式（绝不注入模型上下文）。 */
export function renderBudgetText(used, spec) {
  const remaining = Math.max(0, spec.thresholdTokens - used)
  const percent = ((used / spec.contextWindow) * 100).toFixed(1)
  return [
    `Context telemetry: about ${used} of ${spec.contextWindow} tokens used (${percent}%).`,
    `Threshold near ${spec.thresholdTokens} tokens; roughly ${remaining} tokens before threshold.`
  ].join('\n')
}

/**
 * 注册 pre-step 提醒监听器（绝不向模型暴露任何预算数字）。
 *
 * @param ctx - 插件 context。
 * @param config - 基类配置或其 getter。
 * @param options - 读设置回调、账本读取、缓存状态访问。
 */
export function registerBudgetContext(ctx, config, options = {}) {
  const configNow = typeof config === 'function' ? config : () => config
  const setting = (key, fallback, legacy) => {
    if (typeof options.read === 'function') return options.read(key, fallback)
    const raw = readConfigValue(legacy, fallback)
    return sanitizeFieldValue(key, raw, fallback)
  }
  const readLedgerFn = typeof options.readLedger === 'function' ? options.readLedger : () => []
  const cacheStateOf = typeof options.cacheStateOf === 'function' ? options.cacheStateOf : () => undefined
  const cacheOptionsOf = typeof options.cacheOptionsOf === 'function' ? options.cacheOptionsOf : () => ({ ttlMs: 3_600_000 })

  ctx.on('agent/pre-step', async ({ agent, signal, modelSelection }, next) => {
    const decision = await next()
    if (signal?.aborted || decision.kind === 'reject') return decision
    const target = routedTargetForStep(agent.session, modelSelection)
    if (target === undefined) return decision

    const liveAuto = setting('auto', true) !== false
    const liveDiagLog = setting('budgetContext', false, options.budgetContext) === true
    const liveRefresh = setting('budgetRefreshMs', DEFAULT_BUDGET_REFRESH_MS, options.refreshMs)
    const liveCalibrate = setting('calibrateEstimate', true) === true
    const promptSetting = setting('reminderPrompt', THRESHOLD_REMINDER_TEXT, options.reminderPrompt)
    const livePrompt = typeof promptSetting === 'string' && promptSetting.trim() !== '' ? promptSetting : THRESHOLD_REMINDER_TEXT

    // 修复 N6：resolveModelInfo 与 tokenMeter.measure 全部异常隔离，绝不打断 pre-step waterfall
    let info
    let measurement
    try {
      info = await resolveModelInfoCached(ctx.llm, target.provider, target.model, signal)
      if (info?.context === undefined) return decision
      if (signal?.aborted) return decision
      measurement = ctx.tokenMeter.measure(agent.session)
    } catch (error) {
      console.error(`dsh-compact-codex: pre-step 读取模型容量或用量失败，已跳过提醒判定: ${String(error)}`)
      return decision
    }

    const cacheState = cacheStateOf(agent.session)
    const reserved = target.maxTokens ?? info.defaultMaxTokens ?? 0
    const spec = resolveBudgetSpec(configNow(), target, info.context.contextWindow, reserved, cacheState)
    if (spec === undefined) return decision

    const used = measureEffectiveTokens(measurement, cacheState, liveCalibrate)
    const now = Date.now()

    // 更新纯后台遥测快照（仅人类/面板/宿主日志可见）
    sessionTelemetry.set(agent.session, {
      updatedAt: now,
      usedTokens: used,
      rawMeterTokens: measurement.totalTokens,
      contextWindow: spec.contextWindow,
      thresholdTokens: spec.thresholdTokens,
      postTurnTokens: spec.postTurnTokens,
      prefillBaseline: spec.prefillBaseline,
      calibrationRatio: cacheState?.calibration?.smoothedRatio ?? cacheState?.calibration?.ratio ?? null,
      cachedPrefixTokens: cacheState?.cachedPrefixTokens ?? 0,
      lastActivityAt: cacheState?.lastActivityAt ?? null,
      lastCacheBreak: cacheState?.lastCacheBreak ?? null,
      keepaliveHits: cacheState?.keepaliveHits ?? 0,
      keepaliveFullRewrites: cacheState?.keepaliveFullRewrites ?? 0
    })

    // 诊断开关（budgetContext）：仅按间隔写宿主 stderr 日志，绝不注入模型消息流
    if (liveDiagLog) {
      const diagState = injectionStates.get(agent.session) ?? { lastInjectionTime: null, lastInjectionSeq: -1, lastDiagLogTime: null }
      injectionStates.set(agent.session, diagState)
      const diagDue = liveRefresh <= 0 || diagState.lastDiagLogTime === null || now - diagState.lastDiagLogTime >= liveRefresh
      if (diagDue) {
        diagState.lastDiagLogTime = now
        const cacheLine = cacheState ? ` | ${describeCache(cacheState, cacheOptionsOf(), now)}` : ''
        console.error(`dsh-compact-codex: [遥测] ${renderBudgetText(used, spec).replace(/\n/g, ' ')}${cacheLine}`)
      }
    }

    // 修复 N6/中危 #7：auto 关闭时立即中止一切自动提醒流程并清理挂起阶段
    if (!liveAuto) {
      deferredPressure.delete(agent.session)
      armedAtSeq.delete(agent.session)
      hardBufferSent.delete(agent.session)
      return decision
    }

    const atThreshold = used >= spec.thresholdTokens
    const atHardBuffer = spec.hardBufferTokens !== undefined && spec.hardBufferTokens > spec.thresholdTokens && used >= spec.hardBufferTokens
    const phase = deferredPressure.get(agent.session)
    const reminder = phase === 'armed'

    // 阶段 await-ledger：等待模型记账并换窗
    if (phase === 'await-ledger') {
      const state = injectionStates.get(agent.session)
      if (state === undefined || state.lastInjectionSeq === agent.session.seq) return decision
      const wrote = readLedgerFn(agent.session).length > (state.reminderLedgerCount ?? 0)
      if (wrote) {
        reportReminderCode(agent.session, 'LEDGER_READY', `seq ${agent.session.seq} 账本已新增，等 new_context`)
        // 模型已记账但持续拖延不调 new_context 且涨破后台硬缓冲水位时，发一次无数字强收口指令
        if (atHardBuffer && hardBufferSent.get(agent.session) !== true) {
          hardBufferSent.set(agent.session, true)
          const urgentText = withVerifiableToolsHint(withReminderHeader(HARD_BUFFER_REMINDER_TEXT), agent.session)
          state.lastInjectionTime = now
          state.lastInjectionSeq = agent.session.seq
          reportReminderCode(agent.session, 'HARD_BUFFER_SENT', `seq ${agent.session.seq} 已触发后台硬缓冲强收口`)
          return {
            ...decision,
            messages: [...decision.messages, createUserMessage({
              content: [{ type: 'text', text: urgentText }],
              source: {
                kind: SOURCE_KIND,
                form: 'snapshot',
                sections: [{ name: REMINDER_SECTION, text: urgentText }]
              }
            })]
          }
        }
        return decision
      }
      reportReminderCode(agent.session, 'REMINDER_UNANSWERED', `seq ${agent.session.seq} 提醒已发出，账本未新增，继续提醒`)
      const useUrgent = atHardBuffer && hardBufferSent.get(agent.session) !== true
      if (useUrgent) hardBufferSent.set(agent.session, true)
      const repeatText = withVerifiableToolsHint(withReminderHeader(useUrgent ? HARD_BUFFER_REMINDER_TEXT : livePrompt), agent.session)
      state.lastInjectionTime = now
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

    // 非 await-ledger 阶段：仅在 armed 让步步或越过阈值时发送纯指令提醒（不含预算数字）
    if (!atThreshold && !reminder) return decision
    const state = injectionStates.get(agent.session) ?? { lastInjectionTime: null, lastInjectionSeq: -1, lastDiagLogTime: null }
    injectionStates.set(agent.session, state)
    if (state.lastInjectionSeq === agent.session.seq) return decision

    const text = withVerifiableToolsHint(withReminderHeader(livePrompt), agent.session)
    state.lastInjectionTime = now
    state.lastInjectionSeq = agent.session.seq
    // 修复：无论从 armed 还是 thresholdNow 进入，统一推进到 await-ledger 并记录基线账本数
    deferredPressure.set(agent.session, 'await-ledger')
    state.reminderLedgerCount = readLedgerFn(agent.session).length
    reportReminderCode(agent.session, 'REMINDER_SENT', `seq ${agent.session.seq} used ${used} threshold ${spec.thresholdTokens}`)

    return {
      ...decision,
      messages: [...decision.messages, createUserMessage({
        content: [{ type: 'text', text }],
        source: {
          kind: SOURCE_KIND,
          form: 'snapshot',
          sections: [{ name: REMINDER_SECTION, text }]
        }
      })]
    }
  }, { prepend: true })
}

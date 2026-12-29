/**
 * 缓存的冷热判断、保活决策、校准系数与断链归因诊断。
 *
 * 纯逻辑：`now` 与用量由调用方传入，不碰时钟、不调引擎。
 * 所有诊断与校准仅供后台决策、宿主日志和人类面板使用，绝不注入模型上下文。
 *
 * @module dsh-compact-codex/cache
 */

const MIN_CALIBRATION = 0.5
const MAX_CALIBRATION = 4.0
const CALIBRATION_ALPHA = 0.35
const BREAK_MIN_PREFIX = 10_000

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

/** 轻量无依赖 FNV-1a 32-bit 十六进制指纹，用于比对请求前缀是否发生变化。 */
export function hashText(text) {
  let h = 0x811c9dc5
  const s = typeof text === 'string' ? text : String(text ?? '')
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** 缓存的状态，由本插件自己观测和维护。 */
export function initialCacheState() {
  return {
    /** 最后一次真实模型响应完成（或一次成功保活）的时刻；没有基线时不保活。 */
    lastActivityAt: null,
    /** 最近一次请求的「provider 实报输入 / 本地估算」偏差与平滑校准比。 */
    calibration: null,
    /** 那次请求读到 + 写过的缓存 token：缓存前缀的规模。 */
    cachedPrefixTokens: 0,
    /** 当前窗口首轮实测 prefill 基线（用于 BodyAfterPrefix 增量视角；换窗时重置）。 */
    windowPrefillBaseline: null,
    /** 连续失败（含全重写熔断）次数；到上限就停，而不是一直重试。 */
    consecutiveFailures: 0,
    /** 两次真实请求之间已发的保活次数。 */
    idleKeepalives: 0,
    /** 本会话累计成功命中的保活次数与命中的读缓存 token 总量。 */
    keepaliveHits: 0,
    keepaliveFullRewrites: 0,
    savedReadTokens: 0,
    /** 最近一次请求指纹（用于缓存断链归因）。 */
    lastFingerprint: null,
    /** 最近一次观测到的缓存断链归因。 */
    lastCacheBreak: null,
    /** 换窗后是否仍在等待首个新窗口真实响应；为 true 时拒绝用旧 usage 锚点回填基线与校准比。 */
    awaitingFreshUsage: false,
    /** 最近一次换窗提交时的 session.seq（-1 表示尚未换窗）。 */
    lastResetAtSeq: -1,
    /** 当前 calibration 所属的 provider/model；切模型时立即重置避免串用不同 tokenizer 倍率。 */
    calibrationModelKey: null,
    /** 最近一次落盘的 assistant/message 事件序号。 */
    lastAssistantSeq: -1,
    /** 最近一次已记录缓存前缀与断链归因的 assistant/message 事件序号，防止同一条响应跨钩子重复自我比对。 */
    lastObservedUsageSeq: -1,
    /** 最近一次参与校准采样的 assistant/message 事件序号，防止同一旧 usage 重复滚入 EWMA。 */
    lastCalibratedSeq: -1,
    /** 有一次保活正在飞。必须在发出之前置上：`fire()` 是异步的。 */
    inFlight: false
  }
}

export const WAIT_REASONS = {
  disabled: '未开启',
  busy: '会话正忙',
  stopped: '已停止',
  noBaseline: '还没有基线（没有真实请求）',
  prefixTooSmall: '前缀规模低于下限',
  expired: '缓存已过期（此时保活等于整段重写，不如等真实请求）',
  budgetSpent: '本轮空闲的保活次数已用完',
  notDue: '还没到保活点'
}

/** 该不该现在保活。 */
export function decideKeepalive(state, now, config, isBusy) {
  if (!config.enabled) return { action: 'wait', reason: 'disabled' }
  if (state.consecutiveFailures >= config.maxConsecutiveFailures) {
    return { action: 'stop', reason: `连续 ${state.consecutiveFailures} 次保活失败，已停止` }
  }
  if (isBusy) return { action: 'wait', reason: 'busy' }
  if (state.lastActivityAt === null) return { action: 'wait', reason: 'noBaseline' }
  if (state.cachedPrefixTokens < config.minCacheReadTokens) return { action: 'wait', reason: 'prefixTooSmall' }

  const idle = now - state.lastActivityAt
  if (idle >= config.ttlMs) return { action: 'wait', reason: 'expired' }
  if (state.idleKeepalives >= config.idleKeepaliveBudget) return { action: 'wait', reason: 'budgetSpent' }

  const dueInMs = config.keepaliveAfterMs - idle
  if (dueInMs > 0) return { action: 'wait', reason: 'notDue', dueInMs }
  return { action: 'fire' }
}

/** 上下文是否比跟踪中的前缀小了一大截（说明会话已经换过窗口）。 */
export function hasShrunk(contextTokens, cachedPrefixTokens) {
  return typeof contextTokens === 'number' && cachedPrefixTokens > 0 && contextTokens < cachedPrefixTokens / 2
}

/** 使用平滑阻尼校准比修正本地估算 token；仅用于后台水位/交接限长，不向模型暴露。 */
export function calibrateTokens(localTokens, state, enabled = true) {
  if (!enabled || typeof localTokens !== 'number' || !Number.isFinite(localTokens) || localTokens <= 0) {
    return localTokens
  }
  const ratio = state?.calibration?.smoothedRatio ?? state?.calibration?.ratio
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0) return localTokens
  return Math.round(localTokens * clamp(ratio, MIN_CALIBRATION, MAX_CALIBRATION))
}

/**
 * 计算冷缓存换窗的生效上下文下限：取绝对下限（coldMinTokens）与模型窗口比例（contextWindow * coldMinRatio）的较大值。
 * 大窗口（如 1M）下避免仅在 100k–200k 放冷就过早静默换窗；coldMinRatio=0 或未知窗口时退回绝对下限。
 */
export function resolveColdMinTokens(coldMinTokens, coldMinRatio = 0, contextWindow = undefined) {
  const absMin = typeof coldMinTokens === 'number' && Number.isFinite(coldMinTokens)
    ? Math.max(0, Math.round(coldMinTokens))
    : 0
  if (
    typeof contextWindow === 'number'
    && Number.isFinite(contextWindow)
    && contextWindow > 0
    && typeof coldMinRatio === 'number'
    && Number.isFinite(coldMinRatio)
    && coldMinRatio > 0
  ) {
    return Math.max(absMin, Math.floor(contextWindow * coldMinRatio))
  }
  return absMin
}

/**
 * 从 tokenMeter 测量结果中还原与最近一次 provider usage 对齐的纯本地启发式估算值。
 * - surfaceDeltaTokens < 0（刚执行 tool-result-pruner 裁剪或表面缩短）时拒绝采样，防止剪前 providerInput / 剪后暴跌体积把校准比反向拉满 4.0×；
 * - 绝不把 baseline.kind==='usage' 下的 measurement.totalTokens 冒充本地估算。
 */
export function estimateAnchorLocalTokens(measurement, header) {
  if (measurement === undefined || measurement === null) {
    return { ok: false, reason: 'no_measurement', localTokens: undefined }
  }
  const delta = measurement.surfaceDeltaTokens
  if (typeof delta === 'number' && Number.isFinite(delta) && delta < 0) {
    return { ok: false, reason: 'negative_delta', localTokens: undefined }
  }
  const surface = measurement.surfaceTokens
  if (typeof surface !== 'number' || !Number.isFinite(surface) || surface <= 0) {
    return { ok: false, reason: 'missing_surface_tokens', localTokens: undefined }
  }
  const anchorSurface = typeof delta === 'number' && Number.isFinite(delta)
    ? surface - delta
    : surface
  if (!(anchorSurface > 0)) {
    return { ok: false, reason: 'non_positive_anchor', localTokens: undefined }
  }
  const toolsEst = Array.isArray(header?.tools) && header.tools.length > 0
    ? Math.ceil(JSON.stringify(header.tools).length / 4) + 4
    : 0
  return { ok: true, reason: 'ok', localTokens: anchorSurface + toolsEst }
}

/** 换窗后重置窗口级缓存基线（保留会话级校准比经验，清空旧窗 prefill 基线）。 */
export function resetWindowCacheBaseline(state, resetAtSeq) {
  if (state === undefined || state === null) return
  state.windowPrefillBaseline = null
  state.cachedPrefixTokens = 0
  state.idleKeepalives = 0
  state.awaitingFreshUsage = true
  state.lastObservedUsageSeq = -1
  state.lastCalibratedSeq = -1
  if (typeof resetAtSeq === 'number' && Number.isFinite(resetAtSeq)) {
    state.lastResetAtSeq = resetAtSeq
  }
}

/** 从 header 与消息列表构造轻量请求指纹，供断链归因比对。 */
export function fingerprintRequest(header, messages) {
  const provider = header?.config?.provider ?? ''
  const model = header?.config?.model ?? ''
  const tools = Array.isArray(header?.tools) ? header.tools : []
  const toolsSummary = tools.map((t) => {
    const name = t?.name ?? t?.function?.name ?? ''
    const desc = t?.description ?? t?.function?.description ?? ''
    const params = t?.parameters ?? t?.input_schema ?? t?.function?.parameters
    return `${name}:${desc.length}:${params ? JSON.stringify(params).length : 0}`
  }).join('|')
  let systemText = ''
  if (Array.isArray(messages)) {
    const sys = messages.filter((m) => m?.role === 'system')
    systemText = sys.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''))).join('\n')
  }
  return {
    modelKey: `${provider}/${model}`,
    toolsCount: tools.length,
    toolsHash: hashText(toolsSummary),
    systemHash: hashText(systemText),
    messageCount: Array.isArray(messages) ? messages.length : 0
  }
}

/** 对比两次请求指纹与缓存读写，给出确切的断链归因。 */
export function diagnoseCacheBreak(prevFp, curFp, prevState, usage, now, ttlMs) {
  const prevPrefix = prevState?.cachedPrefixTokens ?? 0
  if (prevPrefix < BREAK_MIN_PREFIX) return null
  const read = typeof usage?.cacheReadTokens === 'number' ? usage.cacheReadTokens : (typeof usage?.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : undefined)
  const write = typeof usage?.cacheWriteTokens === 'number' ? usage.cacheWriteTokens : (typeof usage?.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : undefined)
  if (read === undefined || write === undefined) return null
  const dropped = (read === 0 && write > 0) || (write > 0 && read < prevPrefix * 0.25)
  if (!dropped) return null

  let reason = 'upstream_evicted'
  let detail = '请求指纹未变，可能被上游侧主动回收或分片迁移'
  const idle = prevState?.lastActivityAt != null ? now - prevState.lastActivityAt : 0
  if (prevState?.lastActivityAt != null && ttlMs > 0 && idle >= ttlMs) {
    reason = 'ttl_expired'
    detail = `空闲 ${Math.round(idle / 1000)}s 超过设定 TTL ${Math.round(ttlMs / 1000)}s`
  } else if (prevFp && curFp) {
    if (prevFp.modelKey !== curFp.modelKey) {
      reason = 'model_changed'
      detail = `模型切换：${prevFp.modelKey} → ${curFp.modelKey}`
    } else if (prevFp.toolsCount !== curFp.toolsCount || prevFp.toolsHash !== curFp.toolsHash) {
      reason = 'tools_changed'
      detail = `工具定义变化（${prevFp.toolsCount} → ${curFp.toolsCount}，hash ${prevFp.toolsHash} → ${curFp.toolsHash}）`
    } else if (prevFp.systemHash !== curFp.systemHash) {
      reason = 'system_changed'
      detail = `系统提示词指纹变化（${prevFp.systemHash} → ${curFp.systemHash}）`
    } else if (curFp.messageCount < prevFp.messageCount) {
      reason = 'prefix_shortened'
      detail = `前缀消息数缩短（${prevFp.messageCount} → ${curFp.messageCount}，可能发生换窗或裁剪）`
    }
  }
  return { at: now, reason, detail, prevPrefix, read, write }
}

/** 评估一次保活调用的真实成效：全重写或命中骤降视为失败，防止继续白烧钱。 */
export function evaluateKeepaliveResult(state, usage, now) {
  const read = typeof usage?.cacheReadTokens === 'number' ? usage.cacheReadTokens : (typeof usage?.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : undefined)
  const write = typeof usage?.cacheWriteTokens === 'number' ? usage.cacheWriteTokens : (typeof usage?.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : undefined)
  const prevPrefix = state?.cachedPrefixTokens ?? 0
  const isFullRewrite = ((read === 0 || read === undefined) && typeof write === 'number' && write > 0)
    || (prevPrefix >= BREAK_MIN_PREFIX && typeof read === 'number' && typeof write === 'number' && write > 0 && read < prevPrefix * 0.25)
  if (isFullRewrite) {
    state.consecutiveFailures += 1
    state.keepaliveFullRewrites = (state.keepaliveFullRewrites ?? 0) + 1
    state.lastCacheBreak = {
      at: now,
      reason: 'keepalive_full_rewrite',
      detail: `保活未命中缓存发生重写（读 ${read ?? '未报'} / 写 ${write}），已计入失败并准备熔断`,
      prevPrefix,
      read,
      write
    }
    return { ok: false, reason: 'full_rewrite', read, write }
  }
  if (typeof read !== 'number' || read <= 0) {
    state.consecutiveFailures += 1
    return { ok: false, reason: 'uncertain', read, write }
  }
  state.lastActivityAt = now
  state.consecutiveFailures = 0
  state.keepaliveHits = (state.keepaliveHits ?? 0) + 1
  state.savedReadTokens = (state.savedReadTokens ?? 0) + read
  return { ok: true, reason: 'hit', read, write }
}

/** 记下一次 provider 用量里的缓存前缀规模、窗口首轮 prefill 基线与偏差校准比。 */
export function noteUsage(state, usage, now, meterTokens, context = {}) {
  if (state.awaitingFreshUsage === true || context.staleUsage === true) {
    if (context.fingerprint !== undefined) state.lastFingerprint = context.fingerprint
    return
  }
  const read = typeof usage?.cacheReadTokens === 'number' ? usage.cacheReadTokens : 0
  const write = typeof usage?.cacheWriteTokens === 'number' ? usage.cacheWriteTokens : 0
  const prevPrefix = state.cachedPrefixTokens ?? 0
  const usageSeq = typeof context.usageSeq === 'number' && Number.isFinite(context.usageSeq) && context.usageSeq > 0
    ? context.usageSeq
    : undefined
  const alreadyObserved = usageSeq !== undefined && state.lastObservedUsageSeq === usageSeq

  const modelKey = typeof context.modelKey === 'string' && context.modelKey !== ''
    ? context.modelKey
    : (typeof context.fingerprint?.modelKey === 'string' && context.fingerprint.modelKey !== '' ? context.fingerprint.modelKey : undefined)
  if (modelKey !== undefined && state.calibrationModelKey !== null && state.calibrationModelKey !== undefined && state.calibrationModelKey !== modelKey) {
    state.calibration = null
    state.windowPrefillBaseline = null
    state.lastCalibratedSeq = -1
    state.calibrationModelKey = modelKey
  }

  if (!alreadyObserved) {
    if (context.fingerprint !== undefined) {
      const broken = diagnoseCacheBreak(state.lastFingerprint, context.fingerprint, state, usage, now, context.ttlMs ?? 0)
      if (broken !== null) state.lastCacheBreak = broken
      state.lastFingerprint = context.fingerprint
    }
    if (read > 0 || write > 0) state.cachedPrefixTokens = read + write
    if (usageSeq !== undefined) state.lastObservedUsageSeq = usageSeq
  }
  const uncached = typeof usage?.inputTokens === 'number' ? usage.inputTokens : undefined
  const providerInput = uncached === undefined ? undefined : uncached + read + write
  const alreadyCalibrated = usageSeq !== undefined && state.lastCalibratedSeq === usageSeq
  const skipCalibration = context.skipCalibration === true || alreadyCalibrated

  if (providerInput !== undefined && providerInput > 0 && !skipCalibration) {
    // 记录本窗口首轮真实 prefill 基线（用于 BodyAfterPrefix 增量计算）
    if (state.windowPrefillBaseline === null || hasShrunk(providerInput, prevPrefix)) {
      state.windowPrefillBaseline = providerInput
    }
    if (typeof meterTokens === 'number' && meterTokens > 0) {
      const rawRatio = providerInput / meterTokens
      const clamped = clamp(rawRatio, MIN_CALIBRATION, MAX_CALIBRATION)
      const prevSmoothed = state.calibration?.smoothedRatio
      const smoothedRatio = typeof prevSmoothed === 'number'
        ? CALIBRATION_ALPHA * clamped + (1 - CALIBRATION_ALPHA) * prevSmoothed
        : clamped
      state.calibration = {
        providerInput,
        meterInput: meterTokens,
        ratio: rawRatio,
        smoothedRatio,
        at: now
      }
      if (modelKey !== undefined) state.calibrationModelKey = modelKey
      if (usageSeq !== undefined) state.lastCalibratedSeq = usageSeq
    }
  }
}

/** 记下一次真实活动：缓存 TTL 从这里起算，空闲保活预算与连续失败计数一并归零。 */
export function noteActivity(state, now, eventSeq) {
  state.lastActivityAt = now
  state.idleKeepalives = 0
  state.consecutiveFailures = 0
  if (typeof eventSeq === 'number' && Number.isFinite(eventSeq)) {
    state.lastAssistantSeq = eventSeq
  }
  if (eventSeq === undefined || state.lastResetAtSeq < 0 || eventSeq > state.lastResetAtSeq) {
    state.awaitingFreshUsage = false
  }
}

/** 供宿主日志与面板使用的只读遥测摘要（严禁注入模型上下文）。 */
export function describeCache(state, config, now) {
  if (state.lastActivityAt === null) return '缓存：还没有可判断的基线'
  const idle = now - state.lastActivityAt
  const k = (tokens) => `${Math.round(tokens / 1000)}k`
  const scale = state.calibration === null || state.calibration === undefined
    ? ''
    : '；provider 实报输入约为本地估算的 ' + state.calibration.ratio.toFixed(2) + '×'
  const breakNote = state.lastCacheBreak
    ? `；最近断链：${state.lastCacheBreak.reason}（${state.lastCacheBreak.detail}）`
    : ''
  if (idle >= config.ttlMs) {
    return `缓存：已过期（空闲 ${Math.round(idle / 1000)} 秒，超过假设的 TTL ${Math.round(config.ttlMs / 1000)} 秒）——下一次请求要整段重写，此刻换窗的缓存代价最小` + scale + breakNote
  }
  const left = Math.max(0, config.ttlMs - idle)
  return `缓存：活着（前缀约 ${k(state.cachedPrefixTokens)}，还剩约 ${Math.round(left / 1000)} 秒）` + scale + breakNote
}

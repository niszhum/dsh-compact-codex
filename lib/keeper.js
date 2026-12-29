/**
 * Prompt Cache 观测、单一定时器保活、全重写熔断、断链归因、冷缓存换窗与回合尾静默换窗。
 *
 * @module dsh-compact-codex/keeper
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_COLD_MIN_RATIO,
  DEFAULT_COLD_MIN_TOKENS,
  DEFAULT_IDLE_KEEPALIVE_BUDGET,
  DEFAULT_KEEPALIVE_AFTER_MS,
  DEFAULT_KEEPALIVE_CHECK_MS,
  DEFAULT_LEDGER_TAIL_STEPS,
  DEFAULT_MAX_KEEPALIVE_FAILURES,
  DEFAULT_MIN_CACHE_READ_TOKENS,
  DEFAULT_POST_TURN_RATIO,
  SOURCE_KIND,
  makeLiveSetting,
  resolveModelInfoCached,
  routedTarget
} from './config.js'
import {
  decideKeepalive,
  estimateAnchorLocalTokens,
  evaluateKeepaliveResult,
  fingerprintRequest,
  initialCacheState,
  noteActivity,
  noteUsage,
  resolveColdMinTokens,
  resetWindowCacheBaseline
} from './cache.js'
import { invalidateDigest, sessionDigestOf } from './handoff.js'
import { clearSessionReminderState, measureEffectiveTokens, resolveBudgetSpec, stripInjectedPluginMessages } from './reminder.js'
import { ledgerGate } from './tools.js'

/** 每个会话的缓存状态（WeakMap 随 session 生命周期自动回收）。 */
export const cacheStates = new WeakMap()

/** 获取或初始化某会话的缓存状态。 */
export function cacheStateOf(session) {
  let state = cacheStates.get(session)
  if (state === undefined) {
    state = initialCacheState()
    cacheStates.set(session, state)
  }
  return state
}

/** 剥离与 maxTokens=1 保活冲突或不必要的高开销推理/采样参数。 */
export function sanitizeKeepaliveConfig(headerConfig) {
  if (!headerConfig || typeof headerConfig !== 'object') return {}
  const {
    reasoningEffort: _r1,
    reasoning: _r2,
    thinking: _r3,
    thinkingBudget: _r4,
    budgetTokens: _r5,
    temperature: _r6,
    topP: _r7,
    topK: _r8,
    stop: _r9,
    stopSequences: _r10,
    ...clean
  } = headerConfig
  return clean
}

/** 模块级单一定时器注册表：多个 preset 实例共享同一枚保活定时器，杜绝重复轮询。 */
const activeKeepers = new Set()
let sharedTimer = null

function nextSharedDelay() {
  let minDelay = DEFAULT_KEEPALIVE_CHECK_MS
  for (const keeper of activeKeepers) {
    try {
      const period = Number(keeper.getCheckEveryMs())
      if (Number.isFinite(period) && period > 0 && period < minDelay) minDelay = period
    } catch {}
  }
  return Math.max(20, minDelay)
}

function runSharedTick() {
  sharedTimer = null
  if (activeKeepers.size === 0) return
  for (const keeper of [...activeKeepers]) {
    try { keeper.tick() } catch {}
  }
  armSharedTicker()
}

function armSharedTicker() {
  if (sharedTimer !== null || activeKeepers.size === 0) return
  sharedTimer = setTimeout(runSharedTick, nextSharedDelay())
  sharedTimer.unref?.()
}

function attachKeeperToTicker(keeper) {
  activeKeepers.add(keeper)
  // 若新加入的周期更短（例如测试传 20ms），重设以立即响应
  if (sharedTimer !== null) {
    clearTimeout(sharedTimer)
    sharedTimer = null
  }
  armSharedTicker()
  return () => {
    activeKeepers.delete(keeper)
    if (activeKeepers.size === 0 && sharedTimer !== null) {
      clearTimeout(sharedTimer)
      sharedTimer = null
    }
  }
}

/** 最新活跃实例的实时选项读取函数（供遥测日志使用）。 */
const DEFAULT_CACHE_OPTIONS_READER = () => ({
  enabled: true,
  ttlMs: DEFAULT_CACHE_TTL_MS,
  keepaliveAfterMs: DEFAULT_KEEPALIVE_AFTER_MS,
  minCacheReadTokens: DEFAULT_MIN_CACHE_READ_TOKENS,
  idleKeepaliveBudget: DEFAULT_IDLE_KEEPALIVE_BUDGET,
  maxConsecutiveFailures: DEFAULT_MAX_KEEPALIVE_FAILURES
})
let activeCacheOptionsReader = DEFAULT_CACHE_OPTIONS_READER
const activeOptionReaders = new Set()

export function currentCacheOptions() {
  return activeCacheOptionsReader()
}

/**
 * 注册缓存观测器、空闲保活器、冷缓存换窗与回合尾静默换窗。
 */
export function registerCacheKeeper(ctx, engine, config = {}, hooks = {}) {
  const watchedAgents = new Map()
  const lastLoggedBreakAt = new WeakMap()
  const postTurnInFlight = new WeakSet()
  const postTurnControllers = new Map()
  const keepaliveControllers = new Map()
  const read = typeof engine?.liveSetting === 'function'
    ? engine.liveSetting
    : makeLiveSetting(config)

  // 修复 High #1：显式将 UI 键名 keepalive/cacheTtlMs 映射到 enabled/ttlMs，绝不再无差别展开错名
  const liveOptions = () => ({
    enabled: read('keepalive', true),
    ttlMs: read('cacheTtlMs', DEFAULT_CACHE_TTL_MS),
    keepaliveAfterMs: read('keepaliveAfterMs', DEFAULT_KEEPALIVE_AFTER_MS),
    minCacheReadTokens: read('minCacheReadTokens', DEFAULT_MIN_CACHE_READ_TOKENS),
    idleKeepaliveBudget: read('idleKeepaliveBudget', DEFAULT_IDLE_KEEPALIVE_BUDGET),
    maxConsecutiveFailures: read('maxConsecutiveFailures', DEFAULT_MAX_KEEPALIVE_FAILURES),
    coldSwitch: read('coldSwitch', true),
    coldMinTokens: read('coldMinTokens', DEFAULT_COLD_MIN_TOKENS),
    coldMinRatio: read('coldMinRatio', DEFAULT_COLD_MIN_RATIO),
    checkEveryMs: read('checkEveryMs', DEFAULT_KEEPALIVE_CHECK_MS),
    ledgerTailSteps: read('ledgerTailSteps', DEFAULT_LEDGER_TAIL_STEPS),
    postTurnSwitch: read('postTurnSwitch', false),
    postTurnRatio: read('postTurnRatio', DEFAULT_POST_TURN_RATIO),
    calibrateEstimate: read('calibrateEstimate', true),
    budgetContext: read('budgetContext', false),
    auto: read('auto', true) !== false
  })
  activeOptionReaders.add(liveOptions)
  activeCacheOptionsReader = liveOptions

  const latestWindowAssistantUsage = (session, state) => {
    const events = session.snapshotEvents?.() ?? []
    const lastCmp = sessionDigestOf(session).lastCompactionSeq
    const floor = Math.max(lastCmp, state.lastResetAtSeq ?? -1)
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (ev.seq <= floor) break
      if (ev.type === 'assistant/message') {
        if (state.awaitingFreshUsage) state.awaitingFreshUsage = false
        return { usage: ev.data?.usage, seq: ev.seq }
      }
    }
    return { usage: undefined, seq: undefined }
  }

  const observe = (session, agent) => {
    if (agent !== undefined) watchedAgents.set(session, new WeakRef(agent))
    try {
      const measurement = ctx.tokenMeter?.measure(session)
      const state = cacheStateOf(session)
      const latestWin = latestWindowAssistantUsage(session, state)
      if (latestWin.seq !== undefined && latestWin.usage === undefined) return
      const meterUsage = measurement?.baseline?.kind === 'usage' ? measurement.baseline.usage : undefined
      const usage = latestWin.usage ?? meterUsage
      if (usage === undefined) return
      const measurementAligned = meterUsage === undefined || latestWin.usage === undefined || meterUsage === latestWin.usage
      const live = liveOptions()
      let header
      let fp
      try {
        header = session.requestHeader?.()
        const messages = session.deriveMessages?.()
        if (header !== undefined) fp = fingerprintRequest(header, messages)
      } catch {}
      const anchorEst = estimateAnchorLocalTokens(measurement, header)
      const usageSeq = latestWin.seq ?? (state.lastAssistantSeq > 0 ? state.lastAssistantSeq : undefined)
      noteUsage(state, usage, Date.now(), anchorEst.localTokens, {
        fingerprint: fp,
        modelKey: fp?.modelKey,
        ttlMs: live.ttlMs,
        skipCalibration: !anchorEst.ok || !measurementAligned,
        usageSeq
      })
      if (state.lastCacheBreak && lastLoggedBreakAt.get(session) !== state.lastCacheBreak.at) {
        lastLoggedBreakAt.set(session, state.lastCacheBreak.at)
        const b = state.lastCacheBreak
        console.error(`dsh-compact-codex: 缓存断链归因 [${b.reason}] ${b.detail}（原前缀 ${b.prevPrefix} → 读 ${b.read} / 写 ${b.write}）`)
      }
    } catch {}
  }

  ctx.on('agent/pre-step', ({ agent }, next) => {
    observe(agent.session, agent)
    return next()
  })

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'assistant/message') return
    const state = cacheStateOf(session)
    noteActivity(state, Date.now(), event.seq)
    observe(session)
  })

  /** 发一次保活：原样回放前缀、剥离冲突推理参数、评估全重写熔断。 */
  const fire = async (agent) => {
    const session = agent.session
    const state = cacheStateOf(session)
    if (state.inFlight) return
    let header
    try {
      header = session.requestHeader?.()
    } catch {
      return
    }
    if (header === undefined) return
    state.inFlight = true
    state.idleKeepalives += 1
    const controller = new AbortController()
    keepaliveControllers.set(session, controller)
    try {
      const messages = session.deriveMessages?.()
      if (messages === undefined) return
      const keep = [...messages, createUserMessage({ content: [{ type: 'text', text: 'OK' }], source: { kind: SOURCE_KIND } })]
      const cleanConfig = sanitizeKeepaliveConfig(header.config)
      const request = {
        ...cleanConfig,
        messages: keep,
        ...(header.tools !== undefined ? { tools: header.tools } : {}),
        ...(typeof session.toolHistory === 'function' ? { toolHistory: session.toolHistory() } : {}),
        sessionId: session.id,
        maxTokens: 1,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)])
      }
      let usage
      for await (const chunk of ctx.llm.stream(request)) {
        if (chunk?.usage !== undefined) usage = chunk.usage
      }
      if (controller.signal.aborted) return
      const outcome = evaluateKeepaliveResult(state, usage, Date.now())
      if (!outcome.ok) {
        const label = outcome.reason === 'uncertain'
          ? 'provider 未回报有效读缓存命中（视为不确定）'
          : '检测到全量重写'
        console.error(
          `dsh-compact-codex: 缓存保活${label}（第 ${state.idleKeepalives} 次，累计失败 ${state.consecutiveFailures} 次）；`
          + `读缓存 ${outcome.read ?? '未报'}、写缓存 ${outcome.write ?? '未报'} —— 已计入失败熔断，不再刷新活动时间`
        )
      } else {
        console.error(
          `dsh-compact-codex: 缓存保活已发出（第 ${state.idleKeepalives} 次）；`
          + `读缓存 ${outcome.read ?? '未报'}、写缓存 ${outcome.write ?? '未报'}`
        )
      }
    } catch (error) {
      if (controller.signal.aborted) return
      state.consecutiveFailures += 1
      console.error(`dsh-compact-codex: 缓存保活失败（第 ${state.consecutiveFailures} 次）: ${String(error)}`)
    } finally {
      if (keepaliveControllers.get(session) === controller) keepaliveControllers.delete(session)
      state.inFlight = false
    }
  }

  const schedule = (agent) => {
    const session = agent.session
    const state = cacheStateOf(session)
    if (state.inFlight) return
    const isBusy = agent.status === 'running'
    const decision = decideKeepalive(state, Date.now(), liveOptions(), isBusy)
    if (decision.action !== 'fire') return
    void fire(agent)
  }

  /** 回合尾空闲静默整理（可选开关 postTurnSwitch）：在不打断模型干活的空闲间隙完成整窗。 */
  const maybePostTurnSwitch = async (agent) => {
    const session = agent?.session
    if (session === undefined || postTurnInFlight.has(session)) return
    const live = liveOptions()
    if (!live.auto || !live.postTurnSwitch) return
    if (agent.status === 'running') return
    if (typeof engine?.compactNow !== 'function') return
    const target = routedTarget(session)
    if (target === undefined) return
    if (ledgerGate(session, live.ledgerTailSteps) !== undefined) return

    postTurnInFlight.add(session)
    const controller = new AbortController()
    postTurnControllers.set(session, controller)
    try {
      const info = await resolveModelInfoCached(ctx.llm, target.provider, target.model, controller.signal)
      if (info?.context === undefined) return
      if (controller.signal.aborted || agent.status !== 'idle') return
      const measurement = ctx.tokenMeter.measure(session)
      const state = cacheStateOf(session)
      const reserved = session.requestHeader()?.config.maxTokens ?? info.defaultMaxTokens ?? 0
      const cfg = typeof engine.config === 'object' ? engine.config : config
      const spec = resolveBudgetSpec(cfg, target, info.context.contextWindow, reserved, state)
      if (spec === undefined) return
      const used = measureEffectiveTokens(measurement, state, live.calibrateEstimate)
      if (used < spec.postTurnTokens) return
      const nodes = session.surface?.nodes ?? []
      if (nodes.length < 2) return
      const combined = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
      if (combined.aborted || agent.status !== 'idle') return
      hooks.markResetReason?.(session, 'post-turn')
      const res = await engine.compactNow(agent, combined)
      if (res !== null) {
        invalidateDigest(session)
        clearSessionReminderState(session)
        resetWindowCacheBaseline(state, session.seq)
        console.error(`dsh-compact-codex: 回合尾空闲静默换窗完成（有效用量 ${used} >= 回合尾水位 ${spec.postTurnTokens}）`)
      }
    } catch (error) {
      hooks.clearResetReason?.(session)
      console.error(`dsh-compact-codex: 回合尾空闲静默换窗跳过: ${String(error)}`)
    } finally {
      if (postTurnControllers.get(session) === controller) postTurnControllers.delete(session)
      postTurnInFlight.delete(session)
    }
  }

  const keeperHandle = {
    getCheckEveryMs: () => liveOptions().checkEveryMs,
    tick: () => {
      for (const [session, ref] of watchedAgents) {
        if (ref.deref() === undefined) watchedAgents.delete(session)
      }
      for (const ref of watchedAgents.values()) {
        const agent = ref.deref()
        if (agent !== undefined) {
          try { schedule(agent) } catch (error) {
            console.error(`dsh-compact-codex: 保活调度异常已隔离: ${String(error)}`)
          }
        }
      }
    }
  }

  const detach = () => {
    const offTicker = attachKeeperToTicker(keeperHandle)
    return () => {
      offTicker()
      for (const ctrl of keepaliveControllers.values()) { try { ctrl.abort() } catch {} }
      keepaliveControllers.clear()
      for (const ctrl of postTurnControllers.values()) { try { ctrl.abort() } catch {} }
      postTurnControllers.clear()
      watchedAgents.clear()
      activeOptionReaders.delete(liveOptions)
      if (activeCacheOptionsReader === liveOptions) {
        const remaining = [...activeOptionReaders]
        activeCacheOptionsReader = remaining.length > 0 ? remaining[remaining.length - 1] : DEFAULT_CACHE_OPTIONS_READER
      }
    }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(detach, 'dsh-compact-codex: shared keepalive ticker')
  } else {
    detach()
  }

  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') {
      observe(agent.session, agent)
      schedule(agent)
      void maybePostTurnSwitch(agent)
    } else if (agent?.session !== undefined) {
      keepaliveControllers.get(agent.session)?.abort()
      postTurnControllers.get(agent.session)?.abort()
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    if (agent?.session !== undefined) {
      keepaliveControllers.get(agent.session)?.abort()
      keepaliveControllers.delete(agent.session)
      postTurnControllers.get(agent.session)?.abort()
      postTurnControllers.delete(agent.session)
      watchedAgents.delete(agent.session)
    }
  })

  /** 冷缓存时主动换窗：不提前落盘污染账本，换窗成功后剥离同一步旧提醒。 */
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const session = agent.session
    const beforeCompaction = sessionDigestOf(session).lastCompactionSeq
    const decision = await next()
    if (signal?.aborted || decision.kind === 'reject') return decision
    const live = liveOptions()
    if (!live.auto || !live.coldSwitch) return decision
    if (sessionDigestOf(session).lastCompactionSeq !== beforeCompaction) return stripInjectedPluginMessages(decision)
    const state = cacheStateOf(session)
    if (state.lastActivityAt === null) return decision
    const idleMs = Date.now() - state.lastActivityAt
    if (idleMs < live.ttlMs) return decision
    let tokens
    try {
      const measurement = ctx.tokenMeter.measure(session)
      tokens = measureEffectiveTokens(measurement, state, live.calibrateEstimate)
    } catch {
      return decision
    }
    let contextWindow
    try {
      const target = routedTarget(session)
      if (target !== undefined && typeof ctx.llm?.resolveModelInfo === 'function') {
        const info = await resolveModelInfoCached(ctx.llm, target.provider, target.model, signal)
        if (Number.isInteger(info?.context?.contextWindow) && info.context.contextWindow > 0) {
          contextWindow = info.context.contextWindow
        }
      }
    } catch {}
    const effectiveMin = resolveColdMinTokens(live.coldMinTokens, live.coldMinRatio, contextWindow)
    if (tokens < effectiveMin) {
      if (live.budgetContext && tokens >= live.coldMinTokens && contextWindow !== undefined) {
        console.error(
          `dsh-compact-codex: 冷缓存换窗已跳过（大窗口保护：有效用量 ${tokens} < 生效下限 ${effectiveMin}`
          + ` [窗口 ${contextWindow}，绝对下限 ${live.coldMinTokens}，比例 ${Math.round(live.coldMinRatio * 100)}%]）`
        )
      }
      return decision
    }
    if (ledgerGate(session, live.ledgerTailSteps) !== undefined) return decision
    const nodes = session.surface.nodes
    const head = session.eventAt(nodes[0])
    const startIdx = head?.type === 'system/message' ? 1 : 0
    const endIdx = nodes.length - 1
    if (endIdx <= startIdx) return decision
    try {
      if (signal?.aborted) return decision
      hooks.markResetReason?.(session, 'cold-switch')
      await engine.compactRegion(nodes[startIdx], nodes[endIdx], agent, signal)
      invalidateDigest(session)
      clearSessionReminderState(session)
      resetWindowCacheBaseline(state, session.seq)
      console.error(
        `dsh-compact-codex: 冷缓存自动换窗完成（空闲 ${Math.round(idleMs / 1000)}s >= TTL ${Math.round(live.ttlMs / 1000)}s，`
        + `有效用量 ${tokens} >= 生效下限 ${effectiveMin}`
        + `${contextWindow !== undefined ? ` [窗口 ${contextWindow}，绝对下限 ${live.coldMinTokens}，比例 ${Math.round(live.coldMinRatio * 100)}%]` : ''}）`
      )
      return stripInjectedPluginMessages(decision)
    } catch (error) {
      hooks.clearResetReason?.(session)
      console.error(`dsh-compact-codex: 冷缓存换窗失败: ${String(error)}`)
      return decision
    }
  }, { prepend: true })
}

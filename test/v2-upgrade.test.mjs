/**
 * dsh-compact-codex v2.0.0 缺陷修复与六大主轴优化专项回归测试。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { existsSync, mkdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import CodexCompactionPlugin, { CodexCompactionEngine, __test } from '../lib/index.js'
import { FIELD_SPECS, buildConfigSchema, validateCrossFieldConfig } from '../lib/config.js'
import { ledgerPath } from '../lib/tools.js'
import { BACKEND_FROM, discoverPresetFiles, generatePatch, injectConfig, splitAsarPath } from '../sync-presets.mjs'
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
} from '../lib/cache.js'
import {
  appendAutoSnapshot,
  distillProjectNotes,
  renderHome,
  searchEntries,
  stampEntry,
  tasksOf,
  validateAppend
} from '../lib/ledger.js'

function withLedgerHome(fn) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-v2-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const cleanup = () => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(home, { recursive: true, force: true })
  }
  try {
    const res = fn(home)
    if (res && typeof res.then === 'function') return res.finally(cleanup)
    cleanup()
    return res
  } catch (err) {
    cleanup()
    throw err
  }
}

function scriptedSession(id) {
  const events = []
  const bySeq = new Map()
  const surfaceNodes = []
  let seq = 1
  let header = { config: { provider: 'p', model: 'm', maxTokens: 10_000 } }
  return {
    id,
    get seq() { return seq - 1 },
    set seq(v) { seq = v + 1 },
    surface: { nodes: surfaceNodes },
    push(type, data, opts = {}) {
      const ev = { type, seq: seq++, data, time: opts.time ?? (1000 + seq * 10) }
      events.push(ev)
      bySeq.set(ev.seq, ev)
      if (opts.surface !== false && (type === 'system/message' || type === 'user/message' || type === 'assistant/message' || type === 'tool/result')) {
        surfaceNodes.push(ev.seq)
      }
      return ev
    },
    eventAt: (n) => bySeq.get(Number(n)),
    snapshotEvents: () => events,
    requestHeader: () => header,
    setHeader(h) { header = h }
  }
}

function loadClientModule() {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let factory
  const fakeWindow = { __ModuleLoader__: { load(spec) { factory = spec.factory } } }
  const fakeReact = { Fragment: Symbol('Fragment'), createElement: (t, p, ...c) => ({ type: t, props: p, children: c }), useState: (v) => [typeof v === 'function' ? v() : v, () => {}], useEffect: () => {}, useRef: (v) => ({ current: v }) }
  new Function('window', source)(fakeWindow)
  return factory((id) => { if (id === 'react') return fakeReact; throw new Error('unexpected require ' + id) })
}

test('1. 根锚点行空载体：只发布 uiState，不实例化引擎、不挂监听器、不起定时器', () => {
  const saved = __test.uiState.values
  try {
    __test.uiState.values = {}
    const events = []
    const plugins = []
    const disposers = []
    const anchorCtx = {
      fiber: { entry: { options: { id: __test.ANCHOR_ENTRY_ID } } },
      on(ev, fn) { events.push(ev); return () => {} },
      plugin(p, cfg) { plugins.push({ p, cfg }) },
      effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) }
    }
    CodexCompactionPlugin.apply(anchorCtx, { cacheTtlMs: { get: () => 7_200_000 }, keepalive: { get: () => false } })
    assert.equal(plugins.length, 0, '锚点行不挂载引擎子类')
    assert.deepEqual(events, ['loader/volatile-update'], '锚点行只订阅 volatile-update')
    assert.equal(__test.uiState.values.cacheTtlMs, 7_200_000)
    assert.equal(__test.uiState.values.keepalive, false)
    for (const d of disposers) d()
    assert.deepEqual(__test.uiState.values, {}, '锚点卸载时清空 uiState，不留脏缓存')

    // 预设行正常挂载内部已校验引擎子类
    const presetPlugins = []
    const presetCtx = {
      fiber: { entry: { options: { id: 'compaction-basic' } } },
      plugin(p, cfg) { presetPlugins.push({ p, cfg }) }
    }
    CodexCompactionPlugin.apply(presetCtx, { thresholdRatio: 0.75 })
    assert.equal(presetPlugins.length, 1)
    assert.equal(presetPlugins[0].p.Config, undefined, '避免重复校验已包装为 Volatile 的 config')
  } finally {
    __test.uiState.values = saved
  }
})

test('2. 预算静默红线：开启 budgetContext=true 时仅写宿主日志与遥测，绝不向模型注入预算数字', async () => {
  await withLedgerHome(async () => {
    const session = scriptedSession('silent-budget')
    session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
    session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] })
    let handler
    const ctx = {
      on(ev, fn) { if (ev === 'agent/pre-step') handler = fn },
      llm: { resolveModelInfo: async () => ({ context: { contextWindow: 200_000 }, defaultMaxTokens: 20_000 }) },
      tokenMeter: { measure: () => ({ totalTokens: 50_000 }) }
    }
    __test.registerBudgetContext(ctx, { thresholdRatio: 0.8, headroomTokens: 0 }, {
      read: (k, fb) => (k === 'budgetContext' ? true : k === 'budgetRefreshMs' ? 0 : fb)
    })
    const logs = []
    const realErr = console.error
    console.error = (...a) => logs.push(a.join(' '))
    try {
      const decision = await handler({ agent: { session }, signal: {} }, async () => ({ kind: 'enter', messages: [] }))
      assert.equal(decision.messages.length, 0, '绝不向模型上下文注入任何预算读数')
      assert.ok(logs.some((l) => l.includes('[遥测]') && l.includes('50000')), '遥测仅写入宿主日志')
      const tele = __test.sessionTelemetry.get(session)
      assert.equal(tele.usedTokens, 50_000)
      assert.equal(tele.contextWindow, 200_000)
    } finally {
      console.error = realErr
    }
  })
})

test('3. 后台硬缓冲强收口无数字，且在 threshold===pressureBudget 时不误触', async () => {
  await withLedgerHome(async () => {
    // 3a: W=600k, headroom=150k, ratio=0.8 -> threshold=450k===pressureBudget -> hardBufferTokens 应为 undefined
    const clamped = __test.resolveBudgetSpec({ thresholdRatio: 0.8, headroomTokens: 150_000, hardBufferRatio: 0.94 }, { provider: 'p', model: 'm' }, 600_000, 150_000)
    assert.equal(clamped.thresholdTokens, 450_000)
    assert.equal(clamped.hardBufferTokens, undefined, '无缓冲余量时不误设硬缓冲点')

    // 3b: W=200k, reserved=10k, ratio=0.8 -> threshold=160k, hardBuffer=188k
    const session = scriptedSession('hard-buffer')
    session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
    session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] })
    let usedNow = 165_000
    let handler
    const ctx = {
      on(ev, fn) { if (ev === 'agent/pre-step') handler = fn },
      llm: { resolveModelInfo: async () => ({ context: { contextWindow: 200_000 }, defaultMaxTokens: 10_000 }) },
      tokenMeter: { measure: () => ({ totalTokens: usedNow }) }
    }
    __test.registerBudgetContext(ctx, { thresholdRatio: 0.8, headroomTokens: 0, hardBufferRatio: 0.94 })
    const runStep = () => handler({ agent: { session }, signal: {} }, async () => ({ kind: 'enter', messages: [] }))

    const d1 = await runStep()
    assert.equal(d1.messages.length, 1)
    assert.equal(__test.reminderCodeOf(session), 'REMINDER_SENT')

    // 模型记账后继续拖延且用量冲破 188k 硬缓冲 -> 发一次无数字强收口指令
    __test.writeLedger(session, [{ task_id: 't1', title: 'T', status: 'in_progress', text: 'ok', seq: 1, ts: Date.now(), window: 1, request_ref: 2 }])
    session.seq += 1
    usedNow = 190_000
    const d2 = await runStep()
    assert.equal(d2.messages.length, 1)
    const urgentText = d2.messages[0].content[0].text
    assert.match(urgentText, /URGENT host directive/)
    assert.doesNotMatch(urgentText, /190000|188000|200000|94%|95%/, '硬缓冲强收口绝不暴露预算数字')
    assert.equal(__test.reminderCodeOf(session), 'HARD_BUFFER_SENT')

    // 下一步不再重复轰炸硬缓冲
    session.seq += 1
    const d3 = await runStep()
    assert.equal(d3.messages.length, 0)
  })
})

test('4. new_context 消费成功后剥离同一步内层旧提醒，失败时严禁透出数字', async () => {
  await withLedgerHome(async () => {
    const session = scriptedSession('strip-old-reminder')
    session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
    session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'req '.repeat(400) }] })
    session.push('assistant/message', { message: { content: [{ type: 'text', text: 'reply '.repeat(400) }] } })
    let tool
    let preStep
    const ctx = {
      on(ev, fn) { if (ev === 'agent/pre-step') preStep = fn },
      inject(_s, cb) { cb({ tools: { register: (t) => { tool = t } } }) }
    }
    const engine = { compactRegion: async () => ({}) }
    __test.registerNewContextTool(ctx, engine)
    const agent = { session, options: {} }
    const res = await tool.execute({}, { agent })
    assert.match(res.detail, /will start/)

    // 模拟内层 pre-step 在同一轮塞了一条旧插件提醒 + 一条正常消息
    const dec = await preStep({ agent }, async () => ({
      kind: 'enter',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'keep-me' }] },
        { role: 'user', source: { kind: 'compact-codex' }, content: [{ type: 'text', text: 'stale-reminder' }] }
      ]
    }))
    assert.equal(dec.messages.length, 1)
    assert.equal(dec.messages[0].content[0].text, 'keep-me', '换窗后剥离同一步旧提醒，保留正常消息')

    // 失败场景：报错包含 token 数字，模型侧通知严禁含任何数字
    const failEngine = { compactRegion: async () => { throw new Error('estimated framed tokens 21450 >= 18200') } }
    __test.registerNewContextTool(ctx, failEngine)
    await tool.execute({}, { agent })
    const realErr = console.error
    console.error = () => {}
    try {
      const failDec = await preStep({ agent }, async () => ({ kind: 'enter', messages: [] }))
      const msg = failDec.messages[0].content[0].text
      assert.match(msg, /new_context failed/)
      assert.match(msg, /NOT reset/)
      assert.doesNotMatch(msg, /\d/, '失败通知绝不向模型泄露任何数字')
    } finally {
      console.error = realErr
    }
  })
})

test('5. liveOptions 键名修复：面板修改 keepalive 与 cacheTtlMs 立即生效于缓存引擎', async () => {
  await withLedgerHome(async () => {
    const saved = __test.uiState.values
    const disposers = []
    try {
      __test.uiState.values = {}
      const session = scriptedSession('live-keeper-keys')
      session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
      session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] })
      session.push('assistant/message', { message: { content: [{ type: 'text', text: 'working' }] } })
      let compacted = 0
      const engine = { compactRegion: async () => { compacted += 1 } }
      let preStep
      const ctx = {
        on(ev, fn) { if (ev === 'agent/pre-step') preStep = fn },
        effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
        tokenMeter: { measure: () => ({ totalTokens: 200_000 }) },
        llm: { async *stream() {} }
      }
      __test.registerCacheKeeper(ctx, engine, { coldSwitch: true, cacheTtlMs: 3_600_000, coldMinTokens: 100_000, keepalive: true })
      const state = __test.cacheStateOf(session)
      state.lastActivityAt = Date.now() - 4_000_000 // 空闲 4000s > 默认 3600s

      // 通过锚点 uiState 热改为 2 小时（7200s）：4000s < 7200s，不应冷换窗
      __test.uiState.values = { cacheTtlMs: 7_200_000 }
      await preStep({ agent: { session } }, async () => ({ kind: 'enter', messages: [] }))
      assert.equal(compacted, 0, '热改 cacheTtlMs=2h 立即生效，未过期不换窗')

      // 热改回 30 分钟（1800s）：4000s > 1800s，立即冷换窗
      __test.uiState.values = { cacheTtlMs: 1_800_000 }
      await preStep({ agent: { session } }, async () => ({ kind: 'enter', messages: [] }))
      assert.equal(compacted, 1, '热改 cacheTtlMs=30m 立即触发冷换窗')
    } finally {
      __test.uiState.values = saved
      for (const d of disposers) d()
    }
  })
})

test('6. 自动快照延迟落盘与单槽覆盖：失败不污染账本，成功才落盘且不挤占 5 个真实任务槽', async () => {
  await withLedgerHome(async () => {
    // 6a: 单槽覆盖与任务槽保护
    const realTasks = []
    for (let i = 1; i <= 5; i += 1) {
      realTasks.push(stampEntry({ task_id: 'task-' + i, title: '真实任务' + i, status: 'in_progress', text: '进度' + i, next_step: '下一步' + i, done_when: '判据' + i }, { seq: i, ts: i * 100, window: 1 }))
    }
    const snap1 = appendAutoSnapshot(realTasks, [{ seq: 10, brief: 'bash：a' }], { seq: 6, ts: 600, window: 1, through: 10, requestRef: 1 }, 1)
    const snap2 = appendAutoSnapshot(snap1.entries, [{ seq: 20, brief: 'bash：b' }], { seq: 7, ts: 700, window: 2, through: 20, requestRef: 2 }, 2)
    const autoItems = snap2.entries.filter((e) => e.task_id === 'auto-snapshot')
    assert.equal(autoItems.length, 1, '自动快照永远单槽覆盖，不滚雪球')
    assert.equal(autoItems[0].kind, 'auto')
    assert.equal(tasksOf(snap2.entries).length, 5, '自动快照不进入真实任务列表')
    const home = renderHome({ window: 3, entries: snap2.entries, requests: [] }, { maxTokens: 8000 })
    for (let i = 1; i <= 5; i += 1) assert.ok(home.includes('task-' + i), '全部 5 个真实任务完整保留')
    assert.ok(home.includes('## 系统覆盖边界（自动快照）'), '自动快照单槽独立渲染，不占真实任务位')

    // 6b: 延迟落盘——summarize 不直接写盘，compactRegion 抛错不写盘，commitAfterCompaction 才写盘
    const session = scriptedSession('deferred-snap')
    session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
    session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '任务' }] })
    session.push('assistant/message', { message: { content: [{ type: 'tool-call', id: 'c1', name: 'pwsh', arguments: '{"command":"ls"}' }] } })
    session.push('tool/result', { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] } })
    const engine = Object.create(CodexCompactionEngine.prototype)
    engine.config = { maxTokens: 65536 }
    engine.liveSetting = (_k, fb) => fb
    await engine.summarize({}, { session, options: {} })
    assert.equal(__test.readLedger(session).length, 0, 'summarize 期间绝不提前写盘污染账本')
    engine.commitAfterCompaction(session)
    assert.equal(__test.readLedger(session).length, 1, '提交成功后自动快照安全落盘')
  })
})

test('7. PTC 0.3.0-rc.2 适配 + filePathsOf 防误抓 read + 文件按最新 seq 排序', () => {
  // 混合 write 与 read 的 run_code 脚本，不能误抓后续 tools.read 的路径
  const mixedCode = JSON.stringify({
    code: 'await tools.write({ file_path: "src/written.js", content: "ok" }); await tools.read({ file_path: "src/readonly.js" }); await tools.edit({ file_path: "src/edited.js", old_string: "a", new_string: "b" });'
  })
  assert.deepEqual(__test.filePathsOf(mixedCode), ['src/written.js', 'src/edited.js'], '严禁将后续 tools.read 误抓进写文件列表')

  // tool/ptc-dispatch 写 diffs 与最新修改排序
  const session = scriptedSession('ptc-files')
  session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
  session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '改文件' }] })
  session.push('tool/ptc-dispatch', { name: 'edit', arguments: { file_path: 'a.js' }, meta: { diffs: [{ path: 'a.js' }] }, content: [] }, { surface: false })
  session.push('tool/ptc-dispatch', { name: 'edit', arguments: { file_path: 'b.js' }, meta: { diffs: [{ path: 'b.js' }] }, content: [] }, { surface: false })
  session.push('tool/ptc-dispatch', { name: 'edit', arguments: { file_path: 'a.js' }, meta: { diffs: [{ path: 'a.js' }] }, content: [] }, { surface: false })
  const built = __test.buildHandoff(session, { maxTokens: 20_000, actions: 12, files: 1 })
  assert.deepEqual(built.structured.files.map((f) => f.path), ['a.js'], 'a.js 再次修改后刷新到末尾，裁剪保留 1 项时保住最新改动的 a.js')
})

test('8. 六档阶梯式弹性裁剪：偏紧预算下渐进收缩而非整段砍空', () => {
  const session = scriptedSession('tiered-trim')
  session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
  session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '起点任务' }] })
  for (let i = 1; i <= 15; i += 1) {
    session.push('assistant/message', { message: { content: [{ type: 'tool-call', id: 'id' + i, name: 'write', arguments: JSON.stringify({ file_path: 'dir/file-' + i + '.js', content: 'x' }) }] } })
    session.push('tool/result', { message: { toolCallId: 'id' + i, content: [{ type: 'text', text: 'ok '.repeat(30) }] }, meta: { diffs: [{ path: 'dir/file-' + i + '.js' }] } })
  }
  session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '最新请求' }] })
  const full = __test.buildHandoff(session, { maxTokens: 20_000, actions: 12, files: 12 })
  assert.equal(full.structured.version, 2)
  assert.equal(full.structured.actions.length, 12)
  // 设一个中间档预算：放不下全部 12 动作+12 文件，但放得下收缩后的 6 或 3 动作
  const fullTokens = __test.estimateTokens(full.text)
  const mid = __test.buildHandoff(session, { maxTokens: Math.max(400, fullTokens - 220), actions: 12, files: 12 })
  assert.ok(mid.structured.actions.length > 0 && mid.structured.actions.length < 12, '阶梯收缩保留最新部分动作，而非直接归零')
  assert.ok(mid.structured.files.length > 0 && mid.structured.files.length <= 12, '阶梯收缩保留最新文件工作集')
})

test('9. historyRowsOf 支持 tool/ptc-dispatch 且追加事件走增量索引', () => {
  const session = scriptedSession('ptc-history')
  session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
  session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '排查' }] })
  session.push('tool/ptc-dispatch', { name: 'grep', arguments: { pattern: 'needle', path: 'lib/index.js' }, content: [{ type: 'text', text: 'hit line 42' }] }, { surface: false })
  const rows1 = __test.historyRowsOf(session)
  assert.equal(rows1.length, 2)
  assert.equal(rows1[1].tool, 'grep')
  assert.equal(rows1[1].path, 'lib/index.js')
  // 同 seq 返回同一数组引用（O(1) 缓存命中）
  assert.strictEqual(__test.historyRowsOf(session), rows1)
  // 追加新事件：增量追加到同一 rows 数组
  session.push('tool/ptc-dispatch', { name: 'edit', arguments: { file_path: 'lib/cache.js' }, meta: { diffs: [{ path: 'lib/cache.js' }] }, content: [{ type: 'text', text: 'patched' }] }, { surface: false })
  const rows2 = __test.historyRowsOf(session)
  assert.strictEqual(rows2, rows1, '增量追加复用既有行数组，不从头全量重扫')
  assert.equal(rows2.length, 3)
  const searched = __test.searchHistoryRows(rows2, { tool_name: 'edit', path: 'cache.js' })
  assert.match(searched, /lib\/cache\.js/)
})

test('10. 磁盘锚点安全边界（禁越界/超大文件）与行号纠错提示 + 空白字段拦截', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-anchor-'))
  try {
    const f = join(dir, 'demo.js')
    writeFileSync(f, ['const alpha = 1', 'function dup() {}', 'const beta = 2', 'function dup() {}', 'export const uniqueToken = 99'].join('\n'), 'utf8')
    assert.equal(__test.checkAnchorOnDisk({ path: f, match: 'uniqueToken = 99' }, [dir]).status, 'ok')
    const amb = __test.checkAnchorOnDisk({ path: f, match: 'function dup() {}' }, [dir])
    assert.equal(amb.status, 'ambiguous')
    assert.deepEqual(amb.lines, [2, 4], '重复命中给出精确行号')
    const miss = __test.checkAnchorOnDisk({ path: f, match: 'export const uniqueToken = 100' }, [dir])
    assert.equal(miss.status, 'no-match')
    assert.ok(miss.hints.some((h) => h.line === 5), '未命中给出最相近行号提示')
    const out = __test.checkAnchorOnDisk({ path: resolve(dir, '..', 'outside.txt'), match: 'x' }, [dir])
    assert.equal(out.status, 'outside-workspace', '拦截允许根目录之外的任意路径探测')

    // validateAppend 校验空白字段与行号提示透出
    const probs1 = validateAppend({ task_id: '   ', title: '   ', status: 'in_progress', text: '   ' }, {})
    assert.ok(probs1.length >= 3, '空白 task_id / title / text 均被拒绝')
    const prep2 = __test.prepareAppend({ task_id: 't1', title: 'T', status: 'in_progress', text: 'x', next_step: 'n', anchors: [{ path: f, match: 'function dup() {}' }] }, {
      checkAnchor: (a) => __test.checkAnchorOnDisk(a, [dir])
    })
    assert.deepEqual(prep2.problems, [], 'ambiguous 锚点降级保留，不再整条拒收')
    assert.ok(prep2.notices.some((p) => p.includes('L2、L4')), 'ambiguous 提示在 notices 中包含具体命中行号')
    assert.deepEqual(prep2.normalized.anchors[0].lines, [2, 4], '保留的 ambiguous 锚点记录命中行号')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('11. ledger_read 全字段检索（done_when/anchors/evidence/superseded_by）与 notes 经验备忘', () => {
  const e1 = stampEntry({
    task_id: 't-cache', title: '缓存校准', status: 'done', text: '完成 EWMA 平滑校准',
    done_when: 'calibration 夹紧在 0.5 到 4.0', evidence: [777],
    anchors: [{ path: 'D:/proj/lib/cache.js', match: 'CALIBRATION_ALPHA', note: '阻尼系数位置' }]
  }, { seq: 1, ts: 100, window: 1 })
  const e2 = stampEntry({ task_id: 't-old', title: '旧方案', status: 'superseded', text: '放弃', superseded_by: 't-cache-v2' }, { seq: 2, ts: 200, window: 1 })
  assert.equal(searchEntries([e1, e2], '0.5 到 4.0').length, 1, '命中 done_when')
  assert.equal(searchEntries([e1, e2], 'CALIBRATION_ALPHA').length, 1, '命中 anchors.match')
  assert.equal(searchEntries([e1, e2], '阻尼系数位置').length, 1, '命中 anchors.note')
  assert.equal(searchEntries([e1, e2], '777').length, 1, '命中 evidence')
  assert.equal(searchEntries([e1, e2], 't-cache-v2').length, 1, '命中 superseded_by')
  const notes = distillProjectNotes([e1, e2])
  assert.match(notes, /只读参考/)
  assert.match(notes, /\*\*不是\*\*可执行指令/)
  assert.match(notes, /缓存校准/)
})

test('12. EWMA 平滑 calibration 校准与 BodyAfterPrefix 增量水位视角', () => {
  const st = initialCacheState()
  noteUsage(st, { inputTokens: 100_000, outputTokens: 200 }, 1000, 50_000) // 2.0x
  assert.equal(st.calibration.smoothedRatio, 2.0)
  assert.equal(st.windowPrefillBaseline, 100_000)
  // 第二次极端 10x 被夹紧到 4.0，EWMA 平滑: 0.35*4.0 + 0.65*2.0 = 2.7
  noteUsage(st, { inputTokens: 500_000, outputTokens: 200 }, 2000, 50_000)
  assert.ok(Math.abs(st.calibration.smoothedRatio - 2.7) < 1e-6)
  // measureEffectiveTokens 启用校准时放大未实测估算
  assert.equal(__test.measureEffectiveTokens({ totalTokens: 10_000 }, st, true), 27_000)
  assert.equal(__test.measureEffectiveTokens({ totalTokens: 10_000 }, st, false), 10_000)
  // BodyAfterPrefix：prefill=100k, window=400k, headroom=50k -> pressureBudget=350k, bodySpan=250k -> 100k + 250k*0.8 = 300k
  const st2 = initialCacheState()
  st2.windowPrefillBaseline = 100_000
  const spec = __test.resolveBudgetSpec({ thresholdRatio: 0.8, headroomTokens: 50_000, bodyAfterPrefix: true }, { provider: 'p', model: 'm' }, 400_000, 50_000, st2)
  assert.equal(spec.thresholdTokens, 300_000)
  assert.equal(spec.prefillBaseline, 100_000)
})

test('13. 保活参数清洗 + 全重写熔断 + 4 项指纹断链归因', () => {
  // 清洗冲突推理参数
  const clean = __test.sanitizeKeepaliveConfig({ provider: 'p', model: 'm', reasoningEffort: 'high', thinking: { enabled: true }, thinkingBudget: 8000, temperature: 0.7, baseUrl: 'https://x' })
  assert.deepEqual(clean, { provider: 'p', model: 'm', baseUrl: 'https://x' })

  // 保活全重写熔断（cacheRead=0, cacheWrite>0 -> 判失败、不刷新 lastActivityAt）
  const st = initialCacheState()
  noteActivity(st, 1000)
  st.cachedPrefixTokens = 120_000
  const bad1 = evaluateKeepaliveResult(st, { cacheReadTokens: 0, cacheWriteTokens: 120_000, inputTokens: 50 }, 5000)
  assert.equal(bad1.ok, false)
  assert.equal(bad1.reason, 'full_rewrite')
  assert.equal(st.lastActivityAt, 1000, '全重写绝不刷新 lastActivityAt')
  assert.equal(st.consecutiveFailures, 1)
  const bad2 = evaluateKeepaliveResult(st, { cacheReadTokens: 0, cacheWriteTokens: 120_000, inputTokens: 50 }, 6000)
  assert.equal(st.consecutiveFailures, 2)
  const dec = decideKeepalive(st, 7000, { enabled: true, ttlMs: 3_600_000, keepaliveAfterMs: 1000, minCacheReadTokens: 40_000, idleKeepaliveBudget: 3, maxConsecutiveFailures: 2 }, false)
  assert.equal(dec.action, 'stop', '触达连续失败上限后熔断停发')

  // 4 项指纹断链归因：tools 列表变化导致命中率归零
  const stBreak = initialCacheState()
  const fp1 = fingerprintRequest({ config: { provider: 'p', model: 'm' }, tools: [{ name: 'a' }] }, [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }])
  noteUsage(stBreak, { cacheReadTokens: 100_000, cacheWriteTokens: 0, inputTokens: 1000 }, 10_000, 100_000, { fingerprint: fp1, ttlMs: 3_600_000 })
  const fp2 = fingerprintRequest({ config: { provider: 'p', model: 'm' }, tools: [{ name: 'a' }, { name: 'b' }] }, [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }])
  noteUsage(stBreak, { cacheReadTokens: 0, cacheWriteTokens: 105_000, inputTokens: 1000 }, 20_000, 105_000, { fingerprint: fp2, ttlMs: 3_600_000 })
  assert.equal(stBreak.lastCacheBreak?.reason, 'tools_changed', '精准归因为工具列表变动')
})

test('14. 回合尾静默整理（postTurnSwitch）：idle + 越过 postTurnRatio + 账本过 gate 才触发', async () => {
  await withLedgerHome(async () => {
    const disposers = []
    try {
      const session = scriptedSession('post-turn')
      session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
      session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '干活' }] })
      session.push('assistant/message', { message: { content: [{ type: 'text', text: '完了' }] } })
      let statusHandler
      let compactNowCalls = 0
      const engine = { config: { thresholdRatio: 0.8, headroomTokens: 0, postTurnRatio: 0.7 }, compactNow: async () => { compactNowCalls += 1; return {} } }
      const ctx = {
        on(ev, fn) { if (ev === 'agent/status') statusHandler = fn },
        effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
        llm: { resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 10_000 }) },
        tokenMeter: { measure: () => ({ totalTokens: 75_000 }) }
      }
      __test.registerCacheKeeper(ctx, engine, { postTurnSwitch: true, postTurnRatio: 0.7, auto: true })
      // 1. 账本只有旧记录（未过 gate）-> 不静默换窗
      __test.writeLedger(session, [{ task_id: 'old', title: '旧', status: 'in_progress', text: 'x', seq: 1, ts: 1, window: 1, request_ref: 1 }])
      statusHandler({ agent: { session, status: 'idle' }, status: 'idle' })
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(compactNowCalls, 0, '账本未过 gate 时回合尾不静默换窗')
      // 2. 账本新鲜过 gate -> 回合尾 idle 触发 compactNow
      __test.writeLedger(session, [{ task_id: 'new', title: '新', status: 'in_progress', text: 'x', seq: 2, ts: Date.now() + 99999, window: 1, request_ref: 2, through: session.seq }])
      statusHandler({ agent: { session, status: 'idle' }, status: 'idle' })
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(compactNowCalls, 1, '回合尾 idle 且过 gate 时自动静默换窗')
    } finally {
      for (const d of disposers) d()
    }
  })
})

test('15. 构造前置校验拦截非法值且不残留监听 + modelPolicies.compactionRetries 生效', async () => {
  let listeners = 0
  const ctx = { on() { listeners += 1 } }
  assert.throws(() => new CodexCompactionEngine(ctx, { thresholdRatio: 1.5 }), /thresholdRatio 必须在 \(0, 1\) 内/)
  assert.throws(() => new CodexCompactionEngine(ctx, { thresholdRatio: 0 }), /thresholdRatio 必须在 \(0, 1\) 内/)
  assert.throws(() => new CodexCompactionEngine(ctx, { style: 'summary' }), /style 只能是 "reset"/)
  assert.equal(listeners, 0, '前置校验在 super() 前抛错，零残留监听')

  // modelPolicies[].compactionRetries = 2 覆盖全局 0 -> 允许最多 3 次 resetWindow 尝试
  const engine = Object.create(CodexCompactionEngine.prototype)
  engine.config = { thresholdRatio: 0.8, headroomTokens: 0, compactionRetries: 0, modelPolicies: [{ provider: 'p', model: 'm', compactionRetries: 2 }] }
  let used = 95_000
  let attempts = 0
  engine.ctx = {
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 10_000 }) },
    tokenMeter: { measure: () => ({ totalTokens: used }) }
  }
  engine.resetWindow = async () => {
    attempts += 1
    if (attempts >= 3) used = 10_000
    return { ok: attempts }
  }
  const res = await engine.compactPressure({ session: {} }, { config: { provider: 'p', model: 'm', maxTokens: 10_000 } }, undefined, true)
  assert.equal(attempts, 3, '按路由 policy 生效 2 次重试（共 3 次尝试）')
  assert.deepEqual(res, { ok: 3 })
})

test('16. 客户端加固：防普通消息劫持、surfaceOp 对象兼容、parseHandoff 仅停真实 footer、失败动作与 CFG_SPECS 对齐', () => {
  const mod = loadClientModule()
  const t = mod.__test
  // 普通用户粘贴含 <compacted-summary> 的消息不能被劫持成桥接交接卡
  const fakeUserMsg = { type: 'user/message', seq: 10, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '<compacted-summary>hi</compacted-summary>' }] } }
  assert.equal(t.handoffDefinition.match(fakeUserMsg), null, '绝不劫持普通用户消息')

  // 真实 compact-checkpoint 与 0.3.0-rc.3 surfaceOp 对象形态均可正常接管
  const realCheckpoint = {
    type: 'user/message', seq: 11,
    data: {
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: '<compacted-summary># 上下文交接\n\n## 最新请求（原话）\n- `#9` 真实文本请求</compacted-summary>' }]
    }
  }
  const matched = t.handoffDefinition.match(realCheckpoint)
  assert.ok(matched !== null)
  const state = t.handoffDefinition.start({}, { event: realCheckpoint })
  assert.equal(state.structured, undefined, '已移除未接线死路径 source.handoff')
  const viewNode = t.handoffDefinition.buildViewNode({ key: 'k', id: '11', state })
  assert.equal(viewNode.data.summary, '#9 真实文本请求')

  const rc3ReplaceEvent = {
    type: 'user/message', seq: 12,
    surfaceOp: { op: 'replace', range: [1, 10] },
    data: { content: [{ type: 'text', text: '<compacted-summary># 上下文交接</compacted-summary>' }] }
  }
  assert.ok(t.handoffDefinition.match(rc3ReplaceEvent) !== null, '兼容 0.3.0-rc.3 对象形态 surfaceOp.op === replace')

  // parseHandoff：账本/回复里的普通 --- 必须保留，不能截断后续段落；仅停在真实 HANDOFF_FOOTER 的 --- 之前
  const sample = [
    '# 上下文交接',
    '## 最新请求（原话）',
    '- `#5` 继续',
    '## 进行中 / 受阻的任务',
    '- **demo**：说明里自带分割线',
    '---',
    '分割线后的补充细节',
    'Ledger format: anchors use absolute paths.',
    '## 最近的动作（旧 → 新，按 #编号 用 history 查完整输出）',
    '- `#8` **pwsh** npm test（失败）：AssertionError: failed',
    '## 任务起点（首个请求，原话）',
    '- `#1` 起点',
    '---',
    '继续之前先确认三件事：底部收尾指令不应该被吞进任务起点。'
  ].join('\n')
  const parsed = t.parseHandoff(sample)
  assert.match(parsed.rules, /^Ledger format:/)
  const ledgerSec = t.pickSection(parsed.sections, '进行中')
  assert.ok(ledgerSec.lines.includes('---'), '账本正文里的 --- 保留')
  assert.ok(ledgerSec.lines.includes('分割线后的补充细节'), '账本正文 --- 之后内容不丢')
  const actionsSec = t.pickSection(parsed.sections, '最近的动作')
  assert.ok(actionsSec !== null, '正文 --- 不会截断后续动作段')
  const acts = t.parseActions(actionsSec)
  assert.equal(acts.length, 1)
  assert.equal(acts[0].isError, true, '解析并保留失败标记')
  assert.equal(acts[0].text, 'npm test：AssertionError: failed', '同时保留 input 与 head')
  const originSec = t.pickSection(parsed.sections, '任务起点')
  assert.ok(originSec !== null, '任务起点段完好')
  assert.ok(!originSec.lines.join('\n').includes('继续之前先确认三件事'), '--- 之后的 footer 不再污染任务起点')

  // 全局 CSS 精准限定，仅隐藏紧邻 .ccc_root 且含 data-compaction-seq 的重复行（1-3 层容器）
  const css = t.CSS
  assert.ok(!css.includes('\n[class*="compactionRow"]{display:none!important}'), '移除全局隐藏官方压缩行')
  assert.ok(css.includes('*:has(> .ccc_root) + *:has([class*="compactionRow"] [data-compaction-seq])'), '仅隐藏带 data-compaction-seq 的紧邻重复行')
  assert.ok(css.includes('*:has(> * > * > .ccc_root) + *:has([class*="compactionRow"] [data-compaction-seq])'), '支持三层包装容器')

  // 前端 CFG_SPECS 与后端 FIELD_SPECS 27 项完全深度相等
  assert.deepStrictEqual(t.CFG_SPECS, FIELD_SPECS, '前端 CFG_SPECS 必须与后端 FIELD_SPECS 100% 一致')

  // 全部 19 个数值控件均配备无损精确数值直输框
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  for (const [field, spec] of Object.entries(FIELD_SPECS)) {
    if (spec.type !== 'number' && spec.type !== 'integer') continue
    const idx = src.indexOf("field: '" + field + "'")
    assert.ok(idx > 0, '找到字段 ' + field)
    const slice = src.slice(idx, idx + 520)
    assert.ok(slice.includes('exactValue:'), field + ' 必须配备无损精确数值直输框')
  }
  assert.ok(src.includes('chat · 不替换'), '配置面板显式标明不替换纯聊天模式 preset-chat')
})

test('17. P1-1 安全边界：checkAnchorOnDisk 用 realpath 封堵 symlink/junction 越界读取', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-anchor-root-'))
  const outside = mkdtempSync(join(tmpdir(), 'dsh-anchor-out-'))
  try {
    const secret = join(outside, 'secret.txt')
    writeFileSync(secret, 'TOP_SECRET_TOKEN_XYZ\n', 'utf8')
    const linkDir = join(root, 'linked-outside')
    symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
    const escapePath = join(linkDir, 'secret.txt')
    const res = __test.checkAnchorOnDisk({ path: escapePath, match: 'TOP_SECRET_TOKEN_XYZ' }, [root])
    assert.equal(res.status, 'outside-workspace', '指向工作区外的 junction/symlink 必须被拦截')

    const insideFile = join(root, 'inside.txt')
    writeFileSync(insideFile, 'SAFE_UNIQUE_ANCHOR\n', 'utf8')
    const okRes = __test.checkAnchorOnDisk({ path: insideFile, match: 'SAFE_UNIQUE_ANCHOR' }, [root])
    assert.equal(okRes.status, 'ok', '工作区内真实文件锚点正常通过')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('18. P1-2 动作回查闭环：交接动作 #seq 指向 tool/result 且 history 可读 input', () => {
  const session = scriptedSession('action-seq-loop')
  session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
  session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '排查测试' }] })
  const aSeq = session.push('assistant/message', {
    message: {
      content: [
        { type: 'tool-call', id: 'c1', name: 'read', arguments: JSON.stringify({ file_path: 'a.js' }) },
        { type: 'tool-call', id: 'c2', name: 'pwsh', arguments: JSON.stringify({ command: 'npm test' }) }
      ]
    }
  }).seq
  const r1Seq = session.push('tool/result', { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'line 1' }] } }).seq
  const r2Seq = session.push('tool/result', { message: { toolCallId: 'c2', isError: true, content: [{ type: 'text', text: 'boom' }] } }).seq

  const built = __test.buildHandoff(session, { maxTokens: 20_000, actions: 12, files: 12 })
  assert.deepEqual(built.structured.actions.map((a) => a.seq), [r1Seq, r2Seq], '多 tool-call 动作各自指向对应的 tool/result seq')
  assert.notEqual(built.structured.actions[0].seq, aSeq)

  const rows = __test.historyRowsOf(session)
  const in1 = __test.readHistoryRow(rows, { seq: r1Seq, field: 'input' })
  const in2 = __test.readHistoryRow(rows, { seq: r2Seq, field: 'input' })
  const inAssistant = __test.readHistoryRow(rows, { seq: aSeq, field: 'input' })
  assert.ok(in1.includes('a.js'), '按动作 #seq 回查 tool/result input 命中入参')
  assert.ok(in2.includes('npm test'), '按第二个动作 #seq 回查 input 命中入参')
  assert.ok(inAssistant.includes('npm test') && inAssistant.includes('a.js'), '纯 tool-call 的 assistant/message 同样可按 input 回查')
})

test('19. P1-3 auto:false 拦截模型切换 compactPressure，且 pre-step 感知 modelSelection', async () => {
  const engine = Object.create(CodexCompactionEngine.prototype)
  engine.config = { auto: false, thresholdRatio: 0.8, headroomTokens: 0 }
  let resetCalls = 0
  engine.resetWindow = async () => { resetCalls += 1; return { ok: true } }
  const res = await engine.compactPressure({ session: {} }, { config: { provider: 'p', model: 'm', maxTokens: 1000 } }, undefined, true)
  assert.equal(res, null, 'auto=false 时模型切换 compactPressure 必须直接放过')
  assert.equal(resetCalls, 0)

  // pre-step 传入 modelSelection 切换到大窗口模型时，按新模型容量判定，不拿旧小模型误触提醒
  const hooks = new Map()
  const ctx = {
    on: (name, fn) => hooks.set(name, fn),
    llm: {
      resolveModelInfo: async (_p, m) => m === 'big' ? { context: { contextWindow: 400_000 }, defaultMaxTokens: 10_000 } : { context: { contextWindow: 100_000 }, defaultMaxTokens: 10_000 }
    },
    tokenMeter: { measure: () => ({ totalTokens: 90_000 }) }
  }
  const session = scriptedSession('model-selection-switch')
  session.setHeader({ config: { provider: 'p', model: 'small', maxTokens: 10_000 } })
  __test.registerBudgetContext(ctx, () => ({ auto: true, thresholdRatio: 0.8, headroomTokens: 0 }), { engine: { autoEnabled: () => true } })
  const preStep = hooks.get('agent/pre-step')
  const decision = await preStep({ agent: { session }, signal: undefined, modelSelection: { provider: 'p', model: 'big' } }, async () => ({ kind: 'continue', messages: [] }))
  assert.equal(decision.messages.length, 0, '切换到 400k 模型后 90k 远未到阈值，不误发提醒')
})

test('20. P1-4 换窗后阻断旧 usage 锚点回填，防止污染校准比与缓存基线', () => {
  const state = initialCacheState()
  noteUsage(state, { inputTokens: 20_000, cacheReadTokens: 150_000 }, 1000, 100_000)
  const ratioBefore = state.calibration.smoothedRatio
  assert.ok(ratioBefore > 1.5)

  // 换窗后重置基线，记录换窗代际 seq=55
  resetWindowCacheBaseline(state, 55)
  assert.equal(state.awaitingFreshUsage, true)
  assert.equal(state.lastResetAtSeq, 55)

  // 新窗首个 pre-step 收到换窗前的旧 usage（awaitingFreshUsage 为 true），必须跳过不污染
  noteUsage(state, { inputTokens: 20_000, cacheReadTokens: 150_000 }, 2000, 5_000, { staleUsage: true })
  assert.equal(state.calibration.smoothedRatio, ratioBefore, '旧 usage 不得拉歪校准比')
  assert.equal(state.windowPrefillBaseline, null, '旧 usage 不得假回填首轮 prefill 基线')
  assert.equal(state.cachedPrefixTokens, 0, '旧 usage 不得假回填缓存前缀')
  assert.equal(state.awaitingFreshUsage, true)

  // 收到换窗后首个真实响应（atSeq=60 > 55）恢复正常观测
  noteActivity(state, 3000, 60)
  noteUsage(state, { inputTokens: 6_000, cacheReadTokens: 0 }, 3000, 5_000)
  assert.equal(state.awaitingFreshUsage, false)
  assert.equal(state.windowPrefillBaseline, 6_000)
})

test('21. P1-5 & P3-9 sync-presets 动态发现、显式排除 chat.patch.yml、安全合并 config、防改名静默与 ASAR 直读', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sync-'))
  try {
    mkdirSync(join(dir, 'presets'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      version: '0.3.0-rc.3',
      dsh: { bundle: { patch: ['./presets/standard.patch.yml', './presets/chat.patch.yml'] } }
    }), 'utf8')
    const makePreset = (id, backend) => [
      '- insert:',
      `    - id: ${id}`,
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        plugins:',
      '          - id: compaction',
      `            name: ${backend}`,
      '            config:',
      '              thresholdRatio: 0.75'
    ].join('\n')
    writeFileSync(join(dir, 'presets/standard.patch.yml'), makePreset('preset-standard', BACKEND_FROM), 'utf8')
    writeFileSync(join(dir, 'presets/chat.patch.yml'), makePreset('preset-chat', BACKEND_FROM), 'utf8')

    const discovered = discoverPresetFiles(dir)
    assert.deepEqual(discovered.included, ['standard.patch.yml'])
    assert.deepEqual(discovered.excluded, ['chat.patch.yml'])

    const gen = generatePatch({ webAppDir: dir, injected: { style: 'reset', thresholdRatio: 0.8 } })
    assert.ok(gen.content.includes('preset-standard'))
    assert.ok(!gen.content.includes('- id: preset-chat'), '生成补丁不得覆盖纯聊天 preset-chat')
    assert.ok(gen.content.includes('已显式排除纯聊天模式：chat.patch.yml'))
    // 原有 config: 块应安全合并而非重复写出两个 config:
    const stdSection = gen.content.split('# --- 宿主层')[0]
    assert.equal((stdSection.match(/^        config:/gm) || []).length, 1, '合并已有 config: 块，不产生重复 YAML 键')
    assert.ok(stdSection.includes('thresholdRatio: 0.8') && stdSection.includes('style: "reset"'))

    // 上游改名压缩后端时立即抛错，绝不静默写出无替换的空补丁
    writeFileSync(join(dir, 'presets/standard.patch.yml'), makePreset('preset-standard', "'@deepseek-ai/dsh-compaction-v2'"), 'utf8')
    assert.throws(() => generatePatch({ webAppDir: dir }), /unknown compaction package name/)

    // ASAR 路径拆分与桌面宿主直读验证（本机存在 app.asar 时）
    assert.deepEqual(splitAsarPath('D:\\a\\app.asar\\dsh\\pkg.json'), { asarFile: 'D:/a/app.asar', innerPath: 'dsh/pkg.json' })
    const desktopWebApp = 'D:\\soft\\dsh desk\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-web-app'
    if (existsSync('D:\\soft\\dsh desk\\resources\\app.asar')) {
      const live = discoverPresetFiles(desktopWebApp)
      assert.ok(live.excluded.includes('chat.patch.yml'), '实机 app.asar 准确识别并排除 chat.patch.yml')
      assert.ok(live.included.includes('standard.patch.yml') && live.included.includes('ptc.patch.yml'))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('22. P2-2/P2-3/P3-5 极小预算硬兜底、拦截 auto-snapshot 保留 ID、坏账本行容错', () => {
  // P2-3: 拦截保留 task_id auto-snapshot
  const problems = validateAppend({ task_id: 'auto-snapshot', title: '手工误用', status: 'in_progress', text: 'x', next_step: 'y' }, { entries: [] })
  assert.ok(problems.some((p) => p.includes('auto-snapshot')), '人工写入保留 task_id auto-snapshot 必须被拒绝')

  // P2-2: 30 条活跃任务在 maxTokens=2000 下不超预算；buildHandoff 在 maxTokens=1000 下守住上限并保任务起点
  const manyEntries = []
  for (let i = 1; i <= 30; i += 1) {
    manyEntries.push(stampEntry({
      task_id: `task-${i}`,
      title: `很长的活跃任务标题用于验证预算控制 #${i}`,
      status: 'in_progress',
      text: '进展细节 '.repeat(40),
      next_step: '继续处理下一步 '.repeat(12),
      done_when: '全部验收项通过'
    }, { seq: i, ts: i * 1000, window: 1, through: i * 10 }))
  }
  const home = renderHome({ window: 2, entries: manyEntries, requests: [] }, { maxTokens: 2000, estimateTokens: __test.estimateTokens })
  assert.ok(__test.estimateTokens(home) <= 2000, `renderHome 必须守住 2000 token 硬预算，实际 ${__test.estimateTokens(home)}`)

  const tinySession = scriptedSession('tiny-budget')
  tinySession.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
  tinySession.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '核心任务起点锚点' }] })
  for (let i = 1; i <= 10; i += 1) {
    tinySession.push('assistant/message', { message: { content: [{ type: 'text', text: '长回复正文 '.repeat(120) }] } })
  }
  tinySession.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '最新请求继续' }] })
  const tiny = __test.buildHandoff(tinySession, { maxTokens: 1000, actions: 12, files: 12 })
  assert.ok(__test.estimateTokens(tiny.text) <= 1000, `极小预算硬兜底 <= 1000，实际 ${__test.estimateTokens(tiny.text)}`)
  assert.ok(tiny.text.includes('核心任务起点锚点'), '极小预算下仍保住任务起点')

  // P3-5: readLedger 遇到坏 JSON 行、数组与 anchors:[null] 容错不崩
  withLedgerHome(() => {
    const s = scriptedSession('corrupt-ledger')
    const path = ledgerPath(s)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, [
      '{broken json line',
      '[]',
      JSON.stringify({ seq: 1, ts: 1000, window: 1, task_id: 'ok', title: '有效条目', status: 'in_progress', text: '正常', next_step: '继续', anchors: [null, { path: '/a.js', match: 'x' }] })
    ].join('\n') + '\n', 'utf8')
    const loaded = __test.readLedger(s)
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0].anchors.length, 1)
    assert.doesNotThrow(() => renderHome({ window: 2, entries: loaded, requests: [] }))
  })
})

test('23. P2-8/P2-9/P2-13 非自指代码编辑不误丢、空账本 gate 拦截、冷却按 step 计数', () => {
  // P2-8: write/edit 写入含 tools.ledger_append( 的代码正文绝不被误判自指
  const s = scriptedSession('self-ref-precise')
  s.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
  s.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '编辑测试文件' }] })
  s.push('assistant/message', {
    message: {
      content: [
        { type: 'tool-call', id: 'w1', name: 'write', arguments: JSON.stringify({ file_path: 'test.js', content: 'await tools.ledger_append({ task_id: "x" })' }) },
        { type: 'tool-call', id: 'rc1', name: 'run_code', arguments: JSON.stringify({ code: 'const doc = "tools.ledger_append("; await tools.read({ file_path: "a.js" })' }) },
        { type: 'tool-call', id: 'rc2', name: 'run_code', arguments: JSON.stringify({ code: 'await tools.ledger_append({ task_id: "a" })' }) }
      ]
    }
  })
  s.push('tool/result', { message: { toolCallId: 'w1', content: [{ type: 'text', text: 'written' }] } })
  s.push('tool/result', { message: { toolCallId: 'rc1', content: [{ type: 'text', text: 'read ok' }] } })
  s.push('tool/result', { message: { toolCallId: 'rc2', content: [{ type: 'text', text: 'appended' }] } })
  const built = __test.buildHandoff(s, { maxTokens: 20_000, actions: 12, files: 12 })
  const names = built.structured.actions.map((a) => a.name)
  assert.deepEqual(names, ['write', 'run_code'], '保留 write 和字符串字面量里的 run_code，只过滤真正调用 tools.ledger_append 的 rc2')

  // P2-9: 空账本在工具结果超过 tailSteps 或处于 await-ledger 时拦截
  withLedgerHome(() => {
    const gs = scriptedSession('empty-gate-check')
    gs.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
    gs.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '任务' }] })
    for (let i = 0; i < 4; i += 1) {
      gs.push('assistant/message', { message: { content: [{ type: 'tool-call', id: 't' + i, name: 'read', arguments: '{}' }] } })
      gs.push('tool/result', { message: { toolCallId: 't' + i, content: [{ type: 'text', text: 'ok' }] } })
    }
    const reason = __test.ledgerGate(gs, 2)
    assert.ok(typeof reason === 'string' && reason.includes('还没有任何账本记录'), '空账本超步数不再 fail-open')

    // P2-13: stepsSinceCompaction 按 step 计而非 seq 差
    const digest = __test.sessionDigestOf(gs)
    assert.equal(digest.stepsSinceCompaction, 4, '4 次 assistant 步记为 4 步而非 10 个事件 seq')
  })
})

test('24. P2-10/P2-11/P2-12 跨字段校验对齐、保活缺缓存字段不误续期、中止信号透传', async () => {
  // P2-10: 前后端跨字段校验完全对齐
  const bad = { thresholdRatio: 0.7, postTurnRatio: 0.8, hardBufferRatio: 0.7, cacheTtlMs: 60_000, keepaliveAfterMs: 60_000 }
  const backProblems = validateCrossFieldConfig(bad)
  assert.equal(backProblems.length, 3)
  const mod = loadClientModule()
  const frontProblems = mod.__test.validateClientEdits({ ...mod.__test.CFG_DEFAULTS, ...bad }, Object.keys(bad))
  assert.equal(frontProblems.length, 3)

  // P2-11: 保活缺 cacheReadTokens 或仅 cacheWriteTokens 不判 hit
  const prev = initialCacheState()
  noteUsage(prev, { inputTokens: 20_000, cacheReadTokens: 80_000 }, 1000, 100_000)
  const missingUsage = evaluateKeepaliveResult(prev, undefined, 2000)
  assert.equal(missingUsage.ok, false)
  assert.equal(missingUsage.reason, 'uncertain')
  const writeOnly = evaluateKeepaliveResult(prev, { inputTokens: 10_000, cacheWriteTokens: 90_000 }, 3000)
  assert.equal(writeOnly.ok, false)
  assert.equal(writeOnly.reason, 'full_rewrite')
  assert.equal(prev.lastCacheBreak?.reason, 'keepalive_full_rewrite')

  // P2-12: signal 已 aborted 时 pre-step 提醒直接跳过不注入
  const hooks = new Map()
  const ctx = {
    on: (name, fn) => hooks.set(name, fn),
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 10_000 }) },
    tokenMeter: { measure: () => ({ totalTokens: 88_000 }) }
  }
  const s = scriptedSession('abort-signal')
  __test.registerBudgetContext(ctx, () => ({ auto: true, thresholdRatio: 0.8, headroomTokens: 0 }), { engine: { autoEnabled: () => true } })
  const ac = new AbortController()
  ac.abort()
  const decision = await hooks.get('agent/pre-step')({ agent: { session: s }, signal: ac.signal }, async () => ({ kind: 'continue', messages: [] }))
  assert.equal(decision.messages.length, 0, 'signal.aborted 时 pre-step 直接返回不注入')
})

test('25. P2-5 Fader 草稿输入交互：清空不立即钳制、越界行内报错、Esc 撤回与精确提交', () => {
  // 用极简同步 React Hook 运行器挂载真实 Fader 验证交互状态机
  const states = []
  const refs = []
  let stateIdx = 0
  let refIdx = 0
  const fakeReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(init) {
      const idx = stateIdx++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
      return [states[idx], (v) => { states[idx] = typeof v === 'function' ? v(states[idx]) : v }]
    },
    useRef(init) {
      const idx = refIdx++
      if (!(idx in refs)) refs[idx] = { current: init }
      return refs[idx]
    },
    useEffect() {}
  }
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let loaded
  const fn = new Function('window', source)
  fn({ __ModuleLoader__: { load(entry) { loaded = entry.factory((id) => { if (id === 'react') return fakeReact; throw new Error(id) }) } } })
  const { Fader } = loaded.__test

  const findAll = (tree, pred, out = []) => {
    if (!tree || typeof tree !== 'object') return out
    if (pred(tree)) out.push(tree)
    for (const c of (tree.children || []).flat(Infinity)) findAll(c, pred, out)
    return out
  }

  const committed = []
  const render = (val = 0.8) => {
    stateIdx = 0; refIdx = 0
    return Fader({
      field: 'thresholdRatio', label: '触发阈值', display: `${val * 100}%`,
      min: 5, max: 99, step: 1, raw: val * 100, disabled: false, overridden: false,
      onChange: () => {},
      exactValue: val, exactScale: 100, exactInteger: false,
      onExactChange: (v) => committed.push(v)
    })
  }

  let tree = render(0.8)
  let input = findAll(tree, (n) => n.type === 'input' && n.props.type === 'text')[0]
  assert.equal(input.props.value, '80')

  // 1) 清空输入：绝不立刻钳制回填成下限或调用 onExactChange
  input.props.onFocus()
  input.props.onChange({ target: { value: '' } })
  tree = render(0.8)
  input = findAll(tree, (n) => n.type === 'input' && n.props.type === 'text')[0]
  assert.equal(input.props.value, '', '清空输入保持为空草稿')
  assert.equal(committed.length, 0, '键入过程不提前触发提交')

  // 2) 输入越界值 120 并失焦：出现行内报错，不调用 onExactChange
  input.props.onChange({ target: { value: '120' } })
  input.props.onBlur({ target: { value: '120' } })
  tree = render(0.8)
  const errNode = findAll(tree, (n) => n.props?.className === 'ccx_fieldErr')[0]
  assert.ok(errNode !== undefined, '越界值失焦展示行内报错')
  assert.equal(committed.length, 0, '越界值不得提交')

  // 3) 按 Escape 恢复当前生效值并清错
  input = findAll(tree, (n) => n.type === 'input' && n.props.type === 'text')[0]
  input.props.onKeyDown({ key: 'Escape', target: { value: '120' } })
  tree = render(0.8)
  input = findAll(tree, (n) => n.type === 'input' && n.props.type === 'text')[0]
  assert.equal(input.props.value, '80')
  assert.equal(findAll(tree, (n) => n.props?.className === 'ccx_fieldErr').length, 0)

  // 4) 输入精细小数 72.5 按 Enter：精准提交 0.725
  input.props.onChange({ target: { value: '72.5' } })
  input.props.onKeyDown({ key: 'Enter', target: { value: '72.5' } })
  assert.deepEqual(committed, [0.725], '合法精细百分比准确换算提交 0.725')
})

test('26. 锚点容错治理：相对路径自动解析、空白容错、多命中保留行号、失效/二进制/目录软跳过不误清历史锚点、越界仍硬拒', async () => {
  await withLedgerHome(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-anchor-flex-'))
    try {
      const sub = join(dir, 'lib')
      mkdirSync(sub, { recursive: true })
      const srcFile = join(sub, 'demo.js')
      writeFileSync(srcFile, [
        'export function   greet(name) {',
        '  return  `hi ${name}`',
        '}',
        'const dup = 1',
        'const dup = 1'
      ].join('\r\n'), 'utf8')
      const binFile = join(sub, 'pic.webp')
      writeFileSync(binFile, Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]))

      const session = scriptedSession('anchor-flex')
      session.cwd = dir
      session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text' , text: '改代码' }] })
      let appendTool
      __test.registerLedgerTools({ on() {}, inject: (_s, cb) => cb({ tools: { register: (t) => { if (t.name === 'ledger_append') appendTool = t } } }) })

      // 1) 相对路径 + 空白/换行折叠 + ambiguous + 二进制/目录/不存在/不匹配混合 -> 一次通过！
      const res1 = await appendTool.execute({
        task_id: 't-flex',
        title: '相对路径与容错测试',
        status: 'in_progress',
        text: '定位完成',
        next_step: '修改 greet 函数',
        anchors: [
          { path: 'lib/demo.js', match: 'export function greet(name) { return `hi ${name}` }', note: '空白折叠命中' },
          { path: 'lib/demo.js', match: 'const dup = 1', note: '多处命中' },
          { path: 'lib/pic.webp', match: 'webp', note: '二进制图片' },
          { path: 'lib', match: 'demo.js', note: '目录误当文件' },
          { path: 'lib/nope.js', match: 'x', note: '不存在' },
          { path: 'lib/demo.js', match: 'completely missing token', note: '原文不匹配' }
        ]
      }, { agent: { session }, cwd: dir })
      assert.match(res1.detail, /已记录 #L1/)
      assert.match(res1.detail, /空白格式规范化/)
      assert.match(res1.detail, /L4、L5/)
      assert.match(res1.detail, /二进制文件/)
      assert.match(res1.detail, /不是普通源码文件/)
      assert.match(res1.detail, /文件不存在/)
      assert.match(res1.detail, /找不到 match 原文/)

      const stored1 = __test.readLedger(session)
      assert.equal(stored1.length, 1)
      assert.equal(stored1[0].anchors.length, 2, '只保留有效的 2 个锚点，其余 4 个失效锚点软跳过')
      assert.equal(stored1[0].anchors[0].path, srcFile, '相对路径已规范化为绝对路径落盘')
      assert.ok(stored1[0].anchors[0].match.includes('export function   greet'), '空白容错已回填磁盘真实原文')
      assert.deepEqual(stored1[0].anchors[1].lines, [4, 5], '多命中锚点保留行号')
      const home = renderHome({ window: 1, entries: stored1, requests: [] }, { maxTokens: 8000, estimateTokens: __test.estimateTokens })
      assert.match(home, /L4、L5/, '账本主页展示多命中锚点行号')

      // 2) 第二条若只传失效锚点，全部软跳过但绝不误清空第一条继承来的有效锚点
      await appendTool.execute({
        task_id: 't-flex',
        title: '相对路径与容错测试',
        status: 'in_progress',
        text: '继续推进',
        next_step: '补测试',
        anchors: [{ path: 'lib/ghost.js', match: 'abc' }]
      }, { agent: { session }, cwd: dir })
      const stored2 = __test.readLedger(session)
      assert.equal(stored2[1].anchors, undefined, '全部跳过时不得写 anchors: [] 以免误清历史锚点')
      assert.equal(tasksOf(stored2)[0].anchors.value.length, 2, '历史有效锚点被完整继承')

      // 3) 显式传 anchors: [] 依然执行清空语义
      await appendTool.execute({
        task_id: 't-flex',
        title: '相对路径与容错测试',
        status: 'in_progress',
        text: '清锚点',
        next_step: '收尾',
        anchors: []
      }, { agent: { session }, cwd: dir })
      assert.equal(tasksOf(__test.readLedger(session))[0].anchors, undefined, '显式 anchors: [] 正常清空')

      // 4) 相对路径越界 ../../etc/passwd：checkAnchorOnDisk 绝不读盘且返回 outside-workspace，ledger_append 零泄露软跳过该锚点、正文正常落盘
      assert.equal(__test.checkAnchorOnDisk({ path: '../../etc/passwd', match: 'root' }, [dir], { cwd: dir }).status, 'outside-workspace')
      const outRes = await appendTool.execute({
        task_id: 't-flex',
        title: '越界探测',
        status: 'in_progress',
        text: '越界',
        next_step: '无',
        anchors: [{ path: '../../etc/passwd', match: 'root' }]
      }, { agent: { session }, cwd: dir })
      assert.match(outRes.detail, /不在当前工作区范围内，已跳过磁盘校验/)
      const storedOut = __test.readLedger(session)
      assert.equal(storedOut[storedOut.length - 1].anchors, undefined, '工作区外锚点绝不落盘')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

test('27. evidence 治理：承认 PTC tool/ptc-dispatch、done 省略自动关联最新成功工具、无工具会话放行、显式错填硬拒并附候选列表', async () => {
  await withLedgerHome(async () => {
    const session = scriptedSession('evidence-ptc-auto')
    const uSeq = session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '跑完测试并结单' }] }).seq
    const aSeq = session.push('assistant/message', {
      message: { content: [{ type: 'tool-call', id: 'c1', name: 'pwsh', arguments: '{"command":"npm test"}' }, { type: 'tool-call', id: 'c2', name: 'ledger_read', arguments: '{}' }] }
    }).seq
    const okResultSeq = session.push('tool/result', { message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'pass 84' }] } }).seq
    const selfRefSeq = session.push('tool/result', { message: { toolCallId: 'c2', isError: false, content: [{ type: 'text', text: 'home' }] } }).seq
    const ptcOkSeq = session.push('tool/ptc-dispatch', { name: 'edit', arguments: { file_path: 'lib/ledger.js' }, isError: false, content: [{ type: 'text', text: 'ok' }] }, { surface: false }).seq
    const ptcErrSeq = session.push('tool/ptc-dispatch', { name: 'pwsh', arguments: { command: 'bad' }, isError: true, content: [{ type: 'text', text: 'fail' }] }, { surface: false }).seq

    let appendTool
    __test.registerLedgerTools({ on() {}, inject: (_s, cb) => cb({ tools: { register: (t) => { if (t.name === 'ledger_append') appendTool = t } } }) })

    // 1) PTC 成功的 tool/ptc-dispatch 直接被承认为合法 evidence
    const r1 = await appendTool.execute({ task_id: 't-ptc', title: 'PTC 证据', status: 'done', text: '完成', evidence: [ptcOkSeq] }, { agent: { session } })
    assert.match(r1.detail, /已记录 #L1/)
    assert.deepEqual(__test.readLedger(session)[0].evidence, [ptcOkSeq])

    // 2) done 省略 evidence -> 自动关联本窗口最近一条非自指成功工具（跳过 selfRefSeq 与报错 ptcErrSeq，精准选 ptcOkSeq）
    const r2 = await appendTool.execute({ task_id: 't-auto', title: '自动关联', status: 'done', text: '完成' }, { agent: { session } })
    assert.match(r2.detail, new RegExp(`自动关联.*#${ptcOkSeq}.*\[edit\]`))
    assert.deepEqual(__test.readLedger(session)[1].evidence, [ptcOkSeq])

    // 3) 混入合法编号 + 非工具杂项（assistant/message）-> 自动滤除杂项并保留有效证据
    const r3 = await appendTool.execute({ task_id: 't-mix', title: '滤除杂项', status: 'done', text: '完成', evidence: [okResultSeq, aSeq] }, { agent: { session } })
    assert.match(r3.detail, /已忽略无效 evidence/)
    assert.deepEqual(__test.readLedger(session)[2].evidence, [okResultSeq])

    // 4) 显式传报错工具（ptcErrSeq）或纯非工具事件（uSeq/aSeq）-> 硬拒，并在报错里直接附带可引用的候选 #seq 清单
    await assert.rejects(
      () => appendTool.execute({ task_id: 't-err', title: '报错证据', status: 'done', text: '完成', evidence: [ptcErrSeq] }, { agent: { session } }),
      (err) => err.message.includes('报错的工具结果') && err.message.includes(`#${ptcOkSeq} [edit]`) && !err.message.includes(`#${selfRefSeq}`)
    )
    await assert.rejects(
      () => appendTool.execute({ task_id: 't-wrong', title: '非工具证据', status: 'done', text: '完成', evidence: [uSeq] }, { agent: { session } }),
      (err) => err.message.includes('不是工具结果') && err.message.includes(`#${okResultSeq} [pwsh]`)
    )

    // 5) 纯分析无工具会话：done 省略 evidence 允许落盘并提示
    const cleanSession = scriptedSession('evidence-no-tools')
    cleanSession.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '直接回答问题' }] })
    const rClean = await appendTool.execute({ task_id: 't-qa', title: '纯问答结单', status: 'done', text: '已解答' }, { agent: { session: cleanSession } })
    assert.match(rClean.detail, /按无工具结论记为 done/)
    assert.equal(__test.readLedger(cleanSession)[0].status, 'done')
    assert.equal(__test.readLedger(cleanSession)[0].evidence, undefined)
  })
})

test('28. text(3000) / done_when(600) / title(200) 超长软截断与代理对安全，及字符串 #seq 清洗', () => {
  const ctx = {
    entries: [],
    eventAt: (seq) => (seq === 42 ? { type: 'tool/ptc-dispatch', data: { isError: false } } : undefined),
    isUserMessage: () => true,
    checkAnchor: () => ({ status: 'ok' })
  }
  // 2800 字 text 在 3000 新上限内直接通过、无截断提示
  const within = __test.prepareAppend({ task_id: 't-ok', title: 'T', status: 'done', text: '甲'.repeat(2800), evidence: ['#42'] }, ctx)
  assert.deepEqual(within.problems, [])
  assert.deepEqual(within.normalized.evidence, [42], '字符串 "#42" 自动清洗为整数 42')
  assert.equal(within.notices.length, 0)

  // 3400 字（含句号与 emoji 代理对）触发句末软截断，不报错、不切碎代理对
  const longText = '这一段描述关键细节。'.repeat(290) + '🚀'.repeat(300)
  const clipped = __test.prepareAppend({
    task_id: 't-long',
    title: '长标题'.repeat(100),
    status: 'in_progress',
    text: longText,
    next_step: '继续',
    done_when: '验收条件。'.repeat(150)
  }, ctx)
  assert.deepEqual(clipped.problems, [])
  assert.ok(clipped.normalized.text.length <= 3000)
  assert.ok(clipped.normalized.title.length <= 200)
  assert.ok(clipped.normalized.done_when.length <= 600)
  assert.equal(clipped.notices.length, 3)
  // 验证软截断没有留下孤立高代理码元
  const tailCode = clipped.normalized.text.charCodeAt(clipped.normalized.text.length - 2)
  assert.ok(tailCode < 0xd800 || tailCode > 0xdbff, '截断点不切碎 UTF-16 代理对')
})

test('29. 换窗提醒动态附带本窗口最近可引用成功工具 #seq（消盲且严禁暴露任何预算数字）', async () => {
  await withLedgerHome(async () => {
    const session = scriptedSession('reminder-recent-tools')
    session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
    session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '做重构' }] })
    session.push('assistant/message', {
      message: { content: [{ type: 'tool-call', id: 'c1', name: 'pwsh', arguments: '{"command":"node --test"}' }, { type: 'tool-call', id: 'c2', name: 'ledger_read', arguments: '{}' }] }
    })
    const pwshSeq = session.push('tool/result', { message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'ok' }] } }).seq
    const selfSeq = session.push('tool/result', { message: { toolCallId: 'c2', isError: false, content: [{ type: 'text', text: 'ledger' }] } }).seq
    const ptcSeq = session.push('tool/ptc-dispatch', { name: 'apply_patch', arguments: { input: '...' }, isError: false, content: [{ type: 'text', text: 'ok' }] }, { surface: false }).seq
    const failSeq = session.push('tool/ptc-dispatch', { name: 'pwsh', arguments: { command: 'exit 1' }, isError: true, content: [{ type: 'text', text: 'err' }] }, { surface: false }).seq

    let handler
    const ctx = {
      on(ev, fn) { if (ev === 'agent/pre-step') handler = fn },
      llm: { resolveModelInfo: async () => ({ context: { contextWindow: 200_000 }, defaultMaxTokens: 10_000 }) },
      tokenMeter: { measure: () => ({ totalTokens: 170_000 }) }
    }
    __test.registerBudgetContext(ctx, { thresholdRatio: 0.8, headroomTokens: 0, hardBufferRatio: 0.94 })
    const d1 = await handler({ agent: { session }, signal: {} }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d1.messages.length, 1)
    const text = d1.messages[0].content[0].text
    assert.match(text, /Recent verifiable tool results \(for status=done evidence\):/)
    assert.ok(text.includes(`#${pwshSeq} [pwsh]`), '包含常规成功工具编号')
    assert.ok(text.includes(`#${ptcSeq} [apply_patch]`), '包含 PTC 成功工具编号')
    assert.ok(!text.includes(`#${selfSeq}`), '排除自指工具 ledger_read')
    assert.ok(!text.includes(`#${failSeq}`), '排除失败工具')
    assert.doesNotMatch(text, /170000|200000|160000|80%|85%/, '绝不泄露任何预算或百分比数字')
  })
})

test('30. observe() 校准分母还原与防污染：拦截 prune 负 delta 飙 4x、单条 usage 去重、切模型清空、estimated 补读真实 usage', async () => {
  await withLedgerHome(async () => {
    // 30a. 纯函数 estimateAnchorLocalTokens：还原 anchor 纯本地估算并拦截负 delta 与缺 surfaceTokens
    const estOk = estimateAnchorLocalTokens(
      { totalTokens: 260_000, surfaceTokens: 130_000, surfaceDeltaTokens: 10_000, baseline: { kind: 'usage', tokens: 250_000 } },
      { tools: [{ name: 'read', description: 'read file' }] }
    )
    assert.equal(estOk.ok, true)
    assert.ok(estOk.localTokens > 120_000 && estOk.localTokens < 121_000, '分母应为 surfaceTokens - surfaceDeltaTokens + toolsEst')
    const estNeg = estimateAnchorLocalTokens(
      { totalTokens: 60_000, surfaceTokens: 60_000, surfaceDeltaTokens: -190_000, baseline: { kind: 'usage', tokens: 250_000 } },
      {}
    )
    assert.equal(estNeg.ok, false)
    assert.equal(estNeg.reason, 'negative_delta')
    const estMissing = estimateAnchorLocalTokens({ totalTokens: 200_000, baseline: { kind: 'usage', tokens: 200_000 } }, {})
    assert.equal(estMissing.ok, false)
    assert.equal(estMissing.reason, 'missing_surface_tokens')

    // 30b. 端到端 registerCacheKeeper observe()：正常校准 -> prune 负 delta 不污染 -> 重复步不滚偏 -> 切模型清空 -> estimated 补读向下校准
    const session = scriptedSession('cal-guard')
    let currentModel = 'deepseek-v4.1-flash'
    session.requestHeader = () => ({ config: { provider: 'q1', model: currentModel }, tools: [] })
    session.deriveMessages = () => [{ role: 'system', content: 'sys' }]
    session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
    session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '任务开始' }] })
    const a1 = session.push('assistant/message', {
      usage: { inputTokens: 10_000, cacheReadTokens: 140_000, outputTokens: 500 },
      message: { content: [{ type: 'text', text: 'step1' }] }
    })

    let measurement = {
      baseline: { kind: 'usage', tokens: 150_500, usage: a1.data.usage },
      surfaceTokens: 105_000,
      surfaceDeltaTokens: 5_000,
      totalTokens: 155_500
    }
    const preHandlers = []
    const sessionHandlers = []
    const disposers = []
    const ctx = {
      on(ev, fn, opts) {
        if (ev === 'agent/pre-step') { if (opts?.prepend) preHandlers.unshift(fn); else preHandlers.push(fn) }
        if (ev === 'session/event') sessionHandlers.push(fn)
      },
      effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
      tokenMeter: { measure: () => measurement },
      llm: {}
    }
    __test.registerCacheKeeper(ctx, { compactRegion: async () => {} }, { coldSwitch: false, keepalive: false, checkEveryMs: 3_600_000 })
    const runPre = () => {
      const step = (i) => i >= preHandlers.length ? Promise.resolve({ kind: 'enter', messages: [] }) : preHandlers[i]({ agent: { session }, signal: { aborted: false } }, () => step(i + 1))
      return step(0)
    }
    try {
      for (const h of sessionHandlers) h(session, a1)
      await runPre()
      const st = __test.cacheStates.get(session)
      assert.ok(Math.abs(st.calibration.smoothedRatio - 1.5) < 1e-6, '应按纯本地估算 100k 算出 150k/100k = 1.5x')
      assert.equal(st.lastCalibratedSeq, a1.seq)

      // 同一条 assistant/message 再次 observe（即便 delta 变化）不重复滚 EWMA
      measurement = { ...measurement, surfaceTokens: 120_000, surfaceDeltaTokens: 0 }
      await runPre()
      assert.ok(Math.abs(st.calibration.smoothedRatio - 1.5) < 1e-6, '同一条 usage 不得重复采样')

      // 新响应之后立刻发生 tool-result-pruner 负 delta：totalTokens 骤降到 60k，绝不得把校准比顶到 4.0x！
      const a2 = session.push('assistant/message', {
        usage: { inputTokens: 50_000, cacheReadTokens: 200_000, outputTokens: 500 },
        message: { content: [{ type: 'text', text: 'step2' }] }
      })
      for (const h of sessionHandlers) h(session, a2)
      measurement = {
        baseline: { kind: 'usage', tokens: 250_500, usage: a2.data.usage },
        surfaceTokens: 60_000,
        surfaceDeltaTokens: -190_000,
        totalTokens: 60_000
      }
      await runPre()
      assert.ok(Math.abs(st.calibration.smoothedRatio - 1.5) < 1e-6, 'prune 负 delta 时必须跳过校准，绝不拉爆到 4.0x')
      const spec1M = __test.resolveBudgetSpec({ thresholdRatio: 0.8, headroomTokens: 0 }, { provider: 'q1', model: currentModel }, 1_000_000, 0, st)
      const usedAt200k = __test.measureEffectiveTokens({ totalTokens: 200_000, baseline: { kind: 'estimated', tokens: 200_000 } }, st, true)
      assert.ok(usedAt200k < spec1M.thresholdTokens, `1M 窗口在 200k 下不应误触 800k（当前 ${usedAt200k}）`)

      // 切换模型：旧模型 1.5x 校准比立刻清空；且在 baseline.kind==='estimated'（真实 usage < 本地估算）下也能补读本窗口 usage 学到向下比值
      currentModel = 'gemini-4-neon'
      const a3 = session.push('assistant/message', {
        usage: { inputTokens: 4_000, cacheReadTokens: 146_000, outputTokens: 800 },
        message: { content: [{ type: 'text', text: 'step3' }] }
      })
      for (const h of sessionHandlers) h(session, a3)
      measurement = {
        baseline: { kind: 'estimated', tokens: 300_000 },
        surfaceTokens: 300_000,
        surfaceDeltaTokens: 0,
        totalTokens: 300_000
      }
      await runPre()
      assert.equal(st.calibrationModelKey, 'q1/gemini-4-neon')
      assert.ok(Math.abs(st.calibration.smoothedRatio - 0.5) < 1e-6, '切模型应清空旧 1.5x 并从 estimated 补读真实 usage 学到 150k/300k = 0.5x')
      assert.equal(st.cachedPrefixTokens, 146_000, 'estimated 回退下缓存前缀规模也应正常更新')
    } finally {
      for (const d of disposers) d()
    }
  })
})

test('31. coldSwitch 大窗口比例下限（coldMinRatio）保护、跨字段校验与宿主诊断日志', async () => {
  await withLedgerHome(async () => {
    // 31a. 纯函数 resolveColdMinTokens
    assert.equal(resolveColdMinTokens(100_000, 0.3, 200_000), 100_000, '200k 小窗口仍按绝对下限 100k')
    assert.equal(resolveColdMinTokens(100_000, 0.3, 1_000_000), 300_000, '1M 大窗口按 30% 抬升到 300k')
    assert.equal(resolveColdMinTokens(100_000, 0, 1_000_000), 100_000, 'coldMinRatio=0 关闭比例保护，退回 100k')
    assert.equal(resolveColdMinTokens(100_000, 0.3, undefined), 100_000, '未知窗口退回 100k')

    // 31b. 跨字段校验：coldMinRatio > thresholdRatio 后端、构造、前端三处一致拒绝
    const crossErr = validateCrossFieldConfig({ thresholdRatio: 0.5, coldMinRatio: 0.6 })
    assert.ok(crossErr.some((m) => m.includes('coldMinRatio')), 'validateCrossFieldConfig 拦截 coldMinRatio > thresholdRatio')
    assert.throws(() => new CodexCompactionEngine({}, { thresholdRatio: 0.5, coldMinRatio: 0.6 }), /coldMinRatio/)
    const clientSrc = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
    let def
    new Function('window', clientSrc)({ __ModuleLoader__: { load(v) { def = v } } })
    const fakeReact = { createElement() { return null }, useState() { return [false, () => {}] }, useEffect() {}, Fragment: Symbol('Fragment') }
    const clientTest = def.factory((n) => { if (n === 'react') return fakeReact; throw new Error(n) }).__test
    const clientErr = clientTest.validateClientEdits({ ...clientTest.CFG_DEFAULTS, thresholdRatio: 0.5, coldMinRatio: 0.6 }, ['coldMinRatio'])
    assert.ok(clientErr.some((m) => m.includes('冷缓存窗口比例下限')), '前端校验同样拦截 coldMinRatio > thresholdRatio')

    // 31c. 端到端 1M 窗口冷缓存换窗：200k 被 30% 大窗口保护拦下，310k 放行并输出结构化诊断日志
    const session = scriptedSession('cold-1m')
    session.requestHeader = () => ({ config: { provider: 'ds', model: 'v4-1m' }, tools: [] })
    session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
    session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '分析项目' }] })
    const a1 = session.push('assistant/message', { message: { content: [{ type: 'text', text: 'ok' }] } })
    let curTokens = 200_000
    let coldRatio = 0.3
    const compacts = []
    const markedReasons = []
    const preHandlers = []
    const sessionHandlers = []
    const disposers = []
    const ctx = {
      on(ev, fn, opts) {
        if (ev === 'agent/pre-step') { if (opts?.prepend) preHandlers.unshift(fn); else preHandlers.push(fn) }
        if (ev === 'session/event') sessionHandlers.push(fn)
      },
      effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
      tokenMeter: { measure: () => ({ totalTokens: curTokens, baseline: { kind: 'estimated', tokens: curTokens } }) },
      llm: { resolveModelInfo: async () => ({ context: { contextWindow: 1_000_000 }, defaultMaxTokens: 128_000 }) }
    }
    __test.registerCacheKeeper(
      ctx,
      { compactRegion: async (...args) => { compacts.push(args) } },
      { coldSwitch: true, cacheTtlMs: 3_600_000, coldMinTokens: 100_000, coldMinRatio: { get: () => coldRatio }, budgetContext: true, keepalive: false, checkEveryMs: 3_600_000 },
      { markResetReason: (_s, r) => markedReasons.push(r) }
    )
    const runPre = () => {
      const step = (i) => i >= preHandlers.length ? Promise.resolve({ kind: 'enter', messages: [] }) : preHandlers[i]({ agent: { session }, signal: { aborted: false } }, () => step(i + 1))
      return step(0)
    }
    const realNow = Date.now
    const realErr = console.error
    const logs = []
    let now = 1_700_000_000_000
    Date.now = () => now
    console.error = (...args) => logs.push(args.join(' '))
    try {
      await runPre()
      for (const h of sessionHandlers) h(session, a1)
      now += 2 * 3_600_000
      await runPre()
      assert.equal(compacts.length, 0, '1M 窗口在 200k 时应被 30% (300k) 大窗口比例下限拦住')
      assert.ok(logs.some((l) => l.includes('冷缓存换窗已跳过') && l.includes('300000')), '开启 budgetContext 时应记录大窗口跳过诊断日志')

      curTokens = 310_000
      await runPre()
      assert.equal(compacts.length, 1, '达到 310k >= 300k 后应执行冷缓存换窗')
      assert.deepEqual(markedReasons, ['cold-switch'], '冷缓存换窗应标记 resetReason=cold-switch')
      assert.ok(logs.some((l) => l.includes('冷缓存自动换窗完成') && l.includes('300000') && l.includes('1000000')), '换窗后应输出含窗口与比例的宿主诊断日志')

      // 将 coldMinRatio 动态切为 0 后，200k 再次按绝对下限 100k 触发
      coldRatio = 0
      curTokens = 200_000
      for (const h of sessionHandlers) h(session, a1)
      now += 2 * 3_600_000
      await runPre()
      assert.equal(compacts.length, 2, 'coldMinRatio 设为 0 时回落纯绝对下限 100k')
    } finally {
      Date.now = realNow
      console.error = realErr
      for (const d of disposers) d()
    }
  })
})

test('32. 换窗触发原因全链路可观测性：交接正文/结构化字段/PRISM 交接卡徽章，且零预算数字泄露', () => {
  // 32a. 所有原因文案严禁包含任何 token 预算或百分比数字
  for (const [key, label] of Object.entries(__test.RESET_REASON_LABELS)) {
    assert.doesNotMatch(label, /\d+\s*(k|%|tokens?)/i, `原因 ${key} 不得包含任何 token 或百分比数字`)
  }

  // 32b. buildHandoff 注入触发方式行，且不破坏窗口号行、任务起点与客户端 parseHandoff 解析
  const session = scriptedSession('reason-handoff')
  session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
  session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '排查 200k 压缩原因' }] })
  session.push('assistant/message', { message: { content: [{ type: 'text', text: '正在核对源码。' }] } })
  const built = __test.buildHandoff(session, { maxTokens: 20_000, actions: 12, files: 12 }, { resetReason: 'cold-switch' })
  assert.equal(built.structured.resetReason, 'cold-switch')
  assert.match(built.text, /^触发方式：冷缓存自动换窗/m)
  assert.doesNotMatch(built.text, /300000|1000000|30%|80%/, '交接正文绝不泄露预算数字')

  // 32c. 客户端 parseHandoff 独立抽出 reason 不污染 intro/sections，handoffReasonBadge 全部中文在前英文在后
  const clientSrc = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let def
  new Function('window', clientSrc)({ __ModuleLoader__: { load(v) { def = v } } })
  const fakeReact = {
    createElement(type, props, ...children) { return { type, props: props || {}, children } },
    useState(init) { return [typeof init === 'function' ? init() : init, () => {}] },
    useEffect() {},
    useRef(init) { return { current: init } },
    Fragment: Symbol('Fragment')
  }
  const clientTest = def.factory((n) => { if (n === 'react') return fakeReact; throw new Error(n) }).__test
  const parsed = clientTest.parseHandoff(built.text)
  assert.match(parsed.reason, /^冷缓存自动换窗/)
  assert.ok(!parsed.intro.some((l) => l.includes('触发方式：')), 'reason 单独抽出不混入 intro')
  assert.equal(clientTest.handoffReasonBadge(parsed.reason), '冷缓存换窗 · COLD SWITCH')
  assert.equal(clientTest.handoffReasonBadge(__test.RESET_REASON_LABELS['new-context']), '主动换窗 · NEW CONTEXT')
  assert.equal(clientTest.handoffReasonBadge(__test.RESET_REASON_LABELS.overflow), '溢出兜底 · OVERFLOW')
  assert.equal(clientTest.handoffReasonBadge(__test.RESET_REASON_LABELS['model-switch']), '切模换窗 · MODEL SWITCH')
  assert.equal(clientTest.handoffReasonBadge(__test.RESET_REASON_LABELS['post-turn']), '回合尾整理 · POST-TURN')
  assert.equal(clientTest.handoffReasonBadge(__test.RESET_REASON_LABELS.manual), '手动换窗 · MANUAL')
  const rendered = clientTest.HandoffView({ node: { data: { text: built.text, summary: '', seq: 42 } } })
  assert.ok(JSON.stringify(rendered).includes('冷缓存换窗 · COLD SWITCH'), 'PRISM 交接卡收起顶栏直接展示冷缓存换窗徽章')
})

test('33. 到点/已提醒豁免 new_context 步数冷却：消除提醒后被冷却拒收死锁，且未到点仍严格拦截、未记账仍受 ledgerGate 约束', async () => {
  await withLedgerHome(async () => {
    const buildCooldownFixture = (id) => {
      const session = scriptedSession(id)
      session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
      session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '上一窗口任务' }] })
      session.push('compaction/end', { compactionId: 'c-prev' }, { surface: false })
      // 新窗口仅推进 10 步（远小于默认 120 步冷却），但内容体积足够大能通过收缩预检
      const req = session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '本窗口高密度任务' }] })
      const big = 'payload-'.repeat(8000)
      for (let i = 0; i < 10; i += 1) {
        session.push('assistant/message', { message: { content: [{ type: 'text', text: big }] } })
        session.push('step/end', { turn: 1, step: i + 1 }, { surface: false })
      }
      let thresholdReached = false
      const compacts = []
      const engine = {
        handoffOptions: { maxTokens: 20_000, actions: 12, files: 12 },
        liveSetting: (key, fb) => (key === 'newContextCooldownSteps' ? 120 : fb),
        reachedThreshold: async () => thresholdReached,
        compactRegion: async (...args) => { compacts.push(args) }
      }
      let tool
      let preStep
      const ctx = {
        inject(_deps, fn) { fn({ tools: { register(t) { tool = t } } }) },
        on(ev, fn) { if (ev === 'agent/pre-step') preStep = fn },
        tokenMeter: {
          estimateMessage: (msg) => Math.ceil(JSON.stringify(msg).length / 4),
          measure: (s) => ({
            totalTokens: 420_000,
            nodes: s.surface.nodes.map((seq) => ({ seq, tokens: 20_000 }))
          })
        }
      }
      __test.registerNewContextTool(ctx, engine, {})
      const agent = { session, options: {} }
      return { session, req, engine, tool, preStep, agent, compacts, setThreshold: (v) => { thresholdReached = v } }
    }

    // 33a. 未到点且未发提醒：10 步 < 120 步仍被冷却拒绝
    const f1 = buildCooldownFixture('nc-cooldown-normal')
    __test.writeLedger(f1.session, [{ task_id: 't1', title: 't', status: 'in_progress', text: '进度已写', next_step: '继续', done_when: '完成', seq: 1, ts: Date.now() + 1000, window: 2, request_ref: f1.req.seq, through: f1.session.seq }])
    const rBlocked = await f1.tool.execute({}, { agent: f1.agent })
    assert.match(rBlocked.detail, /was just reset/, '未到点时冷却门禁必须照常生效')

    // 33b. 插件已发提醒进入 await-ledger：尚未记账时豁免冷却后仍被 ledgerGate 拦截
    const f2 = buildCooldownFixture('nc-cooldown-await-ledger')
    __test.deferredPressure.set(f2.session, 'await-ledger')
    await assert.rejects(() => f2.tool.execute({}, { agent: f2.agent }), /账本还不新/, '豁免冷却不得绕过 ledgerGate 账本门禁')

    // 33c. 记完账后再次调用 new_context：即便只有 10 步 < 120 步也立刻放行并完成整窗换窗
    __test.writeLedger(f2.session, [{ task_id: 't1', title: 't', status: 'in_progress', text: '进度已写', next_step: '继续', done_when: '完成', seq: 1, ts: Date.now() + 1000, window: 2, request_ref: f2.req.seq, through: f2.session.seq }])
    const rAllowed = await f2.tool.execute({}, { agent: f2.agent })
    assert.match(rAllowed.detail, /will start/, '已进入 await-ledger 且已记账时必须豁免步数冷却')
    await f2.preStep({ agent: f2.agent, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(f2.compacts.length, 1, '下一个 pre-step 应实际消费并执行整窗换窗')

    // 33d. 未置 deferredPressure 但实测 reachedThreshold===true：同样豁免冷却
    const f3 = buildCooldownFixture('nc-cooldown-threshold')
    f3.setThreshold(true)
    __test.writeLedger(f3.session, [{ task_id: 't1', title: 't', status: 'in_progress', text: '进度已写', next_step: '继续', done_when: '完成', seq: 1, ts: Date.now() + 1000, window: 2, request_ref: f3.req.seq, through: f3.session.seq }])
    const rThreshold = await f3.tool.execute({}, { agent: f3.agent })
    assert.match(rThreshold.detail, /will start/, '实测已达阈值时同样应豁免步数冷却')
  })
})

test('34. 多皮肤架构与方向 1 牢大冰红茶康师傅瓶形皮肤（契约 / 校验 / 响应式热切换 / VDOM 结构）', () => {
  // 34a. Host 与 Client 30 项字段规格逐项对齐
  assert.deepEqual(__test.UI_SKIN_OPTIONS, ['prism', 'mamba-tea', 'deepseek-whale'])
  assert.equal(__test.DEFAULT_UI_SKIN, 'prism')
  assert.equal(__test.UI_CONFIG_FIELDS.length, 30)
  assert.ok(__test.UI_CONFIG_FIELDS.includes('uiSkin'))
  assert.equal(__test.sanitizeFieldValue('uiSkin', 'mamba-tea'), 'mamba-tea')
  assert.equal(__test.sanitizeFieldValue('uiSkin', 'prism'), 'prism')
  assert.equal(__test.sanitizeFieldValue('uiSkin', 'unknown-skin'), 'prism', '非法皮肤值应被 sanitizeFieldValue 安全回落默认 prism')
  assert.equal(__test.sanitizeFieldValue('uiSkin', 'unknown-skin', 'mamba-tea'), 'mamba-tea', '非法皮肤值优先回落调用方给定的合法 fallback')

  // 34b. Host schemastery volatile 契约校验合法皮肤并拒收非法皮肤
  const schema = buildConfigSchema()
  assert.equal(schema({}).uiSkin.get(), undefined)
  assert.equal(schema({ uiSkin: 'prism' }).uiSkin.get(), 'prism')
  assert.equal(schema({ uiSkin: 'mamba-tea' }).uiSkin.get(), 'mamba-tea')
  assert.throws(() => schema({ uiSkin: 'neon-garbage' }), /uiSkin|expected/i, 'Host schema 必须拒收非法 uiSkin')
  assert.throws(() => schema({ uiSkin: 24 }), /uiSkin|expected/i, 'Host schema 必须拒收非字符串 uiSkin')
  assert.equal(CodexCompactionPlugin.Config({ uiSkin: 'mamba-tea' }).uiSkin.get(), 'mamba-tea', '插件真实导出 Config 必须包含 uiSkin volatile 字段')

  // 构造可检查 VDOM 树的极简 React 替身（按调用顺序模拟 useState/useRef/useEffect）
  const loadVdomClient = () => {
    const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
    let def
    new Function('window', src)({ __ModuleLoader__: { load(v) { def = v } } })
    let stateOverrides = {}
    let callIdx = 0
    const fakeReact = {
      Fragment: 'Fragment',
      createElement(type, props, ...children) {
        return { type, props: props || {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) }
      },
      useState(init) {
        const idx = callIdx++
        const val = Object.prototype.hasOwnProperty.call(stateOverrides, idx)
          ? stateOverrides[idx]
          : (typeof init === 'function' ? init() : init)
        return [val, () => {}]
      },
      useRef(init) { return { current: init } },
      useEffect() {}
    }
    const mod = def.factory((name) => { if (name === 'react') return fakeReact; throw new Error('unexpected require ' + name) })
    return {
      mod,
      renderWith(fn, overrides = {}) { stateOverrides = overrides; callIdx = 0; return fn() }
    }
  }

  const walk = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (pred(node)) out.push(node)
    if (Array.isArray(node.children)) for (const c of node.children) walk(c, pred, out)
    return out
  }
  const hasClass = (n, cls) => typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes(cls)
  const textOfTree = (n) => {
    if (typeof n === 'string' || typeof n === 'number') return String(n)
    if (!n || typeof n !== 'object') return ''
    return (n.children || []).map(textOfTree).join('')
  }

  const { mod, renderWith } = loadVdomClient()
  const t = mod.__test
  assert.deepEqual(t.CFG_SPECS, __test.FIELD_SPECS, '客户端 CFG_SPECS 与 Host FIELD_SPECS 30 项完全一致')
  assert.equal(t.CFG_DEFAULTS.uiSkin, 'prism')
  assert.match(t.MAMBA_HERO_IMG, /^data:image\/webp;base64,[A-Za-z0-9+/=]{1000,}$/, '主视觉必须为内嵌 WebP data URI')
  assert.match(t.MAMBA_BADGE_IMG, /^data:image\/webp;base64,[A-Za-z0-9+/=]{1000,}$/, '瓶标头像必须为内嵌 WebP data URI')
  assert.equal(t.validateClientEdits({ ...t.CFG_DEFAULTS, uiSkin: 'mamba-tea' }, ['uiSkin']).length, 0)
  assert.ok(t.validateClientEdits({ ...t.CFG_DEFAULTS, uiSkin: 'bad-skin' }, ['uiSkin']).length > 0, '前端保存前校验必须拦下非法 uiSkin')

  // 34c. skinStore 响应式同步（apply 订阅 configForms，无需打开面板即驱动全局皮肤）
  t.skinStore.reset()
  assert.equal(t.skinStore.get(), 'prism')
  const events = []
  const unsub = t.skinStore.subscribe((v) => events.push(v))
  let snapVal = { uiSkin: 'mamba-tea' }
  let formCb = null
  const effects = []
  const fakeForm = {
    getSnapshot: () => ({ status: 'ready', writable: true, revision: 1, value: snapVal, user: { uiSkin: 'mamba-tea' } }),
    subscribe: (fn) => { formCb = fn; return () => { formCb = null } },
    mutate: async () => true
  }
  // 对齐宿主 dsh-client-ui-slots SlotCore.register 的真实 keyed/list 校验规则。
  const createStrictSlots = () => {
    const specs = {
      'conversation.chat.node': { kind: 'keyed', scope: 'session' },
      'plugins.bundle.config': { kind: 'keyed', scope: 'root' },
      'shell.overlay': { kind: 'list', scope: 'root' },
      'plugins.detail.badge': { kind: 'list', scope: 'root' }
    }
    const entries = new Map(Object.keys(specs).map((k) => [k, []]))
    return {
      entries,
      inject(name, fn) {
        if (!specs[name]) throw new Error(`slot "${name}" is not declared`)
        const d = fn()
        effects.push(d)
        return d
      },
      register(options, component) {
        const spec = specs[options?.name]
        if (!spec) throw new Error(`slot "${options?.name}" is not declared`)
        const list = entries.get(options.name)
        const prio = options.priority ?? 0
        if (spec.kind === 'keyed') {
          if (options.key === undefined) throw new Error(`keyed slot "${options.name}" requires options.key`)
          if (list.some((e) => e.options.key === options.key && (e.options.priority ?? 0) === prio)) {
            throw new Error(`keyed slot "${options.name}" already has an entry for key "${options.key}"`)
          }
        } else if (spec.kind === 'list') {
          if (options.id === undefined) throw new Error(`list slot "${options.name}" requires options.id`)
          if (list.some((e) => e.options.id === options.id && (e.options.priority ?? 0) === prio)) {
            throw new Error(`list slot "${options.name}" already has an entry with id "${options.id}"`)
          }
        }
        const rec = { options, component }
        list.push(rec)
        return () => {
          const idx = list.indexOf(rec)
          if (idx !== -1) list.splice(idx, 1)
        }
      }
    }
  }
  const strictSlots = createStrictSlots()
  const fakeCtx = {
    effect: (fn) => { effects.push(fn()) },
    uiConversation: { events: { register() {} } },
    slots: strictSlots,
    inject(deps, fn) {
      if (deps.includes('configForms')) fn({ configForms: { get: () => fakeForm }, slots: this.slots, effect: this.effect })
    }
  }
  mod.apply(fakeCtx)
  assert.equal(t.skinStore.get(), 'mamba-tea', 'apply 订阅 configForms 后应立即同步已保存皮肤')
  snapVal = { uiSkin: 'prism' }
  formCb()
  assert.equal(t.skinStore.get(), 'prism', 'form 推送更新后应热切换皮肤')
  t.skinStore.setPreview('mamba-tea')
  assert.equal(t.skinStore.get(), 'mamba-tea', 'preview 仅覆写即时显示')
  assert.equal(t.skinStore.getPersisted(), 'prism', 'preview 不污染持久化值')
  t.skinStore.setPreview(null)
  assert.equal(t.skinStore.get(), 'prism', '清空 preview 后回归持久化皮肤')
  t.skinStore.setPersisted('non-existent-skin')
  assert.equal(t.skinStore.get(), 'prism', '非法皮肤自动回落默认 prism')
  unsub()
  for (const dispose of effects) if (typeof dispose === 'function') dispose()
  assert.equal(formCb, null, '插件卸载时应释放皮肤订阅')

  // 34d. 控制台 / 交接卡 / 提醒卡在 prism 与 mamba-tea 下的瓶形 DOM 守卫
  const makeForm = (skin) => ({
    getSnapshot: () => ({ status: 'ready', writable: true, revision: 1, value: { ...t.CFG_DEFAULTS, uiSkin: skin }, user: skin === 'mamba-tea' ? { uiSkin: 'mamba-tea' } : {} }),
    subscribe: () => () => {},
    mutate: async () => true
  })
  const prismPanel = renderWith(() => t.ConfigPanel({ form: makeForm('prism') }))
  assert.equal(prismPanel.props['data-ui-skin'], 'prism')
  assert.ok(walk(prismPanel, (n) => hasClass(n, 'ccx_skinBar')).length === 1, 'prism 控制台显示皮肤切换条')
  assert.ok(walk(prismPanel, (n) => n.props?.id === 'ccx-uiSkin').length === 1)
  assert.equal(walk(prismPanel, (n) => hasClass(n, 'ccx_mbCap')).length, 0, 'prism 下绝不混入瓶盖 DOM')

  const mambaPanel = renderWith(() => t.ConfigPanel({ form: makeForm('mamba-tea') }))
  assert.equal(mambaPanel.props['data-ui-skin'], 'mamba-tea')
  assert.ok(hasClass(mambaPanel, 'ccx_skin_mamba'))
  for (const cls of ['ccx_mbCap', 'ccx_mbRing', 'ccx_mbShoulder', 'ccx_mbRib', 'ccx_mbBody', 'ccx_mbBase']) {
    assert.equal(walk(mambaPanel, (n) => hasClass(n, cls)).length, 1, '牢大冰红茶立瓶控制台缺少结构段：' + cls)
  }
  assert.ok(walk(mambaPanel, (n) => n.type === 'svg' && hasClass(n, 'ccx_mbShSvg')).length === 1, '立瓶控制台必须渲染 SVG 弧形瓶肩')
  assert.ok(walk(mambaPanel, (n) => n.type === 'img' && n.props?.src === t.MAMBA_BADGE_IMG).length === 1, '瓶肩中央镶嵌牢大瓶标图')
  assert.ok(walk(mambaPanel, (n) => hasClass(n, 'ccx_readouts')).length === 1 && walk(mambaPanel, (n) => hasClass(n, 'ccx_console')).length === 1, '瓶身内保留全部读数与五大通道模块')

  const sampleHandoff = ['# 上下文交接', '触发方式：模型主动换窗（new_context）。', '## 最新请求（原话）', '- `#26293` 用方向1', '当前是第 15 个窗口（上一个是第 14 个）。', '## 上一次助手的最后回复（#26285）', '已生成三套瓶形原型。', '## 进行中 / 受阻的任务', '- **mamba-tea-ui-skin**：皮肤实现（进行中）', '## 最近的动作（旧→新）', '- `#26359` **apply_patch** lib/config.js：completed', '## 文件工作集（最近被改动的）', '- `lib/client.js`（`#26430`）'].join('\n')
  const handoffCollapsed = renderWith(() => t.HandoffView({ skin: 'mamba-tea', node: { data: { seq: '26450', text: sampleHandoff } } }), { 0: false })
  assert.equal(handoffCollapsed.props['data-ui-skin'], 'mamba-tea')
  for (const cls of ['ccc_mbHbar', 'ccc_mbHcap', 'ccc_mbHring', 'ccc_mbHneck', 'ccc_mbHbody', 'ccc_mbHava', 'ccc_mbHbot']) {
    assert.equal(walk(handoffCollapsed, (n) => hasClass(n, cls)).length, 1, '横卧冰红茶交接条缺少瓶形部件：' + cls)
  }
  const handoffExpanded = renderWith(() => t.HandoffView({ skin: 'mamba-tea', node: { data: { seq: '26450', text: sampleHandoff } } }), { 0: true })
  for (const cls of ['ccc_mbHfBottle', 'ccc_mbHfCap', 'ccc_mbHfSh', 'ccc_mbHfBody', 'ccc_mbHfHero', 'ccc_mbHfBase']) {
    assert.equal(walk(handoffExpanded, (n) => hasClass(n, cls)).length, 1, '展开立瓶交接卡缺少结构段：' + cls)
  }
  assert.ok(walk(handoffExpanded, (n) => n.type === 'img' && n.props?.src === t.MAMBA_HERO_IMG).length === 1, '展开立瓶交接卡内嵌 500mL 主视觉')

  const reminderExpanded = renderWith(() => t.ReminderView({ skin: 'mamba-tea', node: { data: { text: __test.THRESHOLD_REMINDER_TEXT } } }), { 0: true })
  assert.equal(reminderExpanded.props['data-ui-skin'], 'mamba-tea')
  for (const cls of ['ccr_mbHbar', 'ccr_mbHcap', 'ccr_mbHring', 'ccr_mbHneck', 'ccr_mbHbody', 'ccr_mbHbot', 'ccr_mbRmBody']) {
    assert.equal(walk(reminderExpanded, (n) => hasClass(n, cls)).length, 1, '到点提醒随身瓶缺少结构段：' + cls)
  }
  assert.ok(textOfTree(reminderExpanded).includes('到点满杯 · 24s'))
})
test('35. DeepSeek 娘二头身 Q 版蓝色大肥鱼独立漫画手账皮肤（三皮肤契约 / 实测 WebP / 独立 VDOM / 零瓶形残余）', () => {
  // 35a. Host 与 Client 三皮肤契约同步
  assert.deepEqual(__test.UI_SKIN_OPTIONS, ['prism', 'mamba-tea', 'deepseek-whale'])
  assert.equal(__test.sanitizeFieldValue('uiSkin', 'deepseek-whale'), 'deepseek-whale')
  assert.equal(__test.sanitizeFieldValue('uiSkin', 'bad', 'deepseek-whale'), 'deepseek-whale')
  const schema = buildConfigSchema()
  assert.equal(schema({ uiSkin: 'deepseek-whale' }).uiSkin.get(), 'deepseek-whale')
  assert.equal(CodexCompactionPlugin.Config({ uiSkin: 'deepseek-whale' }).uiSkin.get(), 'deepseek-whale')

  const loadVdomClient = () => {
    const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
    let def
    new Function('window', src)({ __ModuleLoader__: { load(v) { def = v } } })
    let stateOverrides = {}
    let callIdx = 0
    const fakeReact = {
      Fragment: 'Fragment',
      createElement(type, props, ...children) {
        return { type, props: props || {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) }
      },
      useState(init) {
        const idx = callIdx++
        const val = Object.prototype.hasOwnProperty.call(stateOverrides, idx)
          ? stateOverrides[idx]
          : (typeof init === 'function' ? init() : init)
        return [val, () => {}]
      },
      useRef(init) { return { current: init } },
      useEffect() {}
    }
    const mod = def.factory((name) => { if (name === 'react') return fakeReact; throw new Error('unexpected require ' + name) })
    return { mod, renderWith(fn, overrides = {}) { stateOverrides = overrides; callIdx = 0; return fn() } }
  }
  const walk = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (pred(node)) out.push(node)
    if (Array.isArray(node.children)) for (const c of node.children) walk(c, pred, out)
    return out
  }
  const hasClass = (n, cls) => typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes(cls)
  const textOfTree = (n) => (typeof n === 'string' || typeof n === 'number') ? String(n) : (!n || typeof n !== 'object') ? '' : (n.children || []).map(textOfTree).join('')
  const decodeWebpSize = (uri) => {
    const buf = Buffer.from(uri.split(',')[1], 'base64')
    assert.equal(buf.toString('ascii', 0, 4), 'RIFF')
    assert.equal(buf.toString('ascii', 8, 12), 'WEBP')
    const chunk = buf.toString('ascii', 12, 16)
    if (chunk === 'VP8 ') return [buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff]
    if (chunk === 'VP8X') return [1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)), 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16))]
    throw new Error('unexpected webp chunk ' + chunk)
  }

  const { mod, renderWith } = loadVdomClient()
  const t = mod.__test
  assert.deepEqual(t.CFG_SPECS, __test.FIELD_SPECS, '客户端 CFG_SPECS 与 Host FIELD_SPECS 三皮肤对齐')
  assert.equal(t.normalizeUiSkin('deepseek-whale'), 'deepseek-whale', 'normalizeUiSkin 必须支持 deepseek-whale')
  assert.equal(t.validateClientEdits({ ...t.CFG_DEFAULTS, uiSkin: 'deepseek-whale' }, ['uiSkin']).length, 0)
  assert.deepEqual(decodeWebpSize(t.WHALE_HERO_IMG), [640, 360], 'Q 版吃白饭主视觉 WebP 尺寸应为 640x360')
  assert.deepEqual(decodeWebpSize(t.WHALE_BADGE_IMG), [200, 200], 'Q 版正脸头像 WebP 尺寸应为 200x200')

  // 35b. skinStore 三皮肤热切与预览回退
  t.skinStore.reset()
  t.skinStore.setPersisted('deepseek-whale')
  assert.equal(t.skinStore.get(), 'deepseek-whale')
  t.skinStore.setPreview('mamba-tea')
  assert.equal(t.skinStore.get(), 'mamba-tea')
  assert.equal(t.skinStore.getPersisted(), 'deepseek-whale')
  t.skinStore.setPreview(null)
  assert.equal(t.skinStore.get(), 'deepseek-whale')

  // 35c. 独立原创漫画干饭手账控制台（非对称双栏明信片舞台 + 2x2 读数 + 结账托盘，零瓶形残余）
  const whaleForm = {
    getSnapshot: () => ({ status: 'ready', writable: true, revision: 3, value: { ...t.CFG_DEFAULTS, uiSkin: 'deepseek-whale' }, user: { uiSkin: 'deepseek-whale' } }),
    subscribe: () => () => {},
    mutate: async () => true
  }
  const whalePanel = renderWith(() => t.ConfigPanel({ form: whaleForm }))
  assert.equal(whalePanel.props['data-ui-skin'], 'deepseek-whale')
  for (const cls of ['ccx_skin_whale', 'ccx_whBook', 'ccx_whBookTop', 'ccx_whLaceTop', 'ccx_whStage', 'ccx_whPostcard', 'ccx_whTape', 'ccx_whPhotoFrame', 'ccx_whSpeech', 'ccx_whHeroHead', 'ccx_whMain', 'ccx_whTray']) {
    assert.equal(walk(whalePanel, (n) => hasClass(n, cls)).length, 1, '独立 Q 版手账控制台缺少部件：' + cls)
  }
  for (const forbidden of ['ccx_whSpout', 'ccx_whCrown', 'ccx_whTail', 'ccx_mbCap']) {
    assert.equal(walk(whalePanel, (n) => hasClass(n, forbidden)).length, 0, '严禁残余牢大瓶形模板结构：' + forbidden)
  }
  assert.equal(walk(whalePanel, (n) => n.type === 'img' && n.props?.src === t.WHALE_HERO_IMG).length, 1, '左翼明信片须展示 Q 版举白饭碗 16:9 主视觉')
  assert.equal(walk(whalePanel, (n) => n.type === 'img' && n.props?.src === t.WHALE_BADGE_IMG).length, 1, '明信片对白条须展示 Q 版正脸头像')
  assert.equal(walk(whalePanel, (n) => n.props?.['data-skin-option']).length, 3, '皮肤切换器应列出全部 3 套皮肤')

  // 35d. 漫画贴纸探头对白气泡交接卡 + 展开蓝白活页手账 + 无分段纯文本兜底页脚
  const sampleHandoff = ['# 上下文交接', '触发方式：模型主动换窗（new_context）。', '## 最新请求（原话）', '- `#27001` 做蓝色大肥鱼皮肤', '当前是第 16 个窗口（上一个是第 15 个）。', '## 上一次助手的最后回复（#26999）', '已准备就绪。', '## 进行中 / 受阻的任务', '- **whale-skin**：手账重构（进行中）', '## 最近的动作（旧→新）', '- `#27002` **edit** lib/client.js：ok', '## 文件工作集（最近被改动的）', '- `lib/client.js`（`#27002`）'].join('\n')
  const hfCollapsed = renderWith(() => t.HandoffView({ skin: 'deepseek-whale', node: { data: { seq: '27010', text: sampleHandoff } } }), { 0: false })
  assert.equal(hfCollapsed.props['data-ui-skin'], 'deepseek-whale')
  for (const cls of ['ccc_whCard', 'ccc_whSticker', 'ccc_whStickerBow', 'ccc_whBubble', 'ccc_whJump', 'ccc_whToggle']) {
    assert.equal(walk(hfCollapsed, (n) => hasClass(n, cls)).length, 1, '漫画对白气泡交接卡缺少部件：' + cls)
  }
  assert.equal(walk(hfCollapsed, (n) => hasClass(n, 'ccc_whHtail')).length, 0, '折叠交接卡不应套用横卧瓶/横卧鱼模板')
  const hfExpanded = renderWith(() => t.HandoffView({ skin: 'deepseek-whale', node: { data: { seq: '27010', text: sampleHandoff } } }), { 0: true })
  for (const cls of ['ccc_whNotebook', 'ccc_whNbHead', 'ccc_whNbLace', 'ccc_whNbBody', 'ccc_whNbHero', 'ccc_whNbPic', 'ccc_whNbFoot']) {
    assert.equal(walk(hfExpanded, (n) => hasClass(n, cls)).length, 1, '展开蓝白活页手账缺少结构段：' + cls)
  }
  assert.equal(walk(hfExpanded, (n) => n.type === 'img' && n.props?.src === t.WHALE_HERO_IMG).length, 1, '展开活页手账须展示 Q 版吃白饭插画')
  const hfPlain = renderWith(() => t.HandoffView({ skin: 'deepseek-whale', node: { data: { seq: '27011', text: '无分段纯文本交接' } } }), { 0: true })
  assert.equal(walk(hfPlain, (n) => hasClass(n, 'ccc_whNbFoot')).length, 1, '无分段纯文本兜底态仍保留手账复制页脚')

  // 35e. 奶油蜂蜜饭点便利贴提醒卡 + 横线撕边便签纸展开态
  const remExpanded = renderWith(() => t.ReminderView({ skin: 'deepseek-whale', node: { data: { text: __test.THRESHOLD_REMINDER_TEXT } } }), { 0: true })
  assert.equal(remExpanded.props['data-ui-skin'], 'deepseek-whale')
  for (const cls of ['ccr_whMemo', 'ccr_whMemoTape', 'ccr_whMemoAva', 'ccr_whMemoBadge', 'ccr_whMemoBtn', 'ccr_whMemoSheet', 'ccr_whMemoTear', 'ccr_whMemoIn']) {
    assert.equal(walk(remExpanded, (n) => hasClass(n, cls)).length, 1, '奶油饭点便利贴提醒卡缺少部件：' + cls)
  }
  assert.ok(textOfTree(remExpanded).includes('该添白饭 · 到点提醒'))
})

test('36. 插件新版本检查与三皮肤三入口提醒全链路（SemVer / 双源合并 / 缓存冷却 / RPC 鉴权 / 浮卡与徽章）', async () => {
  // 36a. 单一事实源：package.json、Host readInstalledVersion() 与 Client PLUGIN_VERSION 必须完全一致
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(__test.readInstalledVersion(), pkg.version, 'Host readInstalledVersion 必须等于 package.json version')
  assert.equal(__test.sanitizeFieldValue('checkUpdates', false), false)
  assert.equal(__test.sanitizeFieldValue('checkUpdates', 'bad'), true)
  assert.equal(CodexCompactionPlugin.Config({ checkUpdates: false }).checkUpdates.get(), false)

  // 36b. SemVer 2.0.0 比较矩阵
  assert.equal(__test.compareSemver('2.2.0', '2.1.0'), 1)
  assert.equal(__test.compareSemver('v2.1.0', '2.1.0'), 0)
  assert.equal(__test.compareSemver('2.1.0-rc.1', '2.1.0'), -1)
  assert.equal(__test.compareSemver('2.1.0-rc.10', '2.1.0-rc.2'), 1)
  assert.equal(__test.compareSemver('2.1.0+build.9', '2.1.0'), 0)
  assert.equal(__test.compareSemver('not-a-ver', '2.1.0'), null)

  // 36c. 外跳链接安全白名单（仅放行 https npm / npmmirror 的 /package/ 页面，拦截 GitHub/危险协议/域绕过）
  assert.equal(__test.sanitizePackageUrl('https://www.npmjs.com/package/dsh-compact-codex/v/2.2.0'), 'https://www.npmjs.com/package/dsh-compact-codex/v/2.2.0')
  assert.equal(__test.sanitizePackageUrl('https://npmmirror.com/package/dsh-compact-codex'), 'https://npmmirror.com/package/dsh-compact-codex')
  assert.equal(__test.sanitizePackageUrl('javascript:alert(1)'), __test.NPM_PACKAGE_URL)
  assert.equal(__test.sanitizePackageUrl('http://www.npmjs.com/package/dsh-compact-codex'), __test.NPM_PACKAGE_URL)
  assert.equal(__test.sanitizePackageUrl('https://github.com/niszhum/dsh-compact-codex/releases/tag/v2.2.0'), __test.NPM_PACKAGE_URL)
  assert.equal(__test.sanitizePackageUrl('https://www.npmjs.com/login'), __test.NPM_PACKAGE_URL)
  assert.equal(__test.sanitizePackageUrl('https://npmjs.com.evil.example/package/dsh-compact-codex'), __test.NPM_PACKAGE_URL)
  assert.equal(__test.sanitizePackageUrl('https://evil.example/phish'), __test.NPM_PACKAGE_URL)

  // 36d. npm 双源合并策略：同版本优先 npmjs 官方主源并补全镜像元数据；镜像领先或主源失败时择优取 npmmirror；兼容 /latest 与 packument
  const mergedNpmPrimary = __test.mergeNpmVersionSources('2.1.0', { name: 'dsh-compact-codex', version: '2.2.0' }, { name: 'dsh-compact-codex', 'dist-tags': { latest: '2.2.0' }, versions: { '2.2.0': { description: 'Codex 压缩引擎 npm 新版' } }, time: { '2.2.0': '2026-12-22T00:00:00Z' } })
  assert.equal(mergedNpmPrimary.hasUpdate, true)
  assert.equal(mergedNpmPrimary.latestVersion, '2.2.0')
  assert.equal(mergedNpmPrimary.source, 'npm')
  assert.equal(mergedNpmPrimary.packageUrl, 'https://www.npmjs.com/package/dsh-compact-codex/v/2.2.0')
  assert.equal(mergedNpmPrimary.releaseName, 'dsh-compact-codex@2.2.0')
  assert.ok(mergedNpmPrimary.releaseNotes.includes('Codex 压缩引擎'))
  assert.equal(mergedNpmPrimary.publishedAt, '2026-12-22T00:00:00Z')
  assert.equal(mergedNpmPrimary.updateCommand, 'dsh plugin --profile desktop add dsh-compact-codex@latest')

  const mergedMirrorAhead = __test.mergeNpmVersionSources('2.1.0', { version: '2.1.3' }, { version: '2.3.0', description: '镜像抢先同步版' })
  assert.equal(mergedMirrorAhead.hasUpdate, true)
  assert.equal(mergedMirrorAhead.latestVersion, '2.3.0')
  assert.equal(mergedMirrorAhead.source, 'npmmirror')
  assert.equal(mergedMirrorAhead.packageUrl, 'https://www.npmjs.com/package/dsh-compact-codex/v/2.3.0')

  const mergedUpToDate = __test.mergeNpmVersionSources('2.1.0', { version: '2.1.0' }, null)
  assert.equal(mergedUpToDate.hasUpdate, false)
  assert.equal(mergedUpToDate.status, 'up-to-date')
  assert.equal(mergedUpToDate.packageUrl, __test.NPM_PACKAGE_URL)
  assert.equal(__test.mergeNpmVersionSources('2.1.0', null, null), undefined)

  // 36e. createUpdateChecker：npm 双源并发去重、单源容错、6h 缓存、force 绕过、关闭开关零外网、双源 404 友好提示与失败冷却
  let clock = 1_700_000_000_000
  let fetchCalls = 0
  const requestedUrls = []
  let enabled = true
  const notified = []
  const checker = __test.createUpdateChecker({
    currentVersion: '2.1.0',
    now: () => clock,
    cacheTtlMs: 60_000,
    errorTtlMs: 10_000,
    isEnabled: () => enabled,
    onUpdateAvailable: (s) => notified.push(s.latestVersion),
    async fetchImpl(url) {
      fetchCalls += 1
      requestedUrls.push(url)
      if (url.includes('registry.npmjs.org')) return { ok: false, status: 503, async json() { return {} } }
      return { ok: true, status: 200, async json() { return { name: 'dsh-compact-codex', version: '2.3.0', description: 'npmmirror 兜底' } } }
    }
  })
  const [r1, r2] = await Promise.all([checker.check(), checker.check()])
  assert.equal(fetchCalls, 2, '单次双源并发去重只应各请求 1 次（总计 2 次）')
  assert.ok(requestedUrls.some((u) => u.startsWith('https://registry.npmjs.org/')), '必须请求 npmjs 主源')
  assert.ok(requestedUrls.some((u) => u.startsWith('https://registry.npmmirror.com/')), '必须请求 npmmirror 镜像源')
  assert.equal(r1.hasUpdate, true)
  assert.equal(r1.source, 'npmmirror')
  assert.equal(r2.latestVersion, '2.3.0')
  assert.deepEqual(notified, ['2.3.0'], '同一版本只通知一次')
  // 命中缓存不再发外网请求
  await checker.check()
  assert.equal(fetchCalls, 2, '缓存有效期内不应重复发起网络请求')
  // force=true 强制绕过缓存重新检查
  await checker.check({ force: true })
  assert.equal(fetchCalls, 4, 'force=true 必须绕过缓存重新发请求')
  assert.deepEqual(notified, ['2.3.0'], '重复检测到相同新版本不重复刷日志')
  // 关闭自动检查开关时，非强制检查不发请求
  enabled = false
  clock += 120_000
  const disabledSnap = await checker.check()
  assert.equal(disabledSnap.status, 'disabled')
  assert.equal(fetchCalls, 4, '关闭 checkUpdates 时非强制检查零外网请求')
  checker.dispose()

  // 双源均返回 404 时给出明确未发布提示，并在 errorTtlMs 内走错误冷却
  let notFoundCalls = 0
  const nfChecker = __test.createUpdateChecker({
    currentVersion: '2.1.3',
    now: () => clock,
    errorTtlMs: 10_000,
    async fetchImpl() { notFoundCalls += 1; return { ok: false, status: 404, async json() { return {} } } }
  })
  const nfSnap = await nfChecker.check()
  assert.equal(nfSnap.status, 'error')
  assert.ok(nfSnap.error.includes('npm 尚未发布'), '双源 404 应返回清晰的 npm 未发布诊断')
  await nfChecker.check()
  assert.equal(notFoundCalls, 2, '错误冷却期内不得重复请求')
  nfChecker.dispose()

  // 36f. registerUpdateNotifier 挂载 /compact-codex RPC：严格校验 owner 权限与未知方法拒收
  const handlers = new Map()
  const fakeCtx = {
    logger: () => ({ info() {} }),
    inject(deps, cb) {
      assert.deepEqual(deps, ['connection', 'webServer'])
      cb({ connection: { rpc: { handle(ch, fn) { handlers.set(ch, fn) } } } })
    }
  }
  const regChecker = __test.registerUpdateNotifier(fakeCtx, {
    autoStart: false,
    currentVersion: '2.1.0',
    async fetchImpl(url) {
      if (url.includes('registry.npmjs.org')) return { ok: true, status: 200, async json() { return { name: 'dsh-compact-codex', version: '2.4.0', description: 'npm 正式版' } } }
      return { ok: true, status: 200, async json() { return { name: 'dsh-compact-codex', version: '2.4.0' } } }
    }
  })
  const rpcFn = handlers.get(__test.UPDATE_RPC_CHANNEL)
  assert.equal(typeof rpcFn, 'function', '锚点行必须注册 /compact-codex RPC 通道')
  const forbiddenRes = await rpcFn(__test.UPDATE_RPC_METHOD, {}, undefined, { principal: { kind: 'guest' } })
  assert.equal(forbiddenRes.ok, false)
  assert.equal(forbiddenRes.error.code, 'compact-codex/forbidden')
  const unknownRes = await rpcFn('bad-method', {}, undefined, { principal: { kind: 'owner' } })
  assert.equal(unknownRes.ok, false)
  assert.equal(unknownRes.error.code, 'compact-codex/unknown-method')
  const okRes = await rpcFn(__test.UPDATE_RPC_METHOD, { force: true }, undefined, { principal: { kind: 'owner' } })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.value.hasUpdate, true)
  assert.equal(okRes.value.latestVersion, '2.4.0')
  assert.equal(okRes.value.source, 'npm')
  assert.equal(okRes.value.packageUrl, 'https://www.npmjs.com/package/dsh-compact-codex/v/2.4.0')
  assert.equal(okRes.value.updateCommand, 'dsh plugin --profile desktop add dsh-compact-codex@latest')
  regChecker.dispose()

  // 36g. Client 侧 PLUGIN_VERSION 对齐、updateStore 状态流转与三入口 VDOM 验收
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let def
  new Function('window', src)({ __ModuleLoader__: { load(v) { def = v } } })
  const fakeReact = {
    Fragment: 'Fragment',
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) }
    },
    useState(init) { return [typeof init === 'function' ? init() : init, () => {}] },
    useRef(init) { return { current: init } },
    useEffect() {}
  }
  const mod = def.factory((name) => { if (name === 'react') return fakeReact; throw new Error('unexpected require ' + name) })
  const t = mod.__test
  const walk = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (pred(node)) out.push(node)
    if (Array.isArray(node.children)) for (const c of node.children) walk(c, pred, out)
    return out
  }
  const hasClass = (n, cls) => typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes(cls)

  assert.equal(t.PLUGIN_VERSION, pkg.version, '客户端 PLUGIN_VERSION 必须与 package.json version 严格一致')
  assert.equal(t.safeNpmHref('https://www.npmjs.com/package/dsh-compact-codex/v/2.5.0'), 'https://www.npmjs.com/package/dsh-compact-codex/v/2.5.0')
  assert.equal(t.safeNpmHref('javascript:alert(1)'), __test.NPM_PACKAGE_URL)
  assert.equal(t.safeNpmHref('https://github.com/niszhum/dsh-compact-codex/releases/tag/v2.5.0'), __test.NPM_PACKAGE_URL)
  assert.equal(t.safeNpmHref('https://npmjs.com.evil.example/package/dsh-compact-codex'), __test.NPM_PACKAGE_URL)
  assert.equal(t.DEFAULT_UPDATE_CMD, __test.DEFAULT_UPDATE_COMMAND)
  t.updateStore.reset()
  assert.equal(t.UpdateOverlay({ skin: 'prism' }), null, '无更新时全局浮卡必须返回 null（零 DOM 干扰）')
  assert.equal(t.PluginDetailUpdateBadge({ subject: { kind: 'bundle', pkg: { name: 'dsh-compact-codex' } } }), null)

  t.updateStore.setSnapshot({ status: 'update-available', currentVersion: pkg.version, latestVersion: '2.5.0', hasUpdate: true, packageName: 'dsh-compact-codex', packageUrl: 'https://www.npmjs.com/package/dsh-compact-codex/v/2.5.0', releaseName: 'dsh-compact-codex@2.5.0', source: 'npm', checkedAt: Date.now() })
  for (const sk of ['prism', 'mamba-tea', 'deepseek-whale']) {
    const ov = t.UpdateOverlay({ skin: sk })
    assert.ok(ov !== null && ov.props['data-ui-skin'] === sk, '浮卡应响应皮肤：' + sk)
    const links = walk(ov, (n) => n.type === 'a')
    assert.equal(links.length, 1)
    assert.equal(links[0].props.href, 'https://www.npmjs.com/package/dsh-compact-codex/v/2.5.0')
  }
  const whaleOv = t.UpdateOverlay({ skin: 'deepseek-whale' })
  assert.equal(walk(whaleOv, (n) => hasClass(n, 'ccu_tape')).length, 1, '大肥鱼浮卡应带斜贴和纸胶带')
  const badgeSelf = t.PluginDetailUpdateBadge({ subject: { kind: 'bundle', pkg: { name: 'dsh-compact-codex' } } })
  assert.ok(badgeSelf !== null && badgeSelf.props['data-compact-codex-update-badge'] === '2.5.0')
  assert.ok(String(badgeSelf.props.title).includes('npm') && !String(badgeSelf.props.title).includes('GitHub'))
  assert.equal(t.PluginDetailUpdateBadge({ subject: { kind: 'bundle', pkg: { name: 'other-plugin' } } }), null, '详情徽章严禁误挂其他插件')

  // 忽略 v2.5.0 后浮卡隐藏，但若发现更新的 v2.6.0 则重新浮出；关闭 checkUpdates 后也隐藏
  t.updateStore.dismissVersion('2.5.0')
  assert.equal(t.UpdateOverlay({ skin: 'prism' }), null, '忽略当前最新版本后浮卡必须隐藏')
  t.updateStore.setSnapshot({ status: 'update-available', currentVersion: pkg.version, latestVersion: '2.6.0', hasUpdate: true, packageName: 'dsh-compact-codex', packageUrl: 'https://www.npmjs.com/package/dsh-compact-codex/v/2.6.0' })
  assert.ok(t.UpdateOverlay({ skin: 'prism' }) !== null, '出现更高新版本 v2.6.0 时浮卡必须重新提醒')
  t.updateStore.setEnabled(false)
  assert.equal(t.UpdateOverlay({ skin: 'prism' }), null, '关闭 checkUpdates 后浮卡必须隐藏')
  t.updateStore.setEnabled(true)

  // 三皮肤配置面板均包含更新状态条与 ccx-checkUpdates 开关
  for (const sk of ['prism', 'mamba-tea', 'deepseek-whale']) {
    const panel = t.ConfigPanel({ form: { getSnapshot: () => ({ status: 'ready', writable: true, revision: 1, value: { ...t.CFG_DEFAULTS, uiSkin: sk }, user: {} }), subscribe: () => () => {}, mutate: async () => true } })
    assert.equal(walk(panel, (n) => hasClass(n, 'ccx_updBar')).length, 1, sk + ' 配置面板缺少版本更新条')
    assert.equal(walk(panel, (n) => n.props?.id === 'ccx-checkUpdates').length, 1, sk + ' 配置面板缺少 checkUpdates 开关')
  }
  t.updateStore.reset()

  // 36h. 客户端 apply() 严格满足 DSH 宿主 SlotCore 契约（keyed 用 options.key、list 用 options.id、零同步报错、连接就绪自动同步与热卸载释放）
  const slotSpecs = {
    'conversation.chat.node': { kind: 'keyed', scope: 'session' },
    'plugins.bundle.config': { kind: 'keyed', scope: 'root' },
    'shell.overlay': { kind: 'list', scope: 'root' },
    'plugins.detail.badge': { kind: 'list', scope: 'root' }
  }
  const slotTable = new Map(Object.keys(slotSpecs).map((k) => [k, []]))
  const disposers = []
  let connState = 'connecting'
  let connCb = null
  const rpcCalls = []
  const strictSlots = {
    inject(name, fn) {
      if (!slotSpecs[name]) throw new Error(`slot "${name}" is not declared`)
      const d = fn()
      disposers.push(d)
      return d
    },
    register(options, component) {
      const spec = slotSpecs[options?.name]
      if (!spec) throw new Error(`slot "${options?.name}" is not declared`)
      const bucket = slotTable.get(options.name)
      const prio = options.priority ?? 0
      if (spec.kind === 'keyed') {
        if (options.key === undefined) throw new Error(`keyed slot "${options.name}" requires options.key`)
        if (bucket.some((e) => e.options.key === options.key && (e.options.priority ?? 0) === prio)) {
          throw new Error(`keyed slot "${options.name}" already has an entry for key "${options.key}"`)
        }
      } else if (spec.kind === 'list') {
        if (options.id === undefined) throw new Error(`list slot "${options.name}" requires options.id`)
        if (options.key !== undefined) throw new Error(`list slot "${options.name}" must not pass options.key`)
        if (bucket.some((e) => e.options.id === options.id && (e.options.priority ?? 0) === prio)) {
          throw new Error(`list slot "${options.name}" already has an entry with id "${options.id}"`)
        }
      }
      const rec = { options, component }
      bucket.push(rec)
      return () => {
        const idx = bucket.indexOf(rec)
        if (idx !== -1) bucket.splice(idx, 1)
      }
    }
  }
  const strictCtx = {
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
    uiConversation: { events: { register() {} } },
    slots: strictSlots,
    inject(deps, fn) {
      if (deps.includes('configForms')) {
        fn({
          slots: strictSlots,
          configForms: { get: () => ({ getSnapshot: () => ({ value: { uiSkin: 'deepseek-whale', checkUpdates: true } }), subscribe: () => () => {} }) },
          effect: this.effect
        })
      }
      if (deps.includes('connection')) {
        fn({
          connection: {
            state: { getSnapshot: () => connState, subscribe: (cb) => { connCb = cb; return () => { connCb = null } } },
            rpc: {
              async call(channel, method, payload) {
                rpcCalls.push({ channel, method, payload })
                return {
                  ok: true,
                  value: { status: 'update-available', currentVersion: pkg.version, latestVersion: '2.9.0', hasUpdate: true, packageName: 'dsh-compact-codex', packageUrl: 'https://www.npmjs.com/package/dsh-compact-codex/v/2.9.0', releaseName: 'dsh-compact-codex@2.9.0', source: 'npm', checkedAt: Date.now() }
                }
              }
            }
          },
          effect: this.effect
        })
      }
    }
  }
  mod.apply(strictCtx)
  assert.deepEqual(slotTable.get('conversation.chat.node').map((e) => e.options.key), ['compact-codex-handoff', t.REMINDER_KIND])
  assert.deepEqual(slotTable.get('plugins.bundle.config').map((e) => e.options.key), [t.BUNDLE_KEY])
  assert.deepEqual(slotTable.get('shell.overlay').map((e) => e.options.id), [t.BUNDLE_KEY + '-update-overlay'])
  assert.deepEqual(slotTable.get('plugins.detail.badge').map((e) => e.options.id), [t.BUNDLE_KEY + '-update-badge'])
  assert.equal(rpcCalls.length, 0, '连接尚未 connected 时不应抢发 RPC')
  connState = 'connected'
  connCb()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(rpcCalls.length, 1, '连接进入 connected 后应自动拉取一次版本检查 RPC')
  assert.equal(rpcCalls[0].channel, __test.UPDATE_RPC_CHANNEL)
  assert.equal(rpcCalls[0].method, __test.UPDATE_RPC_METHOD)
  assert.equal(t.updateStore.get().snapshot.latestVersion, '2.9.0')
  for (const d of disposers.splice(0)) if (typeof d === 'function') d()
  assert.equal(connCb, null, '热卸载必须释放 connection 状态订阅')
  for (const [slotName, list] of slotTable.entries()) {
    assert.equal(list.length, 0, '热卸载必须清空 slot 注册：' + slotName)
  }
  t.updateStore.reset()

  // 36i. package.json 必须满足 npm 公开发布契约（无 private: true、access: public、files 涵盖核心入口）
  assert.equal(pkg.name, 'dsh-compact-codex')
  assert.notEqual(pkg.private, true, '面向 npm 更新的包不得保留 private: true')
  assert.equal(pkg.publishConfig?.access, 'public')
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('lib') && pkg.files.includes('cordis.patch.yml'))
})

test('DSH 0.4+ 兼容：prepareBaseCompactionConfig 在支持 quoteTokens 且移除 compactionRetries 的基类下正确注入与清洗', () => {
  const schema04 = {
    dict: {
      thresholdRatio: {}, headroomTokens: {}, quoteTokens: {}, maxTokens: {}, auto: {},
      modelPolicies: { inner: { dict: { provider: {}, model: {}, quoteTokens: {}, maxOverflowRetries: {} } } }
    }
  }
  const { superConfig, policyRetries } = __test.prepareBaseCompactionConfig(
    { modelPolicies: [{ provider: 'p1', model: 'm1', compactionRetries: 3, maxOverflowRetries: 2 }] },
    { initialRatio: 0.8, headroomInit: 16384, maxTokens: 16384 },
    schema04
  )
  assert.equal(superConfig.quoteTokens, 0)
  assert.equal(superConfig.modelPolicies[0].quoteTokens, 0)
  assert.equal('compactionRetries' in superConfig.modelPolicies[0], false)
  assert.equal(superConfig.modelPolicies[0].maxOverflowRetries, 2)
  assert.equal(policyRetries.get('p1\0m1'), 3)

  const schema03 = {
    dict: {
      thresholdRatio: {}, headroomTokens: {}, maxTokens: {}, compactionRetries: {}, auto: {},
      modelPolicies: { inner: { dict: { provider: {}, model: {}, compactionRetries: {}, maxOverflowRetries: {} } } }
    }
  }
  const r03 = __test.prepareBaseCompactionConfig(
    { modelPolicies: [{ provider: 'p1', model: 'm1', compactionRetries: 3 }] },
    { initialRatio: 0.8, headroomInit: 16384, maxTokens: 16384 },
    schema03
  )
  assert.equal('quoteTokens' in r03.superConfig, false)
  assert.equal('quoteTokens' in r03.superConfig.modelPolicies[0], false)
  assert.equal(r03.superConfig.modelPolicies[0].compactionRetries, 3)
  assert.equal(r03.policyRetries.get('p1\0m1'), 3)
})

test('37. v2.1.2 独立审查缺陷全链路回归（DSH 0.4 压力公式 / 单步保活采样 / workingDirectory 与独立主机 / auto:false 双路守卫 / 复合 PTC 自指 / 更新器取消隔离 / Hooks 恒定）', async () => {
  // F1: DeepSeek 1M/256k 与 128k/128k 路由在 DSH 0.4 下不因 reservedCompletionTokens 锁死阈值或湮灭 hardBufferTokens
  const ds80 = __test.resolveBudgetSpec({ thresholdRatio: 0.8, headroomTokens: 0, hardBufferRatio: 0.94 }, { provider: 'deepseek', model: 'deepseek-chat' }, 1_048_576, 256_000, null)
  const ds90 = __test.resolveBudgetSpec({ thresholdRatio: 0.9, headroomTokens: 0, hardBufferRatio: 0.94 }, { provider: 'deepseek', model: 'deepseek-chat' }, 1_048_576, 256_000, null)
  assert.equal(ds80.thresholdTokens, Math.floor(1_048_576 * 0.8))
  assert.equal(ds90.thresholdTokens, Math.floor(1_048_576 * 0.9))
  assert.equal(ds80.hardBufferTokens, Math.floor(1_048_576 * 0.94))
  const m128 = __test.resolveBudgetSpec({ thresholdRatio: 0.8, headroomTokens: 0, hardBufferRatio: 0.94 }, { provider: 'p', model: 'm128' }, 128_000, 128_000, null)
  assert.equal(m128.thresholdTokens, 102_400)
  assert.equal(m128.hardBufferTokens, 120_320)

  // F2 & F6B: 单步 85k 回合结束进入 idle 后立即采样 usage 并可在到期时触发保活，切回 running 时立即取消在途保活流且不记失败
  const evs = []
  let streamCalls = 0
  let abortedInFlight = false
  let releaseStream
  const s2 = {
    id: 'f2-single-step-' + Date.now(),
    seq: 1,
    requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-chat' }, tools: [] }),
    deriveMessages: () => [{ role: 'user', content: 'hi' }],
    snapshotEvents: () => evs
  }
  const ag2 = { session: s2, status: 'running' }
  const h2 = { preStep: [], sessionEvent: [], agentStatus: [] }
  const eff2 = []
  const ctx2 = {
    tokenMeter: { measure: () => ({ totalTokens: 85_000, surfaceTokens: 85_000, surfaceDeltaTokens: 0 }) },
    llm: {
      async *stream(req) {
        streamCalls += 1
        await new Promise((resolve) => {
          releaseStream = resolve
          req.signal.addEventListener('abort', () => { abortedInFlight = true; resolve() }, { once: true })
        })
        yield { usage: { cacheReadTokens: 85_000, cacheWriteTokens: 0 } }
      }
    },
    on(ev, fn) {
      if (ev === 'agent/pre-step') h2.preStep.push(fn)
      if (ev === 'session/event') h2.sessionEvent.push(fn)
      if (ev === 'agent/status') h2.agentStatus.push(fn)
    },
    effect(fn) { eff2.push(fn()) }
  }
  let nowOffset = 0
  const realNow = Date.now
  try {
    __test.registerCacheKeeper(ctx2, { liveSetting: (k, fb) => (k === 'keepaliveAfterMs' ? 500 : k === 'cacheTtlMs' ? 60_000 : k === 'minCacheReadTokens' ? 40_000 : k === 'checkEveryMs' ? 60_000 : fb) }, {})
    await h2.preStep[0]({ agent: ag2, signal: new AbortController().signal }, async () => ({ kind: 'continue', messages: [] }))
    s2.seq = 2
    const aEv = { seq: 2, type: 'assistant/message', data: { usage: { inputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 85_000 }, message: { content: [{ type: 'text', text: 'ok' }] } } }
    evs.push(aEv)
    ctx2.tokenMeter.measure = () => ({ totalTokens: 85_500, surfaceTokens: 85_500, surfaceDeltaTokens: 0, baseline: { kind: 'usage', usage: aEv.data.usage } })
    for (const fn of h2.sessionEvent) fn(s2, aEv)
    const st2 = __test.cacheStateOf(s2)
    assert.equal(st2.cachedPrefixTokens, 85_000, 'assistant/message 落盘即刻更新 cachedPrefixTokens')
    assert.ok(st2.calibration !== null && st2.windowPrefillBaseline === 85_500, '单步回合结束同步更新校准与 prefill 基线')
    Date.now = () => realNow() + nowOffset
    nowOffset = 600
    ag2.status = 'idle'
    for (const fn of h2.agentStatus) fn({ agent: ag2, status: 'idle' })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(st2.lastCacheBreak, null, '单步首轮写缓存响应跨 session/event 与 idle 双重观测绝不误报断链')
    assert.equal(streamCalls, 1, '单步大前缀回合进入 idle 到期应正常触发保活')
    ag2.status = 'running'
    for (const fn of h2.agentStatus) fn({ agent: ag2, status: 'running' })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(abortedInFlight, true, '用户发起新请求进入 running 时立即取消在途保活流')
    assert.equal(st2.consecutiveFailures, 0, '主动取消保活流不得计入连续失败')
  } finally {
    Date.now = realNow
    if (releaseStream) releaseStream()
    for (const d of eff2) if (typeof d === 'function') d()
  }

  // F3: 四工具全部声明 host: independent，且 ledger_append 通过 workingDirectory / session.header.cwd 解析外部工作区与远程主机
  await withLedgerHome(async () => {
    const extDir = mkdtempSync(join(tmpdir(), 'ccx-ext-ws-'))
    const subDir = join(extDir, 'pkg')
    mkdirSync(subDir, { recursive: true })
    const targetFile = join(subDir, 'mod.js')
    writeFileSync(targetFile, 'export const MAGIC = 42\n', 'utf8')
    let remoteMode = false
    const reg = new Map()
    const tCtx = {
      get(name) {
        if (name === 'workingDirectory') {
          return {
            get: () => subDir,
            host: () => (remoteMode ? { id: 'ssh-box', cwd: '/srv/app' } : undefined)
          }
        }
        return undefined
      },
      inject(_d, fn) { fn({ tools: { register(t) { reg.set(t.name, t) } } }) },
      on() {}
    }
    __test.registerLedgerTools(tCtx)
    __test.registerHistoryTool(tCtx)
    __test.registerNewContextTool(tCtx, {})
    for (const name of ['ledger_append', 'ledger_read', 'history', 'new_context']) {
      assert.equal(reg.get(name)?.host, 'independent', name + ' 必须声明 host: independent')
    }
    const s3 = {
      id: 'f3-wd-session',
      seq: 2,
      header: { cwd: extDir },
      snapshotEvents: () => [{ seq: 1, time: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'work' }] } }],
      eventAt: () => undefined
    }
    try {
      await reg.get('ledger_append').execute({
        task_id: 't-local', title: 'local', status: 'in_progress', text: 'edit mod', next_step: 'verify',
        anchors: [{ path: 'mod.js', match: 'MAGIC = 42' }]
      }, { agent: { session: s3, options: {} }, signal: new AbortController().signal })
      remoteMode = true
      const rRemote = await reg.get('ledger_append').execute({
        task_id: 't-remote', title: 'remote', status: 'in_progress', text: 'edit remote', next_step: 'verify',
        anchors: [{ path: 'src/server.ts', match: 'listen(8080)' }]
      }, { agent: { session: s3, options: {} }, signal: new AbortController().signal })
      assert.match(rRemote.detail, /远程执行主机/)
      const saved = __test.readLedger(s3)
      assert.equal(saved[0].anchors[0].path, targetFile)
      assert.deepEqual(saved[0].anchors[0].lines, [1])
      assert.equal(saved[1].anchors[0].path, 'src/server.ts')
    } finally {
      rmSync(extDir, { recursive: true, force: true })
    }
  })

  // F4A & F4B: auto=false 阻断冷缓存自动换窗，且在 DSH 0.4 基类 request-finish cut 分支下绝不触发无效重发
  let coldCalls = 0
  const cEvs = [
    { seq: 1, time: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'q' }] } },
    { seq: 2, time: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] } } }
  ]
  const cSes = {
    id: 'f4-cold-' + Date.now(), seq: 2, surface: { nodes: [1, 2], replaceGeneration: 0 },
    eventAt: (s) => cEvs.find((e) => e.seq === s),
    deriveEventMessage: (s) => (s === 2 ? cEvs[1].data.message : { role: 'user', content: cEvs[0].data.content }),
    snapshotEvents: () => cEvs,
    requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-chat' } })
  }
  const cPre = []
  const cEff = []
  __test.registerCacheKeeper({
    tokenMeter: { measure: () => ({ totalTokens: 450_000 }) },
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: 1_000_000 } }) },
    on(ev, fn) { if (ev === 'agent/pre-step') cPre.push(fn) },
    effect(fn) { cEff.push(fn()) }
  }, {
    liveSetting: (k, fb) => (k === 'auto' ? false : k === 'coldSwitch' ? true : k === 'cacheTtlMs' ? 1000 : fb),
    async compactRegion() { coldCalls += 1; return { shadowedSeqs: [1, 2] } }
  }, {})
  __test.cacheStateOf(cSes).lastActivityAt = Date.now() - 10_000
  await cPre[1]({ agent: { session: cSes }, signal: new AbortController().signal }, async () => ({ kind: 'continue', messages: [] }))
  assert.equal(coldCalls, 0, 'auto=false 时冷缓存绝不自动换窗')
  for (const d of cEff) if (typeof d === 'function') d()

  const { Context } = await import('@deepseek-ai/cordis')
  const cordisCtx = new Context()
  cordisCtx.provide('llm', { resolveModelInfo: async () => ({ context: { contextWindow: 128_000 } }) })
  cordisCtx.provide('tokenMeter', { measure: () => ({ totalTokens: 50_000, nodes: [{ seq: 1, tokens: 1000 }, { seq: 2, tokens: 20_000 }, { seq: 3, tokens: 29_000 }] }) })
  cordisCtx.provide('sessions', { flush: async () => {} })
  cordisCtx.provide('sessionProjections', { register: async () => ({ stateOf: () => null }) })
  const cutEvs = [...cEvs, { seq: 3, time: 3, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'q2' }] } }]
  const cutSes = {
    ...cSes, seq: 3, surface: { nodes: [1, 2, 3], replaceGeneration: 0 },
    eventAt: (s) => cutEvs.find((e) => e.seq === s),
    deriveEventMessage: (s) => (s === 2 ? cutEvs[1].data.message : { role: 'user', content: cutEvs.find((e) => e.seq === s).data.content }),
    snapshotEvents: () => cutEvs
  }
  const fiber = cordisCtx.plugin(CodexCompactionEngine, { auto: false })
  await fiber
  const finishAction = await cordisCtx.waterfall('agent/request-finish', {
    agent: { session: cutSes },
    reason: { kind: 'max-tokens', maxTokens: 2048 },
    signal: new AbortController().signal
  }, async () => undefined)
  assert.equal(finishAction, undefined, 'auto=false 时不得触发 DSH 0.4 cut 重发')
  fiber.dispose()

  // F5: 复合 PTC run_code 含业务工具时绝不误判为自指动作，纯自指组合仍准确识别
  assert.equal(__test.isSelfReferentialCall(JSON.stringify({ code: 'await tools.ledger_read({}); await tools.history({ action: "search" });' }), 'run_code'), true)
  assert.equal(__test.isSelfReferentialCall(JSON.stringify({ code: 'await tools.apply_patch({ input: p }); await tools.ledger_append({ task_id: "a", title: "b", status: "done", text: "c" });' }), 'run_code'), false)
  assert.equal(__test.isSelfReferentialCall({ code: 'await tools.ledger_read({}); await tools["mcp__agy-image__health"]({});' }, 'run_code'), false)

  // F6A: 单个客户端 RPC 取消不连坐打断共享 inFlight，也不污染 15 分钟错误退避缓存
  const updChecker = __test.createUpdateChecker({
    currentVersion: '2.1.2',
    fetchImpl: (_url, opts) => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      setTimeout(() => resolve({ ok: true, json: async () => ({ name: 'dsh-compact-codex', version: '2.9.0', description: 'npm test release' }) }), 40)
    })
  })
  const caller1 = new AbortController()
  const pCaller1 = updChecker.check({ force: false, signal: caller1.signal })
  const pCaller2 = updChecker.check({ force: false })
  setTimeout(() => caller1.abort(), 10)
  const [res1, res2] = await Promise.all([pCaller1, pCaller2])
  assert.notEqual(res1.status, 'error', '被取消的调用方不返回污染错误态')
  assert.equal(res2.status, 'update-available', '共享 inFlight 的其他调用方继续正常完成')
  assert.equal(res2.latestVersion, '2.9.0')
  updChecker.dispose()

  // F7: HandoffView / ReminderView / UpdateOverlay 无论是否传入 skin prop，每次渲染的 React Hook 调用次数严格恒定
  const cSrc = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let cDef
  new Function('window', cSrc)({ __ModuleLoader__: { load(v) { cDef = v } } })
  let hookCalls = 0
  const countingReact = {
    Fragment: 'F',
    createElement: (t, p, ...c) => ({ t, p, c }),
    useState: (init) => { hookCalls += 1; return [typeof init === 'function' ? init() : init, () => {}] },
    useRef: (init) => { hookCalls += 1; return { current: init } },
    useEffect: () => { hookCalls += 1 }
  }
  const cMod = cDef.factory((n) => { if (n === 'react') return countingReact; throw new Error(n) })
  for (const [label, Comp] of [['HandoffView', cMod.__test.HandoffView], ['ReminderView', cMod.__test.ReminderView], ['UpdateOverlay', cMod.__test.UpdateOverlay]]) {
    hookCalls = 0; Comp({ node: { data: { text: 'hi' } }, skin: 'prism' }); const nWith = hookCalls
    hookCalls = 0; Comp({ node: { data: { text: 'hi' } } }); const nWithout = hookCalls
    assert.equal(nWith, nWithout, label + ' 在传入与省略 skin prop 时 Hook 数量必须严格一致')
  }

  // F8: 测试运行时直接解析本机 dsh desk 的 @deepseek-ai/dsh-compaction-basic（>=0.4.0），绝不再落回过期 0.2.2-rc.1 静态拷贝
  const basePkg = (await import('@deepseek-ai/dsh-compaction-basic/package.json', { with: { type: 'json' } })).default
  assert.notEqual(basePkg.version, '0.2.2-rc.1', '测试基类不得停留在过期 0.2.2-rc.1')
  assert.match(basePkg.version, /^0\.(?:[4-9]|\d{2,})\./, '测试基类应直连本机 DSH 0.4+ 宿主版本')
})

test('38. 自包含常驻 systemPrompt 分段：作用域隔离、锚点零污染、顺序位置、卸载自动退场与零外部耦合', async () => {
  // 1) 文案与常量契约：覆盖本插件四工具、不提任何外部插件工具、不泄露预算数字、不与提醒卡段名冲突
  assert.equal(__test.SYSTEM_PROMPT_SECTION, 'compact-codex:guidance')
  assert.notEqual(__test.SYSTEM_PROMPT_SECTION, 'compact-codex:reminder')
  assert.ok(Number.isFinite(__test.SYSTEM_PROMPT_ORDER), '排序位必须为有限数')
  assert.ok(__test.SYSTEM_PROMPT_RETIREMENT.trim().length > 0, 'retirement 必须非空')
  for (const ownTool of ['ledger_read', 'ledger_append', 'history', 'new_context']) {
    assert.ok(__test.SYSTEM_PROMPT_TEXT.includes(ownTool), `常驻分段必须涵盖本插件工具 ${ownTool}`)
  }
  for (const forbidden of ['session_search', 'session_event_search', 'session_trace', 'session_event_read', 'session-query', 'antigravity', 'token', '%']) {
    assert.equal(__test.SYSTEM_PROMPT_TEXT.toLowerCase().includes(forbidden), false, `常驻分段不得包含外部耦合或预算字样: ${forbidden}`)
  }

  // 2) 极简 mock ctx 无 systemPrompt 时优雅跳过，不抛错
  assert.doesNotThrow(() => __test.registerSystemPromptGuidance({}))
  assert.doesNotThrow(() => __test.registerSystemPromptGuidance({ inject: (_deps, cb) => cb({ tools: {} }) }))

  // 3) 真实 Cordis + dsh-scope + dsh-system-prompt 端到端验证：隔离组内注册、preset 隔离、锚点零污染、卸载退场
  const { Context } = await import('@deepseek-ai/cordis')
  const { createScope } = await import('@deepseek-ai/dsh-scope')
  const { SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt')

  const root = new Context()
  root.provide('llm', { resolveModelInfo: async () => ({ context: { contextWindow: 128_000 } }) })
  root.provide('tokenMeter', { measure: () => ({ totalTokens: 1000, nodes: [] }) })
  root.provide('sessions', { flush: async () => {} })
  let committedSections = []
  root.provide('sessionProjections', { register: async () => ({ stateOf: () => ({ sections: committedSections, complete: false, needsRebuild: false }) }) })
  const spFiber = root.plugin(SystemPrompt)
  await spFiber

  // 模拟在根锚点行挂载 CodexCompactionPlugin：不实例化压缩引擎、不提供全局 compaction、绝不向全局 systemPrompt 注册分段
  const anchorHostFiber = root.plugin((ctx) => {
    ctx.fiber.entry = { options: { id: __test.ANCHOR_ENTRY_ID } }
    assert.equal(__test.isAnchorEntry(ctx), true)
    CodexCompactionPlugin.apply(ctx, {})
  })
  await anchorHostFiber
  assert.equal(root.get('compaction'), undefined, '根锚点行不得实例化全局压缩引擎')
  const globalBefore = await root.systemPrompt.assemble({})
  assert.equal(globalBefore.sections.some((s) => s.name === __test.SYSTEM_PROMPT_SECTION), false, '根锚点行绝不向全局注册分段')

  // 模拟一个全局后置工具段（order = TOOL_SESSION_QUERY = 2300）用于核验排序位
  const sqOrder = root.systemPrompt.getSectionOrder('TOOL_SESSION_QUERY')
  assert.ok(__test.SYSTEM_PROMPT_ORDER < sqOrder, '常驻分段应排在 TOOL_SESSION_QUERY 之前')
  root.systemPrompt.section({
    name: 'mock:later-tool',
    order: sqOrder,
    text: 'later-tool-guidance',
    retirement: 'later-tool-retired'
  })

  // 模拟编程 preset（ptcKey）在带 compaction/toolResultPruner isolate 的子组内通过插件主入口加载
  const ptcKey = { id: 'ptc' }
  const chatKey = { id: 'chat' }
  const ptcScope = createScope(root, ptcKey)
  const chatScope = createScope(root, chatKey)
  const compactionGroupCtx = ptcScope.ctx.isolate('compaction').isolate('toolResultPruner')
  const engineFiber = compactionGroupCtx.plugin(CodexCompactionPlugin, { auto: false })
  await engineFiber

  const ptcAsm = await root.systemPrompt.assemble({ scope: ptcKey })
  const ownIdx = ptcAsm.sections.findIndex((s) => s.name === __test.SYSTEM_PROMPT_SECTION)
  const laterIdx = ptcAsm.sections.findIndex((s) => s.name === 'mock:later-tool')
  assert.ok(ownIdx >= 0, '编程 preset 作用域必须包含 compact-codex:guidance 分段')
  assert.equal(ptcAsm.sections[ownIdx].text, __test.SYSTEM_PROMPT_TEXT)
  assert.ok(laterIdx > ownIdx, 'compact-codex:guidance 必须排在 order=2300 的分段之前')

  // 未挂载本插件的 chat preset 与全局 scope 均不受污染
  const chatAsm = await root.systemPrompt.assemble({ scope: chatKey })
  assert.equal(chatAsm.sections.some((s) => s.name === __test.SYSTEM_PROMPT_SECTION), false, 'preset-chat 不得串入该分段')
  const globalAsm = await root.systemPrompt.assemble({})
  assert.equal(globalAsm.sections.some((s) => s.name === __test.SYSTEM_PROMPT_SECTION), false, '全局作用域不得泄漏该分段')

  // 卸载插件后自动从该作用域移除分段（并正确带出 retirement）
  const fakeSession = { id: 'sp-retire-test', snapshotEvents: () => [] }
  const admittedAsm = await root.systemPrompt.assemble({ scope: ptcKey, session: fakeSession })
  committedSections = admittedAsm.sections.map((s) => ({ name: s.name, order: s.order, text: s.text }))
  await engineFiber.dispose()
  const afterDisposeNoSes = await root.systemPrompt.assemble({ scope: ptcKey })
  assert.equal(afterDisposeNoSes.sections.some((s) => s.name === __test.SYSTEM_PROMPT_SECTION), false, '卸载后无会话装配不再包含该分段')
  const afterDisposeWithSes = await root.systemPrompt.assemble({ scope: ptcKey, session: fakeSession })
  const retiredSec = afterDisposeWithSes.sections.find((s) => s.name === __test.SYSTEM_PROMPT_SECTION)
  assert.ok(retiredSec && retiredSec.retire === true, '卸载后已接入会话应收到退场标记')
  assert.equal(retiredSec.text, __test.SYSTEM_PROMPT_RETIREMENT)

  await ptcScope.dispose()
  await chatScope.dispose()
  await anchorHostFiber.dispose()
  await spFiber.dispose()
})

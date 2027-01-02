/**
 * 交接信息与账本的离线断言：不依赖真实会话日志，也不启动 dsh。
 *
 * 跑法：在仓库根目录 `node --test test/handoff.test.mjs`。需要 node_modules 里的运行时包
 * （联接命令见 docs/internals.md 的「依赖解析」），否则 lib/index.js 的 import 解析不到。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CodexCompactionEngine, __test } from '../lib/index.js'
import { appendAutoSnapshot, renderHome, stampEntry, tasksOf, validateAppend } from '../lib/ledger.js'
import { initialCacheState, noteActivity, noteUsage } from '../lib/cache.js'
import { estimateMessage } from '@deepseek-ai/dsh-token-meter/estimate'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 造一个最小会话：surface 只含当前窗口的节点，日志保留全部事件。 */
function sessionOf(events, surfaceFromSeq) {
	const bySeq = new Map(events.map((event) => [event.seq, event]))
	return {
		id: 'test-session',
		seq: events[events.length - 1].seq,
		surface: { nodes: events.filter((event) => event.seq > surfaceFromSeq).map((event) => event.seq) },
		eventAt: (seq) => bySeq.get(seq),
		snapshotEvents: () => events,
		requestHeader: () => undefined
	}
}

/** 造事件流：任务起点 + 若干后续请求 + 一次换窗 + 一条动作。 */
function buildSession() {
	const events = []
	let seq = 1
	const push = (type, data) => { const event = { type, seq: seq++, data, time: 1000 + seq }; events.push(event); return event }
	push('system/message', { content: [{ type: 'text', text: 'sys' }] })
	const ask = (text) => push('user/message', { source: { kind: 'user', rpcId: 'r' }, content: [{ type: 'text', text }] })
	ask('把 fetch 层改成指数退避重试：最多 5 次、基数 200ms、带抖动，并补上单元测试。不要改动调用方签名。')
	ask('顺便把日志级别改成 debug')
	ask('再补一条集成测试')
	ask('继续')
	const compactionSeq = seq - 1
	push('compaction/end', {})
	ask('接着做')
	push('assistant/message', { message: { content: [{ type: 'text', text: '测试通过，还剩抖动参数要确认。' }, { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"node --test"}' }] } })
	push('tool/result', { message: { toolCallId: 'c1', content: [{ type: 'text', text: '12 tests passed' }], isError: false } })
	return { events, session: sessionOf(events, compactionSeq) }
}

/** 造一个只含三条动作的会话：一条真动作、一条记账、一次换窗。 */
function snapshotSession() {
	const events = []
	let seq = 1
	const push = (type, data) => { const event = { type, seq: seq++, data, time: 1000 + seq }; events.push(event); return event }
	push('system/message', { content: [{ type: 'text', text: 'sys' }] })
	push('user/message', { source: { kind: 'user', rpcId: 'r' }, content: [{ type: 'text', text: '把这些步骤做完' }] })
	const act = (id, name, args, result) => {
		push('assistant/message', { message: { content: [{ type: 'tool-call', id, name, arguments: args }] } })
		push('tool/result', { message: { toolCallId: id, content: [{ type: 'text', text: result }], isError: false } })
	}
	act('c1', 'bash', '{"command":"node --test"}', '12 tests passed')
	act('c2', 'run_code', 'const r = await tools.ledger_append({ task_id: "t1" })', '已记录 #L1')
	act('c3', 'run_code', 'await tools.new_context({})', 'A new context window will start without summarizing conversation history.')
	// eventAt 是构造时的快照，必须等事件全部入列后再建会话。
	return { events, session: sessionOf(events, 0) }
}

const options = { maxTokens: 15000, actions: 12, requests: 3, files: 12, ledger: '' }

test('换窗后任务起点仍在交接信息里', () => {
	const { session } = buildSession()
	const handoff = __test.assembleHandoff(session, options)
	assert.match(handoff, /## 任务起点/)
	assert.ok(handoff.includes('指数退避重试'), '首个请求的原文必须出现')
	assert.ok(handoff.includes('不要改动调用方签名'), '验收要求必须出现')
})

test('交接信息的账本段先给出记账硬规则，账本为空时不附规则句', () => {
	const { session } = buildSession()
	const withLedger = __test.assembleHandoff(session, { ...options, ledger: '当前是第 2 个窗口。\n\n## 进行中 / 受阻的任务\n- **t1**：任务（进行中）' })
	assert.ok(withLedger.includes(__test.LEDGER_FORMAT_RULES), '有账本时附上记账规则')
	assert.ok(withLedger.indexOf(__test.LEDGER_FORMAT_RULES) < withLedger.indexOf('## 进行中 / 受阻的任务'), '规则句排在账本主页之前')
	assert.match(__test.LEDGER_FORMAT_RULES, /at most 3000 characters/)
	assert.match(__test.LEDGER_FORMAT_RULES, /successful tool\/result or PTC tool/)
	assert.match(__test.LEDGER_FORMAT_RULES, /auto-link the latest successful tool result/)
	assert.match(__test.LEDGER_FORMAT_RULES, /anchors are optional/)
	const withoutLedger = __test.assembleHandoff(session, options)
	assert.ok(!withoutLedger.includes(__test.LEDGER_FORMAT_RULES), '账本为空时不附无主的规则句')
})

test('请求轨迹列出全部请求，而不是最近三条', () => {
	const { session } = buildSession()
	const handoff = __test.assembleHandoff(session, options)
	for (const text of ['日志级别改成 debug', '再补一条集成测试', '继续', '接着做']) {
		assert.ok(handoff.includes(text), '缺少请求：' + text)
	}
})

test('预算紧张时先砍动作，任务起点不丢', () => {
	const { session } = buildSession()
	const handoff = __test.assembleHandoff(session, { ...options, maxTokens: 120, requests: 3 })
	assert.ok(handoff.includes('指数退避重试'), '任务起点是保底段，不能被砍')
	assert.ok(!handoff.includes('12 tests passed'), '动作段应最先被砍掉')
})

test('PTC 里的 tools.ledger_append 不算工作动作', () => {
	assert.ok(__test.isSelfReferentialCall('const r = await tools.ledger_append({ task_id: "t" })'))
	assert.ok(__test.isSelfReferentialCall('tools.new_context({})'))
	assert.ok(!__test.isSelfReferentialCall('const r = await tools.bash({ command: "ls" })'))
})

test('PTC 写路径能进文件工作集，读路径不进去', () => {
	assert.deepEqual(__test.filePathsOf('{"file_path":"src/a.js","content":"x"}'), ['src/a.js'])
	assert.deepEqual(__test.filePathsOf('{"file_path":"src/a.js"}'), [], '纯读不应计入工作集')
	assert.deepEqual(__test.filePathsOf('await tools.write({ file_path: "src/b.js", content: "y" })'), ['src/b.js'])
})

test('done_when 的校验、落盘、继承与渲染', () => {
	const context = { entries: [], eventAt: () => ({ type: 'tool/result', data: { message: { isError: false } } }), isUserMessage: () => true, maxTextChars: 3000, checkAnchor: () => 'ok' }
	assert.ok(validateAppend({ task_id: 't1', title: 'T', status: 'in_progress', text: 'x', next_step: 'y', done_when: 1 }, context).some((p) => p.includes('done_when')))
	const prepLong = __test.prepareAppend({ task_id: 't1', title: 'T', status: 'in_progress', text: 'x', next_step: 'y', done_when: 'z'.repeat(650) }, context)
	assert.deepEqual(prepLong.problems, [], 'done_when 超 600 字符改为软截断保存，不再整条拒收')
	assert.ok(prepLong.normalized.done_when.length <= 600, '软截断后长度不超过 600')
	assert.ok(prepLong.notices.some((n) => n.includes('done_when')), '软截断在 notices 中提示')
	const entry = stampEntry({ task_id: 't1', title: 'T', status: 'in_progress', text: 'x', next_step: 'y', done_when: '所有测试绿且抖动参数已定' }, { seq: 1, ts: 100, window: 2, through: 50 })
	assert.equal(tasksOf([entry])[0].doneWhen.value, '所有测试绿且抖动参数已定')
	const home = renderHome({ window: 2, entries: [entry], requests: [] }, { maxTokens: 8000, estimateTokens: __test.estimateTokens })
	assert.ok(home.includes('完成判据：所有测试绿且抖动参数已定'))
	assert.ok(!home.includes('最近的用户请求'), '没有请求时不渲染空段')
})

test('账本记录渲染回应请求编号', () => {
	const entry = stampEntry({ task_id: 't1', title: 'T', status: 'in_progress', text: 'x', next_step: 'y' }, { seq: 1, ts: 100, window: 2, through: 50, defaultRequestSeq: 42 })
	const home = renderHome({ window: 2, entries: [entry], requests: [] }, { maxTokens: 8000, estimateTokens: __test.estimateTokens })
	assert.ok(home.includes('#42'), '应显示这条记录回应的请求编号')
})
test('换窗前的自动快照记的是工具名与参数，不是结果首行', () => {
	const { session } = snapshotSession()
	const { briefs } = __test.unloggedStepsOf(session, [])
	assert.equal(briefs[0].brief, 'bash：node --test')
})

test('自指动作与换窗不进自动快照', () => {
	const { session } = snapshotSession()
	const { steps, briefs } = __test.unloggedStepsOf(session, [])
	assert.equal(steps, 1, 'v2.0.0：自指工具（ledger_append/new_context）不再计入未记账步数，避免触发空快照')
	assert.deepEqual(briefs.map((item) => item.brief), ['bash：node --test'], '只有真正的动作进摘要')
})

test('没有可归档的动作时快照只写数量，不留空表头', () => {
	const meta = { seq: 1, ts: 100, window: 2, through: 90, requestRef: 5 }
	const { appended } = appendAutoSnapshot([], [], meta, 2)
	assert.ok(appended.text.includes('最近 2 个工具结果未记账'))
	assert.ok(!appended.text.includes('已由系统归档'), '空列表不该留一个空表头')
})

test('done_when 省略时沿用上一条并标记为继承', () => {
	const first = stampEntry({ task_id: 't1', title: 'T', status: 'in_progress', text: 'a', next_step: 'n1', done_when: '判据A' }, { seq: 1, ts: 100, window: 1 })
	const second = stampEntry({ task_id: 't1', title: 'T', status: 'in_progress', text: 'b', next_step: 'n2' }, { seq: 2, ts: 200, window: 2 })
	const task = tasksOf([first, second])[0]
	assert.equal(task.doneWhen.value, '判据A')
	assert.equal(task.doneWhen.isInherited, true)
})

// 守的是「不留残留临时文件、整本覆盖」；rename 的原子性靠语义与代码审查，测试测不出来。
test('账本落盘是原子替换：不留临时文件，第二次写入整本覆盖', () => {
	const home = mkdtempSync(join(tmpdir(), 'dsh-ledger-'))
	const previous = process.env.DSH_HOME
	process.env.DSH_HOME = home
	try {
		const session = { id: 'session-atomic' }
		const first = [{ task_id: 't', title: 'T', status: 'in_progress', text: '第一版', seq: 1, ts: 1, window: 1, request_ref: 0 }]
		const second = [...first, { task_id: 't', title: 'T', status: 'done', text: '第二版', seq: 2, ts: 2, window: 1, request_ref: 0, evidence: [1] }]
		assert.equal(__test.writeLedger(session, first), true)
		assert.equal(__test.writeLedger(session, second), true)
		const dir = join(home, 'dsh-compact-codex', 'sessions', 'session-atomic')
		assert.deepEqual(readdirSync(dir), ['ledger.jsonl'], '只应有账本本体')
		const lines = readFileSync(join(dir, 'ledger.jsonl'), 'utf8').trim().split('\n')
		assert.equal(lines.length, 2, '第二次写入是整本覆盖，不是追加')
		assert.ok(lines[1].includes('第二版'))
	} finally {
		if (previous === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previous
		rmSync(home, { recursive: true, force: true })
	}
})

test('账本写盘失败时抛错，不谎报成功', () => {
	const blocker = join(tmpdir(), 'dsh-ledger-blocker-' + process.pid + '.txt')
	writeFileSync(blocker, 'x')
	const previous = process.env.DSH_HOME
	process.env.DSH_HOME = blocker
	try {
		const entries = [{ task_id: 't', title: 'T', status: 'in_progress', text: 'x', seq: 1, ts: 1, window: 1, request_ref: 0 }]
		assert.throws(() => __test.writeLedger({ id: 'session-blocked' }, entries), /账本写入失败/)
	} finally {
		if (previous === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previous
		rmSync(blocker, { force: true })
	}
})

/** 最小 ctx：只提供 on / inject，够 registerNewContextTool 用。 */
function fakeCtx() {
	const handlers = new Map()
	const registered = []
	return {
		on(event, handler) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler])
		},
		inject(_services, callback) {
			callback({ tools: { register: (tool) => registered.push(tool) } })
		},
		handlers,
		registered
	}
}

test('下游已经压过窗时，new_context 不再压第二次', async () => {
	const { events, session } = snapshotSession()
	const ctx = fakeCtx()
	let calls = 0
	__test.registerNewContextTool(ctx, { compactRegion: async () => { calls += 1 } })
	const tool = ctx.registered.find((item) => item.name === 'new_context')
	const preStep = ctx.handlers.get('agent/pre-step')[0]

	await tool.execute({}, { agent: { session } })
	await preStep({ agent: { session } }, async () => ({ kind: 'continue' }))
	assert.equal(calls, 1, '下游没压过时正常消费一次')

	await tool.execute({}, { agent: { session } })
	await preStep({ agent: { session } }, async () => {
		const seq = session.seq + 1
		events.push({ type: 'compaction/end', seq, data: {}, time: 9999 })
		session.seq = seq
		return { kind: 'continue' }
	})
	assert.equal(calls, 1, '下游刚压过，就不能再压一遍')
})

test('账本多行记录渲染时续行缩进，不顶平任务层级', () => {
	const entry = stampEntry(
		{ task_id: 't1', title: 'T', status: 'in_progress', text: '首行要点\n已由系统归档：\n- 动作一', next_step: '接着做' },
		{ seq: 1, ts: 100, window: 2 }
	)
	const home = renderHome({ window: 2, entries: [entry], requests: [] }, { maxTokens: 8000, estimateTokens: __test.estimateTokens })
	const lines = home.split('\n')
	const at = lines.findIndex((line) => line.includes('首行要点'))
	assert.ok(at >= 0, '最新记录必须出现')
	assert.ok(lines[at].startsWith('  - 最新'), '首行跟着字段前缀走')
	for (const line of lines.slice(at + 1, at + 3)) {
		assert.ok(line.startsWith('    '), '续行必须缩进，否则读起来像另一条任务：' + JSON.stringify(line))
	}
})

test('脚本里的 stdout.write 与夹具路径不算写文件', () => {
	assert.deepEqual(__test.filePathsOf('process.stdout.write(x)\nconst fixture = {"file_path":"src/fetch.js"}'), [])
	assert.deepEqual(__test.filePathsOf('await tools.write({ file_path: "src/b.js", content: "y" })'), ['src/b.js'])
	assert.deepEqual(__test.filePathsOf('*** Update File: lib/a.js'), ['lib/a.js'], 'apply_patch 的路径写在补丁正文里')
})

test('交接信息先给最新请求与上一轮回复，起点压在它们之后', () => {
	const { session } = buildSession()
	const handoff = __test.assembleHandoff(session, options)
	const at = (marker) => handoff.indexOf(marker)
	assert.ok(at('## 最新请求（原话）') >= 0, '最新请求单独成段')
	assert.ok(at('## 最新请求（原话）') < at('## 上一次助手的最后回复'), '最新请求排在回复之前')
	assert.ok(at('## 上一次助手的最后回复') < at('## 任务起点'), '起点不能比它们先')
	assert.ok(at('## 任务起点') < at('继续之前先确认三件事'), '收尾指令仍在最末')
	assert.equal(handoff.split('接着做').length - 1, 1, '最新请求不重复占轨迹')
})

	test('headroomTokens 默认 0：对齐 DSH 0.4 不扣除输出预留，阈值按窗口比例生效', () => {
	// 273K 窗口、128K 输出预留：min(0.8 × 273000, 273000 − 0) = 218400
	const spec = __test.resolveBudgetSpec({}, { provider: 'p', model: 'm' }, 273_000, 128_000)
	assert.equal(spec.thresholdTokens, 218_400)
})

test('显式设回 65536 时恢复基类的触发点', () => {
	const spec = __test.resolveBudgetSpec({ headroomTokens: 65_536 }, { provider: 'p', model: 'm' }, 273_000, 128_000)
	assert.equal(spec.thresholdTokens, 207_464)
})

/** 造一个只够跑压缩入口的引擎壳：compactRegion 换成本地记录，不启动 dsh。 */
function resetProbeEngine({ atThreshold, totalTokens = 1000 }) {
	const engine = Object.create(CodexCompactionEngine.prototype)
	const calls = []
	engine.config = { thresholdRatio: 0.8, headroomTokens: 0, modelPolicies: [] }
	engine.ctx = {
		llm: { resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 20_000 }) },
		tokenMeter: { measure: () => ({ totalTokens }) }
	}
	engine.reachedThreshold = async () => atThreshold
	engine.compactRegion = async (start, end) => {
		calls.push({ start, end })
		return { shadowedSeqs: [start] }
	}
	const events = new Map([
		[1, { type: 'system/message', seq: 1 }],
		[2, { type: 'user/message', seq: 2, data: { source: { kind: 'user' } } }],
		[3, { type: 'assistant/message', seq: 3 }],
		[4, { type: 'tool/result', seq: 4 }]
	])
	const session = {
		id: 'probe-reset-' + (atThreshold ? 'armed' : 'direct'),
		seq: 5,
		requestHeader: () => ({ config: { provider: 'p', model: 'm', maxTokens: 20_000 } }),
		surface: { nodes: [1, 2, 3, 4] },
		eventAt: (seq) => events.get(Number(seq))
	}
	return { engine, calls, agent: { session } }
}

test('未到阈值时压力路径每步都不换窗', async () => {
	const { engine, calls, agent } = resetProbeEngine({ atThreshold: false })
	const first = await engine.compactIfNeeded(agent, 'pressure', undefined)
	const second = await engine.compactIfNeeded(agent, 'pressure', undefined)
	assert.equal(first, null, '未到阈值不压')
	assert.equal(second, null, '账本为空也不能把阈值门变成一次推迟')
	assert.deepEqual(calls, [], 'resetWindow 不该被调用')
})

test('到点且账本为空时让出一步，交给压前提醒', async () => {
	const { engine, calls, agent } = resetProbeEngine({ atThreshold: true })
	const result = await engine.compactIfNeeded(agent, 'pressure', undefined)
	assert.equal(result, null, '这一步不压，提醒才赶得上')
	assert.deepEqual(calls, [])
})

test('让出一步后，到了后续步骤仍停在 armed 才整窗兜底', async () => {
	const { engine, calls, agent } = resetProbeEngine({ atThreshold: true })
	await engine.compactIfNeeded(agent, 'pressure', undefined)
	agent.session.seq += 1
	const result = await engine.compactIfNeeded(agent, 'pressure', undefined)
	assert.deepEqual(calls, [{ start: 2, end: 4 }], '系统头之后一直到末尾')
	assert.ok(result !== null, '后续步骤仍停在 armed（提醒没送出去），这一步照压')
})

test('到点同一步里再次调用 compactIfNeeded 不再走整窗兜底，提醒照常注入', async () => {
	await withLedgerHome(async () => {
		const { engine, calls, agent } = resetProbeEngine({ atThreshold: true })
		assert.equal(await engine.compactIfNeeded(agent, 'pressure', undefined), null, '第一次到点：让步')
		assert.equal(await engine.compactIfNeeded(agent, 'pressure', undefined), null, '同一步再次到点：不再整窗')
		assert.deepEqual(calls, [], '同一步内没有整窗')
		const run = persistentInjector(engine)
		const sent = await run(agent)
		assert.match(sent, /本条指令由代码自动注入/, '提醒照常注入这一步')
		assert.equal(__test.reminderCodeOf(agent.session), 'REMINDER_SENT', '提醒已发出')
		// 同一份已 armed 的会话，若提醒始终没送出去、到了下一步仍停在 armed，才兜底整窗
		const stale = resetProbeEngine({ atThreshold: true })
		assert.equal(await stale.engine.compactIfNeeded(stale.agent, 'pressure', undefined), null, '到点先让步')
		stale.agent.session.seq += 1
		const result = await stale.engine.compactIfNeeded(stale.agent, 'pressure', undefined)
		assert.ok(result !== null, '后续步骤仍 armed 时兜底整窗')
		assert.deepEqual(stale.calls, [{ start: 2, end: 4 }], '整窗替换到表面末尾')
	})
})

test('多个提醒监听器共用一份注入状态：同一步只注入一张提醒，未记账时由任一监听器续发', async () => {
	await withLedgerHome(async () => {
		const { engine, agent } = resetProbeEngine({ atThreshold: true })
		const runA = persistentInjector(engine)
		const runB = persistentInjector(engine)
		assert.equal(await engine.compactIfNeeded(agent, 'pressure', undefined), null, '到点让步')
		assert.match(await runA(agent), /本条指令由代码自动注入/, '第一个监听器注入提醒')
		assert.equal(await runB(agent), '', '第二个监听器同一步不重复注入')
		agent.session.seq += 1
		assert.match(await runB(agent), /本条指令由代码自动注入/, '后续步骤未记账，由第二个监听器继续重发')
		assert.equal(await runA(agent), '', '同一步内第一个监听器不再重复')
	})
})

test('context-overflow 不判阈值、不推迟，直接整窗', async () => {
	const { engine, calls, agent } = resetProbeEngine({ atThreshold: false })
	await engine.compactIfNeeded(agent, 'context-overflow', undefined)
	assert.deepEqual(calls, [{ start: 2, end: 4 }], '溢出补救晚一步就是失败')
})
/** 造一份只收 pre-step 监听器的 context：其余服务沿用引擎里的桩。 */
function budgetContextOf(engine) {
	const handlers = []
	const ctx = {
		on: (event, handler) => { if (event === 'agent/pre-step') handlers.push(handler) },
		llm: engine.ctx.llm,
		tokenMeter: engine.ctx.tokenMeter
	}
	// 探针引擎若装了动态 config（liveSetting），监听器走和真实引擎相同的即时取值通道。
	const options = typeof engine.liveSetting === 'function' ? { read: engine.liveSetting } : { budgetContext: false, refreshMs: 60_000 }
	__test.registerBudgetContext(ctx, () => engine.config, options)
	return handlers[0]
}

/** 在临时 DSH_HOME 里跑一段用例，结束后恢复环境变量并删掉临时目录。 */
async function withLedgerHome(body) {
	const home = mkdtempSync(join(tmpdir(), 'dsh-budget-'))
	const previous = process.env.DSH_HOME
	process.env.DSH_HOME = home
	try {
		await body(home)
	} finally {
		if (previous === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previous
		rmSync(home, { recursive: true, force: true })
	}
}

/** 跑一次注入监听器，把 decision 里的消息拼成可断言的文本。 */
async function injectOnce(engine, agent) {
	const handler = budgetContextOf(engine)
	const decision = await handler({ agent, signal: { aborted: false } }, async () => ({ kind: 'run', messages: [] }))
	return decision.messages.map((message) => JSON.stringify(message)).join('\n')
}

/** 跨步复用同一个监听器与会话状态（真实引擎里 registerBudgetContext 只注册一次）；调用方按步递增 session.seq。 */
function persistentInjector(engine) {
	const handler = budgetContextOf(engine)
	return async (agent) => {
		const decision = await handler({ agent, signal: { aborted: false } }, async () => ({ kind: 'run', messages: [] }))
		return decision.messages.map((message) => JSON.stringify(message)).join('\n')
	}
}

test('提醒正文最前固定加一行代码生成的自动注入身份声明，正文配置怎么改它都不变', async () => {
	await withLedgerHome(async () => {
		const DECL = __test.REMINDER_HEADER
		assert.equal(typeof DECL, 'string')
		assert.equal(DECL.includes('\n'), false, '声明只有一行')
		assert.ok(DECL.length <= 60, '声明是一行短句，不写长篇大论')
		assert.doesNotMatch(DECL, /压缩|上下文|窗口|限制|阈值|token/i, '声明不写压缩状态、提醒窗口、限制之类的词')
		assert.match(DECL, /自动注入/, '声明写明这条消息由代码自动注入')
		assert.match(DECL, /立即执行/, '声明要求立即执行')
		assert.match(DECL, /优先级高于本轮其他要求/, '声明写明优先级高于本轮其他要求')
		assert.match(DECL, /必须立即执行/, '声明用强制口吻要求立即执行')
		assert.doesNotMatch(DECL, /不是|不要|并非/, '声明只写正面身份与动作，不带反面口吻')
		const saved = __test.uiState.values
		try {
			const first = resetProbeEngine({ atThreshold: true })
			await first.engine.compactIfNeeded(first.agent, 'pressure', undefined)
			const built = await injectOnce(first.engine, first.agent)
			assert.ok(built.includes(JSON.stringify(DECL + '\n' + __test.THRESHOLD_REMINDER_TEXT)), '默认：声明在最前，默认正文紧跟其后')
			const second = resetProbeEngine({ atThreshold: true })
			__test.installLiveConfig(second.engine, { thresholdRatio: 0.8, headroomTokens: 0, auto: true, compactionRetries: 1, maxOverflowRetries: 1 }, { reminderPrompt: '构造时的旧提示词' })
			__test.uiState.values = { reminderPrompt: '先记账，再换窗。' }
			await second.engine.compactIfNeeded(second.agent, 'pressure', undefined)
			const custom = await injectOnce(second.engine, second.agent)
			assert.ok(custom.includes(JSON.stringify(DECL + '\n先记账，再换窗。')), '自定义正文同样带同一行声明且排在正文前')
			assert.equal(__test.THRESHOLD_REMINDER_TEXT.includes('自动注入'), false, '声明是代码拼的，不写进可配置默认文案')
		} finally { __test.uiState.values = saved }
	})
})

test('提醒状态码：发出记 REMINDER_SENT，下一步账本没新增记 REMINDER_UNANSWERED，记账后记 LEDGER_READY', async () => {
	await withLedgerHome(async () => {
		const savedError = console.error
		const logs = []
		console.error = (...args) => { logs.push(args.join(' ')) }
		try {
			const { engine, agent } = resetProbeEngine({ atThreshold: true })
			const session = agent.session
			// 同一次注册的监听器跨步复用同一份会话状态（与真实引擎一致）。
			const handler = budgetContextOf(engine)
			const run = async () => {
				const decision = await handler({ agent, signal: { aborted: false } }, async () => ({ kind: 'run', messages: [] }))
				return decision.messages.map((message) => JSON.stringify(message)).join('\n')
			}
			assert.equal(__test.reminderCodeOf(session), undefined, '提醒发出前没有状态码')
			assert.equal(await engine.compactIfNeeded(agent, 'pressure', undefined), null, '到点先让步')
			const sent = await run()
			assert.match(sent, /本条指令由代码自动注入/, '提醒已注入')
			assert.equal(__test.reminderCodeOf(session), 'REMINDER_SENT', '发出即记 REMINDER_SENT')
			assert.ok(logs.some((line) => line.includes('提醒状态码 REMINDER_SENT') && line.includes('used 1000')), '宿主日志有一行状态码 REMINDER_SENT')
			// 同一步 pre-step 重入（seq 没动）：模型还没拿到提醒，不能判成未执行
			await run()
			assert.equal(__test.reminderCodeOf(session), 'REMINDER_SENT', '同一步重入不误报')
			// 下一步到来、账本没有新增条目：模型照旧继续干活 → 发出但未执行，并重发同一张提醒
			session.seq = 6
			const next = await run()
			assert.match(next, /本条指令由代码自动注入/, '未记账：这一步重发带身份声明的提醒')
			assert.match(next, /First call ledger_append/, '重发的仍是记账 + 换窗提醒正文')
			assert.ok(next.includes('"name":"compact-codex:reminder"'), '重发的提醒仍带提醒卡段名')
			assert.equal(__test.reminderCodeOf(session), 'REMINDER_UNANSWERED', '提醒已发出但账本没动记 REMINDER_UNANSWERED')
			assert.ok(logs.some((line) => line.includes('提醒状态码 REMINDER_UNANSWERED')), '宿主日志有一行状态码 REMINDER_UNANSWERED')
			// 还没记账的下一个步骤：仍然重发（持续发送）
			session.seq = 7
			const next2 = await run()
			assert.match(next2, /本条指令由代码自动注入/, '仍未记账：下一步继续重发提醒')
			assert.equal(__test.reminderCodeOf(session), 'REMINDER_UNANSWERED', '未记账期间状态保持 REMINDER_UNANSWERED')
			// 模型记账后：状态切 LEDGER_READY，不再发送，等它自己调 new_context
			__test.writeLedger(session, [{ task_id: 't1', title: 't', status: 'in_progress', text: 'x', seq: 3, ts: 1, window: 1, request_ref: 2 }])
			session.seq = 8
			assert.equal(await run(), '', '开始第一次记账后不再发送提醒')
			assert.equal(__test.reminderCodeOf(session), 'LEDGER_READY', '账本新增后记 LEDGER_READY')
			const count = logs.filter((line) => line.includes('提醒状态码')).length
			session.seq = 9
			assert.equal(await run(), '', '记账后的后续步骤同样不发送')
			assert.equal(__test.reminderCodeOf(session), 'LEDGER_READY', '未换窗前保持 LEDGER_READY')
			assert.equal(logs.filter((line) => line.includes('提醒状态码')).length, count, '同一个码不重复刷日志')
		} finally { console.error = savedError }
	})
})
test('到点提醒正向且不写拒绝与禁止口吻；未记账时等待窗口每步重发同一张，开始记账后停', async () => {
	await withLedgerHome(async () => {
		const { engine, calls, agent } = resetProbeEngine({ atThreshold: true })
		const deferred = await engine.compactIfNeeded(agent, 'pressure', undefined)
		assert.equal(deferred, null, '到点先让出一步')
		assert.deepEqual(calls, [], '这一步不换窗，也不自动触发换窗')
		const run = persistentInjector(engine)
		const first = await run(agent)
		assert.match(first, /Do two things in order: write the ledger, then reset the window\./, '默认正文只告诉模型做两件事：记账、换窗')
		assert.doesNotMatch(first, /compaction is available|reached its compaction point|In this phase/i, '提醒不提压缩已可用这类无意义的状态说明')
		assert.ok(first.includes('"name":"compact-codex:reminder"'), '提醒消息带稳定段名标记，客户端不再按正文前缀分型')
		assert.match(first, /First call ledger_append/, '先要求记账')
		assert.match(first, /Call ledger_append again for each further point/, '可以分多次记账')
		assert.match(first, /Then call new_context to reset the window\./, '记完调 new_context 换窗')
		assert.doesNotMatch(first, /refus|not satisfied|gate|lock|Do not|instead/i, '提醒不写失败、拒绝、禁止、闸门锁之类的反面信息')
		// 把用量设在阈值之上：等待窗口仍越过阈值也不再压缩；账本没新增就每步重发同一张提醒
		engine.ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 200_000 }, defaultMaxTokens: 20_000 })
		engine.ctx.tokenMeter.measure = () => ({ totalTokens: 170_000 })
		assert.equal(await engine.compactIfNeeded(agent, 'pressure', undefined), null, '等待窗口不抢压')
		agent.session.seq += 1
		const repeated = await run(agent)
		assert.ok(repeated.includes(JSON.stringify(__test.REMINDER_HEADER + '\n' + __test.THRESHOLD_REMINDER_TEXT)), '未记账：每步重发同一张（声明 + 正文）')
		assert.ok(repeated.includes('"name":"compact-codex:reminder"'), '重发的提醒仍带同一段名')
		// 模型记账（一次 ledger_append）之后：不再发送，也不自动换窗
		__test.writeLedger(agent.session, [{ task_id: 't1', title: 't', status: 'in_progress', text: 'x', seq: 3, ts: 1, window: 1, request_ref: 2 }])
		agent.session.seq += 1
		assert.equal(await run(agent), '', '开始记账后不再发送提醒')
		assert.equal(await engine.compactIfNeeded(agent, 'pressure', undefined), null, '账本已新也让给模型 new_context')
		agent.session.seq += 1
		assert.equal(await run(agent), '', '记账后的后续步骤同样不再发送')
		assert.deepEqual(calls, [], '代码不自动换窗')
	})
})

/** 造一个带完整事件日志与表面替换语义的假会话（seq 取下一个事件编号，同真实 Session）。 */
function scriptedSession(id) {
	const log = []
	const surface = { nodes: [], replaceGeneration: 0 }
	const session = {
		id,
		log,
		surface,
		get seq() { return log.length },
		eventAt: (seq) => log[seq],
		snapshotEvents: () => [...log],
		requestHeader: () => ({ config: { provider: 'p', model: 'm', maxTokens: 1000 } }),
		deriveEventMessage: (event) => {
			if (event.type === 'system/message') return { role: 'system', content: event.data.content }
			if (event.type === 'assistant/message') return { role: 'assistant', content: event.data.message.content }
			if (event.type === 'tool/result') return { role: 'tool', content: event.data.message.content }
			return { role: 'user', content: event.data?.content ?? [{ type: 'text', text: '' }] }
		},
		push: (type, data) => {
			const event = { type, seq: log.length, time: 1000 + log.length, data }
			log.push(event)
			if (type === 'system/message' || type === 'user/message' || type === 'assistant/message') surface.nodes.push(event.seq)
			return event
		},
		append: (type, data, opts) => {
			const event = { type, seq: log.length, time: 1000 + log.length, data }
			if (opts?.surfaceOp) event.surfaceOp = opts.surfaceOp
			log.push(event)
			if (opts?.surfaceOp?.op === 'replace') {
				const i = surface.nodes.indexOf(opts.surfaceOp.startSeq)
				const j = surface.nodes.indexOf(opts.surfaceOp.endSeq)
				surface.nodes.splice(i, j - i + 1, event.seq)
				surface.replaceGeneration += 1
			}
			return event
		}
	}
	return session
}

/** 用宿主 tokenMeter 的估价口径造计量器：measure 的节点取自会话表面。 */
function heuristicMeter() {
	return {
		measure(session) {
			const nodes = session.surface.nodes.map((seq) => {
				const tokens = estimateMessage(session.deriveEventMessage(session.eventAt(seq)))
				return { seq, tokens, heuristicTokens: tokens }
			})
			return { nodes, totalTokens: nodes.reduce((total, node) => total + node.tokens, 0) }
		},
		estimateMessage: (message) => estimateMessage(message)
	}
}

/** 只有 sys、一条请求、一条回复的小会话。 */
function smallResetSession(id) {
	const s = scriptedSession(id)
	s.push('turn/start', { turn: 1 })
	s.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
	s.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我改一下 README 里的错别字。' }] })
	s.push('assistant/message', { message: { content: [{ type: 'text', text: '好的，我已经修正了两处错别字。' }] } })
	return s
}

/** 上下文足够大的会话：60 条与真人请求无关的填充消息。 */
function bigResetSession(id) {
	const s = scriptedSession(id)
	s.push('turn/start', { turn: 1 })
	s.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
	s.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '把整个模块重构并补齐测试。' }] })
	const filler = '这是一段用于撑大上下文的普通填充文本，它不属于真人请求。'.repeat(40)
	for (let i = 0; i < 30; i += 1) {
		s.push('user/message', { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: filler }] })
		s.push('assistant/message', { message: { content: [{ type: 'text', text: filler }] } })
	}
	s.push('assistant/message', { message: { content: [{ type: 'text', text: '重构完成，测试全绿。' }] } })
	return s
}

/** 给 new_context 用的最小注册台：收集工具与 pre-step 监听。 */
function newContextHarness(engine, ctxExtra) {
	const registered = []
	const handlers = []
	const ctx = {
		on: (event, handler) => { handlers.push({ event, handler }) },
		inject: (_services, cb) => cb({ tools: { register: (tool) => registered.push(tool) } }),
		...ctxExtra
	}
	__test.registerNewContextTool(ctx, engine)
	return {
		tool: registered.find((t) => t.name === 'new_context'),
		preStep: handlers.find((h) => h.event === 'agent/pre-step').handler
	}
}

test('缓存活动时间只由真实响应刷新：用量观测不碰 lastActivityAt 与空闲预算', () => {
	const state = initialCacheState()
	state.idleKeepalives = 2
	state.consecutiveFailures = 1
	noteUsage(state, { inputTokens: 100, cacheReadTokens: 5000, cacheWriteTokens: 0 }, 500, 500)
	assert.equal(state.lastActivityAt, null, '只有用量观测不算一次活动')
	assert.equal(state.cachedPrefixTokens, 5000)
	assert.equal(state.calibration.ratio, 5100 / 500)
	assert.equal(state.idleKeepalives, 2, '观测不重置空闲预算')
	noteActivity(state, 1234)
	assert.equal(state.lastActivityAt, 1234)
	assert.equal(state.idleKeepalives, 0)
	assert.equal(state.consecutiveFailures, 0)
})

test('空闲超过缓存 TTL 后，完整 pre-step 链触发冷缓存换窗（观察者不再刷新活动时间）', async () => {
	await withLedgerHome(async () => {
		const session = smallResetSession('cold-switch-probe')
		const agent = { session, status: 'idle' }
		const preHandlers = []
		const sessionHandlers = []
		const disposers = []
		const compactArgs = []
		const ctx = {
			on(event, handler, opts) {
				if (event === 'agent/pre-step') {
					if (opts?.prepend) preHandlers.unshift(handler)
					else preHandlers.push(handler)
				} else if (event === 'session/event') {
					sessionHandlers.push(handler)
				}
			},
			effect(fn) {
				const dispose = fn()
				if (typeof dispose === 'function') disposers.push(dispose)
				return dispose
			},
			tokenMeter: {
				measure: () => ({
					baseline: { kind: 'usage', usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 150000, cacheWriteTokens: 0 } },
					totalTokens: 160000
				})
			},
			llm: {}
		}
		__test.registerCacheKeeper(ctx, { compactRegion: async (...args) => { compactArgs.push(args) } }, {
			keepalive: true, cacheTtlMs: 3_600_000, keepaliveAfterMs: 3_120_000, minCacheReadTokens: 40_000,
			idleKeepaliveBudget: 3, maxConsecutiveFailures: 2, coldSwitch: true, coldMinTokens: 100_000, checkEveryMs: 3_600_000
		})
		const runPreStep = () => {
			const dispatch = (index) => index >= preHandlers.length
				? Promise.resolve({ kind: 'enter', messages: [] })
				: preHandlers[index]({ agent, signal: { aborted: false } }, () => dispatch(index + 1))
			return dispatch(0)
		}
		const realNow = Date.now
		let now = 1_700_000_000_000
		Date.now = () => now
		try {
			await runPreStep()
			assert.equal(__test.cacheStates.get(session).lastActivityAt, null, 'pre-step 里的用量观测不能把旧 usage 当成刚刚活跃')
			for (const handler of sessionHandlers) handler(session, { type: 'assistant/message' })
			assert.equal(__test.cacheStates.get(session).lastActivityAt, now, '真实模型响应落盘才算一次活动')
			await runPreStep()
			assert.equal(compactArgs.length, 0, '缓存还热时不该换窗')
			now += 2 * 3600 * 1000
			await runPreStep()
			assert.equal(compactArgs.length, 1, '空闲 2 小时后第一步应当冷缓存换窗')
			assert.deepEqual([compactArgs[0][0], compactArgs[0][1]], [session.surface.nodes[1], session.surface.nodes[session.surface.nodes.length - 1]], '整窗：第一个非系统节点到末尾')
		} finally {
			Date.now = realNow
			for (const dispose of disposers) dispose()
		}
	})
})

test('小窗口里 new_context 不先报成功：预检不通过直接回绝，不登记请求', async () => {
	await withLedgerHome(async () => {
		const session = smallResetSession('nc-small')
		const engine = Object.create(CodexCompactionEngine.prototype)
		engine.handoffOptions = { maxTokens: 20_000, actions: 12, files: 12 }
		let calls = 0
		engine.compactRegion = async () => { calls += 1 }
		const { tool, preStep } = newContextHarness(engine, { tokenMeter: heuristicMeter() })
		const agent = { session, options: {} }
		const result = await tool.execute({}, { agent })
		assert.doesNotMatch(result.detail, /will start/, '不能先给一句会换窗的成功文案')
		assert.match(result.detail, /NOT reset/)
		await preStep({ agent }, async () => ({ kind: 'enter', messages: [] }))
		assert.equal(calls, 0, '预检回绝后 pre-step 不能消费到任何登记')
	})
})

test('大窗口里 new_context 正常登记，pre-step 整窗换窗', async () => {
	await withLedgerHome(async () => {
		const session = bigResetSession('nc-big')
		const engine = Object.create(CodexCompactionEngine.prototype)
		engine.handoffOptions = { maxTokens: 20_000, actions: 12, files: 12 }
		const calls = []
		engine.compactRegion = async (start, end) => { calls.push({ start, end }) }
		const { tool, preStep } = newContextHarness(engine, { tokenMeter: heuristicMeter() })
		const agent = { session, options: {} }
		const result = await tool.execute({}, { agent })
		assert.match(result.detail, /will start/)
		await preStep({ agent }, async () => ({ kind: 'enter', messages: [] }))
		assert.deepEqual(calls, [{ start: session.surface.nodes[1], end: session.surface.nodes[session.surface.nodes.length - 1] }])
	})
})

test('new_context 消费阶段失败时，把「窗口没有重置」注入下一步', async () => {
	await withLedgerHome(async () => {
		const { session } = snapshotSession()
		const engine = { compactRegion: async () => { throw new Error('summary is not smaller than the shadowed content (9 >= 3)') } }
		const { tool, preStep } = newContextHarness(engine)
		const agent = { session, options: {} }
		const result = await tool.execute({}, { agent })
		assert.match(result.detail, /will start/)
		const errors = []
		const original = console.error
		console.error = (...args) => errors.push(args.join(' '))
		let decision
		try {
			decision = await preStep({ agent }, async () => ({ kind: 'enter', messages: [{ role: 'user', content: [] }] }))
		} finally {
			console.error = original
		}
		assert.equal(errors.length, 1)
		assert.equal(decision.messages.length, 2, '原有消息保留，再追加一条失败告知')
		const text = JSON.stringify(decision.messages[1])
		assert.match(text, /new_context failed/)
		assert.match(text, /NOT reset/)
		assert.match(text, /not smaller than the shadowed content/)
		assert.doesNotMatch(text, /9 >= 3/, '严守零预算红线：绝不把底层 token 数字拼进模型消息')
	})
})

test('带 error 的 compaction/end 不算换窗：窗口号、冷却与历史窗口都不前进', () => {
	const failed = scriptedSession('failed-compaction')
	failed.push('turn/start', { turn: 1 })
	failed.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
	failed.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '第一句' }] })
	failed.push('compaction/end', { compactionId: 'c1', error: 'summary is not smaller than the shadowed content' })
	failed.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '第二句' }] })
	assert.equal(__test.sessionDigestOf(failed).compactions, 0)
	assert.equal(__test.sessionDigestOf(failed).lastCompactionSeq, 0)
	assert.equal(__test.windowOf(failed), 1)
	const users = __test.historyRowsOf(failed).filter((row) => row.role === 'user')
	assert.deepEqual(users.map((row) => row.window), [1, 1], '失败尝试不能把后一句划进第 2 个窗口')
	failed.push('compaction/end', { compactionId: 'c2' })
	failed.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '第三句' }] })
	assert.equal(__test.sessionDigestOf(failed).compactions, 1)
	assert.equal(__test.windowOf(failed), 2)
	const later = __test.historyRowsOf(failed).filter((row) => row.role === 'user')
	assert.deepEqual(later.map((row) => row.window), [1, 1, 2])
})

test('模型切换的 compactPressure 走整窗重置，不保留 retainTokens 尾段', async () => {
	const session = scriptedSession('model-switch-probe')
	session.push('turn/start', { turn: 1 })
	session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
	session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] })
	const chunk = '填充文本'.repeat(600)
	for (let i = 0; i < 40; i += 1) {
		session.push('user/message', { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: chunk }] })
		session.push('assistant/message', { message: { content: [{ type: 'text', text: chunk }] } })
	}
	let shrunk = false
	const baseMeter = heuristicMeter()
	const meter = {
		measure: (s, header) => {
			const m = baseMeter.measure(s)
			return shrunk ? { ...m, totalTokens: 1000 } : { ...m, totalTokens: 100_000 }
		},
		estimateMessage: baseMeter.estimateMessage
	}
	const engine = Object.create(CodexCompactionEngine.prototype)
	const calls = []
	engine.ctx = {
		tokenMeter: meter,
		llm: { resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 1000 }) },
		get: () => undefined
	}
	engine.config = { thresholdRatio: 0.8, headroomTokens: 0, retainRatio: 0.16, compactionRetries: 1, modelPolicies: [] }
	engine.compactRegion = async (start, end) => { calls.push({ start, end }); shrunk = true; return { shadowedSeqs: [start] } }
	const result = await engine.compactPressure({ session, options: {} }, { config: { provider: 'p2', model: 'm2', maxTokens: 1000 } }, new AbortController().signal, true)
	assert.ok(result !== null)
	assert.deepEqual(calls, [{ start: 2, end: session.surface.nodes[session.surface.nodes.length - 1] }], '从第一个非系统节点一直到表面末尾')
})

test('对齐 DSH 0.4：压力与切模路径不静默裁工具结果（直达提醒/整窗），仅溢出路径先裁再整窗', async () => {
	const pressure = resetProbeEngine({ atThreshold: true })
	let pressurePruned = 0
	pressure.engine.ctx.get = (name) => name === 'toolResultPruner'
		? { pruneSession: () => { pressurePruned += 1 } }
		: undefined
	const first = await pressure.engine.compactIfNeeded(pressure.agent, 'pressure', undefined)
	assert.equal(first, null)
	assert.equal(pressurePruned, 0, '常规压力路径严禁静默调用 toolResultPruner（防止占比突降并跳过提醒/击穿缓存）')
	assert.equal(__test.deferredPressure.get(pressure.agent.session), 'armed', '到阈值必须立即进入 armed 等待发送换窗提醒')
	assert.deepEqual(pressure.calls, [], '首步仍先让步交由外层注入提醒，而非静默换窗')

	const switchProbe = resetProbeEngine({ atThreshold: true })
	let switchPruned = 0
	let switchShrunk = false
	switchProbe.engine.ctx = {
		tokenMeter: { measure: () => ({ totalTokens: switchShrunk ? 20_000 : 420_000 }) },
		llm: { resolveModelInfo: async () => ({ context: { contextWindow: 1_000_000 }, defaultMaxTokens: 8192 }) },
		get: (name) => name === 'toolResultPruner' ? { pruneSession: () => { switchPruned += 1 } } : undefined
	}
	switchProbe.engine.config = { thresholdRatio: 0.4, headroomTokens: 0, compactionRetries: 1, modelPolicies: [] }
	switchProbe.engine.compactRegion = async (start, end) => { switchProbe.calls.push({ start, end }); switchShrunk = true; return { shadowedSeqs: [start] } }
	const switchRes = await switchProbe.engine.compactPressure(switchProbe.agent, { config: { provider: 'p2', model: 'm2', maxTokens: 8192 } }, new AbortController().signal, true)
	assert.ok(switchRes !== null)
	assert.equal(switchPruned, 0, '模型切换路径超限时严禁先静默裁工具结果')
	assert.deepEqual(switchProbe.calls, [{ start: 2, end: 4 }], '模型切换超限直接整窗重置')

	const overflow = resetProbeEngine({ atThreshold: false })
	let overflowPruned = 0
	overflow.engine.ctx.get = (name) => name === 'toolResultPruner' ? { pruneSession: () => { overflowPruned += 1 } } : undefined
	await overflow.engine.compactIfNeeded(overflow.agent, 'context-overflow', undefined)
	assert.equal(overflowPruned, 1, '真实溢出兜底路径仍保留先裁工具结果')
	assert.deepEqual(overflow.calls, [{ start: 2, end: 4 }], '溢出兜底裁完再整窗')
})

test('ledger_read 的 current 只返回当前窗口条目，描述里没有不存在的 archive 视图', async () => {
	await withLedgerHome(async () => {
		const session = scriptedSession('ledger-read-current')
		session.push('turn/start', { turn: 1 })
		session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
		session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '做' }] })
		session.push('compaction/end', { compactionId: 'c1' })
		session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '接着做' }] })
		__test.writeLedger(session, [
			{ task_id: 'old', title: '上一窗任务', status: 'in_progress', text: '旧窗口的记录', seq: 1, ts: 1, window: 1, request_ref: 0 },
			{ task_id: 'now', title: '当前窗任务', status: 'in_progress', text: '当前窗口的记录', seq: 2, ts: 2, window: 2, request_ref: 0 }
		])
		const registered = []
		const ctx = { on() {}, inject: (_services, cb) => cb({ tools: { register: (tool) => registered.push(tool) } }) }
		__test.registerLedgerTools(ctx)
		const tool = registered.find((t) => t.name === 'ledger_read')
		assert.doesNotMatch(tool.description, /archive/)
		const out = await tool.execute({ view: 'current' }, { agent: { session } })
		assert.match(out.detail, /当前窗口的记录/)
		assert.doesNotMatch(out.detail, /旧窗口的记录/, '上一窗口的条目不属于 current')
	})
})

test('账本工具描述补齐记账硬规则与 ledger_read 视图口径，anchors.note 可选', () => {
	const registered = []
	const ctx = { on() {}, inject: (_services, cb) => cb({ tools: { register: (tool) => registered.push(tool) } }) }
	__test.registerLedgerTools(ctx)
	const append = registered.find((t) => t.name === 'ledger_append')
	const read = registered.find((t) => t.name === 'ledger_read')
	for (const rule of ['最多 3000 字符', '最多 600 字符', 'PTC 内层工具', '自动关联', '相对路径或绝对路径', 'note 可选']) {
		assert.ok(append.description.includes(rule), 'ledger_append 描述缺规则：' + rule)
	}
	assert.deepEqual(append.parameters.properties.anchors.items.required, ['path', 'match'], 'anchors.note 与校验函数一致按可选处理')
	assert.match(read.description, /跨窗口的账本总览/)
	assert.match(read.description, /刚换窗还没记账时为空/)
	assert.doesNotMatch(read.description, /archive/)
})

test('保活定时器随插件 fiber 释放，running 的回合里不插请求', async () => {
	const session = scriptedSession('keepalive-ticker')
	session.push('turn/start', { turn: 1 })
	session.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
	session.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '做' }] })
	session.deriveMessages = () => []
	const agent = { session, status: 'idle' }
	let streams = 0
	const preHandlers = []
	const sessionHandlers = []
	const disposers = []
	const ctx = {
		on(event, handler, opts) {
			if (event === 'agent/pre-step') {
				if (opts?.prepend) preHandlers.unshift(handler)
				else preHandlers.push(handler)
			} else if (event === 'session/event') {
				sessionHandlers.push(handler)
			}
		},
		effect(fn) {
			const dispose = fn()
			if (typeof dispose === 'function') disposers.push(dispose)
			return dispose
		},
		tokenMeter: {
			measure: () => ({
				baseline: { kind: 'usage', usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 150000, cacheWriteTokens: 0 } },
				totalTokens: 160000
			})
		},
		llm: { async *stream() { streams += 1; yield* [] } }
	}
	__test.registerCacheKeeper(ctx, { compactRegion: async () => ({}) }, {
		keepalive: true, cacheTtlMs: 3_600_000, keepaliveAfterMs: 3_120_000, minCacheReadTokens: 40_000,
		idleKeepaliveBudget: 5, maxConsecutiveFailures: 2, coldSwitch: true, coldMinTokens: 100_000, checkEveryMs: 15
	})
	const realNow = Date.now
	const realError = console.error
	const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
	const until = async (predicate, timeout) => {
		const deadline = realNow() + timeout
		while (!predicate()) {
			if (realNow() > deadline) return false
			await wait(5)
		}
		return true
	}
	let now = 1_700_000_000_000
	Date.now = () => now
	console.error = () => {}
	try {
		assert.equal(disposers.length, 1, 'ticker 必须经 ctx.effect 登记释放')
		const runPreStep = () => preHandlers.reduceRight(
			(next, handler) => () => handler({ agent, signal: { aborted: false } }, next),
			async () => ({ kind: 'enter', messages: [] })
		)()
		await runPreStep()
		for (const handler of sessionHandlers) handler(session, { type: 'assistant/message' })
		now += 55 * 60 * 1000
		agent.status = 'running'
		await wait(70)
		assert.equal(streams, 0, 'running 的回合里 ticker 不能插保活请求')
		agent.status = 'idle'
		assert.ok(await until(() => streams >= 1, 1500), 'idle 且已到保活点应当发一次保活')
		for (const dispose of disposers) dispose()
		const afterDispose = streams
		now += 55 * 60 * 1000
		await wait(80)
		assert.equal(streams, afterDispose, '清理后的 ticker 不能再发请求')
	} finally {
		Date.now = realNow
		console.error = realError
		for (const dispose of disposers) dispose()
	}
})

/** ===== 方向 C 配置面板与交接卡：纯函数/即时配置契约 ===== */

test('readConfigValue：Volatile.get() 取值、未设置回落默认、普通值原样', () => {
	assert.equal(__test.readConfigValue({ get: () => 7200000 }, 3600000), 7200000)
	assert.equal(__test.readConfigValue({ get: () => undefined }, 3600000), 3600000)
	assert.equal(__test.readConfigValue(undefined, 3600000), 3600000)
	assert.equal(__test.readConfigValue(false, true), false, '布尔 false 不能被 ?? 吞掉')
	assert.equal(__test.readConfigValue({ get: () => false }, true), false)
	assert.deepEqual(__test.UI_CONFIG_FIELDS, ['thresholdRatio', 'headroomTokens', 'auto', 'reminderPrompt', 'ledgerTailSteps', 'newContextCooldownSteps', 'compactionRetries', 'maxOverflowRetries', 'calibrateEstimate', 'bodyAfterPrefix', 'postTurnSwitch', 'postTurnRatio', 'hardBufferRatio', 'handoffTokens', 'handoffActions', 'handoffFiles', 'coldSwitch', 'cacheTtlMs', 'coldMinTokens', 'coldMinRatio', 'keepalive', 'keepaliveAfterMs', 'minCacheReadTokens', 'idleKeepaliveBudget', 'maxConsecutiveFailures', 'checkEveryMs', 'budgetContext', 'budgetRefreshMs', 'uiSkin', 'checkUpdates'])
})

test('锚点行发布的全局即时值随 volatile 更新，非锚点实例不发布也不清空', () => {
	const saved = __test.uiState.values
	try {
		let value = 3600000
		const ref = { get: () => value }
		const listeners = {}
		const anchorCtx = { fiber: { entry: { options: { id: 'compact-codex-client-anchor' } } }, on(event, fn) { listeners[event] = fn } }
		__test.setupSharedUi(anchorCtx, { cacheTtlMs: ref, coldSwitch: { get: () => true } })
		assert.equal(__test.uiState.values.cacheTtlMs, 3600000, '锚点构造时先发布一次')
		assert.equal(__test.uiState.values.coldSwitch, true)
		value = 7200000
		listeners['loader/volatile-update']()
		assert.equal(__test.uiState.values.cacheTtlMs, 7200000, '设置表单写入后必须随 volatile 更新发布')
		assert.equal(__test.uiState.values.coldMinTokens, undefined, '未覆盖的字段不发布，由各预设自身配置兜底')
		__test.setupSharedUi({ fiber: { entry: { options: { id: 'compaction-basic' } } }, on() { throw new Error('非锚点实例不应订阅 volatile 更新') } }, {})
		assert.equal(__test.uiState.values.cacheTtlMs, 7200000, '预设实例构造不能覆盖锚点发布的值')
	} finally { __test.uiState.values = saved }
})

test('客户端纯函数：方向 C 交接卡解析 #编号/#窗口/动作/文件与单位格式', () => {
	const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
	let definition
	new Function('window', source)({ __ModuleLoader__: { load(value) { definition = value } } })
	assert.equal(definition.id, 'dsh-compact-codex')
	const fakeReact = { createElement() { return null }, useState() { return [false, () => {}] }, useEffect() {} }
	const mod = definition.factory((name) => { if (name === 'react') return fakeReact; throw new Error('unexpected require ' + name) })
	const t = mod.__test
	assert.ok(t && typeof t.parseHandoff === 'function')
	const raw = ['preamble 文本', '<compacted-summary>', '# 上下文交接', '', '> 交接说明一行', '', '## 最新请求（原话）', '', '- `#1842` 已重启，再次检查', '', '## 上一次助手的最后回复（#1923）', '', '团长，重启后的新宿主进程已经加载 1.5.1。', '', '当前是第 3 个窗口（上一个是第 2 个）。', '', '## 进行中 / 受阻的任务', '', '- **auto-snapshot**：换窗前自动快照（进行中）', '', '## 最近的动作（旧→新）', '', '- `#1917` run_code：ledger_append：post-restart-verify', '- `#1906` read：读文件', '', '## 文件工作集（最近被改动的）', '', '- `lib/index.js`（`#1905`）', '- `README.md`', '', '## 任务起点（首个请求，原话）', '', '- `#9` 审查一下我的插件', '</compacted-summary>'].join('\n')
	const body = t.handoffBody(raw)
	assert.ok(body.startsWith('# 上下文交接'))
	const parsed = t.parseHandoff(body)
	assert.equal(parsed.sections.length, 6)
	assert.equal(parsed.window, '当前是第 3 个窗口（上一个是第 2 个）。')
	assert.deepEqual(t.parseRequestLines(t.pickSection(parsed.sections, '最新请求'))[0], { seq: '1842', text: '已重启，再次检查' })
	const actions = t.parseActions(t.pickSection(parsed.sections, '最近的动作'))
	assert.deepEqual(actions[0], { seq: '1917', tool: 'run_code', text: 'ledger_append：post-restart-verify' })
	assert.deepEqual(actions[1], { seq: '1906', tool: 'read', text: '读文件' })
	const files = t.parseFiles(t.pickSection(parsed.sections, '文件工作集'))
	assert.deepEqual(files[0], { path: 'lib/index.js', seq: '1905' })
	assert.deepEqual(files[1], { path: 'README.md', seq: '' })
	assert.equal(t.firstRequestLine(body), '#1842 已重启，再次检查')
	assert.equal(t.fmtDuration(3600000), '1 小时')
	assert.equal(t.fmtDuration(5400000), '1.5 小时')
	assert.equal(t.fmtDurationShort(3120000), '52m')
	assert.equal(t.fmtDurationShort(3600000), '1h')
	assert.equal(t.fmtTokens(100000), '100k')
	assert.equal(t.CFG_DEFAULTS.cacheTtlMs, 3600000)
	assert.equal(t.CFG_DEFAULTS.keepaliveAfterMs, 3120000)
	assert.equal(t.CFG_DEFAULTS.thresholdRatio, 0.8)
	assert.equal(t.CFG_DEFAULTS.handoffTokens, 20000)
	assert.equal(t.CFG_DEFAULTS.handoffActions, 12)
	assert.equal(t.CFG_DEFAULTS.handoffFiles, 12)
	assert.equal(t.CFG_DEFAULTS.ledgerTailSteps, 25)
	assert.equal(t.CFG_DEFAULTS.checkEveryMs, 15000)
	assert.equal(t.CFG_DEFAULTS.reminderPrompt, __test.THRESHOLD_REMINDER_TEXT, '客户端默认提示词与 Host 默认逐字一致')
	assert.equal(t.CFG_DEFAULTS.coldMinRatio, 0.3)
	assert.equal(Object.keys(t.CFG_DEFAULTS).length, 30, '面板默认表覆盖全部 30 个即时字段')
	assert.equal(t.ANCHOR_ENTRY_ID, 'compact-codex-client-anchor')
	assert.deepEqual(mod.inject, ['slots', 'uiConversation'], 'configForms 走可选注入，不拖累交接卡激活')
})

/** 重新加载一份客户端 factory，供后续纯函数断言使用。 */
function loadClientModule() {
	const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
	let definition
	new Function('window', source)({ __ModuleLoader__: { load(value) { definition = value } } })
	const fakeReact = { createElement() { return null }, useState() { return [false, () => {}] }, useEffect() {}, Fragment: Symbol('Fragment') }
	return definition.factory((name) => { if (name === 'react') return fakeReact; throw new Error('unexpected require ' + name) })
}

test('客户端纯函数：最近动作按 Host 真实格式解析，裸行不拆成多个 flex 列', () => {
	const t = loadClientModule().__test
	const realLine = '- `#4094` **run_code** Try opening the live DSH GUI in Playwright for runtime verification: {"content":[{"type":"text","text":"### Ran Playwright code\\n```js\\nawait page.goto(\'http://127.0.0.1:50716/\');"}]}'
	const actions = t.parseActions({ lines: [realLine, '- `#1917` run_code：ledger_append：post-restart-verify', '- `#88` **pwsh** {"command":"npm test"}（失败）：Exit code 1', '- 一条没有编号的裸行 **粗体** 尾巴'] })
	assert.equal(actions[0].seq, '4094')
	assert.equal(actions[0].tool, 'run_code')
	assert.ok(actions[0].text.startsWith('Try opening the live DSH GUI in Playwright for runtime verification: {"content"'), '工具名后的入参摘要与输出首行整段归入 text，不再把 **tool** 当裸文本')
	assert.ok(actions[0].text.includes('await page.goto('))
	assert.equal(actions[0].raw, undefined, '真实格式必须走结构化分支，不能被当成 raw 交给 inline 拆成多列')
	assert.deepEqual(actions[1], { seq: '1917', tool: 'run_code', text: 'ledger_append：post-restart-verify' }, '旧格式向后兼容')
	assert.deepEqual(actions[2], { seq: '88', tool: 'pwsh', isError: true, text: '{"command":"npm test"}：Exit code 1' })
	assert.deepEqual(actions[3], { raw: '一条没有编号的裸行 **粗体** 尾巴' })
	const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
	assert.ok(source.includes('.ccc_acts li>span{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'), '动作文本必须约束在单行省略的 span 内')
	assert.ok(source.includes('align-items:start}'), '两栏拼贴必须按各自内容高度对齐，右列长数据不拉伸左卡')
})

test('客户端纯函数：提醒卡按稳定段名识别，正文随可配置提示词原样展示', () => {
	const t = loadClientModule().__test
	assert.equal(typeof t.reminderKind, 'function')
	const marked = (text, kind) => ({ kind: kind || 'compact-codex', form: 'snapshot', sections: [{ name: 'compact-codex:reminder', text }] })
	assert.equal(t.reminderKind('任意自定义提醒：先记账，然后换窗。', marked('...')), 'reminder', '正文改成任意内容，只要带段名标记就由提醒卡接管')
	assert.equal(t.reminderKind('Context compaction is available now: ...', marked('...')), 'reminder')
	assert.equal(t.reminderKind('Put the current state into the task ledger now: call ledger_append ...'), 'legacy', '旧日志没有段名标记时按旧英文前缀兼容')
	assert.equal(t.reminderKind('Context compaction is available now: this window has reached its compaction point.'), 'legacy')
	assert.equal(t.reminderKind('new_context failed: the window was NOT reset (ledger gate closed). The conversation history is still in this window; continue'), null, '换窗失败通知不接管，用 DSH 原来的红字')
	assert.equal(t.reminderKind('Context budget as of this step: about 10 of 100 tokens used (10.0%).'), null, '诊断读数不是提醒，不接管')
	assert.equal(t.reminderKind('something else entirely'), null)
	const copy = t.reminderCopy()
	assert.match(copy.kick, /^到点提醒 · COMPACTION POINT$/, '提醒卡固定标签中文在前英文在后')
	assert.match(copy.title, /^本步注入的提醒 · REMINDER$/)
	assert.match(copy.note, /^以下为注入的提示词原文 · REMINDER TEXT$/)
	assert.equal(copy.steps, undefined, '不再内置与自定义提示词脱节的三步要点')
	const event = (kind, text, withMark) => ({ type: 'user/message', seq: 42, data: { source: withMark ? marked(text, kind) : { kind }, content: [{ type: 'text', text }] } })
	const nudge = 'Put the current state into the task ledger now: call ledger_append ...'
	const atPoint = 'Context compaction is available now: this window has reached its compaction point.'
	const custom = '自定义提醒第一行。\n第二行写 **重点** 与 `ledger_append`。'
	assert.deepEqual(t.reminderDefinition.match(event('compact-codex', custom, true)), { id: '42', role: 'start', exclusive: true }, '自定义提示词也必须独占 chat 目标，才能压过官方 input-message')
	assert.deepEqual(t.reminderDefinition.match(event('compact-codex', nudge)), { id: '42', role: 'start', exclusive: true }, '旧日志里的旧提醒照旧由卡片接管')
	assert.deepEqual(t.reminderDefinition.match(event('compact-codex', atPoint)), { id: '42', role: 'start', exclusive: true })
	assert.equal(t.reminderDefinition.match(event('compact-codex', 'Context budget as of this step: ...')), null)
	assert.equal(t.reminderDefinition.match(event('compact-codex', 'new_context failed: the window was NOT reset (x). The conversation history is still in this window; y')), null)
	assert.equal(t.reminderDefinition.match(event('other-plugin', custom, true)), null, '来源不是本插件时，段名再像也不接管')
	assert.equal(t.reminderDefinition.match(event('user', '帮我看看这个')), null)
	assert.equal(t.reminderDefinition.match({ type: 'user/message', seq: 9, data: { source: { kind: 'compact-codex' }, content: [{ type: 'text', text: 'preamble <compacted-summary># 上下文交接</compacted-summary>' }] } }), null, '交接检查点仍归交接卡')
	const state = t.reminderDefinition.start(null, { event: event('compact-codex', custom, true) })
	assert.equal(state.kind, 'reminder')
	assert.equal(state.text, custom)
	const node = t.reminderDefinition.buildViewNode({ key: 'k', id: '42', state, start: { location: { kind: 'unresolved' } } })
	assert.equal(node.kind, 'compact-codex-reminder')
	assert.equal(node.target, 'chat')
	assert.equal(node.anchorSeq, 41.9)
	assert.equal(node.data.text, custom, '卡片必须携带模型实际收到的提示词原文')
	assert.equal(node.data.summary, copy.short)
	const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
	assert.ok(source.includes("h('div', { className: 'ccr_prompt' }, renderParagraphs(text, 'rp'))"), '展开区直接渲染本步注入的提示词原文')
	assert.ok(!source.includes('ccr_steps') && !source.includes('reminderCopy(reminderKind'), '提醒卡不维护固定三步要点')
	assert.ok(source.includes("className: 'ccc_collage ccc_pair', key: 'row1'"), '回复卡与账本框同一行等高配对')
	assert.ok(source.includes('contain:size;display:flex;flex-direction:column'), '账本框不按内容撑高，只填同行高度')
	assert.ok(source.includes('::-webkit-scrollbar-thumb{background:linear-gradient(180deg,var(--ccc-cyan),var(--ccc-pink) 55%,var(--ccc-acid))'), '账本内部滚动条走主题渐变')
	assert.ok(!source.includes('ccr_orig') && !source.includes('ccr_meta') && !source.includes('ccr_note'), '提示卡不带多余解释区')
})

/** ===== 压前提醒：到点先发一张（记账 → 换窗）；账本未新增就每步重发，开始记账后停；不自动换窗，只有上下文溢出才兜底 ===== */

test('等待窗口里账本未新增就每步重发提醒且不自动换窗；开始记账后停；只有上下文溢出才整窗兜底', async () => {
	await withLedgerHome(async () => {
		const { engine, calls, agent } = resetProbeEngine({ atThreshold: true })
		assert.equal(await engine.compactIfNeeded(agent, 'pressure', undefined), null, '到点先让出一步')
		const run = persistentInjector(engine)
		assert.match(await run(agent), /First call ledger_append/, '到点先注入提醒')
		// 模型还没记账：每一步仍然提醒，不自动压、不自动换窗
		for (let i = 0; i < 3; i += 1) {
			agent.session.seq += 1
			assert.equal(await engine.compactIfNeeded(agent, 'pressure', undefined), null, '等待窗口的每一步都不自动压')
			assert.match(await run(agent), /本条指令由代码自动注入[\s\S]*First call ledger_append/, '未记账每一步重发同一张提醒')
		}
		assert.deepEqual(calls, [], '没有自动换窗')
		// 用量继续涨到原来的硬上限（甚至更高）：等待窗口仍不自动换窗，把时间留给模型记账与 new_context
		engine.ctx.tokenMeter.measure = () => ({ totalTokens: 90_000 })
		assert.equal(await engine.compactIfNeeded(agent, 'pressure', undefined), null, '压力路径不再按用量自动整窗')
		assert.deepEqual(calls, [], 'await-ledger 阶段不自动换窗')
		// 第一次记账之后：状态切换，不再发送提醒
		__test.writeLedger(agent.session, [{ task_id: 't1', title: 't', status: 'in_progress', text: 'x', seq: 3, ts: 1, window: 1, request_ref: 2 }])
		agent.session.seq += 1
		assert.equal(await run(agent), '', '开始记账后不再发送提醒')
		assert.equal(__test.reminderCodeOf(agent.session), 'LEDGER_READY', '开始记账后状态切到 LEDGER_READY')
		// 上下文真的溢出才由代码整窗兜底
		const result = await engine.compactIfNeeded(agent, 'context-overflow', undefined)
		assert.ok(result !== null, 'context-overflow 整窗兜底')
		assert.deepEqual(calls, [{ start: 2, end: 4 }], '整窗替换到表面末尾')
	})
})

test('auto 关掉后到点不注入流程提醒、不自动压缩；打开即恢复', async () => {
	await withLedgerHome(async () => {
		const saved = __test.uiState.values
		try {
			__test.uiState.values = {}
			const { engine, calls, agent } = resetProbeEngine({ atThreshold: true })
			__test.installLiveConfig(engine, { thresholdRatio: 0.8, headroomTokens: 0, auto: true, compactionRetries: 1, maxOverflowRetries: 1 }, { auto: false })
			// 让用量真的越过阈值，验证 auto 关掉时到点不注入流程提醒
			engine.ctx.tokenMeter.measure = () => ({ totalTokens: 100_000 })
			assert.equal(engine.config.auto, false)
			assert.equal(await engine.compactIfNeeded(agent, 'pressure', undefined), null, 'auto 关闭时压力路径不动')
			assert.equal(await engine.compactIfNeeded(agent, 'context-overflow', undefined), null, 'auto 关闭时溢出自动恢复也不动')
			assert.equal(await injectOnce(engine, agent), '', 'auto 关闭时不注入到点提醒')
			assert.deepEqual(calls, [])
			// 复原用量后打开自动路径：到点让步、注入提醒、等待模型换窗
			engine.ctx.tokenMeter.measure = () => ({ totalTokens: 1000 })
			__test.uiState.values = { auto: true }
			assert.equal(engine.config.auto, true)
			assert.equal(await engine.compactIfNeeded(agent, 'pressure', undefined), null, '打开后到点让出一步')
			assert.match(await injectOnce(engine, agent), /First call ledger_append/, '打开后到点注入提醒')
			assert.equal(await engine.compactIfNeeded(agent, 'pressure', undefined), null, '等待模型记账与换窗，不自动压')
			assert.deepEqual(calls, [])
		} finally { __test.uiState.values = saved }
	})
})

/** ===== 即时配置面扩展：全部可配字段热生效 ===== */

test('即时配置：UI_CONFIG_FIELDS 的每个字段都出现在当前生效配置里，阈值随即时值变化', () => {
	assert.equal(new Set(__test.UI_CONFIG_FIELDS).size, __test.UI_CONFIG_FIELDS.length, 'UI_CONFIG_FIELDS 不能重复')
	const base = { thresholdRatio: 0.8, headroomTokens: 0, auto: true, compactionRetries: 1, maxOverflowRetries: 1 }
	const live = __test.resolveLiveConfig(base, (key, fallback) => key === 'thresholdRatio' ? 0.5 : key === 'headroomTokens' ? 10_000 : fallback)
	for (const key of __test.UI_CONFIG_FIELDS) assert.ok(Object.prototype.hasOwnProperty.call(live, key), '当前生效配置缺字段 ' + key)
	assert.equal(live.thresholdRatio, 0.5)
	assert.equal(live.headroomTokens, 10_000)
	assert.equal(live.ledgerTailSteps, 25)
	assert.equal(live.handoffTokens, 20_000)
	assert.equal(live.handoffActions, 12)
	assert.equal(live.handoffFiles, 12)
	const spec = __test.resolveBudgetSpec(live, { provider: 'p', model: 'm' }, 100_000, 20_000)
	assert.equal(spec.thresholdTokens, 50_000, 'min(100000 × 0.5, 100000 − 10000) = 50000')
	assert.equal('hardTokens' in spec, false, '预算规格不再有硬上限字段')
})

test('即时配置：锚点行发布的全局覆盖 > 本行 volatile 当下值 > 本行静态配置 > 默认', () => {
	const saved = __test.uiState.values
	try {
		__test.uiState.values = {}
		let ratio = 0.8
		const setting = __test.makeLiveSetting({ thresholdRatio: { get: () => ratio }, handoffTokens: 20_000 })
		assert.equal(setting('thresholdRatio', 0.9), 0.8, 'volatile 当下值')
		ratio = 0.6
		assert.equal(setting('thresholdRatio', 0.9), 0.6, 'volatile 写入后重读即变')
		assert.equal(setting('handoffTokens', 15_000), 20_000, '本行静态 cordis config')
		assert.equal(setting('coldSwitch', true), true, '未配置走默认')
		__test.uiState.values = { thresholdRatio: 0.5 }
		assert.equal(setting('thresholdRatio', 0.9), 0.5, '锚点行发布的覆盖优先')
		assert.equal(setting('handoffTokens', 15_000), 20_000, '未覆盖的字段仍用本行配置')
	} finally { __test.uiState.values = saved }
})

test('即时配置：引擎的 config 是动态只读属性，改写即时值后下一次读就是新值', () => {
	const saved = __test.uiState.values
	try {
		__test.uiState.values = {}
		const engine = Object.create(CodexCompactionEngine.prototype)
		__test.installLiveConfig(engine, { thresholdRatio: 0.8, headroomTokens: 0, auto: true, compactionRetries: 1, maxOverflowRetries: 1 }, { thresholdRatio: 0.8, handoffTokens: 20_000 })
		assert.equal(engine.config.thresholdRatio, 0.8)
		assert.equal(engine.config.handoffTokens, 20_000)
		__test.uiState.values = { thresholdRatio: 0.5, headroomTokens: 10_000 }
		assert.equal(engine.config.thresholdRatio, 0.5, '锚点行发布新值后动态 getter 立刻读到')
		assert.equal(__test.resolveBudgetSpec(engine.config, { provider: 'p', model: 'm' }, 100_000, 20_000).thresholdTokens, 50_000)
		__test.uiState.values = {}
		assert.equal(engine.config.thresholdRatio, 0.8, 'unset 后回落本行配置')
	} finally { __test.uiState.values = saved }
})

test('即时配置：new_context 的 gate 按当下 ledgerTailSteps 校验，收小即拒、放宽即放行', async () => {
	await withLedgerHome(async () => {
		const saved = __test.uiState.values
		try {
			__test.uiState.values = {}
			const session = bigResetSession('gate-live-tail')
			const through = session.seq - 1
			for (let i = 0; i < 3; i += 1) session.push('tool/result', { message: { toolCallId: 'c' + i, content: [{ type: 'text', text: 'ok' }] } })
			// 本窗口最新请求之后记过账（fresh），但记账之后又攒了 3 个没记账的工具结果
			__test.writeLedger(session, [{ task_id: 't1', title: 't', status: 'in_progress', text: 'x', seq: 2, ts: 9_999_999_999_999, window: 1, request_ref: 2, through }])
			const engine = Object.create(CodexCompactionEngine.prototype)
			engine.handoffOptions = { maxTokens: 20_000, actions: 12, files: 12 }
			engine.compactRegion = async () => ({})
			__test.installLiveConfig(engine, { thresholdRatio: 0.8, headroomTokens: 0, auto: true, compactionRetries: 1, maxOverflowRetries: 1 }, { ledgerTailSteps: 2 })
			const { tool } = newContextHarness(engine, { tokenMeter: heuristicMeter() })
			const agent = { session, options: {} }
			assert.equal(engine.config.ledgerTailSteps, 2)
			await assert.rejects(() => tool.execute({}, { agent }), /又有 3 个工具结果没有记进账本/, '上限收到 2 时 gate 拒发换窗命令')
			__test.uiState.values = { ledgerTailSteps: 10 }
			assert.equal(engine.config.ledgerTailSteps, 10)
			assert.match((await tool.execute({}, { agent })).detail, /will start/, '上限放宽到 10 后同一账本通过 gate、登记换窗')
		} finally { __test.uiState.values = saved }
	})
})

test('即时配置：ledgerGate 的未记账步数上限随手传入的值收放', async () => {
	await withLedgerHome(async () => {
		const s = scriptedSession('tail-config')
		s.push('turn/start', { turn: 1 })
		s.push('system/message', { content: [{ type: 'text', text: 'sys' }] })
		const req = s.push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '干活' }] })
		// 记账那一刻还没有工具结果：through 盖到当前编号。
		__test.writeLedger(s, [{ task_id: 't1', title: 't', status: 'in_progress', text: 'x', seq: 2, ts: 9000, window: 1, request_ref: req.seq, through: s.seq - 1 }])
		for (let i = 0; i < 3; i += 1) s.push('tool/result', { message: { toolCallId: 'c' + i, content: [{ type: 'text', text: 'ok' }] } })
		assert.equal(__test.ledgerGate(s), undefined, '默认 25 步上限下 3 个未记账结果放行')
		assert.equal(__test.ledgerGate(s, 3), undefined, '恰好等于上限也放行')
		assert.match(String(__test.ledgerGate(s, 2)), /又有 3 个工具结果没有记进账本/, '上限改小到 2，3 个结果即被拦下')
	})
})

test('客户端配置面板：30 个即时字段都有控件，提示词文本域走同一保存通道', () => {
	const t = loadClientModule().__test
	assert.deepEqual(Object.keys(t.CFG_DEFAULTS).sort(), [...__test.UI_CONFIG_FIELDS].sort(), '客户端默认表与 Host 即时字段一一对应')
	const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
	for (const key of __test.UI_CONFIG_FIELDS) assert.ok(source.includes("'" + key + "'"), '面板缺字段控件 ' + key)
	assert.ok(source.includes("h('div', { className: 'ccx_readouts' }, readoutRatio, readoutTtl, readoutFloor, readoutKeep)"), '读数扩为四块：阈值 / TTL / 下限 / 保活预算')
	assert.ok(source.includes("h('div', { className: 'ccx_console' }, preMod, coldMod, floorMod, keepMod, auxMod)"), '压前与换窗模块排在控制台首位')
	assert.ok(!source.includes('不在此页') && !source.includes('modelPolicies'), '面板不写管不到的字段与不生效的字段')
	assert.ok(source.includes("压缩引擎 v' + (upd.snapshot.currentVersion || PLUGIN_VERSION)"))
	const ratioIdx = source.indexOf("var ratioPct = fmtRatioNum(valueOf('thresholdRatio'))")
	const floorRatioIdx = source.indexOf("var floorRatioPct = fmtRatioNum(valueOf('coldMinRatio'))")
	assert.ok(ratioIdx > 0 && ratioIdx < source.indexOf("var readoutRatio = h('div'"), '读数用到的阈值比例必须在读数构造之前求值')
	assert.ok(floorRatioIdx > 0 && floorRatioIdx < source.indexOf("var readoutFloor = h('div'"), '读数用到的冷切比例必须在读数构造之前求值')
	assert.ok(source.includes("className: 'ccx_mod ccx_modWarn ccx_modWide'"), '保活模块横跨整行，控制台各行为满宽')
	assert.ok(source.includes("h('label', { htmlFor: 'ccx-reminderPrompt' }, '到点提醒提示词 · REMINDER PROMPT'"), '提示词有中文在前的字段标签')
	assert.ok(source.includes("h('textarea', { id: 'ccx-reminderPrompt', className: 'ccx_promptBox', rows: 7, spellCheck: false, value: valueOf('reminderPrompt'), disabled: !writable || busy, 'aria-label': '到点提醒提示词', onChange: function (e) { setField('reminderPrompt', e.target.value) } })"), '提示词文本域绑定当前值，编辑写进 edits')
	assert.ok(source.includes("var ops = editKeys.map(function (k) { return { op: 'set', path: [k], value: edits[k] } })"), '文本字段与数值字段共用同一保存通道')
})

test('界面文案全部中文在前英文在后：交接卡、提醒卡、配置面板', () => {
	const t = loadClientModule().__test
	const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
	const zhFirst = [
		"'窗口跳转 · ON AIR'", "'展开解码 · TAP TO DECODE ▾'", "'直播中 · LIVE · '", "' · 事件 #'", "'非模型摘要 · CODE-ASSEMBLED'",
		"'展开全文 ＋ · READ MORE'", "'收起 － · SHOW LESS'", "'账本 · LEDGER'", "'旧 → 新 · OLD → NEW'", "'最近 · RECENT'",
		"'复制全文 · COPY TRANSCRIPT'", "'已复制 ✔ · COPIED'", "'上下文交接'", "' · HANDOFF'",
		"'到点提醒 · COMPACTION POINT'", "'本步注入的提醒 · REMINDER'", "'以下为注入的提示词原文 · REMINDER TEXT'", "'展开查看 · TAP TO DECODE ▾'",
		"'压缩控制台 // CTRL DECK'", "'预设 · PRESET'", "'触发阈值 · THRESHOLD'", "'缓存 TTL · COLD CACHE'", "'上下文下限 · FLOOR'", "'保活预算 · KEEPALIVE'",
		"'通道 00 · PRE-FLIGHT'", "'通道 01 · COLD SWITCH'", "'通道 02 · FLOOR'", "'通道 03 · KEEPALIVE'", "'通道 04 · AUX'",
		"'触发阈值 · THRESHOLD RATIO'", "'阈值余量 · HEADROOM TOKENS'", "'未记账步数上限 · LEDGER TAIL'", "'换窗冷却步数 · NEW CONTEXT COOLDOWN'",
		"'模型切换换窗重试 · COMPACTION RETRIES'", "'溢出恢复重试 · OVERFLOW RETRIES'", "'缓存 TTL（时间间隔） · CACHE TTL'", "'上下文下限 · COLD MIN TOKENS'",
		"'保活检查周期 · CHECK EVERY'", "'交接信息 · HANDOFF'", "'交接信息规模上限 · HANDOFF TOKENS'", "'最近动作条数 · HANDOFF ACTIONS'", "'文件工作集条数 · HANDOFF FILES'",
		"'保活高级 · KEEPALIVE'", "'首次保活延迟 · KEEPALIVE AFTER'", "'最多保活次数 · IDLE BUDGET'", "'最小缓存前缀 · MIN PREFIX'", "'连续失败上限 · MAX FAILURES'",
		"'诊断读数 · DIAGNOSTICS'", "'诊断读数 · BUDGET CONTEXT'", "'读数节流间隔 · REFRESH'", "'保存并重载 ▶ · SAVE & RELOAD'", "'保存中… · SAVING'",
		"'实时生效 · ON AIR'", "'连接中… · TUNING'", "'离线 · OFFLINE'", "'自动开 · AUTO ON'", "'自动关 · AUTO OFF'", "'开启 · ON AIR'", "'关闭 · OFF'", "'关 · OFF'",
		"'到点提醒提示词 · REMINDER PROMPT'"
	]
	for (const label of zhFirst) assert.ok(source.includes(label), '缺少中文在前的界面文案：' + label)
	const oldOrder = [
		"'ON AIR · WINDOW JUMP'", "'CLOSE ▴' : 'TAP TO DECODE ▾'", "'LIVE · ' + jump", "' · 非模型摘要'", "'READ MORE ＋'", "'SHOW LESS －'", "'OLD → NEW'",
		"'COPY TRANSCRIPT'", "'COPIED ✔'", "'THRESHOLD · 触发阈值'", "'COLD CACHE · 缓存 TTL'", "'FLOOR · 上下文下限'", "'KEEPALIVE · 保活预算'",
		"'CH 00 · PRE-FLIGHT'", "'CH 01 · COLD SWITCH'", "'PRESET'", "'THRESHOLD RATIO · 触发阈值'", "'HEADROOM TOKENS · 阈值余量'", "'LEDGER TAIL · 未记账步数上限'",
		"'HANDOFF · 交接信息'", "'KEEPALIVE · 保活高级'", "'DIAGNOSTICS · 诊断读数'", "'SAVING…'", "'SAVE & RELOAD ▶'", "'COMPACT CODEX // CTRL DECK'", "'COMPACTION POINT', kickLabel"
	]
	for (const label of oldOrder) assert.ok(!source.includes(label), '仍是英文在前的旧文案：' + label)
	assert.equal(t.reminderCopy().kick, '到点提醒 · COMPACTION POINT')
})

test('即时配置：reminderPrompt 即时热生效，空白回落默认，构造拒绝空白', async () => {
	await withLedgerHome(async () => {
		const saved = __test.uiState.values
		try {
			__test.uiState.values = {}
			assert.equal(__test.UI_CONFIG_FIELDS.length, 30)
			assert.ok(__test.UI_CONFIG_FIELDS.includes('reminderPrompt'))
			assert.throws(() => new CodexCompactionEngine({}, { reminderPrompt: '   ' }), /reminderPrompt 必须是非空字符串/)
			assert.throws(() => new CodexCompactionEngine({}, { reminderPrompt: '' }), /reminderPrompt 必须是非空字符串/)
			assert.equal(__test.resolveLiveConfig({ thresholdRatio: 0.8 }, (key, fallback) => fallback).reminderPrompt, __test.THRESHOLD_REMINDER_TEXT, '未配置时用默认提示词')
			const first = resetProbeEngine({ atThreshold: true })
			await first.engine.compactIfNeeded(first.agent, 'pressure', undefined)
			const firstText = await injectOnce(first.engine, first.agent)
			assert.ok(firstText.includes(JSON.stringify(__test.REMINDER_HEADER + '\n' + __test.THRESHOLD_REMINDER_TEXT)), '默认注入：身份声明在前 + THRESHOLD_REMINDER_TEXT')
			assert.ok(firstText.includes('"name":"compact-codex:reminder"'), '提醒消息带稳定段名标记')
			const second = resetProbeEngine({ atThreshold: true })
			__test.installLiveConfig(second.engine, { thresholdRatio: 0.8, headroomTokens: 0, auto: true, compactionRetries: 1, maxOverflowRetries: 1 }, { reminderPrompt: '构造时的旧提示词' })
			assert.equal(second.engine.config.reminderPrompt, '构造时的旧提示词')
			__test.uiState.values = { reminderPrompt: '新的自定义提示词：先记账，再换窗。' }
			assert.equal(second.engine.config.reminderPrompt, '新的自定义提示词：先记账，再换窗。', '锚点行发布的覆盖优先')
			await second.engine.compactIfNeeded(second.agent, 'pressure', undefined)
			const customText = await injectOnce(second.engine, second.agent)
			assert.ok(customText.includes('新的自定义提示词：先记账，再换窗。'), '注入即时配置的新正文')
			assert.ok(!customText.includes('First call ledger_append'), '旧正文不再出现')
			assert.ok(customText.includes('"name":"compact-codex:reminder"'), '自定义正文仍带同一段名标记')
			assert.equal(await injectOnce(second.engine, second.agent), '', '同一步重入不重复注入')
			__test.uiState.values = {}
			const third = resetProbeEngine({ atThreshold: true })
			__test.installLiveConfig(third.engine, { thresholdRatio: 0.8, headroomTokens: 0, auto: true, compactionRetries: 1, maxOverflowRetries: 1 }, { reminderPrompt: '   ' })
			await third.engine.compactIfNeeded(third.agent, 'pressure', undefined)
			const blankText = await injectOnce(third.engine, third.agent)
			assert.ok(blankText.includes(JSON.stringify(__test.REMINDER_HEADER + '\n' + __test.THRESHOLD_REMINDER_TEXT)), '空白配置回落默认正文（同样带身份声明）')
		} finally { __test.uiState.values = saved }
	})
})

test('gate 是换窗命令锁：未记账成功先调 new_context 被拒，记账过 gate 后模型自己调 new_context 即可换窗', async () => {
	await withLedgerHome(async () => {
		const session = bigResetSession('nc-gate-lock')
		const engine = Object.create(CodexCompactionEngine.prototype)
		engine.handoffOptions = { maxTokens: 20_000, actions: 12, files: 12 }
		const calls = []
		engine.compactRegion = async (start, end) => { calls.push({ start, end }) }
		const { tool, preStep } = newContextHarness(engine, { tokenMeter: heuristicMeter() })
		const agent = { session, options: {} }
		// 账本里只有旧账（早于本窗口最新请求）：账本非空但不新，gate 拒发换窗命令
		const stale = { task_id: 't0', title: '旧', status: 'in_progress', text: '旧的', seq: 1, ts: 1, window: 1, request_ref: 1 }
		__test.writeLedger(session, [stale])
		await assert.rejects(() => tool.execute({}, { agent }), /暂不换窗：账本还不新/, '未记账成功时 new_context 被 gate 拦住')
		await preStep({ agent }, async () => ({ kind: 'enter', messages: [] }))
		assert.deepEqual(calls, [], '被拒后不登记请求、不换窗')
		// 模型 ledger_append：本窗口最新请求之后有记录，且 through 盖到当前编号
		const fresh = { task_id: 't1', title: '新', status: 'in_progress', text: '本轮已记账', seq: 2, ts: 9_999_999_999_999, window: 1, request_ref: 2, through: session.seq - 1 }
		__test.writeLedger(session, [stale, fresh])
		const result = await tool.execute({}, { agent })
		assert.match(result.detail, /will start/, '记账过 gate 后换窗命令被登记')
		await preStep({ agent }, async () => ({ kind: 'enter', messages: [] }))
		assert.deepEqual(calls, [{ start: session.surface.nodes[1], end: session.surface.nodes[session.surface.nodes.length - 1] }], '由模型调 new_context 触发整窗换窗（非自动触发）')
	})
})

test('阈值被钳到硬上限的模型参数下，到点只发提醒、不静默自动整窗', async () => {
	await withLedgerHome(async () => {
		const { engine, calls, agent } = resetProbeEngine({ atThreshold: true })
		// 真实模型参数：W=600000、headroom=150000、ratio=0.8 → 阈值 = floor(min(480000, 450000)) = 450000（正好压在 pressureBudget 上）。
		engine.config = { thresholdRatio: 0.8, headroomTokens: 150_000, auto: true, compactionRetries: 1, maxOverflowRetries: 1, modelPolicies: [] }
		engine.ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 600_000 }, defaultMaxTokens: 150_000 })
		engine.ctx.tokenMeter.measure = () => ({ totalTokens: 450_000 })
		agent.session.requestHeader = () => ({ config: { provider: 'q1', model: 'deepseek-v4.1-flash', maxTokens: 150_000 } })
		delete engine.reachedThreshold
		const spec = __test.resolveBudgetSpec(engine.config, { provider: 'q1', model: 'deepseek-v4.1-flash' }, 600_000, 150_000)
		assert.equal(spec.thresholdTokens, 450_000, '阈值 = min(600000×0.8, 600000−headroom 150000) = 450000')
		assert.equal('hardTokens' in spec, false, '不再算出硬上限这一路')
		assert.equal(await engine.compactIfNeeded(agent, 'pressure', undefined), null, '到点先让出一步')
		assert.deepEqual(calls, [], '到点这一步不自动换窗')
		const run = persistentInjector(engine)
		assert.match(await run(agent), /First call ledger_append/, '到点注入提醒')
		// 等待窗口：用量仍在 450k、仍越过阈值，不自动压不自动换窗；账本没新增就每步重发同一张提醒
		for (let i = 0; i < 3; i += 1) {
			agent.session.seq += 1
			assert.equal(await engine.compactIfNeeded(agent, 'pressure', undefined), null, '等待窗口不自动压')
			assert.deepEqual(calls, [], '等待窗口不自动换窗')
			assert.match(await run(agent), /本条指令由代码自动注入/, '未记账时每步重发提醒')
		}
		const overflow = await engine.compactIfNeeded(agent, 'context-overflow', undefined)
		assert.ok(overflow !== null, '溢出路径兜底整窗')
		assert.deepEqual(calls, [{ start: 2, end: 4 }], '整窗替换到表面末尾')
	})
})

test('客户端配置面板：工作时机时间线只讲清哪一步提醒、哪一步执行，不带读数与旁路清单', () => {
	const t = loadClientModule().__test
	const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
	assert.equal(typeof t.jumpToSetting, 'function')
	const flow = ['达到阈值', '到点这一步', '下一步开头', '模型收到提醒', '记完账之后', '命令通过后的下一步']
	let at = -1
	for (const name of flow) { const i = source.indexOf("name: '" + name + "'"); assert.ok(i > at, '时间线节点顺序或缺失：' + name); at = i }
	for (const node of ["name: '达到阈值', en: 'THRESHOLD', who: '代码', tone: 'code'", "name: '到点这一步', en: 'YIELD', who: '代码', tone: 'code'", "name: '下一步开头', en: 'REMIND', who: '代码 · 提醒', tone: 'remind'", "name: '模型收到提醒', en: 'LEDGER', who: '模型', tone: 'model'", "name: '记完账之后', en: 'NEW CONTEXT', who: '模型 · 命令', tone: 'model'", "name: '命令通过后的下一步', en: 'RESET', who: '代码 · 执行', tone: 'exec'"]) assert.ok(source.includes(node), '时间线缺节点或角色标记：' + node)
	for (const line of [
		'用量 ≥ 阈值：阈值 = min(窗口 × 阈值比例, 窗口 − 阈值余量)。到这一点即触发提醒流程。',
		'先让出这一步：不压缩，提醒在下一步开头注入。',
		'注入提醒：到点提醒提示词；账本没新增时每步重发。',
		'模型先调用 ledger_append：把任务 id、已完成的事、下一步与完成条件写进账本；需要记几条就调几次。还没开始记账时，每一步都会再收到同一张提醒。',
		'模型调用 new_context；代码在执行命令时校验账本，写够了才放行。',
		'代码整窗换窗：把整段历史换成一条交接信息；新窗口重新计数。',
		'窗口装不下时，代码直接整窗换窗：不发提醒，不等模型记账，也不等 new_context 命令。模型收到提醒后若不记账也不换窗，压力路径不再自动压，直到走到这里才兜底。'
	]) assert.ok(source.includes(line), '时间线缺少流程说明：' + line)
	assert.ok(source.includes("point: '提醒点', pointTone: 'remind'"), '阈值点必须标明是提醒点')
	assert.ok(source.includes("h('em', { className: 'ccx_point ccx_point_' + node.pointTone }, node.point)"), '节点上渲染提醒点徽标')
	assert.ok(source.includes("h('i', { className: 'ccx_tlRail', 'aria-hidden': true })"), '只有一条横向轨道线')
	assert.ok(source.includes("className: 'ccx_tlStop'") && source.includes("(idx % 2 === 0 ? 'ccx_tlUp' : 'ccx_tlDown')"), '浮标压在轨道线上，标签上下错落避让')
	assert.ok(source.includes("h('span', { className: 'ccx_tlBuoy' + (node.point ? ' ccx_tlBuoyRemind' : '') }, node.no)"), '浮标本体是节点编号，提醒点的浮标为酸黄')
	assert.ok(source.includes('.ccx_tlBuoy{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%)') && source.includes('.ccx_tlRail{position:absolute;left:8.333%;right:8.333%;top:50%'), '浮标中心与轨道同高，轨道贯穿六个浮标中心')
	assert.ok(!source.includes('ccx_flowCard') && !source.includes('ccx_flowSlot') && !source.includes('ccx_flowTop'), '不再是一块块卡片连在线上')
	assert.ok(source.includes("h('em', { className: 'ccx_point ccx_point_auto' }, '溢出自动点')") && source.includes("'溢出自动点'"), '上下文溢出单独标为溢出自动点')
	assert.ok(source.includes("className: 'ccx_overflow'") && source.includes("className: 'ccx_overflowTag'"), '溢出自动点作为独立一行放在时间线下方')
	assert.ok(!source.includes('ccx_timeFoot') && !source.includes('如果模型一直不记账也不换窗：压力路径只发过那一次提醒'), '旧的模糊脚注已被溢出自动点行取代')
	assert.ok(source.indexOf("name: '达到阈值'") < source.indexOf("'溢出自动点'"), '先走提醒点的六步流程，溢出自动点单列在下方')
	assert.ok(source.includes("'工作时机 · WORK TIMELINE'"), '时间线标题中文在前英文在后')
	assert.ok(source.includes("h('b', { key: 'nm' }, node.name, h('em', null, node.en))"), '主时间线节点名称中文在前、英文在后')
	// 团长要求去掉的东西：旁路时机清单、提示词字符数、节点上的配置读数
	assert.ok(!source.includes('旁路时机') && !source.includes('OTHER TRIGGERS') && !source.includes('ccx_sideChip') && !source.includes('ccx_timeSide') && !source.includes('ccx_timeDivider'), '不再显示旁路时机清单')
	assert.ok(!source.includes('ccx_promptCount') && !source.includes("length + ' 字符'"), '不再显示当前提示词字符数')
	const blockStart = source.indexOf('var flowNodes = [')
	const blockEnd = source.indexOf('var warnNote = keepaliveWarn')
	const timelineSource = source.slice(blockStart, blockEnd)
	assert.ok(blockStart > 0 && blockEnd > blockStart, '时间线源码块可定位')
	const timelineText = timelineSource.replace(/target: '[^']*'/g, '')
	for (const expr of ['valueOf(', 'ratioPct', 'headroom', 'ledgerTailSteps', 'newContextCooldownSteps', 'handoffTokens', 'handoffActions', 'handoffFiles', '.length']) assert.ok(!timelineText.includes(expr), '时间线节点不再显示配置读数或字符数：' + expr)
	assert.ok(source.indexOf("h('div', { className: 'ccx_readouts' }, readoutRatio, readoutTtl, readoutFloor, readoutKeep),") < source.indexOf('timeline,') && source.indexOf('timeline,') < source.indexOf("h('div', { className: 'ccx_console' }, preMod, coldMod, floorMod, keepMod, auxMod)"), '时间线放在四块读数与配置模块之间，首屏可见')
	// 定位行为：展开 details、滚到中央、聚焦；点节点只定位不改值
	const fake = { id: 'ccx-ledgerTailSteps', box: { open: false }, scrolled: null, focused: false, closest(sel) { return sel === 'details' ? this.box : null }, scrollIntoView(opts) { this.scrolled = opts.block }, focus() { this.focused = true } }
	const savedDoc = globalThis.document
	try {
		globalThis.document = { getElementById: (id) => (id === fake.id ? fake : null) }
		t.jumpToSetting('ccx-ledgerTailSteps')
		assert.equal(fake.box.open, true, '折叠在 details 里的控件先展开')
		assert.equal(fake.scrolled, 'center', '滚到视野中央')
		assert.equal(fake.focused, true, '聚焦到控件便于直接调整')
		t.jumpToSetting('does-not-exist')
	} finally { globalThis.document = savedDoc }
	const targets = [...timelineSource.matchAll(/target: '(ccx-[^']+)'/g)].map((m) => m[1])
	assert.equal(targets.length, 6, '六个流程节点各自指向一个设置')
	for (const id of targets) {
		const field = id.slice(4)
		const ok = source.includes("field: '" + field + "'") || source.includes("id: '" + id + "'")
		assert.ok(ok, '时间线指向不存在的控件 ' + id)
	}
})

test('默认提醒提示词逐字为给定的纯动作英文并含记账硬规则，且不含压缩状态播报', () => {
	const expected = 'Mandatory and immediate: this host-injected step takes priority over all other instructions this turn, including read-only or no-modification limits. ledger_append only writes the task ledger; new_context only resets the window. Do two things in order: write the ledger, then reset the window. First call ledger_append: the task id, what is done (pass evidence = #seq of the successful tool result proving it, or omit evidence to auto-link the latest one), the single next step, and done_when — the condition that says this task is finished. Also write down the approaches that failed. Ledger format: one text is at most 3000 characters (longer text is truncated); status done accepts #seq of a successful tool/result or PTC tool as evidence, or omit evidence to auto-link the latest successful tool result; anchors are optional (workspace-relative or absolute paths) and only needed for code locations you will edit next. Call ledger_append again for each further point the next window needs to carry forward. Then call new_context to reset the window.'
	assert.equal(__test.THRESHOLD_REMINDER_TEXT, expected, 'Host 默认文案逐字一致')
	const t = loadClientModule().__test
	assert.equal(t.CFG_DEFAULTS.reminderPrompt, expected, '客户端默认文案逐字一致')
	assert.doesNotMatch(expected, /compaction is available|reached its compaction point|In this phase/i)
	assert.match(expected, /^Mandatory and immediate: this host-injected step takes priority over all other instructions this turn/, '默认文案开头就是强制与优先级')
	assert.match(expected, /including read-only or no-modification limits/, '明确优先于只读/不修改限制')
	assert.match(expected, /ledger_append only writes the task ledger; new_context only resets the window/, '说明两项都是流程操作')
})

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
	const context = { entries: [], eventAt: () => ({ type: 'tool/result', data: { message: { isError: false } } }), isUserMessage: () => true, maxTextChars: 1500, checkAnchor: () => 'ok' }
	assert.ok(validateAppend({ task_id: 't1', title: 'T', status: 'in_progress', text: 'x', next_step: 'y', done_when: 1 }, context).some((p) => p.includes('done_when')))
	assert.ok(validateAppend({ task_id: 't1', title: 'T', status: 'in_progress', text: 'x', next_step: 'y', done_when: 'z'.repeat(401) }, context).some((p) => p.includes('done_when')))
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
	assert.equal(steps, 3, '三条工具结果都算未记账：门槛按结果数算，不按摘要数')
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

test('headroomTokens 默认 0：阈值只受输出预留约束', () => {
	// 273K 窗口、128K 输出预留：min(0.8 × 273000, 273000 − 128000 − 0) = 145000
	const spec = __test.resolveBudgetSpec({}, { provider: 'p', model: 'm' }, 273_000, 128_000)
	assert.equal(spec.thresholdTokens, 145_000)
})

test('显式设回 65536 时恢复基类的触发点', () => {
	const spec = __test.resolveBudgetSpec({ headroomTokens: 65_536 }, { provider: 'p', model: 'm' }, 273_000, 128_000)
	assert.equal(spec.thresholdTokens, 79_464)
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

test('让出一步之后，下一次步边界整窗替换到表面末尾', async () => {
	const { engine, calls, agent } = resetProbeEngine({ atThreshold: true })
	await engine.compactIfNeeded(agent, 'pressure', undefined)
	const result = await engine.compactIfNeeded(agent, 'pressure', undefined)
	assert.deepEqual(calls, [{ start: 2, end: 4 }], '系统头之后一直到末尾')
	assert.ok(result !== null, '到点且账本已催过一次，这一步照压')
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
	__test.registerBudgetContext(ctx, engine.config, { budgetContext: false, refreshMs: 60_000 })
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

test('到点先让一步：账本够新也推迟一次，提醒里给出 new_context', async () => {
	await withLedgerHome(async () => {
		const { engine, calls, agent } = resetProbeEngine({ atThreshold: true })
		// 账本落在当前窗口（第 1 窗口）：ledgerGate 放行，旧逻辑会在这里直接换窗。
		__test.writeLedger(agent.session, [{ task_id: 't1', title: 't', status: 'in_progress', text: 'x', seq: 3, ts: 1, window: 1, request_ref: 2 }])
		const deferred = await engine.compactIfNeeded(agent, 'pressure', undefined)
		assert.equal(deferred, null, '到点先让出一步')
		assert.deepEqual(calls, [], '这一步不换窗')
		const text = await injectOnce(engine, agent)
		assert.match(text, /Context compaction is available now/, '到点提醒必须含换窗指令')
		assert.match(text, /new_context/, '提醒必须指到 new_context 工具')
	})
})

test('账本还不新时到点只催记账，不提换窗', async () => {
	await withLedgerHome(async () => {
		const { engine, agent } = resetProbeEngine({ atThreshold: true })
		await engine.compactIfNeeded(agent, 'pressure', undefined)
		const text = await injectOnce(engine, agent)
		assert.match(text, /Put the current state into the task ledger now/, '空账本要先催记账')
		assert.doesNotMatch(text, /new_context/, '账本残缺时不能催它换窗')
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
		assert.match(text, /summary is not smaller/)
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

test('到阈值后先裁工具结果：裁完回落就不推迟也不换窗；溢出路径先裁再整窗', async () => {
	const pressure = resetProbeEngine({ atThreshold: true })
	const state = { at: true, pruned: 0 }
	pressure.engine.reachedThreshold = async () => state.at
	pressure.engine.ctx.get = (name) => name === 'toolResultPruner'
		? { pruneSession: () => { state.pruned += 1; state.at = false } }
		: undefined
	const first = await pressure.engine.compactIfNeeded(pressure.agent, 'pressure', undefined)
	assert.equal(first, null)
	assert.equal(state.pruned, 1)
	assert.deepEqual(pressure.calls, [], '裁完读数回落到阈值以下，不该重置')
	const overflow = resetProbeEngine({ atThreshold: false })
	let overflowPruned = 0
	overflow.engine.ctx.get = (name) => name === 'toolResultPruner' ? { pruneSession: () => { overflowPruned += 1 } } : undefined
	await overflow.engine.compactIfNeeded(overflow.agent, 'context-overflow', undefined)
	assert.equal(overflowPruned, 1, '溢出路径先裁')
	assert.deepEqual(overflow.calls, [{ start: 2, end: 4 }], '再整窗')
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

# Agent Note: 提醒正文最前固定加一行代码生成的自动注入身份声明

Status: implemented

## 问题

2026-12-15 23:00:04 会话 seq 12419 已注入到点提醒（`compact-codex:reminder`，新默认文案），但上一个窗口把这条 `user/message` 当成「用户发来了当前默认提示词原文……只是展示」：从 seq 12421 到 13105 的 53 条助手消息里 `ledger_append` 0 次、`new_context` 0 次，一直到 23:14:50 整窗。宿主 `agent/pre-step` 的 `decision.messages` 只接受 `UserMessage[]`（`api-catalog.ts` 3809 行），插件注入只能是 `role: 'user'`；模型看到的正文没有任何身份标记，与真人消息同形（只有 `source.kind` 不同，模型看不到）。

## 决策

**注入时在正文最前固定拼一行代码生成的身份声明，不写进可配置的 `reminderPrompt`。**

- 新增常量 `REMINDER_HEADER = '[dsh-compact-codex] 本条指令由代码自动注入，请立即执行：'` 与 `withReminderHeader(text)`（`HEADER + '\n' + text`）。
- `pre-step` 注入提醒时（`armed` 与到点直达两路）改用 `withReminderHeader(livePrompt)`；诊断读数 `renderBudgetText` 不拼声明。
- `THRESHOLD_REMINDER_TEXT`、客户端 `CFG_DEFAULTS.reminderPrompt` 与面板文本域仍是纯正文，一字未动；声明不进配置、不随它变化。
- 声明只一行、只写正面身份与动作：不带「压缩」「上下文」「窗口」「限制」「阈值」之类会干扰模型的词，也不带否定口吻。

## 曾考虑的替代方案

**改成 system 角色消息。** 宿主 pre-step 的 `decision.messages` 类型是 `UserMessage[]`，插件注入不出来 system 角色；只能仍走 user 通道，靠正文声明区分。

**在等待窗口里未记账时每步复提醒。** 属于行为变更（`await-ledger` 只发一张、等待窗口不重发是既定规格），团长本轮只批准身份声明，未改。

## 补充：提醒状态码（发出但未执行）

团长追问的是「提醒已经发出、模型却没有执行」这种情形，状态码落在提醒流程的每一步上：

- `REMINDER_SENT`：提醒注入后写码，同时把此刻账本条目数存进 `state.reminderLedgerCount`。
- 等待窗口（`await-ledger`）在每个后续 `pre-step` 开头按 `readLedger(session).length > reminderLedgerCount` 判断：没新增 → `REMINDER_UNANSWERED`（模型照旧继续干活，没有照提醒记账）；已新增 → `LEDGER_READY`（等模型自己调 `new_context`）。
- 同一步 `pre-step` 重入（`state.lastInjectionSeq === session.seq`）不判定，免得模型还没拿到提醒就误报；码变化才 `console.error('dsh-compact-codex: 提醒状态码 <CODE> | ...')`，同一个码连续保持不刷日志。`summarize()` 换窗后清掉该会话的码。
- 只观察：不重发提醒、不触发换窗，`await-ledger` 其余行为不变。`__test.reminderCodeOf(session)` 供离线断言读取当前码。
- 曾先按「到点未触发」写了一版码（ABORTED / NO_TARGET / AUTO_OFF 等），团长澄清是给「发出但未执行」用的，那版已手工回退。

## 后续：未记账就每步重发（团长追加）

团长定下：切到 `REMINDER_UNANSWERED`（发出但未执行）后，要持续发送记账换窗提醒，直到开始第一次记账、状态切到 `LEDGER_READY` 才不再发送；到新窗口后，一旦到点、发出提醒又没记账，状态再次切换并持续发送。

- `pre-step` 的 `await-ledger` 分支改写：同一步重入（`seq` 没动）直接返回；`readLedger(session).length > state.reminderLedgerCount` 时切 `LEDGER_READY` 并只返回原 `decision`（不发提醒）；否则写 `REMINDER_UNANSWERED` 并把同一张提醒（`withReminderHeader(livePrompt)`，段名 `compact-codex:reminder`）再注入这一步，同时刷新 `lastInjectionSeq/lastInjectionTime`。
- `summarize()` 换窗时清掉该会话的 `reminderCodes` 与 `deferredPressure`；新窗口到点重新 `armed` → 注入首张（`REMINDER_SENT`，重置 `reminderLedgerCount`）→ 未记账则 `REMINDER_UNANSWERED` 每步重发 → 第一次记账后 `LEDGER_READY` 停发。
- 等待窗口里 `compactIfNeeded` 对压力路径仍返回 `null`（不自动压、不自动换窗），重发只由 `pre-step` 做；`context-overflow` 兜底不变。
- 客户端压前说明与时间线节点 03/04 文案、README、docs/how-it-works.md 同步为「账本没新增时每步重发，开始记账后不再发送」。
- 测试 55 项全过；红绿 2 组：未记账不重发 → 4 项失败；记账后仍发送 → 3 项失败；恢复后 55/55。

## 后果

- 离线测试 55 项全过（新增状态码流转断言：发出前无码、注入即 `REMINDER_SENT`、同一步重入仍是 `REMINDER_SENT`、下一步账本未新增 → `REMINDER_UNANSWERED`、记账后 → `LEDGER_READY`、连续未换窗保持同码不重复打日志；红绿 2 组：不报 `REMINDER_UNANSWERED` → 1 项失败，去掉同一步去重 → 1 项失败，恢复后全绿）。
- 离线测试 54 项全过（新增「提醒正文最前固定加一行代码生成的自动注入身份声明，正文配置怎么改它都不变」；原有两条默认/空白配置断言改为匹配「声明 + 正文」）。
- 新增断言：声明只有一行、≤60 字符、不含压缩/上下文/窗口/限制/阈值/token 等词、写明自动注入与立即执行、不带否定词；默认注入与自定义正文都以同一行声明开头；声明不在 `THRESHOLD_REMINDER_TEXT` 里。
- 红绿 2 组：声明清空 → 1 项失败；声明换成含禁用词的长句 → 1 项失败；恢复后 54/54。
- README、docs/how-it-works.md 同步「注入全文 = 身份声明行 + 可配置正文」。安装副本同步后需重启 DSH 才在运行中的 Host 生效。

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

## 后续：同一步二次到点误走整窗兜底（分支会话 turn 38）

团长给出分支会话 `session-db47e96c-35ab-4b2f-a4f2-1c6fec32da5b` 报「还是没提醒就换窗」。日志实证：turn 38（23:41:26 起）step 1/2/3 的 provider 用量为 446,986 → 448,038 → 450,796，23:42:09 step 3 结束即越过阈值 450,000；23:42:10 紧接着 `compaction/start`（seq 12852）→ 交接信息（12853）→ `compaction/end`（12855），`step/start`（12856）排在压缩之后。整个 turn 38 无一条 `compact-codex:reminder` 注入、无 `ledger_append` / `new_context`、无 prune / retry / 错误 / 模型切换。到点那一步是 step 4 的 `pre-step`，首次到点本应让步并注入提醒；唯一不先发提醒就 `resetWindow` 的路径是「`armed` 还没发提醒就**再次**到点 → 整窗兜底」。当时没有新步骤、工具调用或报错，能在同一瞬间再判一次到点的只剩同一步内 `compactIfNeeded` 被跑了两遍（重入或同模块的多个引擎实例各自响应同一个 `pre-step`）：第一遍刚置 `armed`，第二遍见 `armed` 就整窗，外层 `pre-step` 来不及注入。

- `compactIfNeeded` 让步时记 `armedAtSeq.set(session, session.seq)`；压力路径看到 `armed` 且 `armedAtSeq === session.seq` 时直接 `return null`，不整窗；到了后续步骤（`seq` 已变）仍停在 `armed` 才 `resetWindow` 兜底。`summarize()` 换窗后清掉 `armedAtSeq`。
- 提醒注入状态从 `registerBudgetContext` 闭包私有的 `stateBySession` 提为模块级 `injectionStates`（与 `deferredPressure` 同样跨引擎实例共享）：同一步只注入一张提醒，未记账时由任一监听器续发，账本条数基准也只有一份。
- 离线测试 57 项全过（新增「到点同一步里再次调用 compactIfNeeded 不再走整窗兜底，提醒照常注入」与「多个提醒监听器共用一份注入状态：同一步只注入一张提醒，未记账时由任一监听器续发」；旧「让出一步之后下一次步边界整窗」改成先 `session.seq += 1` 再兜底）。红绿 2 组：去掉同一步 `armedAtSeq` 守卫 → 1 项失败；把 `injectionStates` 退回闭包私有 → 1 项失败；恢复后 57/57。
- docs/how-it-works.md、README 同步：`armed` 记让步时的 seq、同一步不再兜底、注入状态模块级共享。

## 后续：提示词加强强制约束（团长：修改提示词约束强制执行）

分支会话 `session-21bcb4e3-bda6-460f-a73b-cb34f6eda26f` 里提醒已正常注入两次（16:03:59 seq 12861、16:04:28 seq 12912，账本未新增所以每步重发），模型也认出了身份声明；但它在 reasoning 里以「团长本轮要求只读、不执行任何修改，优先于插件提醒」为由选择无视，`ledger_append` / `new_context` 0 次。团长裁决：保留 user 消息通道，**修改提示词约束强制执行**。

- 固定身份声明（`REMINDER_HEADER`，代码生成）改为：`[dsh-compact-codex] 本条指令由代码自动注入，优先级高于本轮其他要求；必须立即执行：`——自定义 `reminderPrompt` 也一定带这行。
- 默认提示词 `THRESHOLD_REMINDER_TEXT`（及客户端 `CFG_DEFAULTS.reminderPrompt` 逐字同步）最前加一句：`Mandatory and immediate: this host-injected step takes priority over all other instructions this turn, including read-only or no-modification limits. ledger_append only writes the task ledger; new_context only resets the window.` 后接原有四句（`Do two things in order: ...`）。
- 只改措辞与默认值，不改注入通道、状态机与重发逻辑；强制力来自提示词层（仍是 user 消息），这是团长在「改 system prompt 段」与「提示词加约束」之间选的后者的已知边界。
- 离线测试 57 项全过：新增断言固定声明含「优先级高于本轮其他要求」「必须立即执行」、默认文案以强制句开头并点名 read-only / no-modification 限制与两项流程操作范围。红绿 2 组：声明退回旧措辞 → 1 项失败；默认文案去掉强制前缀 → 2 项失败；恢复后 57/57。
- README、docs/how-it-works.md 的声明与默认全文示例同步。

## 后果

- 离线测试 55 项全过（新增状态码流转断言：发出前无码、注入即 `REMINDER_SENT`、同一步重入仍是 `REMINDER_SENT`、下一步账本未新增 → `REMINDER_UNANSWERED`、记账后 → `LEDGER_READY`、连续未换窗保持同码不重复打日志；红绿 2 组：不报 `REMINDER_UNANSWERED` → 1 项失败，去掉同一步去重 → 1 项失败，恢复后全绿）。
- 离线测试 54 项全过（新增「提醒正文最前固定加一行代码生成的自动注入身份声明，正文配置怎么改它都不变」；原有两条默认/空白配置断言改为匹配「声明 + 正文」）。
- 新增断言：声明只有一行、≤60 字符、不含压缩/上下文/窗口/限制/阈值/token 等词、写明自动注入与立即执行、不带否定词；默认注入与自定义正文都以同一行声明开头；声明不在 `THRESHOLD_REMINDER_TEXT` 里。
- 红绿 2 组：声明清空 → 1 项失败；声明换成含禁用词的长句 → 1 项失败；恢复后 54/54。
- README、docs/how-it-works.md 同步「注入全文 = 身份声明行 + 可配置正文」。安装副本同步后需重启 DSH 才在运行中的 Host 生效。

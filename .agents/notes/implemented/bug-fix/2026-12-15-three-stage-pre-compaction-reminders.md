# Agent Note: 压前三段提醒 —— 记账后补发换窗提醒、区间内每步重发、兜底自动整窗

Status: superseded
Superseded by: [2026-12-15-live-settings-coverage-and-ledger-first-reminders.md](2026-12-15-live-settings-coverage-and-ledger-first-reminders.md) —— 1.8.0 改为到点只注入一张正向提醒，取消记录分叉、补发第二张与区间重发；本记录保留作历史。

## 问题

2026-12-10 的状态机（见 `2026-12-10-threshold-reminder-before-auto-compact.md`）让步只让一次：账本不新时发完记账提醒即转 `consumed`，下一步到点直接自动整窗；「到点换窗」提醒只在让步那一刻账本已经够新时才发。线上会话 `session-593adcd3` 里模型在 `#3915` 收到记账提醒后于 `#3968`、`#3992` 两次 `ledger_append`，之后 11 个 step 没有任何换窗提醒，直到 `#4111` 直接 `compaction/start`。预期是三段：到点记账提醒 → 账本补新后换窗提醒（一定区间内重发）→ 兜底自动换窗。

## 决策

`deferredPressure` 扩为三段，另立 `windowWatch` 记换窗提醒张数：

- `armed`（让步后首张提醒）：账本不新 → `LEDGER_SOON_REMINDER_TEXT`，转 `await-ledger`；账本够新 → `THRESHOLD_REMINDER_TEXT`，转 `await-window` 并记第 1 张。
- `await-ledger`：每个 pre-step 检查 `ledgerReadyFor(session)`（`readLedger(session).length > 0 && ledgerGate(session) === undefined`）；一放行即补发 `THRESHOLD_REMINDER_TEXT`，转 `await-window`。同一步的 `compactIfNeeded` 在 `phase === 'await-ledger' && ledgerReadyFor(agent.session)` 时返回 `null` 让过，不先压掉。
- `await-window`：每个步边界重发一次 `THRESHOLD_REMINDER_TEXT`，最多 `WINDOW_REMINDER_MAX = 3` 张（含首张）；同一步内按 `state.lastInjectionSeq === session.seq` 去重。
- 兜底：`await-window` 张数发满或 `reachedHardLimit`（用量 ≥ `hardTokens = contextWindow − 预留输出`，`resolveBudgetSpec` 新增返回）→ `resetWindow`；`await-ledger` 且账本仍不新、或 `armed` 未经提醒再次到点 → 照旧到点 `resetWindow`；`context-overflow` 不变，先裁再整窗。`summarize()` 同时清 `deferredPressure` 与 `windowWatch`。
- 处于提醒阶段时 pre-step 不再注入诊断读数：流程提醒优先，避免每步叠两条注入。

## 曾考虑的替代方案

**只在记账后补发一张换窗提醒、不重发。** 模型忽略一张就直接被自动换窗；用户要的是「一定区间内发送提醒」再兜底，取每步重发、最多 3 张、区间内到硬上限立即停。

**账本一直不新也进入提醒区间。** `new_context` 的账本闸门会拒绝，模型照提醒去换窗只会拿到回绝；保持只催记账一次、下一次到点自动压。

**按 `budgetRefreshMs` 节流提醒。** 那是诊断读数的节流（默认 10 分钟），太长；按步边界计更紧贴压缩节奏，也与「同一步 pre-step 重入」的去重口径一致。

## 后果

- 到点且账本不新时，最多多 1 个让步步 + 3 张换窗提醒（每张约 90 token），之后必然自动整窗；硬上限兜底保证不会因提醒拖延越过 `contextWindow − 预留输出`。
- 测试：新增「记账补新后补发换窗提醒，区间内每步重发，发满三张自动整窗兜底」「记账提醒后账本始终不新：下一次到点自动整窗兜底，不再发提醒」「换窗提醒区间内用量到硬上限：不等张数用尽，立即整窗兜底」；原「让出一步之后，下一次步边界整窗替换」对空账本（未经过 pre-step）仍成立。
- `WINDOW_REMINDER_MAX` 与 `windowWatch` 是进程内状态，重启丢失（与 `deferredPressure` 同）；换窗成功后由 `summarize()` 正常清空。

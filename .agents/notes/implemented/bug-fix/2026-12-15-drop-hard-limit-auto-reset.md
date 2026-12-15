# Agent Note: 去掉硬上限自动整窗，压力路径到点只发提醒

Status: implemented

## 问题

团长注意到会话里出现过一次既无提醒注入、也无模型 `new_context` 命令的换窗。排查当前会话日志（seq 9895 `step/end` → 9896 `compaction/start` → 9899 `compaction/end`，本地 22:14:43，turn 28 step 10 与 step 11 之间）确认：全日志 `compact-codex` 注入只有 1 条（seq 3915 旧版记账提醒），`new_context` 工具调用 0 条，此次换窗前没有任何提醒消息。

根因：`q1/deepseek-v4.1-flash` 的 `contextWindow=600000`、`maxTokens=150000`、锚点覆盖 `thresholdRatio=0.8`、`headroomTokens=0` 下，`resolveBudgetSpec` 的阈值 `floor(min(600000 × 0.8, 600000 − 150000)) = 450000`，恰好等于硬上限 `hardTokens = 600000 − 150000 = 450000`（输出预留占 25%，超过阈值留给提醒的 20%，阈值被钳到硬上限上）。而 `compactIfNeeded` 在压力路径上先判 `reachedHardLimit` 直接 `resetWindow`，排在 `deferredPressure.set(session, 'armed')` 之前——到点同时命中硬上限，于是静默整窗，`armed` 从未设置，`pre-step` 的唯一提醒永不注入。

## 决策

**去掉硬上限自动整窗。** 团长指示：这组模型参数算出的阈值本身就是提醒发出的点，余下是冗余上下文空间；两者刚好相等导致静默换窗，现在去掉硬上限换窗。

- `resolveBudgetSpec` 不再返回 `hardTokens`，只返回 `thresholdTokens` 与 `contextWindow`；`CodexCompactionEngine.reachedHardLimit` 方法整体删除。
- `compactIfNeeded` 压力路径：`await-ledger` 等待窗口直接 `return null`（不自动压、不自动换窗、不重发提醒）；未到阈值返回 `null`；到阈值先裁可裁工具结果并重测；`armed` 未设置时让步返回 `null`，由 `pre-step` 注入唯一一张提醒并转 `await-ledger`；`armed` 还没发提醒就再次到点时仍自动整窗兜底（防死循环，与硬上限无关）。
- `context-overflow` 路径不变：不判阈值、不推迟，先裁再整窗——它是现在唯一的自动整窗兜底。冷缓存换窗、模型切换强制压回新路由阈值以下保持原样。`auto` 关闭时压力、溢出、模型切换自动路径照旧全部不触发。
- 代价（已知并接受）：模型收到提醒后若一直不记账也不调 `new_context`，压力路径不再中途代它整窗，用量会继续增长直到上下文溢出触发 `context-overflow` 兜底整窗。阈值与硬上限相等时（600k/150k/0.8），到点那一步只注入提醒并让步，不再静默换窗。

## 曾考虑的替代方案

**阈值不钳到硬上限、留提前量。** 会改动 `thresholdTokens = floor(min(W × ratio, W − 预留 − headroom))` 的既有口径；团长明确只要求去掉硬上限换窗，保留阈值公式与 `headroomTokens` 语义。

**只删 `armed` 前的硬上限判断，保留 `await-ledger` 里的硬上限兜底。** 阈值=硬上限时下一步仍会立即整窗（提醒刚送达就被换掉），且与「去掉硬上限换窗」的指示不符，未采用。

## 后果

- 版本仍为 1.9.0（尚未交付发布）。离线测试 51 项全过（原 50 项中重写「等待窗口」一项并新增「阈值钳到硬上限」回归测试）。
- 新增/改写断言：`resolveBudgetSpec` 结果不含 `hardTokens`；等待窗口用量涨到 90k（超过旧硬上限 80k）仍 `compactIfNeeded` 返回 `null`、不整窗，只有 `context-overflow` 才整窗；真实参数 `W=600000 / reserved=150000 / ratio=0.8 / used=450000`（阈值=450000）下到点先让步、注入唯一提醒、等待窗口不压不重发、溢出才整窗。
- 红绿自证 2 组：拿掉 `await-ledger` 让过 → 4 项失败；让步前加回硬上限式直接整窗 → 新回归测试 1 项失败；均恢复后 51/51 全绿。
- 面板说明与文档同步：`lib/client.js` 的压前说明、`README.md`、`docs/how-it-works.md` 均改为「不按用量自动整窗，只有上下文溢出才兜底」；`docs/how-it-works.md` 写明 600k/150k/0.8 的参数例子与静默换窗根因。
- 修订了 [2026-12-15-live-settings-coverage-and-ledger-first-reminders.md](2026-12-15-live-settings-coverage-and-ledger-first-reminders.md) 与 [2026-12-15-configurable-reminder-prompt-and-zh-first-ui.md](2026-12-15-configurable-reminder-prompt-and-zh-first-ui.md) 中「只在硬上限或溢出时兜底」的硬上限一半：压力路径不再有硬上限自动整窗。

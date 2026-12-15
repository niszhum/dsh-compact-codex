# Agent Note: 配置面扩到 21 个即时字段，到点只注入一张正向提醒

Status: implemented

## 问题

1. 图形配置页最初只暴露 10 个 volatile 字段；`thresholdRatio`、`headroomTokens`、`handoffTokens`、`auto`、`checkEveryMs` 等真正影响行为的字段仍只能改 cordis config，且引擎构造时把 `this.config` 解析成静态对象——即使字段加 `.volatile()`，运行中也读不到新值。
2. 到点提醒的状态机叠了三拍（记账提醒 → 记账后补发换窗提醒 → 提醒区间每步重发、发满三张自动整窗），并在第一拍按「账本此刻够不够新」分叉：放行就跳过记账提醒、直接发换窗指令。团长指出：（a）到点那一刻账本总是旧的，「新」只可能是本次到点后记的账，第一拍不应存在新不新分支；（b）记账后补发提醒之间存在真空期，中间继续做的操作落在账本之外、换窗时随窗口丢失；（c）换窗始终由模型调 `new_context` 命令执行，gate 是这条命令的锁、只在调用命令时校验，不能自动触发换窗；（d）提醒文案只写要做的动作，不写拒绝、禁止、闸门之类的反面信息——gate 不通过时 `new_context` 的报错会自己说明缺什么。

## 决策

**配置面 21 项。** Host 的 `.volatile()` 字段与 `UI_CONFIG_FIELDS` 为 21 个：`thresholdRatio`、`headroomTokens`、`auto`、`ledgerTailSteps`、`newContextCooldownSteps`、`compactionRetries`、`maxOverflowRetries`、`handoffTokens`、`handoffActions`、`handoffFiles`、`coldSwitch`、`cacheTtlMs`、`coldMinTokens`、`keepalive`、`keepaliveAfterMs`、`minCacheReadTokens`、`idleKeepaliveBudget`、`maxConsecutiveFailures`、`checkEveryMs`、`budgetContext`、`budgetRefreshMs`。构造时把全部即时字段从 `config` 摘出、不传基类；`installLiveConfig(this, resolvedBase, rawSettings)` 把 `this.config` 换成动态只读 getter（`resolveLiveConfig` 合成：锚点行发布的全局覆盖 `uiState.values` > 本行 volatile 当前值 / 静态 cordis config > 默认，见 `makeLiveSetting`），基类和自有方法每次读 `this.config` 都得到当前值。`auto` 恒以 `true` 传给基类注册自动压缩监听器，运行时 `autoEnabled()` 在 `compactIfNeeded` 与 `compactPressure` 入口判定；`checkEveryMs` 改为每拍结束后按 `setTimeout` 自循环重新定时；`ledgerGate(session, tailSteps)` 接收上限；`new_context` 读 `newContextCooldownSteps` 与 `ledgerTailSteps`；`summarize()` 每次按即时 `handoffTokens` / `handoffActions` / `handoffFiles` 重建 `handoffOptions`。`windowReminderMax` 随之删除。`retainRatio`、`retainTokens`、`summarizationProvider`、`summarizationModel`、`maxTokens` 在 reset 模式不生效，保留只为兼容；`modelPolicies` 仍走 cordis config，命中的路由优先于全局即时值。

**到点只注入一张提醒。** `compactIfNeeded` 压力路径越过阈值时先让出一步（`deferredPressure.set(session, 'armed')`）并返回 `null`，`pre-step` 在同一处注入唯一一张 `THRESHOLD_REMINDER_TEXT`，随后阶段转 `await-ledger`。提醒只写要做的动作：先 `ledger_append` 写账本（可按需多次），记完 `new_context` 换窗；不含 gate、拒绝、禁止等反面文案。`await-ledger` 期间 `pre-step` 不再注入任何东西（不重发提醒、不发诊断读数），`compactIfNeeded` 让过、不自动换窗；`auto` 关闭后到点也不注入流程提醒。

**gate 在换窗命令执行时校验。** `new_context` 的 `execute` 在调用那一刻跑冷却、`ledgerGate`（本窗口最新真人请求之后记过账，且最近一次记账后未记账工具结果 ≤ `ledgerTailSteps`，默认 25）与收缩预检；不通过时 `ledgerGate` 拒绝并抛错说明缺哪条账、多少结果未记，模型照报错补账后再调；通过则登记请求，该步边界由 `new_context` 消费并调 `compactRegion` 整窗换窗。模型可能分多次 `ledger_append`，期间代码不打断。

**兜底。** 代码自动 `resetWindow` 只在用量到硬上限 `contextWindow − 预留输出`（`hardTokens`）或 `context-overflow`（并保留冷缓存换窗、模型切换强制压回阈值以下、`armed` 未发提醒又再次到点）时触发；取消「每步重发换窗提醒」「发满张数自动整窗」的旧机制与对应 `windowWatch`。「到达阈值后 `armed` 再次到点」仍作最后兜底，正常路径不触发。

## 曾考虑的替代方案

**保留三拍（记账提醒 → 补发换窗提醒 → 区间每步重发）与 `windowReminderMax`。** 团长指出真空期与自动触发问题；记账后到换窗之间做的动作不进账本，换窗即丢。改为单张提醒把两件事说全，之后只等模型命令，不再重发。

**提醒里说明 gate 拒绝条件、禁止事项与后果。** 提醒只告诉模型要做什么；约束由命令执行的报错携带（拒绝时说明还缺什么账），避免提示词里出现反面口吻让模型把注意力放到避免错误而非推进任务。

**自动触发换窗，或在每次步边界替模型整窗。** 换窗始终由模型调 `new_context` 命令执行；自动整窗只留硬上限与溢出两条最后防线，防止模型完全不记账时撑爆窗口。

**为 `modelPolicies` 做可热编辑的数组表单。** 数组结构在单页表单里交互成本高；保留给 cordis config，面板明确写「命中路由优先于全局即时值」。

## 后果

- 配置页为 21 项（四块读数 + CH 00 压前与换窗 + CH 03 保活含检查周期 + CH 04 HANDOFF / KEEPALIVE / DIAGNOSTICS），版本 1.8.0。升级后需重启一次 dsh 载入新的 host 模块与 settings schema。
- 离线测试 48 项通过；新增/改写断言覆盖：单张正向提醒（不含 gate/拒绝/禁止词，且验证可多次记账期间不注入）、等待窗口不自动换窗也不重发、硬上限兜底、auto 门控、gate 命令锁（未记账被拒、记账后放行）、`ledgerTailSteps` 即时值收放门禁、22→21 字段同步、四块读数与客户端文案无反面词。红绿自证五组均先退红再恢复全绿（重发提醒、提示词加禁止句、auto 关闭仍注入、去掉硬上限兜底、摘掉 gate 校验）。
- 部分取代 [2026-12-15-three-stage-pre-compaction-reminders.md](2026-12-15-three-stage-pre-compaction-reminders.md)：其「三拍 / 重发 / 张数上限 / 补发第二张」机制已废止，该记录标为 superseded 并保留作历史；到点让步、gate 规则、硬上限兜底与自动快照等前提仍沿用。

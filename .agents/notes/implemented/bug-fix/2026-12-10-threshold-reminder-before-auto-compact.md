# Agent Note: 到点先让出一步，让模型自己记账并换窗

Status: superseded
Superseded by: 2026-12-15-three-stage-pre-compaction-reminders.md

## 问题

压缩点提醒（`THRESHOLD_REMINDER_TEXT`，要求模型先 `ledger_append` 再调 `new_context`）在旧实现里从未送达过。注入监听器用 `prepend` 挂在 `agent/pre-step` 上，但它先 `await next()`，基类在 `next()` 里已经把压力压缩跑完了：压缩一旦发生，表面变短，回头测量的用量就落回阈值以下，`atThreshold` 永远是假。唯一赶得上的位置是压缩前的推迟那一步，而那里又被 `LEDGER_SOON_REMINDER_TEXT` 占用；账本够新时连推迟都不做，`compactIfNeeded` 直接 `resetWindow`。

线上证据：`session-bf4febe7` 共 21 次 `compaction/start`，其中 `THRESHOLD` 注入 0 次、`new_context` 工具调用 0 次，`LEDGER_SOON` 真正注入仅 2 次（11-27、12-01）。换窗全部由压力压缩兜底完成。

## 决策

`compactIfNeeded` 的压力路径在越过阈值后不再按账本状态决定是否推迟：只要本窗口还没推迟过，就 `deferredPressure.set(agent.session, 'armed')` 并返回 `null`，把这一步让给注入监听器；下一次步边界照压。

注入监听器在 `armed` 那一步按账本新鲜度选文案：`ledgerGate` 放行（账本够新）时发 `THRESHOLD_REMINDER_TEXT`，模型记账后自己调 `new_context` 换窗；账本还不新时发 `LEDGER_SOON_REMINDER_TEXT`，只催记账，窗口留给下一步的兜底压缩。

模型自己换过窗时表面已经变短，下一步的阈值判定不成立，不会重复压。推迟额度仍是一个窗口一次，`summarize()` 里清掉标记。

## 曾考虑的替代方案

**账本够新就直接自动压缩（旧实现）。** 省掉一个步边界的延迟，但代价是模型永远没有自己换窗的机会，压缩点提醒也永远送不出去——记录上 21 次换窗里 0 次提醒就是这么来的。这条路径把「提醒」做成了不可达的死代码。

**只让 `THRESHOLD` 可达、到点仍自动压。** 改动更小，只需去掉 `else if (atThreshold)` 之前的优先级。但模型收到「记账 + `new_context`」的指令后，下一步无论它是否响应都会照压，指令与动作对不上，模型会学到「这条提醒不用照做」。

**把注入监听器挪到压缩之前。** 基类的 `pre-step` 在 `next()` 里先压后返回，注入点只能落在压缩之后。要抢在前面就得改基类或另挂一个更早的钩子，超出插件的覆盖面。

## 后果

每次到点换窗都多花一个步边界等模型响应；模型不响应时，下一步的自动压缩照常兜底，上限是一个窗口一次。

账本新鲜度决定发哪条文案，所以行为依赖账本状态：账本残缺时不会催换窗，记录不全的窗口也不会被换掉。

测试覆盖三条：账本够新时到点也让出一步、让步那一步的提醒含 `new_context`、账本还不新时不提换窗。前两条在旧实现上都会红。
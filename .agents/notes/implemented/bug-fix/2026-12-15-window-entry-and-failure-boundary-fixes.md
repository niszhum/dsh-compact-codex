# Agent Note: 换窗入口收口与失败边界修正

Status: implemented

## 问题

审查 v1.5.0 时确认了几处与真实运行时（dsh 0.3.0-rc.2）交互的缺陷：

- `new_context` 在上下文不够大时，工具先回了「A new context window will start…」，消费阶段基类的收缩守卫（带框交接信息不小于被替换历史就抛错）却把换窗拦下，只留一行 stderr；模型把窗口当成已经重置。
- 基类失败时也会追加带 `error` 的 `compaction/end`，插件的 `sessionDigestOf` 与 `windowIndex` 只看事件类型，把失败尝试也算成一次完成换窗：窗口号虚增、`new_context` 冷却白挡 120 个事件、账本覆盖边界与历史窗口编号一起错位。
- 缓存活动时间 `lastActivityAt` 被每次 `pre-step` 的 observe 用旧 usage 基线刷成「刚刚活跃」，冷缓存换窗的「空闲超过 TTL」永远不成立，诊断读数也恒显示「活着」。
- 基类在模型切换时调用的 `compactPressure` 按 `retainTokens`（默认 16%）保留尾段；插件只覆写了 `compactIfNeeded`，切换后表面是「系统头 + 交接信息 + 旧尾段」，若一次压不回阈值还可能让模型切换失败。
- 插件覆写 `compactIfNeeded` 后跳过了基类在压力/溢出前做的 `toolResultPruner.pruneSession` 预处理。
- 其余：保活 `setInterval` 未挂插件 fiber、`isBusy` 恒为 false、`ledger_read` 描述里的 archive 视图不存在且 `current` 返回全部条目、构造期残留写盘诊断、`files`/`dsh.compatibility` 与现网 0.3.0-rc.2 清单不符。

## 决策

- **`new_context` 先预检、失败必告知。** 登记前用 `ctx.tokenMeter.estimateMessage` 按基类 `frameSummary` 的三块结构（CHECKPOINT_PREAMBLE + 开闭标签 + 交接正文）估算带框大小，与将被替换的表面 token（第一个非系统节点到末尾）比较；`framed >= shadowed` 时直接返回说明、不登记 pending。消费阶段若仍抛错，除 stderr 外把「new_context failed: the window was NOT reset（原因）」作为来源 `compact-codex` 的 user 消息追加到本步决策的消息末尾。
- **只有成功的 `compaction/end` 才算窗口边界。** `sessionDigestOf` 与 `windowIndex` 统一按 `event.data?.error === undefined` 判定；失败尝试不再推进 `compactions` / `lastCompactionSeq`。
- **活动时间只由真实响应刷新。** `cache.js` 把 `noteRequest` 拆成 `noteUsage`（只更新 `cachedPrefixTokens` 与校准）与 `noteActivity`（写 `lastActivityAt`、清空闲保活预算与连续失败计数）。`observe` 每次 pre-step 只调 `noteUsage`；`registerCacheKeeper` 监听 `session/event` 的 `assistant/message` 调 `noteActivity`；保活成功仍沿用 `fire()` 里的赋值（不重置空闲预算）。
- **模型切换也整窗。** 覆写 `compactPressure(agent, header, signal, requireBelowThreshold)`：按拟切换路由的阈值复测、先裁工具结果、每轮调 `resetWindow` 整窗重置，压不回阈值以下时抛错（由宿主保留原模型）。0.3.0 的 pre-step 模型切换分支与旧版 `agent/request` 都走这个方法。
- **补回 pruner 预处理。** 新增 `pruneToolResults(agent)`，压力路径到阈值后先裁再重测（回落即返回 null），溢出路径先裁再整窗，模型切换路径同样先裁。
- **保活定时器挂 `ctx.effect`**，fiber 释放时 `clearInterval`；`schedule()` 把 `agent.status === 'running'` 作为 `isBusy`。
- **其余对齐：** 删除 `writeClientDiagnostics` 及构造期调用；`ledger_read` 的 `current` 只列当前窗口条目、描述去掉 archive；`package.json` 用 `engines.dsh` 取代 `dsh.compatibility`，`files` 补上 `preview-handoff.png`、`preview-handoff.html`、`preset-config.json`；README / docs 同步；版本升到 1.5.1。

## 曾考虑的替代方案

**`new_context` 只在消费阶段失败后告知模型，不在登记前预检。** 这样实现最短，但模型仍会先拿到一句兑现不了的成功文案，再把下一步花在等换窗上；预检能把这种情形从「两步才发现」提前到「当场回绝」，所以只在预检算不出来或事后失败时走告知兜底。

**在 `observe` 里比较 usage 签名来识别新请求。** 连续两次请求的 usage 数值可能完全相同，会把一次真实响应漏判成旧基线、让缓存被提前判冷；`assistant/message` 落盘是宿主明确给出的响应完成信号，比猜用量指纹可靠。

**模型切换时把 `retainRatio`/`retainTokens` 配置清零，或改基类区间选择。** 前者仍会走基类 `compactPressure` 的「保留尾段」实现，只是尾段长度随模型容量与配置漂移；后者超出插件边界。覆写 `compactPressure` 让所有入口共用 `resetWindow`，语义只定义在一处。

**`ledger_read` 的 `current` 保持返回全部条目、只改描述。** 那样与 README 的「current（当前窗口）」继续不符且名字误导模型；按 `windowOf(session)` 过滤更一致。

## 后果

- 所有换窗入口（压力、溢出、模型切换、`new_context`、`/compact`）都是整窗重置，不再有 `retainTokens` 尾段；模型切换在阈值以上且一次整窗仍压不回新路由阈值时，会按基类语义抛 `MODEL_SWITCH_COMPACTION_FAILED` 并保留原模型。
- 预检复刻了基类 `CHECKPOINT_PREAMBLE` 文案：基类改这段文案时估算会略偏（不会误报成功，只会让预检放过、由消费阶段失败告知兜底）；基类改 `frameSummary` 结构时需同步 `framedCheckpointTokens`。
- 失败尝试的 `compaction/end` 仍留在会话日志里供排障，但不再影响窗口号、冷却、账本 `window` 与历史窗口标签。
- 新增回归用例覆盖：冷缓存换窗（完整 pre-step 链 + 时钟拨进）、`new_context` 预检回绝与消费失败告知、失败 `compaction/end` 不计窗口、`compactPressure` 整窗、prune 先裁、`ledger_read current`、`noteUsage/noteActivity`、保活定时器清理与 `isBusy`；在仓库联接的 0.2.2-rc.1 包与从现网 `app.asar` 解出的 0.3.0-rc.2 包上各跑一遍。

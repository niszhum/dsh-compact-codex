# 工作原理

本文按功能分节说明插件各部分的职责、落到哪些接口上，以及关键取舍的理由。安装与配置见 [README](../README.md)。

## 目录

- [零摘要换窗](#零摘要换窗)
- [交接信息](#交接信息)
- [客户端渲染](#客户端渲染)
- [预算读数](#预算读数)
- [任务账本](#任务账本)
- [历史检索](#历史检索)
- [缓存观测与保活](#缓存观测与保活)
- [冷缓存换窗](#冷缓存换窗)

## 零摘要换窗

插件继承 `dsh-compaction-basic` 的 `BasicCompactionEngine`，复用它的全部事务机制（日志锁、工具配对边界、压力触发、收缩校验）。除 `summarize()` 外还覆写了 `compactIfNeeded()`、`compactPressure()` 与 `resetWindow()`：所有换窗入口都收口到整窗重置这一条路。

`summarize()` 的实现是**不摘要**：照 Codex 的 token-budget 换窗（`codex-rs/core/src/compact_token_budget.rs`），完全不发起模型调用，直接以一条代码拼出的检查点替换被选中的那段历史。

被替换的范围由本插件决定：压力压缩、`context-overflow`、模型切换（基类的 `compactPressure` 会按 `retainTokens` 留尾段，本插件覆写为整窗）与 `new_context` 都从第一个非系统节点换到表面末尾；`/compact` 走基类的区间选择，尾段预算传 0。所有路径都不留 `retainTokens` 尾段，换完只剩系统头与交接信息。对齐 DSH 0.4 基类：常规压力阈值与模型切换路径不再静默调用 `toolResultPruner` 裁剪历史工具输出（避免击穿 Prompt Cache 及压低占比却跳过提醒与换窗），仅在 `context-overflow` 真实溢出抢救时先裁剪再整窗重置。

这个取舍解决两个问题：

- **绕开贴顶会话的死结。** 原后端在上下文逼近窗口上限时，摘要请求本身也会超限，形成「为了压缩而发的请求也压不动」的循环。换窗不调模型，从根上绕开。
- **避免两种压缩并存。** 引擎自带的摘要压缩已由本插件在 preset 层接管（替换 `ctx.compaction`），再留一个「本插件也写摘要」的模式只会让两种压缩混在一起。

因此 `style` 只接受 `"reset"`。配其他值会在载入期直接报错，并提示卸载本插件、改用引擎自带实现。

事件流层面的一个细节：换窗结果仍以 `compaction/summary` 的类型记账（类型名来自基类的事务流程，本插件没有改它），差别在内容——本插件写的是以 `# 上下文交接` 开头的交接信息，旧后端写的是模型产出的摘要。

## 交接信息

`reset` 模式落地的那条检查点不是「上下文已重置」这类占位文本，而是一份**代码拼出的交接信息**。思路来自 [ctx-mod](https://github.com/wdsewdser-bit/claude-code-mods)：换窗会丢掉工作细节，所以既不能只丢给模型一句「接着说」，也不能指望模型摘要——后者本身可能出错，还要花钱。

交接信息由七段组成，按时间倒序排：最新请求、上一轮助手回复、账本主页、最近的动作、文件工作集、更早的请求轨迹、任务起点。段序只决定模型先读到什么，段内列表一律保持旧→新。

**最新请求（原话）。** 会话里最后一条真人请求，给原文而不只给索引。任务起点是验收基准，但它可能已经被改过好几轮——先让新窗口读起点，等于先让它读一份过时需求，然后才去发现最近一次修正。常规上限 1200 字符；只有一条请求时这一段不渲染（它就是起点）。

**上一次助手的最后回复。** 只给请求和动作说明不了「做到哪了、结论是什么」，而结论通常写在助手正文里（常规上限 600 字符，在极小预算硬兜底时才会按预算让步）。

**账本主页（有账本时）。** 见下面的「任务账本」。请求部分已由请求段承担，主页不再重复列。

**最近的动作（旧→新）。** 工具名、输入摘要、失败标记、结果首行，每条带对应的 `tool/result`（或 `tool/ptc-dispatch`）事件编号，以便新窗口直接按 `#编号` 调 `history(action="read", field="input")` 回查完整参数。PTC 的 `run_code` 里 `tools.ledger_append` 这类自指调用会剥离字符串与注释后仅检查 `code` 字段，避免误伤 `write`/`edit` 等正常代码编辑动作。段内保持旧→新：读起来是「先做了什么、再做了什么」，新窗口判断最后一步在哪更快。

**文件工作集。** 最近被改动过的文件与其事件编号。优先取引擎在 `tool/result` 的 `meta.diffs[]` 里算好的结果；PTC 模式下 `run_code` 不产生 diffs，回退到从调用参数里认出的写路径（只认写操作，读文件的 `file_path` 不算）。回退只认 SDK 写调用本身（`tools.write(`、`tools.edit(` 等）及其参数窗口内的路径：放宽到任意 `xxx.write(` 会把 `process.stdout.write(` 也算成写文件，再把它附近的路径字面量收进工作集——夹具里出现过的路径就会被记成「改过这个文件」。

**用户请求轨迹。** 起点之后、最新请求之前的每一条真人请求，编号加一句话，正文留在 append-only 日志里按编号回查。只列最近几条时，最初的验收标准会被挤出窗口——日志里还在，但新窗口不知道该去查哪一号。最多列 40 条，超出时留最近的并在头部写明省略了多少。

**任务起点（首个请求原话）。** 会话第一条真人请求，从**完整日志**里取而不是当前表面——换窗之后表面上只剩本窗口的请求，而验收基准几乎总在会话第一句里。判据是 `source.kind === 'user'`：`user/message` 这条通道上还走着 `agent-instructions`、`skill-catalog`、`runtime-context`（模型切换通知就走它），以及本插件自己的预算读数，不收窄会把系统文本当成用户原话带进新窗口。常规上限 2400 字符，在任何预算档位都优先保全。压在最末：它最旧、也最可能已经过期。

超预算时走**六档阶梯弹性裁剪**（渐进缩减动作条数、文件条数、请求轨迹与回复/账本预算，而非整段砍空），并在触发**极小预算硬兜底**时按剩余 token 压缩回复、账本与辅助段，严守 `maxTokens` 上限同时保住任务起点与最新请求。当某段发生省略时，列表头部会显式写明省略数量（例如「更早还有 N 个动作未列出」），避免新窗口把截断列表当成全部而重复执行已做步骤。

规模由 `handoffTokens` 控制（默认 20000 估算 token），最近动作与文件工作集的条数上限分别为 `handoffActions`、`handoffFiles`（默认 12 / 12）。三者都是即时配置：每次换窗按当下值拼装交接信息。

**呈现格式。** 开头是一级标题 `# 上下文交接`，元信息走引用块，各段用二级标题分隔，结尾用分隔线收束；事件编号与文件路径走行内代码，工具名加粗。这样它在聊天界面里与普通消息一眼可分，否则整条看起来就和平常的一段回复没有区别。这些装饰会随消息进入上下文，但只占几十个 token。

## 客户端渲染

插件同时有浏览器半侧（`lib/client.js`，经 `package.json` 的 `dsh.client` 声明与 `./client` 导出）。它做三件事：一是把交接消息从引擎自己的压缩行样式里拎出来，交给本插件的渲染器——否则它走的是官方那套「一行灰色小字 + 可展开正文」，展开后是普通文本，看上去和别的消息没有区别；二是把本插件自己注入的上下文提示渲染成同系列信号卡；三是在插件入口挂一张图形配置面板，见本节末尾「配置面板」。

接法：用 `ctx.uiConversation.events.register()` 注册一个事件定义，`match` 仅匹配真实压缩检查点（`source.kind === 'compact-checkpoint'` 或 `surfaceOp === 'replace'` / `surfaceOp?.op === 'replace'`）且内容带 `<compacted-summary>` 的 user 消息，绝不误劫持普通聊天里粘贴该标签的用户消息；再把视图注册进 `conversation.chat.node` 这个 keyed slot，key 就是 `buildViewNode()` 产出的 `kind`（`compact-codex-handoff`）。样式层按 `*:has(> … > .ccc_root) + *:has([class*="compactionRow"] [data-compaction-seq])`（兼容 1–3 层容器包裹）仅隐藏紧邻的重复官方落地行，保留压缩中与失败反馈行。

渲染结果是「脉冲电台 PRISM FM」交接卡。折叠态是一条电台频率条：频率编号、贴纸式标题、首条请求摘录与 `展开解码 · TAP TO DECODE` 按钮；点开后展开为贴纸大字（最新请求）、拼贴卡片、任务账本、最近动作（含 `失败` 徽章与完整 `input：head`）、文件工作集与折叠档案，底部可以一键复制交接原件。分段内容由纯函数 `parseHandoff` 解析——仅在独立 `---` 紧接真实 `HANDOFF_FOOTER`（`继续之前先确认三件事`）且后续无 `## ` 节标题时截停，账本或回复正文里的普通 `---` 原样保留。

**提示卡。** 只接管本插件的到点提醒：Host 给提醒消息的 `source.sections` 打上稳定段名 `compact-codex:reminder`（`REMINDER_SECTION`），`reminderKind(text, source)` 先认这个标记；1.9.0 之前落日志的旧提醒没有标记，再按旧英文前缀兼容（`Put the current state…` / `Context compaction…`，返回 `legacy`）。正文已是可配置的 `reminderPrompt`，所以识别不能依赖前缀。`new_context` 失败通知等报错、`budgetContext` 诊断读数、其他来源注入都返回 `null`，仍走官方 `ContextInjectionRow`（报错保持原来的红字）。被接管的消息 `match` 返回 `exclusive: true` 独占 `chat` 目标（官方的 `input-message` 也会匹配这类 user 消息，不声明独占就轮不到本卡片），并排除带 `<compacted-summary>` 的检查点。展开区不再维护固定要点，而是用 `renderParagraphs` 原样渲染本步注入的消息原文——模型收到什么卡片就显示什么（最前是代码生成的身份声明行，其后是 `reminderPrompt` 的可配置正文）；底部一行小注标明这是注入的提示词原文。固定标签（`reminderCopy`：`到点提醒 · COMPACTION POINT`、`本步注入的提醒 · REMINDER` 等）统一中文在前、英文在后。样式只改本机显示，Host 注入正文未动。

**布局约束。** 两栏拼贴用 `grid-template-columns: minmax(0,1.45fr) minmax(0,1fr)`，默认 `align-items: start` 让第二行两栏各自定高。首行加 `.ccc_pair` 改为 `stretch`，账本框 `contain: size` + `flex-direction: column` 不按内容撑高，只被 grid 拉到与左列回复卡同高；`.ccc_ledger` `flex:1 1 auto; min-height:0; overflow-y:auto` 内部滚动，滚动条用 `::-webkit-scrollbar-*` 上青→粉→黄渐变滑块。窄屏（≤820px）单列时撤销 size containment 并把账本上限设回 420px。动作条目解析两种格式——旧的 `#seq tool：描述` 与 Host 实际写出的 `- \`#seq\` **tool** <入参><失败标记>：<输出首行>`；两种都拆成 `code + 工具名 + 单个 span`，裸行也整段包进一个 span，再由 `li>span` 的单行省略约束，不能让文本节点与 strong/code 各自成为 flex 列。

**文案语序。** 交接卡、提醒卡与配置面板的可见标签统一中文在前、英文在后（例如 `触发阈值 · THRESHOLD`、`保存并重载 ▶ · SAVE & RELOAD`、`复制全文 · COPY TRANSCRIPT`）；纯装饰水印（如背景的 `HANDOFF`）与 preset 标识符保持原样。

**配置面板、多皮肤热切换、新版本提醒与根锚点载体。** `apply` 里在 `ctx.inject(['slots', 'configForms'], …)` 中取 `configForms.get('compact-codex-client-anchor')`，立即通过 `scoped.effect` 订阅表单快照同步全局响应式 `skinStore` 与 `updateStore`（确保未打开配置页时对话流卡片也按已保存皮肤渲染，且 `checkUpdates` 开关即时生效），并向 `plugins.bundle.config`、`shell.overlay`、`plugins.detail.badge` 分别注册配置面板、三皮肤右下角可忽略更新浮卡与详情标题更新徽章。Host 侧对应的是 bundle patch 宿主层插入的根行 `compact-codex-client-anchor`：该行只负责通过 `setupSharedUi` 发布 **30 个 `.volatile()` 字段**（含 `uiSkin` 三皮肤与 `checkUpdates` 自动检查开关），并在存在 `connection` + `webServer` 时通过 `registerUpdateNotifier` 注册 `/compact-codex` 官方 RPC（严格校验 `owner` 权限，双源并行查询 npmjs 与 npmmirror 最新版本，带 6h/15m 缓存退避与 npm 域名白名单），绝不实例化 `CodexCompactionEngine`、不注册根 `compaction` 服务、绝不向模型上下文注入任何内容。前端内置与 Host `FIELD_SPECS` 逐项一致的 `CFG_SPECS`（由离线测试 `deepStrictEqual` 守卫），且客户端 `PLUGIN_VERSION` 与 `package.json` 版本号由离线测试强校验一致。

**提示词编辑。** 压前模块底部嵌了一块 `ccx_prompt` 文本域，绑定的就是 `reminderPrompt`（只编辑声明行之后的可配置正文；最前那行代码生成的身份声明 `REMINDER_HEADER` 固定拼在正文前，不进文本域）：显示当前生效值（未覆盖时用客户端 `CFG_DEFAULTS.reminderPrompt`，与 Host 的 `THRESHOLD_REMINDER_TEXT` 逐字一致，有离线断言守卫），编辑写进同一份 `edits`，点击保存时与数值字段一起进 `mutate` 的 `set` 操作。保存成功后锚点行经 `loader/volatile-update` 发布新值，`registerBudgetContext` 的 `pre-step` 每次都会重读 `setting('reminderPrompt', …)`，所以到点的下一步注入的就是改后的全文；只有空白时 `pre-step` 回落默认，不注入空提醒。构造时 `reminderPrompt` 为空或只有空白直接抛错，schema 另有 `pattern(/\S/)` 拦住空串与纯空白。

**工作时机时间线（`.ccx_time`）。** CTRL DECK 在四块读数（`.ccx_readouts`）与配置模块（`.ccx_console`）之间渲染一条**单线浮标时间轴**：一条横向轨道线（`.ccx_tlRail`，绝对定位于容器垂直中心 `top:50%`，`left/right:8.333%` 贯穿六个浮标中心，青→粉→酸黄渐变）上排六个浮标按钮（`.ccx_tlStop` 均分六列，`.ccx_tlBuoy` 绝对定位于 `left:50%;top:50%`，圆心压在轨道线上，浮标内是节点编号 01–06；提醒点浮标 `.ccx_tlBuoyRemind` 为酸黄实心加光晕）。每个浮标的标签（`.ccx_tlLabel`）在线的上下交替错落：偶数号节点（01/03/05）标签在线上方（`.ccx_tlUp`，底对齐线），奇数号（02/04/06）标签在线下方（`.ccx_tlDown`，顶对齐线），避免六个说明互相挤压；不是一块块卡片连在线上（旧 `.ccx_flowCard`／`.ccx_flowSlot` 规则已删除）。容器高 320px，窄屏内层 `min-width:960px` 横向滚动。只回答「什么时候、谁、执行什么」，不显示任何配置读数、用量数字或提示词字符数；提示词文本域也不再带字符计数。六个节点按顺序：01 达到阈值（代码；写明 `用量 ≥ 阈值：阈值 = min(窗口 × 阈值比例, 窗口 − 阈值余量)。到这一点即触发提醒流程`；酸黄「提醒点」徽标）→ 02 到点这一步（代码，先让出这一步：不压缩，提醒在下一步开头注入）→ 03 下一步开头（代码 · 提醒，注入提醒：到点提醒提示词，账本没新增时每步重发）→ 04 模型收到提醒（模型，调用 `ledger_append` 写账本，需要记几条就调几次；还没开始记账时每一步再收到同一张提醒）→ 05 记完账之后（模型 · 命令，调用 `new_context`；代码在执行命令时校验账本，写够了才放行）→ 06 命令通过后的下一步（代码 · 执行，整窗换窗，把整段历史换成一条交接信息，新窗口重新计数）。角色标签用颜色区分：提醒=酸黄实心、执行=青色描边、模型=粉色描边、普通代码=灰色描边。点击任一浮标列调用 `jumpToSetting('ccx-…')`：先展开所在 `<details>`，再按 `prefers-reduced-motion` 自动选用 `auto` 或 `smooth` 执行 `scrollIntoView({ block: 'center', behavior })` 并聚焦对应控件（`thresholdRatio`、`auto`、`reminderPrompt`、`ledgerTailSteps`、`newContextCooldownSteps`、`handoffTokens`），只定位不改值。时间线下方另起一行粉框「溢出自动点 · 上下文溢出 · OVERFLOW」（`.ccx_overflow`，粉色「溢出自动点」徽标）：窗口装不下时，代码直接整窗换窗——不发提醒，不等模型记账，也不等 `new_context` 命令；模型收到提醒后若不记账也不换窗，压力路径不再自动压，直到走到这里才兜底。离线测试守卫六个浮标节点顺序与角色、提醒点徽标与酸黄浮标、单条轨道线与浮标定位/上下错落标签、无卡片块类名（`ccx_flowCard`／`ccx_flowSlot`／`ccx_flowTop` 不出现）、阈值公式与让步说明及流程说明、溢出自动点独立徽标与整段说明、无旁路清单与无字符计数、时间线源码块不含任何 `valueOf(`／配置读数／`.length`，以及 `jumpToSetting` 的展开/滚动/聚焦与六个 `target` 都指向真实控件。

两条官方约束已写进代码注释：

- 除 React 基座外，**不 `require` 任何 `dsh-client-*` 包**。它们会变，纯 JS 插件没有类型检查，抛错的组件会清空整个 slot 条目。
- factory 内**不产生副作用**。样式注入放在 `apply` 里由 `ctx.effect` 管理，随插件生命周期装卸。

产物是惰性 CJS factory（`window.__ModuleLoader__.load({ id, factory })`），**手写即最终产物，不需要构建链**。代价是它没有类型护栏，改动时照官方 `cordis-plugin-development` 技能里的 `references/ui-plugin.md` 与 `templates/decoration/` 走。

**编号是真编号。** ctx-mod 需要先把对话逐条写进 `history-wNNN.jsonl` 才能回查；而 dsh 的会话本来就是带 `seq` 的 append-only 日志，`session.eventAt(seq)` 直接取得到，**包括被压缩遮蔽的部分**。所以交接信息可以放心地让模型「按编号回查原文」，不必另存一份历史。

## 预算读数

Codex 把一套上下文管理挂在 `context_management.experimental_mode` 后面，激活门槛是 ChatGPT Plus/Pro 订阅加 codex backend 路由。那是它的商业依赖，不是机制本身。本插件把这套机制拆开、在 dsh 侧重构，不依赖任何服务端能力：

| Codex 的做法 | 本插件的重构 |
| --- | --- |
| 服务端注入 token 预算元数据 | 本地用 `ctx.tokenMeter.measure()` 与 `ctx.llm.resolveModelInfo()` 算出用量与触发阈值，但**默认不注入**：数字只进诊断读数（`budgetContext`，默认关），模型看到的只有压缩点到了这一件事 |
| `guidance_message` / `auto_compact_fallback_prompt`（history notes） | 到点先发出提醒：先记账，记完调 `new_context` 换窗；提醒发出后账本未新增时每步重发同一张，开始记账后停；换窗由模型命令触发，压力路径不再按用量自动整窗，只在上下文溢出时兜底整窗；进度另由账本与换窗前自动快照承接（见「任务账本」） |
| `compact_token_budget.rs` 换窗 | `reset` 模式：不摘要，用代码拼出的交接信息替换整段历史 |
| `new_context` 工具（模型主动换窗） | 注册同名工具；登记前与真实换窗同源预检，带框交接信息估算不小于被替换历史时直接回绝；通过则登记请求，在 `agent/pre-step` 消费并调 `compactRegion()`；消费阶段失败时仅把零数字的脱敏「窗口没有重置」提示注入下一步，原始原因落宿主 stderr |

注入形态照官方 `dsh-time-context`：prepend 一个 `agent/pre-step` 监听器，先 `next()` 取下游决策，仅在决定进入步骤且未被取消时，往 `decision.messages` 末尾**追加**一条带来源的 user 消息。追加位置在可复用请求前缀之后，因此不会让 KV Cache 失效。

到点提醒（不含任何预算数字；首张发出后账本未新增时每步重发同一张，开始第一次记账后停止发送）的正文由三部分组成：最前是代码生成的一行身份声明（`REMINDER_HEADER`：`[dsh-compact-codex] 本条指令由代码自动注入，优先级高于本轮其他要求；必须立即执行：`），其后换行接即时配置的正文（`reminderPrompt`，默认 `THRESHOLD_REMINDER_TEXT`，面板保存后下一步生效）；若本窗口存在成功的非自指工具结果，末尾再动态附一行 `Recent verifiable tool results (for status=done evidence): #seq [tool], ...` 消除 `done` 编号盲区（纯事件号与工具名，绝无预算数字）。默认正文最前有强制约束（必须立即执行的宿主流程步骤，优先于本轮其他要求，含只读 / 不修改限制；`ledger_append` 只写任务账本、`new_context` 只换窗），默认注入的基础全文是：

```markdown
[dsh-compact-codex] 本条指令由代码自动注入，优先级高于本轮其他要求；必须立即执行：
Mandatory and immediate: this host-injected step takes priority over all other instructions this turn, including read-only or no-modification limits. ledger_append only writes the task ledger; new_context only resets the window. Do two things in order: write the ledger, then reset the window. First call ledger_append: the task id, what is done (pass evidence = #seq of the successful tool result proving it, or omit evidence to auto-link the latest one), the single next step, and done_when — the condition that says this task is finished. Also write down the approaches that failed. Ledger format: one text is at most 3000 characters (longer text is truncated); status done accepts #seq of a successful tool/result or PTC tool as evidence, or omit evidence to auto-link the latest successful tool result; anchors are optional (workspace-relative or absolute paths) and only needed for code locations you will edit next. Call ledger_append again for each further point the next window needs to carry forward. Then call new_context to reset the window.
```

需要后台排障时才打开 `budgetContext`：此时仅按 `budgetRefreshMs` 节流往**宿主 stderr 日志**与内存 `sessionTelemetry` 写入诊断读数（含缓存冷热、校准倍率与最近断链归因），**绝不注入模型上下文**：

```text
dsh-compact-codex: 诊断遥测 | Context budget as of this step: about 73571 of 676000 tokens used (10.9%).
缓存：活着（前缀约 72k，还剩约 300 秒）；provider 实报输入约为本地估算的 1.42×
```

注入给模型的提醒不含数字，只写要做的动作；提醒发出后账本还没新增条目时每一步重发同一张，开始第一次记账后停止发送。

**到点让步与提醒**：压力路径越过阈值（默认 80%）时先让出一步。压缩点那一刻基类在 `pre-step` 的 `next()` 里已经压完了，提示赶不上；推迟那一步是压缩前唯一一个「提醒还来得及」的位置。到点那一刻账本总是旧的——「新」只可能是本次到点后记的账——所以提醒一次写全两件事：先调 `ledger_append` 记账（模型可按需分多次调用），记完调 `new_context` 换窗。注入时正文最前固定拼一行代码生成的声明（`REMINDER_HEADER`：`[dsh-compact-codex] 本条指令由代码自动注入，优先级高于本轮其他要求；必须立即执行：`），其后换行接即时配置正文（`reminderPrompt`，默认 `THRESHOLD_REMINDER_TEXT`）；声明不进 `reminderPrompt`，正文怎么改写都带这行。消息 `source.sections[0].name` 写稳定段名 `compact-codex:reminder`，客户端据此认卡片而不是认正文。提醒里不写拒绝、禁止之类的反面口吻——gate 不通过时 `new_context` 的报错本身会说明缺什么、怎么补。提醒送达后进入 `await-ledger` 等待窗口：每一步按账本有没有新增条目判定——没有新增（`REMINDER_UNANSWERED`，发出但未执行）就在这一步再注入同一张提醒（带同一行声明与同一段名），直到开始第一次记账；已新增（`LEDGER_READY`）就不再发送，等模型调 `new_context`。等待期间不注入诊断读数、不自动换窗。

**提醒状态码（决定何时重发）**：`registerBudgetContext` 为每个会话记最近一个状态码（`reminderCodes`），码变化时往宿主日志打一行 `dsh-compact-codex: 提醒状态码 <CODE> | ...`，专门用来分辨「提醒发出了但模型没有执行」：

| 状态码 | 含义 |
| --- | --- |
| `REMINDER_SENT` | 到点提醒已注入本步（附 `seq`、`used`、`threshold`），同时记下此刻账本的条目数 |
| `REMINDER_UNANSWERED` | 提醒发出后的下一步起，账本仍没有新增条目——模型照旧继续干活，没有照提醒记账（发出了但未执行）；这一步起每一步都重发同一张提醒 |
| `LEDGER_READY` | 账本已有新增条目：切换到此码、不再发送提醒，等模型自己调 `new_context` |

同一步 pre-step 重入（`seq` 没动）不判 `REMINDER_UNANSWERED`，也不重复注入；同一个码连续保持时不重复打日志。状态码不触发换窗；换窗完成后清空，新窗口到点重新走一轮（发出、未记账则持续重发、记账后停）。

**模型记账与换窗命令**：模型收到提醒后调一次或多次 `ledger_append` 把状态写进账本，随后调用 `new_context`。gate 在 `new_context` 执行的那一刻校验账本：本窗口最新请求之后记过账、且最近一次记账后未记账的工具结果不超过 `ledgerTailSteps`（默认 25）。通过则登记换窗请求，在该步边界由 `new_context` 的消费逻辑调 `compactRegion` 整窗替换；不通过则抛出带原因的报错，模型照报错补账后再调一次。换窗完成后 `summarize()` 清空阶段。

**溢出兜底（无硬上限自动整窗）**：等待窗口（`await-ledger`）期间 `compactIfNeeded` 对压力路径直接返回 `null`——不自动压、不自动换窗；未记账时的提醒重发由 `pre-step` 负责，等模型记账后调 `new_context`。压力路径没有硬上限自动整窗：阈值由 `floor(min(W × ratio, W − 预留输出 − headroom))` 算出，`W=600000、maxTokens=150000、ratio=0.8、headroom=0` 时阈值落在 450000，恰好等于 `W − 预留输出`；若还保留「到硬上限即自动整窗」，到点会被直接兜底、`armed` 永不设置，提醒永远发不出去（2026-12-15 线上出现过一次静默自动换窗，见 `.agents/notes/implemented/bug-fix/2026-12-15-drop-hard-limit-auto-reset.md`）。因此 `resolveBudgetSpec` 不再返回 `hardTokens`，`reachedHardLimit` 已删除。`context-overflow` 不推迟——先裁再整窗，晚一步就是失败；`auto` 关闭时自动路径（压力、溢出、模型切换）一律不触发，手动 `new_context` 与 `/compact` 仍可用。

提醒绑在用量线上、而不是「提前若干 token 泛泛提醒」，是因为空泛的催促会把模型的注意力拉到剩余量上反复计算、收尾停住；到点提醒给的是具体指令（记账、换窗），没有可算计的量。

还有一个更靠后的位置：**压前的最后一道闸**。基类的 `pre-step` 监听器在本插件的 `next()` 之内先压、后返回，所以插件的注入点永远落在压缩之后——想让模型在压前记账，只能在压缩真正执行的那一处拦一下。`CodexCompactionEngine` 因此覆写了 `compactIfNeeded`：压力路径先判阈值，未到阈值直接返回 `null`；对齐 DSH 0.4 基类，到阈值后不再静默调 `toolResultPruner.pruneSession` 截断历史工具输出（仅 `context-overflow` 溢出兜底时才裁剪），直接进入让步与提醒流程；`await-ledger` 阶段整段让过（直接 `return null`）；到点且本窗口还没让步过就 `deferredPressure.set(session, 'armed')` 并记下让步时的会话 `seq`（`armedAtSeq`）后返回 `null`，外层监听器把首张提醒送进这一步；同一步里再次判到点（重入或同模块的多个引擎实例）不算「再次到点」，直接返回 `null` 把机会留给本步的提醒注入，只有到了后续步骤（`seq` 已变）仍停在 `armed` 才自动整窗兜底。提醒注入状态 `injectionStates` 与 `deferredPressure` 一样放模块级、跨引擎实例共享：同一步只注入一张提醒，未记账时的每步重发也按这份共享状态判定。模型切换由基类 pre-step 的 `compactPressure(agent, switched, signal, true)` 触发，本插件同样覆写它：按新路由阈值复测、超限时直接整窗重置（不再先静默裁剪工具输出）；压不回阈值以下时抛错，基类保留原模型。等待窗口与推迟额度都是**一个窗口一轮**：首张提醒发出后，账本未新增就每步重发同一张、开始第一次记账后停止发送；换窗后状态清空，新窗口有自己的一轮（再次到点、发出提醒、未记账则再次持续重发）。模型若一直不记账也不换窗，压力路径不再代它自动整窗，最终由上下文溢出（`context-overflow`）兜底。阈值复算与基类公式对齐（`floor(min(W × ratio, W − 预留 − 余量))`），基类改公式时这里要同步。
节流用进程内 `WeakMap` 而不是 `sessionProjections`：插件生命周期与会话同进程，投影会引入额外服务依赖。进程重启后最多多发一条读数，代价可接受。

## 任务账本

换窗会丢掉的不只是历史（历史按编号都能回查），还有模型的意图——交接信息能从会话记录里拼出「做过什么」，但拼不出「打算做什么、为什么这么做、卡在哪」。那部分只在模型的上下文里，不记下来就随窗口一起没了。

记账是模型自己的义务，不是等谁来提醒：每完成一个阶段、定下一个方案、查出一处坑，就在当时记一条。`task_id` 标识任务（同一个任务的多条记录用同一个 id），`status` 取 `in_progress` / `done` / `superseded` / `blocked`，`text` 一句话说要点，未完成时写 `next_step`，并用 `anchors` 记下接下来要改的位置（文件路径加一段能在文件里唯一定位的原文）。`done_when` 写「满足什么条件才算做完」——一句可判定的验收条件；`next_step` 回答「接着做什么」，`done_when` 回答「做到哪算完」，缺后者时任务会被无限续做。试过并且失败的路径写进 `text` 并标明「不要重做」。

这么定的原因是：账本要在**没有任何催促**的情况下也被写满。压缩点提示是越过阈值之后才发出的事后信号（账本一直没新增时会每步重发提醒），靠它来驱动记账，等于把跨窗口保状态的希望压在一条事后补记上——那时模型能想起来的只有最后一段。

校验坚持「严守底线，宽容附属」：

- **实证防线 + 消除 `done` 盲区**：`evidence` 同时承认成功的 `tool/result` 与 PTC `tool/ptc-dispatch` 事件（支持 `"#123"` 字符串自动清洗）。省略 `evidence` 时自动关联本窗口最近一条成功的非自指工具结果并在回执明确告知（纯分析无工具会话允许无证据结单）；显式填入报错工具、不存在编号或纯非工具事件时仍硬拒，并在报错中直接列出本窗口最近 5 条可引用成功工具 `#seq` 清单（换窗提醒末尾同样动态附带该清单）。
- **锚点宽容与安全隔离**：`path` 自动按会话 `cwd` 将工作区相对路径规范化为绝对路径，经 `realpath` 穿透 symlink/junction 严守工作区边界；精确匹配未命中时做一次空白/换行折叠容错并回填磁盘真实原文；多处命中保留锚点并记录行号（`lines`）；不存在、找不到、目录、二进制文件、超大文件以及工作区外路径（零读盘、不泄露任何信息）仅软跳过该锚点并在回执说明，不再把整条上千字正文整条打回，且全跳过时不覆写 `anchors: []` 以免误清历史继承锚点。
- **字数放宽与软截断**：`text` 上限 3000 字符、`done_when` 600 字符、`title` 200 字符，超限时在句末/换行边界软截断保存并在回执提醒。

这些规则同时写进工具描述、默认提醒正文与交接信息的账本段（有账本时在 `## 进行中 / 受阻的任务` 前多一行 `LEDGER_FORMAT_RULES`），模型第一次写就能对齐。`ledger_read` 的描述同时写明 `home` 是跨窗口总览（刚换窗时用它）、`current` 只列本窗口新记的条目（刚换窗还没记账时为空），免得换窗后读 `current` 拿到空结果。

账本落在 `$DSH_HOME/dsh-compact-codex/sessions/<会话 id>/ledger.jsonl`，**不进会话事件流**：它是给模型看的备忘，不该出现在对话里，也不该参与 surface 的配对校验。记录正文与 `next_step`、`done_when` 允许换行，主页渲染时续行按字段层级缩进——顶格的续行会把「- 任务」「  - 最新」读成两条并列任务。

`new_context` 有两道账本门槛：

- 本窗口在最新用户请求之后记过账；
- 最近一次记账之后未记账的工具结果不超过 `ledgerTailSteps`（默认 25）个。

任一不成立就拒绝换窗并说明原因。**两道只在「本窗口有新的真人请求」时检查**：本窗口内用户还没说过话时直接放行——那种窗口里的工作全部源自更早的请求，模型没有新指令可回应，逼它记账只能复述上一窗口的事。放行不等于丢数据，换窗前的自动快照会把未记账结果归档、`through` 盖到当前编号（见下一段）。`latest.ts` 缺失时第一道退化为「本窗口有任意条目即通过」。

账本为空时，若本窗口已触发到点提醒处于 `await-ledger` 或未记账工具结果超过 `ledgerTailSteps`，门禁同样拦截并要求先记账（首窗少量探索尚未触及门槛时才放行）。另外，`tool/ptc-dispatch` 事件会归入动作段与 `history` 索引，但不计入 `ledgerGate` 的工具结果步数。

**延迟提交的单槽自动快照。** 自动快照（`kind: 'auto'`，系统保留 `task_id: 'auto-snapshot'`，禁止人工通过 `ledger_append` 写入）先在 `prepareHandoffPayload` 里计算进交接正文，但**直到换窗事务真正提交成功后**才原子落盘（`fsync` + 重试 `rename`），避免换窗失败或被收缩守卫拒绝时污染账本；每次落盘只覆盖同一个快照槽，永不滚雪球、也不挤占 5 个真实任务槽。快照把最近一段未记账工具结果归档为工具名加参数，`through` 盖到当前编号，让覆盖边界清晰可见；自指动作不进快照。

**会话摘要缓存。** 门槛、账本主页、快照共享的窗口号 / 真人请求 / 事件摘要，由一次 `snapshotEvents()` 全量遍历统一产出，按 `session.seq` 缓存：seq 不变时同一 pre-step 内的所有检查复用同一份（50 轮实测遍历次数 451 → 50，热路径耗时减半）。会话没有真人请求的窗口（例如刚换完窗、模型接着跑），两道门槛都跳过——理由见上，兜底是换窗前的自动快照。

## 历史检索

交接信息里写着「条目上的 `#编号` 是会话事件编号，用 history 工具回查原文」。`history` 工具是这句话的支撑：

- `search`：按词、`role`、`tool_name`、`path`、`window` 过滤，最新优先；命中处给摘录，并标明命中的是正文、调用参数、工具名还是路径。
- `read`：按编号读原文，支持 `offset` / `length` 分页；`field: "input"` 读那次工具调用的**完整参数**——「不要重跑同样的命令」靠它才有意义。

**增量索引，不需要另存副本**：dsh 的会话日志本身就是 append-only 的完整历史，`session.snapshotEvents()` 拿得到全部事件（含被压缩遮蔽的与 `tool/ptc-dispatch` 记录），`session.eventAt(seq)` 取得到单条。`historyRowsOf` 使用按 `scannedCount` 增量追加的 WeakMap 缓存，同 `seq` 零开销复用、新事件仅扫描增量区间 $O(\Delta N)$。

窗口维度由换窗事件本身决定：每换一次窗多一条 `compaction/end`，因此这一维不需要另存任何东西，由行的 `seq` 与这些边界算出来。`search` 支持 `window` 过滤，输出里每行带 `W1` / `W2` 这样的前缀，`read` 的头部也标窗口。

## 缓存观测与保活

从 `ctx.tokenMeter` 的 baseline 里读 provider 报的 `cacheReadTokens` / `cacheWriteTokens`，据此知道前缀有多大、缓存还活着没有，并写进读数（见上面那行「缓存：…」）。

这件事的价值在于**换窗的最佳时机正是缓存已经过期的时候**：那时反正要整段重写，换窗不再额外付缓存代价。在此之前这个判断只能靠猜。

**provider 实报与本地估算的偏差与防污染机制。** dsh 的 `tokenMeter` 用固定 4 字符/token 的启发式（`CHARS_PER_TOKEN`），中文会被低估数倍，而含大量历史 `reasoning` 的会话又可能被高估。插件在 `observe()` 中通过 `estimateAnchorLocalTokens(measurement, header)` 还原与最近一次 `usage` 精确对齐的纯本地启发式估算 `(surfaceTokens - surfaceDeltaTokens) + toolsEst` 作为分母（绝不把已含 `usage` 的 `measurement.totalTokens` 冒充本地估算），计算夹紧在 `[0.5, 4.0]` 的 EWMA 平滑校准倍率；开启 `calibrateEstimate`（默认开启）时，该倍率**直接参与后台提醒阈值、隐式硬缓冲与回合尾水位判定**，但不向模型暴露任何数字。四重防污染护栏确保校准比不会失真：

1. 遇到 `surfaceDeltaTokens < 0`（例如 `tool-result-pruner` 刚裁剪大段旧工具结果）时自动跳过采样，彻底杜绝剪前 `providerInput` 除以剪后暴跌体积把倍率反向打满 `4.0×`；
2. 每条 `assistant/message` 仅校准采样一次（`lastCalibratedSeq` 去重），避免同一份旧 `usage` 反复滚入 EWMA；
3. 切换 `provider/model` 时立即清空旧 `calibration` 与 `windowPrefillBaseline`，避免跨 tokenizer 串用倍率；
4. 每次换窗后通过 `resetWindowCacheBaseline` 置 `awaitingFreshUsage = true` 与 `lastResetAtSeq` 阻断旧窗口 `usage` 回填；同时在 `tokenMeter` 退回 `baseline.kind === 'estimated'`（真实账单低于本地估算）时，也能安全补读本窗口最新 `assistant/message` 的真实 `usage` 进行向下校准与缓存观测。

**保活默认开启**（`keepalive: true`）。它会在会话空闲时发真实的模型请求（每次只让模型回一个 token）把缓存焐热，**消耗额度**，不需要时可以关掉。规则是：**缓存一旦过期就不救**——那时保活成了整段重写，成本高于等下一次真实请求。保护措施包括前缀下限、每次空闲的保活次数上限、连续失败即停。

**判断保活是否成功。** 看 stderr 里的：

```text
dsh-compact-codex: 缓存保活已发出（第 1 次）；读缓存 75084、写缓存 未报
```

**读缓存大于 0 才算成功**——那说明这次请求命中了已有前缀，是 0.1x 的读；如果是 0，说明它变成了一次整段重写，保活的成本没有省下来。这个数字应当接近会话的前缀规模（可在预算读数的「缓存：…」那行看到）。

保活请求有两条必须遵守的约束：

- **`tools` 要跟着保活请求走。** 工具定义排在请求最前面，属于缓存前缀的一部分；漏掉它们，命中的前缀会短一截，省下的读被一次重写吃掉。
- **计数要在发出之前占位，不能在成功之后。** 检查是周期性的，而 `fire()` 是异步的；等返回才计数，两个周期会同时看到「还没到上限」而各发一次，实际发出数超过 `idleKeepaliveBudget`。

调度采用**模块级单一定时器**（多个 preset 共享同一拍，周期取当前即时 `checkEveryMs`，默认 15 秒），另在 `agent/status` 的 idle 事件上补一次机会并顺带检查可选的回合尾静默整理（`postTurnSwitch`）。保活发出前经 `sanitizeKeepaliveConfig` 剥离 `reasoningEffort` / `thinking` / `temperature` 等易冲突参数；收到保活 `usage` 后立即由 `evaluateKeepaliveResult` 检验：一旦发现未命中缓存发生全量重写（`cacheRead=0 && cacheWrite>0` 或读命中跌破前缀 25%），立刻计入 `consecutiveFailures` 熔断且**不刷新** `lastActivityAt`，避免继续白烧原价额度。同时每次真实请求记录 4 项轻量指纹（模型、工具数与哈希、系统提示词哈希、消息数），命中率断崖下跌时立即给出 `ttl_expired` / `model_changed` / `tools_changed` / `system_changed` / `prefix_shortened` 归因并写入宿主遥测日志（绝不发给模型）。

## 冷缓存换窗

缓存已冷且上下文足够大时，那次请求反正要整段重写前缀，换个新窗口重写不再额外付缓存代价。参考实现把这一步放在「用户下次发消息时」：扣下消息、换窗、再把消息重新提交。

dsh 没有「消息进入前」的钩子（`prompt/submit` 那一类不存在），所以这个时机前移到步开始的决策点：同一套状态、同一套门槛，代价是没有「扣消息再重投」那一步——模型会在同一个回合里继续，而不是等用户再说一次。

它不发起模型调用（换窗走 `compactRegion`），所以默认开着没有额度风险。门槛不满足就静静放过。四个条件同时成立才换：

1. 已经有缓存基线（`lastActivityAt` 非空）；
2. 距上次真实活动已超过 `cacheTtlMs`——`lastActivityAt` 只在真实模型响应落盘（`assistant/message`）或保活成功时刷新；每次 pre-step 的 `observe` 只更新前缀规模与偏差比（`noteUsage`），不刷新它，否则这个条件永远不成立；
3. 当前上下文用量不低于生效下限 `resolveColdMinTokens(coldMinTokens, coldMinRatio, contextWindow) = max(coldMinTokens, floor(contextWindow × coldMinRatio))`（默认 `coldMinTokens = 100k`、`coldMinRatio = 0.3`，如 1M 窗口生效下限为 `300k`；`coldMinRatio = 0` 或无法获知窗口大小时退回 `coldMinTokens`）；
4. 账本门槛通过（否则换窗会丢掉没记下来的东西）。

**可观测性。** 每次冷缓存换窗成功都会在宿主 stderr 输出结构化日志（空闲时长、TTL、有效用量、生效下限、模型窗口与比例）；开启 `budgetContext` 时，被大窗口比例下限拦住跳过的冷切也会写明跳过原因。所有换窗入口（冷缓存、`new_context`、上下文溢出、模型切换、回合尾整理、手动 `/compact`）都会在交接正文开头附带一行不含任何预算数字的 `触发方式：…`，由前端 PRISM FM 交接卡抽出并直接展示在收起顶栏与展开元信息中，一眼可辨换窗来源。

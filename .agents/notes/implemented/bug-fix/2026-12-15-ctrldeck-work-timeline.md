# Agent Note: CTRL DECK 的「工作时机 · WORK TIMELINE」单线浮标时间轴

Status: implemented

## 问题

团长要「以一条时间线的形式在配置面板显示插件的工作时机，便于排查和设置」。第一版做成七节点读数卡片加旁路时机标签和提示词字符计数，被指出是多余垃圾。第二版改成六步文字卡片用连线串起来，团长指出两点：没讲明白什么时候执行了什么（`W=600000、输出上限 150000、阈值 0.8` 时哪个点触发提醒、哪个点是溢出自动点），以及「时间线是一条线上面的浮标，不是一块块连在一条线上」。

## 决策

**造型：一条轨道线 + 线上浮标 + 上下交替的标签。** `.ccx_tlScroll > .ccx_tl`（相对定位，高 320px，`min-width:900px`，窄屏 960px 横向滚动）内：`i.ccx_tlRail` 一条绝对定位的横向轨道（`left/right:8.333%` 贯穿六个浮标中心，`top:50%`，青→粉→酸黄渐变）；六个 `button.ccx_tlStop` 均分六列，各有一个 `.ccx_tlBuoy` 浮标绝对定位于 `left:50%;top:50%`，圆心压在轨道线上，浮标里是节点编号 01–06；提醒点浮标加 `.ccx_tlBuoyRemind`（酸黄实心 + 光晕）。标签 `.ccx_tlLabel` 在线上/线下交替：偶数号 `ccx_tlUp`（标签贴线上方、底对齐），奇数号 `ccx_tlDown`（标签贴线下方、顶对齐），上下错落避免六个说明互相挤压。删除全部 `.ccx_flow*` 卡片与连线样式（`ccx_flowCard`／`ccx_flowSlot`／`ccx_flowTop`／`ccx_flowNo`／`ccx_flowLead`／`ccx_flowNote`）。

**两个必须一眼认出的点。** 提醒点：节点 01「达到阈值」的标签带酸黄「提醒点」徽标（`point: '提醒点', pointTone: 'remind'`），并写明 `用量 ≥ 阈值：阈值 = min(窗口 × 阈值比例, 窗口 − 输出上限 − 阈值余量)。到这一点即触发提醒流程`；浮标同为酸黄。溢出自动点：时间线下方独立一行粉框（`.ccx_overflow`）：粉色「溢出自动点」徽标 +「上下文溢出」+ `OVERFLOW` + 说明「窗口装不下时，代码直接整窗换窗：不发提醒，不等模型记账，也不等 new_context 命令。模型收到提醒后若不记账也不换窗，压力路径不再自动压，直到走到这里才兜底。」（取代旧的 `.ccx_timeFoot` 小注）。

**六个节点：什么时候、谁、执行什么。** 01 达到阈值（代码；提醒点）→ 02 到点这一步（代码：先让出这一步，不压缩，提醒在下一步开头注入）→ 03 下一步开头（代码 · 提醒：注入唯一一张提醒，到点提醒提示词）→ 04 模型收到提醒（模型：`ledger_append` 记账，可多次）→ 05 记完账之后（模型 · 命令：调用 `new_context`；代码在执行命令时校验账本，写够了才放行）→ 06 命令通过后的下一步（代码 · 执行：整窗换窗，历史换成交接信息，新窗口重新计数）。角色标签颜色：提醒=酸黄实心、执行=青描边、模型=粉描边、普通代码=灰描边。

**不显示的东西。** 节点没有任何配置读数（`ratioPct`、字符数、`ledgerTailSteps`、`newContextCooldownSteps`、`handoffTokens` 等不进入时间线源码块）；没有「旁路时机 · OTHER TRIGGERS」整排标签；提示词文本域连字符计数 `<output class="ccx_promptCount">` 一并删除。面板拿不到当前会话的模型窗口与输出上限，不写死 450000 之类的数值，只写阈值公式。

**点击定位保留。** 点任一浮标列 `jumpToSetting('ccx-…')`：展开所在 `<details>`、滚到视野中央、聚焦控件（`thresholdRatio`、`auto`、`reminderPrompt`、`ledgerTailSteps`、`newContextCooldownSteps`、`handoffTokens`），只定位不改值。

## 600k / 150k / 0.8 的数字推演（写在交付说明，不写进面板）

- `messageBudget = 600000 − 150000 = 450000`；`headroom=0`；`阈值 = floor(min(600000 × 0.8, 450000)) = min(480000, 450000) = 450000`。提醒点是 450,000，不是 480,000。
- 用量 ≥ 450,000 的那一步：先裁可裁结果并重测；裁后仍 ≥ 450,000，则置 `armed` 并返回 `null`（让步、不压缩），同一步 `pre-step` 末尾由代码注入唯一一张提醒并转 `await-ledger`。
- 混合步骤期间 `compactIfNeeded('pressure')` 见 `await-ledger` 直接 `return null`：不重发、不自动压、不自动换窗，即使用量继续上涨。
- 模型调 `new_context` 的那一拍只做校验（冷却、账本 gate、收缩预检）并登记待消费；下一步 `pre-step` 由 `registerNewContextTool` 的监听器调 `compactRegion` 执行整窗。只有 `context-overflow` 由代码直接整窗（溢出自动点）。

## 后果

- 离线测试 53 项全过。时间线测试守卫六个节点顺序与角色、提醒点徽标与酸黄浮标、`i.ccx_tlRail` 单条轨道线、`.ccx_tlBuoy` 的 `left:50%;top:50%` 与轨道 `top:50%` 同高、`idx % 2 === 0 ? 'ccx_tlUp' : 'ccx_tlDown'` 上下错落、无 `ccx_flowCard/ccx_flowSlot/ccx_flowTop` 卡片类、溢出自动点独立徽标与说明、阈值公式与流程说明、无旁路与无字符计数、时间线源码块无读数、`jumpToSetting` 行为与六个 target 真实存在；另加默认提示词逐字断言。
- 红绿自证：删掉唯一轨道线 → 时间线测试 1 项失败；标签不再上下错落（全部 `ccx_tlUp`）→ 1 项失败；去提醒点标记或把溢出自动点改名 → 各 1 项失败；均恢复后 53/53 全绿。
- README「插件入口图形配置」「配置面板」段与 `docs/how-it-works.md` 的「工作时机时间线」小节已按单线浮标、提醒点徽标、溢出自动点独立行改写。
- 安装副本六文件哈希与仓库一致；真机未由我触碰，等团长重启后自行查看。

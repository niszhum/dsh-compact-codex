# Agent Note: 到点提醒提示词可配置，界面文案统一中文在前英文在后

Status: implemented

## 问题

1. 1.8.0 的到点提醒正文写死为 `THRESHOLD_REMINDER_TEXT`，改一句要动代码；且客户端提醒卡 `reminderKind` 按英文前缀（`Context compaction is available now:` 等）分型，正文一改就认不出提醒卡、退回官方样式。
2. 交接卡、提醒卡与 CTRL DECK 的可见标签多为英文在前中文在后（`THRESHOLD · 触发阈值`、`ON AIR · WINDOW JUMP`、`CH 00 · PRE-FLIGHT`、`SAVE & RELOAD ▶`），部分按钮只有英文（`TAP TO DECODE`、`COPY TRANSCRIPT`）。团长要求把提示词做成可配置项，并把 UI 文案全部改为中文在前、英文在后；同时澄清改动仅限 UI 语序，Host 的其他提示词、工具描述与报错保持原样。

## 决策

**`reminderPrompt` 是第 22 个即时字段。** `UI_CONFIG_FIELDS`（压前与换窗组）与 `Config` schema 新增 `reminderPrompt: z.string().min(1).volatile()`；`resolveLiveConfig`、构造函数解构、`rawSettings` 同步接入，`liveSetting` 与锚点行 `setupSharedUi` 的发布无需额外改动。默认值仍是 `THRESHOLD_REMINDER_TEXT`（英文，团长随后要求删去「Context compaction is available now…」开场句，只写要做的动作：`Do two things in order: write the ledger, then reset the window.` 起头，只交代先 `ledger_append` 记账、可按需多次、记完 `new_context` 换窗）；未配置或只有空白时注入默认；构造在 `super` 之前拒绝非字符串或空白，schema 的 `min(1)` 拦空串。

**提醒正文每次一步重读。** `registerBudgetContext` 的 `pre-step` 每步调用 `setting('reminderPrompt', THRESHOLD_REMINDER_TEXT, options.reminderPrompt)`，保存后下一步注入即用新全文；`await-ledger` 等待窗口仍只注入一张、不重发。

**提醒消息带稳定段名。** 提醒注入的 `source.sections[0].name` 写 `compact-codex:reminder`（`REMINDER_SECTION`），诊断读数与失败通知仍是 `compact-codex`。客户端 `reminderKind(text, source)` 先看 `source.sections` 是否含该段名（返回 `reminder`），再按旧英文前缀兼容 1.9.0 之前的日志（返回 `legacy`）；`reminderDefinition` 的 `match`/`start`/`buildViewNode` 都按来源判断，与正文前缀无关。

**提醒卡展开显示注入原文。** `ReminderCard` 不再维护固定三步 `reminderCopy`，改用 `renderParagraphs(text)` 渲染本步实际注入的提示词全文，底部小注 `以下为注入的提示词原文 · REMINDER TEXT`；固定标签（`到点提醒 · COMPACTION POINT`、`本步注入的提醒 · REMINDER`、`提示信号 · SIGNAL`、按钮等）统一中文在前、英文在后。

**CTRL DECK 增加提示词编辑区。** 压前模块底部新增 `.ccx_prompt` 文本域，标签 `到点提醒提示词 · REMINDER PROMPT`，初值取 `valueOf('reminderPrompt')`（客户端 `CFG_DEFAULTS.reminderPrompt` 与 Host 默认逐字一致，离线断言守卫）；编辑走 `setField('reminderPrompt', …)`，与数值字段共用 `edits` 与 `form.mutate` 的 `set` 通道，`已覆盖` 标记与恢复默认自动生效。

**面板不写管不到的字段。** 团长指出 CTRL DECK 的 AUX 区底部那句「不在此页：modelPolicies … style 固定为 reset；retainRatio、retainTokens、summarizationProvider、summarizationModel、maxTokens 在本插件不生效…」是在讲插件管不到的地方，属于废话，已从面板（`lib/client.js`）整句删除；这些基类字段的边界说明只留在 README 的配置文档里。

**界面文案中文在前英文在后。** 交接卡（bar、meta、回复、账本、动作、文件、复制按钮）、提醒卡、配置面板（标题、预设标签、四块读数、五个模块名、全部滑块标签、子组、开关、状态、提示词标签、保存按钮）全部改为中文在前英文在后；纯中文业务句子、preset 标识符、背景水印 `HANDOFF` 与单位（`tokens`、`h`、`min`、`m`）保持原样。Host 端的模型可见文案（提醒默认英文原文、预算读数、工具描述、`new_context` 返回与报错）一律不动。

**版本与服务端配套。** 版本升到 1.9.0。`reminderPrompt` 是服务端 volatile 字段，升级后需重启一次 DSH 让新 Host 模块与 settings schema 载入；CTRL DECK 的客户端文件改动随资源重载即可显示。

## 曾考虑的替代方案

**把默认提示词也翻译成中文在前英文在后，并把工具描述、预算读数、报错全部双语化。** 团长澄清「我是说 UI」，其他该怎么样就怎么样，故只改界面可见语序与提醒卡显示，Host 文案保持原样。

**提醒卡固定三步要点继续跟随默认语义。** 提示词一旦自定义，固定要点会与实际注入内容脱节；改为直接渲染原文，模型收到什么卡片就显示什么。

**在配置里另建一段 prompt 模板/多字段拆分（到点正文、诊断读数各自可配）。** 当前只需要到点那张提醒的正文可改，一个多行文本字段足够；拆多个字段徒增配置面与同步负担。

## 后果

- 配置面 22 项（新增 `reminderPrompt`），面板「压缩引擎 v1.9.0 · 22 项即时可调」；离线测试 50 项通过。
- 新增/改写断言：`reminderPrompt` 在字段清单、默认提示词与客户端逐字一致、构造拒绝空串/空白、即时覆盖后下一步注入新正文且带段名标记、等待窗口不重发、空白回落默认；客户端段名识别（自定义正文仍独占接管、旧前缀兼容、诊断与失败通知不接管、卡片携带注入原文）、提醒卡渲染原文与固定标签语序、界面中文在前英文在后的正反清单。
- 红绿自证共 7 组：Host 到点注入退回写死默认 → 1 失败；客户端忽略段名标记 → 1 失败；界面标签退回英文在前且默认提示词篡改 → 2 失败；提醒消息不写段名标记 → 2 失败；去掉空白回落默认 → 1 失败；Host 默认提示词加回「压缩已可用」开场句 → 2 失败（客户端默认逐字一致守卫同时命中）；客户端默认值含旧句且面板写回「不在此页」越界说明 → 2 失败；均恢复后 50/50 全绿。
- 默认文案收束：删去「Context compaction is available now: this window has reached its compaction point. In this phase,」与 `Context compaction is available now:` 前缀识别无关；后者仅保留在 `LEGACY_REMINDER_PREFIXES` 里作旧日志兼容。
- 旧会话日志里的提醒（无段名标记）仍按旧英文前缀由提醒卡接管；新提醒改任何正文都靠段名识别。
- 与 [2026-12-15-live-settings-coverage-and-ledger-first-reminders.md](2026-12-15-live-settings-coverage-and-ledger-first-reminders.md) 的到达阈值单张提醒、gate 规则、硬上限兜底一致，仅扩展配置面与界面。

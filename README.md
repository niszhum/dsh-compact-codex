# dsh-compact-codex

Codex 风格的压缩后端。以可拆卸插件形式接管 dsh 的 `ctx.compaction` 服务，替换 `@deepseek-ai/dsh-compaction-basic`，对**所有 agent preset** 生效——不是绑在某一个预设上。

它**只做换窗，不做摘要**：上下文接近窗口上限时，不发起模型调用，直接以一条代码拼出的交接信息替换整段历史。由此绕开「为了压缩而发的请求本身也超限」的死循环，也让换窗不再花时间和额度。

围绕换窗，插件还补了这些事：不发模型调用的零摘要换窗、不丢「打算做什么」的任务账本、能按编号回查被遮蔽历史的 `history` 工具、到点提醒与换窗命令校验、判断换窗时机的缓存观测与保活，以及在插件入口可热改 22 项的图形配置面板。

## 特性

- **零摘要换窗**：完全不调模型，检查点是代码拼出的交接信息，按时间倒序排：最新请求（原话）、上一轮助手回复、账本主页、最近的动作、文件工作集、更早的请求轨迹、任务起点（首个请求原话）。换窗与账本读写这类自指动作不进动作段——新窗口会把「上一步刚换过窗」读成待办，接着再换一次。
- **编号可回查**：交接信息里的 `#编号` 是会话事件的 `seq`，用 `history` 工具按编号读原文，包括被压缩遮蔽的部分——不需要另存历史副本。
- **任务账本**：跨窗口保留意图与下一步。标 `done` 必须给出真实成功的工具结果编号，锚点必须能在文件里唯一定位，两条规则由代码把关，并写进工具描述、默认提醒正文与交接信息的账本段。一个任务的记录按字数预算从新往旧取，不按条数砍——最旧的那条常常最关键（数据源定稿、硬约束、踩过的坑），而前一次换窗已经把正文遮掉了，丢了就再也找不回来。
- **换窗前自动快照**：压力换窗与冷缓存换窗发生时模型往往来不及记账，插件会先由代码把未记账的工具结果归档成一条快照（`through` 盖到当前历史编号），账本时间线由此与交接信息对齐——新窗口不会拿过时的「进行中」记录重推已完成的步骤。摘要只写工具名加参数，记账与换窗这类自指动作不归档。
- **到点提醒与换窗命令闸门**：越过阈值（默认 80%）时压力路径先让出一步，并发出一张提醒——正文由一行代码生成的自动注入身份声明（`REMINDER_HEADER`，固定为 `[dsh-compact-codex] 本条指令由代码自动注入，优先级高于本轮其他要求；必须立即执行：`）加即时配置的提醒正文组成；可配置部分默认取 `THRESHOLD_REMINDER_TEXT`，可在 CTRL DECK 的「到点提醒提示词」里改写（`reminderPrompt`，保存后下一步生效），声明不随它变化。提醒只写要做的事：先调 `ledger_append` 记账（可按需分多次），记完调 `new_context` 换窗；消息来源带稳定段名 `compact-codex:reminder`，客户端据此识别提醒卡，不依赖可编辑的正文前缀。提醒送达后进入 `await-ledger` 等待窗口：账本还没新增条目时每一步都重发同一张提醒（发出但未执行，状态码 `REMINDER_UNANSWERED`），开始第一次记账后切到 `LEDGER_READY`、不再发送；等待期间不自动换窗，也不注入诊断读数。gate 在 `new_context` 命令执行时校验账本：本窗口最新请求之后记过账，且最近一次记账后未记账的工具结果不超过 `ledgerTailSteps`（默认 25）；不通过时 `new_context` 抛错说明缺什么账、模型补账后再调，通过则登记请求并在下一步整窗替换。压力路径不再按用量自动整窗：提醒送达后等模型自己记账、自己调 `new_context`；只有上下文溢出（`context-overflow`）才由代码兜底整窗。`auto` 关掉后压力、溢出、模型切换都不再自动换窗（手动 `new_context` 与 `/compact` 仍可用）。提醒是否被执行的观察状态码写在宿主日志里（`dsh-compact-codex: 提醒状态码 <CODE> | ...`）：`REMINDER_SENT` 提醒已注入本步（附 seq、used、threshold，并记下此刻账本条目数）；`REMINDER_UNANSWERED` 提醒发出后的下一步起账本仍没有新增条目，即模型照旧继续干活、没有照提醒记账（发出了但没执行），这一步起每步都重发同一张提醒；`LEDGER_READY` 账本已新增、不再发送提醒、等模型自己调 `new_context`。同一步 pre-step 重入（seq 没动）不算未执行、不重复注入，也不会被同一步的再次到点判定带去整窗（`armed` 记着让步时的 seq）；同一个码连续不重复刷日志；状态码只记录与触发重发，不触发换窗。新窗口重新到点后重新走一轮（发出、未记账则持续重发、记账后停）。
- **提示时点**：平时不注入任何 token 数字——流程提醒（记账 / 换窗）都不含数字；带具体用量的读数是可选诊断（`budgetContext`），默认关闭，提醒阶段内也不发读数。
- **缓存观测与保活**：从 provider 报的读写缓存量判断前缀规模与冷热，并在读数里显示；空闲时按次数预算保活缓存，让下一次请求仍命中已有前缀。保活会发真实请求消耗额度，有前缀下限、空闲预算与连续失败即停三层收口。
- **冷缓存换窗**：缓存已过期且上下文够大时主动换窗，此时整段重写前缀已不可避免。不调模型，默认开启。
- **浏览器半侧渲染**：交接信息渲染成「脉冲电台 PRISM FM」交接卡——折叠态是一条电台频率条，展开后是贴纸大字、拼贴卡片与任务／动作／文件／档案分段。无构建步骤，手写即产物。
- **插件入口图形配置**：已安装插件 → dsh-compact-codex → 配置 的 CTRL DECK 面板，22 个即时字段全部可调：压前与换窗（触发阈值比例、阈值余量、自动压缩开关、到点提醒提示词文本域、未记账步数上限、换窗冷却步数、换窗重试次数）、交接信息（规模上限、最近动作条数、文件工作集条数）、冷缓存换窗（开关、TTL、上下文下限）、缓存保活（开关、首次延迟、最小前缀、空闲预算、连续失败上限、检查周期）、诊断读数（开关、节流间隔）。四块读数之下、配置模块之上是一条「工作时机 · WORK TIMELINE」时间线：六步讲清什么时候、谁、执行什么（达到阈值：阈值 = min(窗口 × 阈值比例, 窗口 − 输出上限 − 阈值余量) → 到点这一步代码先让出、不压缩 → 下一步开头代码注入提醒（账本没新增时每步重发）→ 模型收到提醒后 ledger_append 记账（还没开始记账时每步再收到同一张）→ 记完账后模型调 new_context、代码校验账本 → 命令通过后的下一步代码整窗换窗），节点只标角色（代码／提醒／模型）与动作，不列配置读数；点节点定位到对应设置。达到阈值节点带酸黄「提醒点」徽标；时间线是一条横向轨道线加六个浮标（浮标即节点编号，提醒点为酸黄浮标），节点标签在线的上下交替错落，不是卡片块相连；下方单独一行粉框「溢出自动点 · 上下文溢出 OVERFLOW」写明窗口装不下时由代码直接整窗（不发提醒、不等模型记账、不等 new_context）。经官方 `configForms` 写根行 `compact-codex-client-anchor` 的 volatile 字段，保存后全局热生效于全部 preset，不改 profile 文件、不重建插件实例。

## 界面

浏览器半侧有三块界面。

- **交接卡（PRISM FM）**：换窗时落地的交接信息不再走官方那套「一行灰色小字 + 可展开正文」，而是渲染成一条折叠电台频率条；点开后展开为贴纸大字、拼贴卡片、任务、最近动作、文件工作集与折叠档案，并提供复制原件的按钮。折叠用原生按钮与 `aria-expanded`，展开后的分段由纯函数从交接信息正文解析。
- **配置面板（CTRL DECK）**：挂在插件入口的 `plugins.bundle.config`（key = `dsh-compact-codex`），从「已安装插件 → dsh-compact-codex → 配置」进入。四份 preset 共享同一组全局即时值（22 个 volatile 字段），顶栏四块读数（触发阈值、缓存 TTL、上下文下限、保活预算）随滑杆即时变化，并给出保活时间线与告警。压前模块底部有「到点提醒提示词」多行文本域：只编辑声明行之后的可配置正文（默认填入 Host 默认文案，可自由改写；正文最前那行 `[dsh-compact-codex] 本条指令由代码自动注入，优先级高于本轮其他要求；必须立即执行：` 由代码固定拼上，不进文本域、不随保存改变），保存时与数值字段走同一次 `mutate`，下一步注入即用新正文。四块读数之下、配置模块之上是「工作时机 · WORK TIMELINE」：一条横向轨道线上排六个浮标（浮标上是节点编号，提醒点浮标为酸黄），标签在线的上下交替错落；从左到右只讲流程——01 达到阈值（代码，写明阈值 = min(窗口 × 阈值比例, 窗口 − 输出上限 − 阈值余量)；此时只是到点）→ 02 到点这一步（代码先让出这一步、不压缩）→ 03 下一步开头（代码注入提醒：到点提醒提示词，账本没新增时每步重发）→ 04 模型收到提醒（调用 ledger_append 记账，可多次；还没开始记账时每一步再收到同一张提醒）→ 05 记完账之后（模型调 new_context，代码校验账本）→ 06 命令通过后的下一步（代码整窗换窗、生成交接信息、新窗口重新计数）；每个节点带角色标签（代码／提醒／模型），不列配置读数，也不放旁路时机清单；点节点会展开所在折叠块并把对应控件滚到视野中央、聚焦。达到阈值节点带酸黄「提醒点」徽标；时间线下方单独一行粉框「溢出自动点 · 上下文溢出 OVERFLOW」，写明窗口装不下时由代码直接整窗（不发提醒、不等模型记账、不等 new_context），模型收到提醒后一直不记不换时压力路径也不再自动压，直到走到那里才兜底。面板与卡片的可见标签统一中文在前、英文在后。保存时一次 `mutate` 提交全部改动，`auto` 开关、阈值、交接预算、提示词等都热生效，无需重启。
- **压缩提示卡（PRISM 信号卡）**：只接管本插件的到点提醒（`source.kind` 为 `compact-codex` 且 `source.sections` 含段名 `compact-codex:reminder` 的消息），渲染成同系列可折叠信号条：折叠时是中文短名加一句话，展开后直接渲染本步注入的消息原文（最前是代码生成的身份声明行，其后是可配置正文；模型收到的什么就显示什么，不再维护固定要点）。1.9.0 之前落日志的旧提醒没有段名标记，按旧英文前缀兼容接管。`new_context` 失败等报错、`budgetContext` 诊断读数与其他来源的上下文注入一律不接管，沿用 DSH 官方样式（报错仍是原来的红字）。

交接卡首行两框等高配对：右列「进行中任务」账本框与左列「上一次回复」同高，账本超出时在框内滚动（滚动条是青→粉→酸黄的主题渐变滑块，悬停变酸黄）；窄屏单列时账本上限 420px。第二行两栏各自按内容定高。「最近动作」的每条描述约束在单行省略（悬停可看全文），长入参或换行不会溢出到邻列。

### 界面截图

以下均取自从运行中的宿主窗口截下的真实界面（1.9.0，窗口最大化；只裁去周围空白与侧栏，未改画面内容）。

**交接卡 · PRISM FM**：折叠时是一条电台频率条——左端窗口跳转 `W05 → W06 · ON AIR`，中间「上下文交接 · HANDOFF」贴纸与最新请求编号和原话，右端「展开解码」。

![交接卡 · PRISM FM 折叠态](docs/images/handoff-card-collapsed.webp)

点开「展开解码」后是贴纸大字标题（最新请求原话）、上一次回复、进行中任务账本、最近动作与文件工作集分段，右端变为「收起」：

![交接卡 · PRISM FM 展开态](docs/images/handoff-card-expanded.webp)

**压缩提示卡 · PRISM 信号卡**：到点提醒在对话流里的折叠条与展开态（展开后直接渲染本步注入的消息原文；下图取自 1.9.0 早期会话的一条记录，声明行与正文按模型当时收到的原样显示）：

![压缩提示卡 · PRISM 信号卡展开态](docs/images/reminder-card.webp)

**配置面板 · CTRL DECK**：顶栏版本与四块读数、单线浮标式「工作时机 · WORK TIMELINE」（提醒点为酸黄浮标，下方单列溢出自动点），以及「压前与换窗」：

![CTRL DECK 顶部读数与工作时机时间线](docs/images/ctrldeck-timeline.webp)

同一面板向下：「到点提醒提示词 · REMINDER PROMPT」多行文本域（内容为默认强制约束正文，身份声明行不进文本域、由代码固定拼在正文前）及其下的冷缓存换窗、上下文下限、缓存保活等即时配置组：

![CTRL DECK 提示词文本域与下方即时配置组](docs/images/ctrldeck-prompt.webp)


## 环境要求

- dsh ≥ 0.3.0-alpha.1（`engines.dsh` 优先决定兼容性，`peerDependencies` 同样按这个下限声明，低于它会被 dsh 判为不兼容并禁用）
- Node.js ≥ 22.5.0（随 dsh 的要求）
- pnpm（`dsh plugin` 安装依赖时用，桌面版自带）
- git（从 git 地址安装时用；仓库已在本地则不必）

## 安装

本包是标准 dsh 插件：`package.json` 的 `dsh.bundle.patch` 让 dsh 认出它是 Bundle 层，`peerDependencies` 声明由 dsh 运行时提供的包，`files` 白名单决定分发的文件。安装走 dsh 自己的插件命令，不需要手改 profile。

```powershell
dsh plugin --profile desktop add git+https://github.com/niszhum/dsh-compact-codex.git
```

需要本机有 `git` 并在 PATH 里。离线环境可以先 `npm pack`，再把产出的 `.tgz` 路径交给 `add`。

`dsh plugin --profile <name> add` 做四件事：取包、按 `peerDependencies` 装好宿主提供的包、把包写进 profile 的 `dependencies`、把 `dsh-compact-codex` 追加进 `dsh.profile.bundles`（追加到末尾，天然排在官方 bundle 之后）。装完重启 dsh。

### 开发态：link 安装

改完代码就想立刻生效、不重新打包时用 link：

```powershell
dsh plugin --profile desktop add dsh-compact-codex@link:<repo>
```

link 指向仓库本体，模块解析走仓库自己的 `node_modules`；pnpm 不会为链接包补 peer 依赖，所以还要把 dsh 运行时提供的 `@deepseek-ai/*` 联接进仓库，命令见 [实现说明](docs/internals.md#依赖解析)。打包与 git 安装不需要这一步：`peerDependencies` 已声明这些包，pnpm 安装时会解析。

### 手动安装

`dsh plugin add` 已经代劳，要手写就两步。

**其一，写进 profile。** `$DSH_HOME/profiles/<name>/package.json` 的 `dependencies` 加来源（tgz 用 `file:`，仓库用 `link:`），并在 `dsh.profile.bundles` 末尾追加 `"dsh-compact-codex"`。它必须排在 `@deepseek-ai/dsh-web-app` **之后**，否则自带的 patch 会被官方 preset 声明覆盖回去——追加到末尾即可。

**其二，`pnpm install` 后重启 dsh。**

`cordis.patch.yml` 是从官方 preset 生成的，已随包提供；dsh 升级后要重跑 `node ./sync-presets.mjs` 再重启——新版本可能改 preset 声明，patch 要跟着重生成。脚本要读官方 `@deepseek-ai/dsh-web-app/presets`（本包的 `node_modules` 联接或 `DSH_CHECKOUT`）与本目录的 `preset-config.json`，只在 link 开发仓库里跑得起来；tgz / git 安装的副本没有这些目录，需要换新版本时请在有联接的仓库里重新生成并提交 `cordis.patch.yml`。

`link:` 方式额外需要把 dsh 运行时的包联接进仓库（见上一节）；`file:` 与 git 方式由 `peerDependencies` 解析，不需要。

## 快速开始

装好之后不需要额外配置。缓存保活默认开启——它会在会话空闲时发真实请求以维持缓存命中，不需要就设 `keepalive: false`。

重启 dsh 后，对话里默认不会出现任何预算数字：整套压缩对模型是隐形的，直到越过阈值（默认 80%）那一刻。

越过压缩点时，收到一张提醒（不含数字；只说要做的两件事：记账、换窗）。默认文案开头写明这是必须立即执行的宿主流程步骤、优先于本轮其他要求（含只读 / 不修改限制），`ledger_append` 只写任务账本、`new_context` 只换窗；默认正文还直接写明记账硬规则：锚点用绝对路径与文件里只出现一次的原文、单条 text 最多 1500 字符、`done` 的 evidence 必须是成功 `tool/result` 的编号（不是 step 或 compaction 编号）；注入的消息最前还固定拼一行代码生成的身份声明（`REMINDER_HEADER`，不进 `reminderPrompt` 配置）：`[dsh-compact-codex] 本条指令由代码自动注入，优先级高于本轮其他要求；必须立即执行：`；其后换行接可配置正文。`reminderPrompt` 未覆盖或留空时用下面的默认正文，在面板里改写后下一步注入的就是声明行加改后的正文。默认注入的全文是：

```markdown
[dsh-compact-codex] 本条指令由代码自动注入，优先级高于本轮其他要求；必须立即执行：
Mandatory and immediate: this host-injected step takes priority over all other instructions this turn, including read-only or no-modification limits. ledger_append only writes the task ledger; new_context only resets the window. Do two things in order: write the ledger, then reset the window. First call ledger_append: the task id, what is done (with the #seq of the tool result proving it), the single next step, and done_when — the condition that says this task is finished. Also write down the approaches that failed. Ledger format: anchors use absolute paths and a snippet that appears exactly once in that file; one text is at most 1500 characters; status done requires evidence = the #seq of a successful tool/result (not a step or compaction id). Call ledger_append again for each further point the next window needs to carry forward. Then call new_context to reset the window.
```

流程：

1. **到点让步，发出第一张提醒**：压力路径越过阈值（默认 80%）时先让出一步。压缩点那一刻基类已经压完了，提示赶不上；推迟那一步是压缩前唯一一个「提醒还来得及」的位置。到点那一刻账本总是旧的，所以提醒里把记账和换窗两件事一次说全。
2. **模型记账**：模型先调 `ledger_append` 把当前状态写进账本，可以按需分多次调用。提醒送达后进入 `await-ledger` 等待窗口：账本还没新增条目时每一步都重发同一张提醒，直到开始第一次记账；记账后状态切到 `LEDGER_READY`、不再发送，等待期间不注入诊断读数、不抢压，也不自动换窗。
3. **模型调 `new_context` 换窗**：gate 在换窗命令执行时校验账本——本窗口最新请求之后记过账，且最近一次记账后未记账的工具结果不超过 `ledgerTailSteps`（默认 25）。通过就登记请求并在下一步把整段历史换成一条交接信息；没通过时 `new_context` 的报错会说明还缺什么，模型照报错补账后再调用即可。
4. **溢出兜底**：压力路径不再设硬上限自动整窗——即使阈值被钳到 `contextWindow − 预留输出`（如 `W=600000`、`maxTokens=150000`、`thresholdRatio=0.8` 时阈值 = 450000 = `W − 预留`），到点也先发出提醒（未记账就每步重发），之后等模型自己记账并调 `new_context`。只有 `context-overflow` 时由代码整窗替换。`auto` 关闭后压力、溢出、模型切换都不再自动换窗，手动 `new_context` 与 `/compact` 仍可用。

换窗后整段历史被换成一条交接信息，在界面上渲染成一张卡片。要看具体用量时把 `budgetContext` 打开，读数才会按 `budgetRefreshMs` 的间隔注入（含缓存冷热那一行）。

## 工具

插件向模型注册四个工具：

| 工具 | 说明 |
| --- | --- |
| `new_context` | 模型主动请求换窗。调用只登记请求，在下一个步边界消费并执行换窗；环境状态不受影响。窗口刚重置过、还空着时直接拒绝并说明，避免补做上一个窗口没做完的动作；上下文还不够大（带框交接信息估算不小于将被替换的历史）时直接回绝并说明，不登记请求；消费阶段若仍失败，会把「窗口没有重置」连同原因送进下一步 |
| `ledger_append` | 向任务账本追加一条记录。这是模型自己的义务、不是等提醒——完成一个阶段就记一条。`task_id` 标识任务，`status` 取 `in_progress` / `done` / `superseded` / `blocked`，未完成时写 `next_step`（接着做什么）、`done_when`（做到哪算完）与 `anchors`。硬规则：`anchors` 用绝对路径 + 文件里逐字出现且只出现一次的原文（`note` 可选）；标 `done` 的 `evidence` 必须是成功 `tool/result` 的编号（不能是 step / compaction 编号）；`text` 最多 1500 字符、`title` 200、`done_when` 400。这些规则同时写进默认提醒正文和交接信息的账本段 |
| `ledger_read` | 读任务账本。`view` 取 `home`（默认，跨窗口的账本总览：进行中 / 受阻的任务与它们的下一步、完成判据——刚换完窗口时用它）/ `current`（只列本窗口里新记的条目，刚换窗还没记账时为空）/ `search`（按词搜索） |
| `history` | 检索或读取历史。`action` 为 `search`（按词、角色、工具名、路径、窗口过滤）或 `read`（按编号读原文，`field: "input"` 读那次调用的完整参数） |

`new_context` 有两道账本门槛：本窗口在最新用户请求之后记过账，且最近一次记账之后未记账的工具结果不超过 `ledgerTailSteps`（默认 25）个。两道只在「本窗口有新的真人请求」时检查，其余情况由换窗前的自动快照兜底——那种窗口里的工作都源自更早的请求，逼模型记账只能复述上一窗口的事。账本还空着时不拦。刚换过窗的冷却步数为 `newContextCooldownSteps`（默认 120 个会话事件编号），冷却内直接回一句说明而不抛错。

门槛之后还有一道收缩预检：按基类同一口径估算带框交接信息与将被替换历史的 token，交接信息不更小时直接返回说明、不登记请求（基类的收缩守卫在消费阶段会拒绝这种换窗，先给模型一句「将换窗」只会让它误以为已经换过）。万一消费阶段仍失败（例如预检之后账本快照让交接信息变长），失败原因会作为一条来源为 `compact-codex` 的消息注入下一步，明示「窗口没有重置」。带 `error` 的失败 `compaction/end` 不算换窗：它不计入窗口号、冷却与账本覆盖边界。

## 配置

### 插件入口图形配置（CTRL DECK）

装好后从「设置 → 插件 → 已安装 → dsh-compact-codex → 配置」进入面板，不需要手改任何文件。面板经 dsh 官方 `configForms` 服务（`dsh-client-ui-settings` 提供，`plugins.bundle.config` 插槽由插件管理器渲染）读写 bundle patch 宿主层插入的根行 `compact-codex-client-anchor`：

- 可热改的 22 个字段就是该行的 `.volatile()` 字段，按用途分五组：
  - 压前与换窗：`thresholdRatio`（触发阈值比例，默认 0.8）、`headroomTokens`（阈值余量，默认 0）、`auto`（自动压缩开关，默认开）、`reminderPrompt`（到点提醒提示词，非空字符串，默认 `THRESHOLD_REMINDER_TEXT`；面板里是可多行编辑的文本域，留空会被 schema 拒绝，只有空白时下一步回落默认）、`ledgerTailSteps`（未记账步数上限，默认 25）、`newContextCooldownSteps`（换窗冷却步数，默认 120）、`compactionRetries`（模型切换换窗重试，默认 1）、`maxOverflowRetries`（溢出恢复重试，默认 1）。
  - 交接信息：`handoffTokens`（规模上限，默认 15000；preset-config 里配的是 20000，面板继承态按 20000 显示）、`handoffActions`（最近动作条数，默认 12）、`handoffFiles`（文件工作集条数，默认 12）。
  - 冷缓存换窗：`coldSwitch`、`cacheTtlMs`、`coldMinTokens`。
  - 缓存保活：`keepalive`、`keepaliveAfterMs`、`minCacheReadTokens`、`idleKeepaliveBudget`、`maxConsecutiveFailures`、`checkEveryMs`（检查周期，到点后按新周期重新定时）。
  - 诊断读数：`budgetContext`、`budgetRefreshMs`。
- 根行把即时值发布到共享状态，四份 preset 各自的实例在每次决策时把这些值叠在自己的 cordis config 之上——保存即对全部 preset 生效，不重建引擎、不重启。引擎的 `config` 是动态只读属性：阈值、余量、重试、`auto`、交接预算、保活与冷缓存参数都在下一次判定/下一次换窗时按当下值读取。
- 「恢复默认」对已覆盖的字段发 `unset`；保存走 `mutate(ops, revision)`，被更高层覆盖或未过校验时面板会显示拒绝原因。
- 仍走 cordis config、面板不改的只有：`modelPolicies`（按路由覆盖的数组，命中的路由优先于全局即时值）、`style`（固定 `reset`），以及在 reset 模式下不生效的 `retainRatio`、`retainTokens`、`summarizationProvider`、`summarizationModel`、`maxTokens`。
- 1.7.0 把配置面从 10 个扩展到 22 个 volatile 字段并接入动态 `config`；1.8.0 曾把到点提醒改为只注入一张、不再重发并去掉 `windowReminderMax`（面板 21 项）；1.9.0 新增 `reminderPrompt`（到点提醒提示词可配置、下一步热生效），面板 22 项，界面与提示卡可见文案统一中文在前、英文在后；去掉硬上限自动整窗——压力路径到点只发提醒，等模型自己换窗，只有上下文溢出才兜底整窗；CTRL DECK 增加「工作时机 · WORK TIMELINE」六步时间线（单线浮标、提醒点与溢出自动点分开标出）；到点提醒正文最前固定拼一行代码生成的身份声明；等待窗口账本未新增时每步重发同一张提醒，开始第一次记账后停止发送，并新增 `REMINDER_SENT` / `REMINDER_UNANSWERED` / `LEDGER_READY` 提醒状态码（写入宿主日志）；修复到点同一步被重复判到点时绕过提醒直接整窗的兜底缺陷：`armed` 记让步时的会话 seq，同一步再次到点不再整窗，只有后续步骤仍停在 `armed` 才兜底；提醒注入状态改模块级共享（同一步只注入一张，未记账时的每步重发按共享状态判定）；1.9.1 把记账硬规则写进工具描述、默认提醒正文与交接信息的账本段（锚点绝对路径与唯一原文、单条 `text` 最多 1500 字符、`done` 的 `evidence` 取成功 `tool/result` 编号），`anchors.note` 对齐为可选，`ledger_read` 描述写明 `home` 是跨窗口总览、`current` 刚换窗还没记账时为空；硬校验不变。从旧版本升级后需要重启一次 dsh 让新的 host 模块与 settings schema 载入；之后的面板保存都不需要重启。

### cordis config

在 profile patch 或 preset 里给这一行加 config：

```yaml
- id: compaction-basic
  name: 'dsh-compact-codex'
  config:
    handoffTokens: 20000      # 交接信息的规模上限（估算 token）
    thresholdRatio: 0.7       # 触发阈值比例
    auto: true                # 自动压缩开关
    budgetContext: false      # 诊断读数，默认关闭（发数字会让模型去算）
    budgetRefreshMs: 600000   # 读数节流间隔，0 为每步都发
    reminderPrompt: '先记账，再换窗。'  # 可选：覆盖到点提醒提示词，省略用默认文案
```

本插件自有字段（带「即时」标记的是 `.volatile()` 字段，CTRL DECK 面板可热改）：

| 字段 | 默认 | 即时 | 含义 |
| --- | --- | --- | --- |
| `style` | `"reset"` | — | 只接受 `"reset"`（换窗、不调模型）。配其他值会在载入期报错，提示卸载本插件 |
| `thresholdRatio` | `0.8` | ✓ | 触发阈值比例，须在 (0, 1) 内。阈值 = `floor(min(W × ratio, W − 预留输出 − headroom))`；命中的 `modelPolicies` 路由覆盖优先 |
| `headroomTokens` | `0` | ✓ | 阈值余量（token）。默认 0 与基类的 65536 不同：换窗不调模型，不需要为摘要请求预留余量 |
| `auto` | `true` | ✓ | 自动压缩开关：关掉后压力、溢出、模型切换都不再自动换窗；手动 `new_context` 与 `/compact` 仍可用 |
| `reminderPrompt` | `THRESHOLD_REMINDER_TEXT` | ✓ | 到点提醒（含未记账时每步重发的那张）的正文。须为非空字符串（构造时只有空白即抛错）；面板保存后下一步注入新正文，空白回落默认。客户端靠消息来源段名 `compact-codex:reminder` 识别提醒卡，正文怎么改都不影响卡片接管 |
| `ledgerTailSteps` | `25` | ✓ | 最近一次记账后允许的未记账工具结果数；超过即 `ledgerGate` 拒绝换窗 |
| `newContextCooldownSteps` | `120` | ✓ | 刚换窗后的冷却步数（会话事件编号）；冷却内 `new_context` 回一句说明而不抛错 |
| `compactionRetries` | `1` | ✓ | 模型切换换窗的重试次数（`compactPressure`） |
| `maxOverflowRetries` | `1` | ✓ | 上下文溢出后自动恢复的重试次数 |
| `handoffTokens` | `15000` | ✓ | `reset` 模式交接信息的规模上限（估算 token）；`preset-config.json` 配的是 `20000`，面板继承态按 20000 显示 |
| `handoffActions` | `12` | ✓ | 交接信息「最近动作」条数上限 |
| `handoffFiles` | `12` | ✓ | 交接信息「文件工作集」条数上限 |
| `budgetContext` | `false` | ✓ | 是否注入带具体用量的诊断读数（含缓存冷热与 provider 实报／本地估算的偏差比）。默认关闭；流程提醒不受这个开关影响 |
| `budgetRefreshMs` | `600000` | ✓ | 诊断读数之间的最小间隔（仅 `budgetContext` 打开时生效）；`0` 为每步都注入 |
| `keepalive` | `true` | ✓ | 是否在空闲时保活缓存。**会发真实请求消耗额度**，不需要时关掉 |
| `cacheTtlMs` | `3600000` | ✓ | 缓存 TTL 的假设值。provider 侧的真实值不下发，所以可配 |
| `keepaliveAfterMs` | `3120000` | ✓ | 空闲多久开始保活 |
| `minCacheReadTokens` | `40000` | ✓ | 前缀规模低于此值时，重写它的代价与保活一次相当 |
| `idleKeepaliveBudget` | `3` | ✓ | 两次真实请求之间最多保活几次 |
| `maxConsecutiveFailures` | `2` | ✓ | 连续失败这么多次就停，不再重试 |
| `checkEveryMs` | `15000` | ✓ | 缓存保活检查的周期（另有 idle 事件补一次机会）；改周期后到点按新周期重新定时 |
| `coldSwitch` | `true` | ✓ | 冷缓存时主动换窗（不调模型，所以默认开） |
| `coldMinTokens` | `100000` | ✓ | 冷缓存换窗的上下文下限，低于此值时换窗省下的重写不足以抵消换窗本身 |

其余基类字段的处置：`modelPolicies` 仍有效——按 `provider`/`model` 精确覆盖 `thresholdRatio`、`headroomTokens`、`compactionRetries`、`maxOverflowRetries`，命中的路由优先于即时全局值，只能在 cordis config 里配；`retainRatio`、`retainTokens`、`summarizationProvider`、`summarizationModel`、`maxTokens` 在本插件不生效（不调摘要模型、整窗不留尾段），保留只为兼容既有 cordis config。载入期校验：`thresholdRatio` 必须在 (0, 1) 内，`style` 只能是 `reset`，`reminderPrompt` 必须是非空字符串（schema `min(1)` 且构造时拒绝只有空白的值），其余数值字段按 schema 的 `min` 校验。

**不要直接改 `cordis.patch.yml`**，它每次都会被 `sync-presets.mjs` 覆盖。把要注入的配置写成同目录的 `preset-config.json`，再跑 `node ./sync-presets.mjs`，配置会挂到三个 preset 的压缩行上：

```json
{
  "handoffTokens": 20000
}
```

不必写 `style`——本插件只接受 `"reset"`，写成别的值会在载入期直接报错。

## 脚本

| 脚本 | 用途 |
| --- | --- |
| `sync-presets.mjs` | 从官方 bundle 的 preset 生成 `cordis.patch.yml`，只替换压缩后端的模块名 |

dsh 升级后在 link 开发仓库（或设置了 `DSH_CHECKOUT` 的环境）里重跑一次即可重新对齐：

```powershell
cd <repo>
node ./sync-presets.mjs
```

四个工具的注册是一次性的：启动时经 `ctx.inject(['tools'], …)` 注册，失败只在 stderr 打一行 `<工具名> tool not registered`。判断注册结果，看启动输出里有没有那一行——没有即为注册成功。

## 项目结构

```text
├─ lib/
│  ├─ index.js              压缩引擎、到点提醒（身份声明 + 未记账重发）与提醒状态码、预算读数、四个工具的注册、锚点行即时配置发布
│  ├─ client.js             浏览器半侧：PRISM FM 交接卡与 CTRL DECK 配置面板
│  ├─ ledger.js             任务账本的校验与渲染
│  ├─ cache.js              缓存冷热判定与保活决策
│  └─ preset.js             preset 入口
├─ test/
│  └─ handoff.test.mjs      离线断言：交接信息结构、账本字段、PTC 路径解析、volatile 读取、锚点行发布、提醒身份声明/状态码/未记账重发、客户端解析与时间线
├─ docs/
│  ├─ how-it-works.md       换窗机制、交接信息、预算读数、账本、历史、缓存
│  ├─ internals.md          preset 覆盖语义、依赖解析、实现对齐与已知边界
│  └─ images/               README 界面截图：CTRL DECK 配置面板、PRISM FM 交接卡、PRISM 信号卡
├─ cordis.patch.yml         生成物，由 sync-presets.mjs 覆盖
├─ preset-config.json       配置覆盖
├─ sync-presets.mjs         生成 cordis.patch.yml
├─ preview-handoff.html     交接卡片的旧版预览页（非运行期产物）
├─ preview-handoff.png      旧版截图，待真机验收后替换为 PRISM FM
├─ LICENSE                  MIT
└─ package.json
```

## 测试

离线断言，不启动 dsh、不调模型：

```powershell
node --test test/handoff.test.mjs
```

需要仓库 `node_modules` 里的运行时包（`install.ps1` 建的目录联接），否则 `lib/index.js` 的 import 解析不到。

## 文档

- [工作原理](docs/how-it-works.md)——换窗怎么落地、交接信息由哪几段组成、账本与历史为什么这么设计、缓存冷热怎么判断
- [实现说明](docs/internals.md)——为什么必须整份覆盖 preset 声明、依赖怎么接、`new_context` 与 codex-rs 的对齐、改动代码时的底层约束

## 卸载

```powershell
dsh plugin --profile desktop remove dsh-compact-codex
```

`dsh plugin remove` 把它从 profile 的 `dependencies` 与 `dsh.profile.bundles` 里一起摘掉；`pnpm install` 后重启，官方 `compaction-basic` 完整恢复，无需改动任何官方文件。

手写安装的那份要自己摘：从 `dsh.profile.bundles` 与 `dependencies` 里删掉对应两项再 `pnpm install`。安装脚本动过的文件留了备份：`package.json.bak-compact-codex-<时间戳>`、`pnpm-lock.yaml.bak-compact-codex-<时间戳>`。

## 许可证

[MIT](LICENSE)

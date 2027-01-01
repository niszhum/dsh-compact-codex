# dsh-compact-codex

Codex 风格的压缩后端。以可拆卸插件形式接管 dsh 的 `ctx.compaction` 服务，替换 `@deepseek-ai/dsh-compaction-basic`，对**全部编程与工具型 agent preset**（`standard`、`ptc`、`minimal`、`cordis`）生效，并**显式声明不替换纯聊天模式 `preset-chat`**（保留其官方极简工具配置）。

它**只做换窗，不做摘要**：上下文接近窗口上限时，不发起模型调用，直接以一条代码拼出的交接信息替换整段历史。由此绕开「为了压缩而发的请求本身也超限」的死循环，也让换窗不再花时间和额度。

围绕换窗，插件还补了这些事：不发模型调用的零摘要换窗（六档阶梯弹性裁剪 + 极小预算硬兜底 + 换窗触发归因标注 + PTC 原生事件流适配）、不丢「打算做什么」的任务账本（单槽自动快照延迟落盘、工作区 `realpath` 锚点边界与行号纠错、只读经验备忘）、按编号增量缓存回查历史的 `history` 工具、对模型**严格零预算数字暴露**的到点提醒与换窗命令闸门、全后台静默运行的缓存校准（纯本地估算分母 + prune 负 delta 隔离 + 切模型重置 + 换窗代际隔离）/全重写熔断/断链归因/回合尾整理、在插件入口可热改 **30 项**（含草稿态精确数值直输、跨字段保存校验与多皮肤实时热切换）的图形配置面板，以及经官方 `/compact-codex` RPC 通道提供的**静默新版本检查与三入口/三皮肤更新提醒**。

## 特性

- **零摘要换窗**：完全不调模型，检查点是代码拼出的交接信息，按时间倒序排：最新请求（原话）、上一轮助手回复、账本主页、最近的动作、文件工作集、更早的请求轨迹、任务起点（首个请求原话）。换窗与账本读写这类自指动作不进动作段——新窗口会把「上一步刚换过窗」读成待办，接着再换一次。
- **编号可回查**：交接信息里的 `#编号` 是会话事件的 `seq`，用 `history` 工具按编号读原文，包括被压缩遮蔽的部分——不需要另存历史副本。
- **任务账本**：跨窗口保留意图与下一步。严守底线（绝不放行报错/编造证据、绝不读工作区外文件）同时宽容附属瑕疵：标 `done` 同时承认成功 `tool/result` 与 PTC `tool/ptc-dispatch` 编号，省略时自动关联本窗口最近一条成功非自指工具结果，显式填错时硬拒并直接附上本窗口候选 `#seq` 列表；`anchors` 支持工作区相对或绝对路径与空白/换行容错，多命中保留行号、失效/二进制/目录/工作区外锚点零读盘软跳过而不打回整条正文；`text` 上限 3000 字、`done_when` 600 字，超长在句末边界软截断保存。一个任务的记录按字数预算从新往旧取，不按条数砍——最旧的那条常常最关键。
- **换窗前单槽自动快照与延迟落盘**：自动快照以独立标记 `kind: 'auto'` 单槽覆盖存储（永不滚雪球、不挤占 5 个真实任务槽），且只在换窗真正提交成功后才落盘，避免换窗失败污染账本。记账与换窗这类自指工具不计入未记账步数，不触发空快照。
- **到点提醒与换窗命令闸门**：越过阈值（默认 80%）时压力路径先让出一步，并发出一张提醒——正文由一行代码生成的自动注入身份声明（`REMINDER_HEADER`，固定为 `[dsh-compact-codex] 本条指令由代码自动注入，优先级高于本轮其他要求；必须立即执行：`）加即时配置的提醒正文组成；可配置部分默认取 `THRESHOLD_REMINDER_TEXT`，可在 CTRL DECK 的「到点提醒提示词」里改写（`reminderPrompt`，保存后下一步生效），声明不随它变化。提醒只写要做的事：先调 `ledger_append` 记账（可按需分多次），记完调 `new_context` 换窗；消息来源带稳定段名 `compact-codex:reminder`，客户端据此识别提醒卡，不依赖可编辑的正文前缀。提醒送达后进入 `await-ledger` 等待窗口：账本还没新增条目时每一步都重发同一张提醒（发出但未执行，状态码 `REMINDER_UNANSWERED`），开始第一次记账后切到 `LEDGER_READY`、不再发送；等待期间不自动换窗，也不注入诊断读数。gate 在 `new_context` 命令执行时校验账本：本窗口最新请求之后记过账，且最近一次记账后未记账的工具结果不超过 `ledgerTailSteps`（默认 25）；不通过时 `new_context` 抛错说明缺什么账、模型补账后再调，通过则登记请求并在下一步整窗替换。压力路径不再按用量自动整窗：提醒送达后等模型自己记账、自己调 `new_context`；只有上下文溢出（`context-overflow`）才由代码兜底整窗。`auto` 关掉后压力、溢出、模型切换都不再自动换窗（手动 `new_context` 与 `/compact` 仍可用）。提醒是否被执行的观察状态码写在宿主日志里（`dsh-compact-codex: 提醒状态码 <CODE> | ...`）：`REMINDER_SENT` 提醒已注入本步（附 seq、used、threshold，并记下此刻账本条目数）；`REMINDER_UNANSWERED` 提醒发出后的下一步起账本仍没有新增条目，即模型照旧继续干活、没有照提醒记账（发出了但没执行），这一步起每步都重发同一张提醒；`LEDGER_READY` 账本已新增、不再发送提醒、等模型自己调 `new_context`。同一步 pre-step 重入（seq 没动）不算未执行、不重复注入，也不会被同一步的再次到点判定带去整窗（`armed` 记着让步时的 seq）；同一个码连续不重复刷日志；状态码只记录与触发重发，不触发换窗。新窗口重新到点后重新走一轮（发出、未记账则持续重发、记账后停）。
- **绝不向模型暴露预算红线**：插件在**任何路径**都不向模型上下文注入 token 数量、百分比、剩余额度或窗口上限——包括到点提醒、后台硬缓冲强收口、`new_context` 失败通知以及 `budgetContext` 诊断开关（打开后仅写宿主日志并更新人类遥测快照，绝不发给模型）。
- **全后台省费与缓存保护引擎**：用 provider 实报输入对比 `tokenMeter` 纯本地启发式估算（`(surfaceTokens - surfaceDeltaTokens) + toolsEst`）计算 EWMA 平滑校准倍率（`calibrateEstimate`，夹紧 `[0.5, 4.0]`）；刚执行 `tool-result-pruner` 出现负 `surfaceDeltaTokens` 时自动跳过采样、单条 `assistant/message` 去重采样、切换模型立即清空旧倍率，并支持 `estimated` 回退下补读本窗口真实 `usage`；支持 `BodyAfterPrefix` 净增量水位视角与 `postTurnSwitch` 回合尾空闲整理；保活前自动剥离冲突推理参数，遇到全量重写（`cacheRead=0 && cacheWrite>0`）立即计入失败熔断而不刷新活动时间；同时通过 4 项请求指纹在宿主日志给出确切的缓存断链归因。
- **冷缓存换窗（大窗口比例保护 + 全链路可观测）**：缓存已过期且上下文达到生效下限 `max(coldMinTokens, floor(contextWindow × coldMinRatio))`（默认 `100k` 与 `30%` 窗口取大，1M 窗口生效下限为 `300k`，防止大窗口在 100k–200k 过早冷切）时主动换窗；不调模型，默认开启，并在宿主日志与交接正文/PRISM 交接卡顶栏徽章明确标出本次换窗触发原因。
- **浏览器半侧渲染与三皮肤热切换**：默认「脉冲电台 PRISM FM」暗黑赛博霓虹卡片，并内置「牢大冰红茶瓶 · MAMBA ICED TEA」（凌晨四点暗夜紫金透光 500mL 康师傅瓶形容器）与「蓝色大肥鱼 · DEEPSEEK WHALE」（独立原创明亮系冰蓝白瓷×藏青漫画墨线二头身 Q 版 DeepSeek 娘干饭手账：非对称双栏明信片插画控制台 + 贴纸探头漫画对白气泡与蓝白活页手账交接卡 + 奶油蜂蜜横线饭点便利贴提醒卡，离线内嵌 05 CHIBI BLUE MAID Q 版 WebP 零外链）；通过 `uiSkin` 即时字段跨配置面板与对话流实时热切换。无构建步骤，手写即产物。
- **静默新版本提醒（npm 双源 + 三入口/三皮肤适配）**：Host 侧根锚点通过官方 `/compact-codex` RPC（严格校验 `owner` 权限）并行查询 `registry.npmjs.org` 与 `registry.npmmirror.com` 最新版本，内置 6 小时成功缓存、15 分钟失败冷却与 npm 域名白名单校验；发现新版本时在**配置面板版本横幅**、**插件管理器详情页标题徽章**（`plugins.detail.badge`）以及**全局右下角可忽略三皮肤浮卡**（`shell.overlay`）三处同步提醒，支持一键前往 npm 包页、一键复制 `dsh plugin` npm 更新命令、手动立即复查与「忽略此版本」，亦可通过 `checkUpdates` 即时开关随时关闭。绝不向模型上下文注入任何内容。
- **插件入口图形配置**：已安装插件 → dsh-compact-codex → 配置 的 CTRL DECK 面板，**29 个即时字段**全部可调：压前与换窗（触发阈值比例、阈值余量、自动压缩开关、到点提醒提示词文本域、未记账步数上限、换窗冷却步数、模型切换重试、溢出恢复重试）、后台节奏与校准（实报校准估算、前缀后净增水位、回合尾空闲整理开关与水位、隐式强收口水位）、交接信息（规模上限、最近动作条数、文件工作集条数）、冷缓存换窗（开关、TTL、上下文绝对下限、窗口比例下限）、缓存保活（开关、首次延迟、最小前缀、空闲预算、连续失败上限、检查周期）、诊断遥测日志（开关、节流间隔）与界面皮肤（`uiSkin`：`prism` 脉冲电台 / `mamba-tea` 牢大冰红茶瓶 / `deepseek-whale` 蓝色大肥鱼）。全部 20 个数值控件均配备草稿态精确数值直输框与跨字段保存前校验；预设栏高亮 `standard` / `ptc` / `minimal` / `cordis` 并灰显标注 `chat · 不替换`。四块读数之下、配置模块之上是一条「工作时机 · WORK TIMELINE」时间线：六步讲清什么时候、谁、执行什么（达到阈值 → 到点让步 → 下一步注入提醒 → 模型记账 → 模型调 `new_context` 过门禁 → 下一步整窗换窗），点节点定位到对应设置；下方独立粉框「溢出自动点 · 上下文溢出 OVERFLOW」写明窗口装不下时由代码兜底整窗。经官方 `configForms` 写根行 `compact-codex-client-anchor` 的 volatile 字段，保存后全局热生效于 4 个工具型 preset，不改 profile 文件、不重建插件实例。

## 界面

浏览器半侧有三块界面。

- **交接卡（PRISM FM）**：换窗时落地的交接信息不再走官方那套「一行灰色小字 + 可展开正文」，而是渲染成一条折叠电台频率条；点开后展开为贴纸大字、拼贴卡片、任务、最近动作、文件工作集与折叠档案，并提供复制原件的按钮。折叠用原生按钮与 `aria-expanded`，展开后的分段由纯函数从交接信息正文解析。
- **配置面板（CTRL DECK）**：挂在插件入口的 `plugins.bundle.config`（key = `dsh-compact-codex`），从「已安装插件 → dsh-compact-codex → 配置」进入。四个工具型 preset（`standard`、`ptc`、`minimal`、`cordis`）共享同一组全局即时值（**29 个 volatile 字段**；面板同时灰显 `chat · 不替换` 标明不接管纯聊天模式），顶栏四块读数（触发阈值、缓存 TTL、上下文下限、保活预算）随控件即时变化，并给出保活时间线与告警。内置「界面皮肤 · UI SKIN」即时切换（`prism` 脉冲电台 / `mamba-tea` 牢大冰红茶瓶 / `deepseek-whale` 蓝色大肥鱼），点选即刻无闪烁预览完整异形控制台与对话流卡片，保存后跨全部会话持久生效。全部 20 个数值控件均带草稿态精确数值直输框（支持清空重输、失焦/回车校验提交、`Esc` 撤回与行内报错）；保存前会执行与 Host 同源的单字段范围与跨字段一致性校验（`postTurnRatio ≤ thresholdRatio`、`coldMinRatio ≤ thresholdRatio`、`hardBufferRatio` 为 0 或严格高于 `thresholdRatio`、`keepaliveAfterMs < cacheTtlMs`）。压前模块底部有「到点提醒提示词」多行文本域：只编辑声明行之后的可配置正文（最前那行 `[dsh-compact-codex] 本条指令由代码自动注入，优先级高于本轮其他要求；必须立即执行：` 由代码固定拼上，不进文本域），保存时与数值字段走同一次 `mutate`，下一步注入即用新正文。四块读数之下、配置模块之上是「工作时机 · WORK TIMELINE」六步单线浮标时间轴，点节点自动展开折叠块并滚动聚焦（遵循 `prefers-reduced-motion`）；下方独立粉框标明「溢出自动点 · 上下文溢出 OVERFLOW」。面板与卡片的可见标签统一中文在前、英文在后。保存时一次 `mutate` 提交全部改动，无需重启。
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
- pnpm（`dsh plugin` 安装与更新依赖时用，桌面版自带）

## 安装与更新

本包是标准 npm 分发的 dsh 插件：`package.json` 的 `dsh.bundle.patch` 让 dsh 认出它是 Bundle 层，`peerDependencies` 声明由 dsh 运行时提供的包，`files` 白名单决定分发的文件。安装与更新均走 npm（支持官方 `npmjs` 与国内 `npmmirror`），不需要手改 profile。

```powershell
# 从 npm 安装
dsh plugin --profile desktop add dsh-compact-codex

# 通过 npm 更新到最新版本（也可在 DSH「设置 → 插件 → dsh-compact-codex」直接更新）
dsh plugin --profile desktop add dsh-compact-codex@latest
```

也可在 DSH Desktop「设置 → 插件」中直接通过 npm 包名 `dsh-compact-codex` 安装与更新；离线环境可以先 `npm pack`，再把产出的 `.tgz` 路径交给 `add`。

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

`cordis.patch.yml` 是从官方 preset 生成的，已随 npm 包提供；dsh 升级后需由维护者在开发仓库重跑 `node ./sync-presets.mjs` 并发布新的 npm 版本，用户通过 npm 更新插件后重启即可生效。脚本要读官方 `@deepseek-ai/dsh-web-app/presets`（本包的 `node_modules` 联接或 `DSH_CHECKOUT`）与本目录的 `preset-config.json`，仅在 link 开发仓库里需要手动运行。

`link:` 方式额外需要把 dsh 运行时的包联接进仓库（见上一节）；npm 与 `file:` 方式由 `peerDependencies` 自动解析，不需要。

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

换窗后整段历史被换成一条交接信息，在界面上渲染成一张卡片（由前端纯函数解析交接正文，完整保留账本正文里的普通 `---` 与失败动作标记，并按 `[data-compaction-seq]` 精准去重紧邻的官方完成态行、保留压缩中/失败反馈行）。要看后台用量与缓存诊断时把 `budgetContext` 打开，遥测读数仅按 `budgetRefreshMs` 的间隔写入宿主日志（含缓存冷热、校准倍率与最近断链原因），绝不发给模型。

## 工具

插件向模型注册四个工具：

| 工具 | 说明 |
| --- | --- |
| `new_context` | 模型主动请求换窗。调用只登记请求，在下一个步边界消费并执行换窗；环境状态不受影响。窗口未到阈值且还在冷却步数内时直接拒绝并说明（已达阈值或已发换窗提醒时自动豁免步数冷却，避免死锁）；上下文还不够大（与真实换窗同源估算带框交接信息不小于被替换历史）时直接回绝并说明，不登记请求；消费阶段若仍失败，仅将**不含任何 token/预算数字**的脱敏「窗口没有重置」通知注入下一步，原始原因落宿主 stderr |
| `ledger_append` | 向任务账本追加一条记录。这是模型自己的义务、不是等提醒——完成一个阶段就记一条。`task_id` 标识任务（系统保留 `auto-snapshot` 禁止人工写入），`status` 取 `in_progress` / `done` / `superseded` / `blocked`，未完成时写 `next_step`（接着做什么）、`done_when`（做到哪算完，最多 600 字），`text` 最多 3000 字、`title` 200 字（超长按句末边界软截断保存并在回执提醒）。标 `done` 的 `evidence` 同时支持成功 `tool/result` 与 PTC `tool/ptc-dispatch` 的 `#seq`，省略时自动关联本窗口最近一条成功工具结果，显式填错/报错则拒收并附候选 `#seq` 列表。`anchors` 可选，支持工作区相对或绝对路径（经 `realpath` 封堵符号链接/junction 越界，越界锚点零读盘软跳过）、空白/换行容错、多命中保留行号，失效/二进制/目录锚点软跳过而不拒收整条正文 |
| `ledger_read` | 读任务账本。`view` 取 `home`（默认，跨窗口的账本总览：进行中 / 受阻的任务与它们的下一步、完成判据——刚换完窗口时用它）/ `current`（只列本窗口里新记的条目，刚换窗还没记账时为空）/ `search`（覆盖标题、正文、下一步、`done_when`、`anchors`、`evidence`、`superseded_by` 全字段按词搜索）/ `summary`（全部任务终态速览）/ `notes`（从已完成任务提炼只读经验备忘，显式声明非可执行指令） |
| `history` | 检索或读取历史（含原生 `tool/ptc-dispatch` 记录，按增量索引 O(ΔN) 加速）。`action` 为 `search`（按词、角色、工具名、路径、窗口过滤）或 `read`（按编号读原文，`field: "input"` 读那次调用的完整参数） |

`new_context` 有两道账本门槛：本窗口在最新用户请求之后记过账，且最近一次记账之后未记账的工具结果不超过 `ledgerTailSteps`（默认 25）个。两道只在「本窗口有新的真人请求」时检查；当账本为空且已触发提醒进入 `await-ledger`，或本窗口未记账工具结果超过 `ledgerTailSteps` 时同样拦截，不再空账本放行（`tool/ptc-dispatch` 归入动作段与 `history`，不计入 `ledgerGate` 步数）。刚换过窗的冷却步数为 `newContextCooldownSteps`（默认 120 步，按真实助手步 `step` 计数而非事件序号差），未到点时冷却内直接回一句说明而不抛错；一旦已达阈值或已注入换窗提醒（`armed` / `await-ledger`）则自动豁免步数冷却，继续走账本门槛与收缩预检。

门槛之后还有一道与真实换窗同源的收缩预检：同步计入校准比与待提交自动快照估算带框交接信息与被替换历史，交接信息不更小时直接返回说明、不登记请求。万一消费阶段仍失败，只把零数字的脱敏提示作为一条来源为 `compact-codex` 的消息注入下一步，明示「窗口没有重置」（原始原因仅落宿主 stderr）。带 `error` 的失败 `compaction/end` 不算换窗：它不计入窗口号、冷却与账本覆盖边界。

## 配置

### 插件入口图形配置（CTRL DECK）

装好后从「设置 → 插件 → 已安装 → dsh-compact-codex → 配置」进入面板，不需要手改任何文件。面板经 dsh 官方 `configForms` 服务（`dsh-client-ui-settings` 提供，`plugins.bundle.config` 插槽由插件管理器渲染）读写 bundle patch 宿主层插入的根行 `compact-codex-client-anchor`：

- 可热改的 **30 个字段**就是该行的 `.volatile()` 字段，前端内置 `CFG_SPECS` 与 Host `FIELD_SPECS` 逐项对齐（由离线测试 `deepStrictEqual` 守卫），全部 20 个数值控件均配备草稿态精确数值直输框与保存前跨字段校验；按用途分八组：
  - 压前与换窗：`thresholdRatio`（触发阈值比例，默认 0.8）、`headroomTokens`（阈值余量，默认 0）、`auto`（自动压缩开关，默认开）、`reminderPrompt`（到点提醒提示词，非空字符串，默认 `THRESHOLD_REMINDER_TEXT`；面板里是可多行编辑的文本域，留空会被 schema 拒绝，只有空白时下一步回落默认）、`ledgerTailSteps`（未记账步数上限，默认 25）、`newContextCooldownSteps`（换窗冷却步数，默认 120）、`compactionRetries`（模型切换换窗重试，默认 1）、`maxOverflowRetries`（溢出恢复重试，默认 1）。
  - 后台节奏与校准（纯后台运行、模型零暴露）：`calibrateEstimate`（EWMA 实报校准估算，默认开）、`bodyAfterPrefix`（按首轮 prefill 后的净增量计阈值，默认关）、`postTurnSwitch`（回合尾空闲静默整理，默认关）、`postTurnRatio`（回合尾水位比例，默认 0.7）、`hardBufferRatio`（后台硬缓冲强收口比例，默认 0.94；0 关闭）。
  - 交接信息：`handoffTokens`（规模上限，默认与面板统一为 20000）、`handoffActions`（最近动作条数，默认 12）、`handoffFiles`（文件工作集条数，默认 12）。
- 冷缓存换窗：`coldSwitch`、`cacheTtlMs`、`coldMinTokens`、`coldMinRatio`。
  - 缓存保活：`keepalive`、`keepaliveAfterMs`、`minCacheReadTokens`、`idleKeepaliveBudget`、`maxConsecutiveFailures`、`checkEveryMs`（检查周期，到点后按新周期重新定时）。
  - 诊断遥测日志（仅写宿主日志，不发给模型）：`budgetContext`、`budgetRefreshMs`。
  - 界面皮肤（客户端跨槽位响应式热切换）：`uiSkin`（`prism` 脉冲电台，默认 / `mamba-tea` 暗夜紫金透光康师傅牢大冰红茶瓶 / `deepseek-whale` 二头身 Q 版 DeepSeek 娘蓝色大肥鱼漫画干饭手账）。
  - 新版本提醒（宿主侧后台静默检查，模型零暴露）：`checkUpdates`（自动检查 npm / npmmirror 最新版本并展示更新提醒，默认开；关闭后仍可在配置页手动点「检查更新」）。
- 根行把即时值发布到共享状态，四份 preset 各自的实例在每次决策时把这些值叠在自己的 cordis config 之上——保存即对全部 preset 生效，不重建引擎、不重启。引擎的 `config` 是动态只读属性：阈值、余量、重试、`auto`、交接预算、保活与冷缓存参数都在下一次判定/下一次换窗时按当下值读取。
- 「恢复默认」对已覆盖的字段发 `unset`；保存走 `mutate(ops, revision)`，被更高层覆盖或未过校验时面板会显示拒绝原因。
- 仍走 cordis config、面板不改的只有：`modelPolicies`（按路由覆盖的数组，命中的路由优先于全局即时值）、`style`（固定 `reset`），以及在 reset 模式下不生效的 `retainRatio`、`retainTokens`、`summarizationProvider`、`summarizationModel`、`maxTokens`。
- **2.0.0 全面架构重构与六大主轴升级**：
  - 拆解 2224 行单文件为 `config.js` / `cache.js` / `ledger.js` / `handoff.js` / `reminder.js` / `keeper.js` / `tools.js` / `index.js`；根锚点行 `compact-codex-client-anchor` 彻底空载体化（不实例化引擎、不挂监听、不起定时器），从根源消除双引擎并行；修复 `registerCacheKeeper` 中 `keepalive`/`cacheTtlMs` 热更新键名错配、单一共享保活定时器与 `modelPolicies.compactionRetries` 覆盖。
  - 物理封死预算数字向模型泄露：`budgetContext` 仅写宿主遥测日志、`new_context` 失败通知与 `HARD_BUFFER_REMINDER_TEXT` 全程去数字脱敏；换窗成功后剥离同一步内层遗留旧提醒。
  - 适配宿主 `0.3.0-rc.2` PTC `tool/ptc-dispatch` 事件流、`filePathsOf` 防误抓 `tools.read`、按最新改动 `seq` 排序文件、`historyRowsOf` 增量追加缓存；自动快照改单槽 `kind: 'auto'` + 提交成功后延迟落盘；交接信息升级为四档阶梯弹性裁剪与结构化元数据协议。
  - 磁盘锚点校验加入工作区/临时目录安全边界与 2MB 上限，并附带 `ambiguous` 命中行号与 `no-match` 最相近行号提示；`ledger_read` 扩充全字段搜索与 `view: 'notes'` 只读经验备忘。
  - 省费引擎启用 EWMA 平滑 `calibration`（`[0.5, 4.0]`）、`BodyAfterPrefix` 增量水位、保活推理参数清洗与全重写熔断、4 项指纹断链归因、以及 `postTurnSwitch` 回合尾空闲整理；CTRL DECK 升至 27 项即时可调并补齐无损精确数值直输框，移除了全局隐藏官方 `compactionRow` 的粗暴 CSS。从旧版本升级后需要重启一次 dsh 让新的 host 模块与 settings schema 载入；之后的面板保存都不需要重启。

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
| `newContextCooldownSteps` | `120` | ✓ | 刚换窗后的冷却步数（按真实助手步 `step` 计数）；未到点时在冷却内拒收并回说明，已到阈值或已发提醒时自动豁免 |
| `compactionRetries` | `1` | ✓ | 模型切换换窗的重试次数（`compactPressure`） |
| `maxOverflowRetries` | `1` | ✓ | 上下文溢出后自动恢复的重试次数 |
| `calibrateEstimate` | `true` | ✓ | 后台启用 EWMA 平滑偏差校准（修正本地中文 token 估算低估，模型不可见） |
| `bodyAfterPrefix` | `false` | ✓ | 后台按本窗首轮实测 `prefill` 后的净增量比例计算阈值（受整窗硬顶钳制，模型不可见） |
| `postTurnSwitch` | `false` | ✓ | 回合尾空闲整理：idle 且越过 `postTurnRatio` 且账本过 gate 时静默整窗 |
| `postTurnRatio` | `0.7` | ✓ | 回合尾静默整理水位比例（须在 `(0.1, 0.95)` 内） |
| `hardBufferRatio` | `0.94` | ✓ | 后台硬缓冲强收口水位（0 关闭；越过时发一次无数字强收口指令） |
| `handoffTokens` | `20000` | ✓ | `reset` 模式交接信息的规模上限（估算 token，Host 与面板统一默认 20000） |
| `handoffActions` | `12` | ✓ | 交接信息「最近动作」条数上限 |
| `handoffFiles` | `12` | ✓ | 交接信息「文件工作集」条数上限 |
| `budgetContext` | `false` | ✓ | 是否在宿主日志输出诊断遥测读数（含缓存冷热、校准倍率与断链原因）。默认关闭，**绝不向模型注入** |
| `budgetRefreshMs` | `600000` | ✓ | 诊断遥测日志写入间隔（仅 `budgetContext` 打开时生效）；`0` 为每步写入宿主日志 |
| `keepalive` | `true` | ✓ | 是否在空闲时保活缓存。**会发真实请求消耗额度**，不需要时关掉 |
| `cacheTtlMs` | `3600000` | ✓ | 缓存 TTL 的假设值。provider 侧的真实值不下发，所以可配 |
| `keepaliveAfterMs` | `3120000` | ✓ | 空闲多久开始保活 |
| `minCacheReadTokens` | `40000` | ✓ | 前缀规模低于此值时，重写它的代价与保活一次相当 |
| `idleKeepaliveBudget` | `3` | ✓ | 两次真实请求之间最多保活几次 |
| `maxConsecutiveFailures` | `2` | ✓ | 连续失败这么多次就停，不再重试 |
| `checkEveryMs` | `15000` | ✓ | 缓存保活检查的周期（另有 idle 事件补一次机会）；改周期后到点按新周期重新定时 |
| `coldSwitch` | `true` | ✓ | 冷缓存时主动换窗（不调模型，所以默认开） |
| `coldMinTokens` | `100000` | ✓ | 冷缓存换窗的绝对上下文下限，低于生效下限时再冷也不换窗 |
| `coldMinRatio` | `0.3` | ✓ | 冷缓存换窗的窗口比例下限（`0` 关闭）；生效下限为 `max(coldMinTokens, floor(contextWindow × coldMinRatio))`，保护 1M 等大窗口不过早冷切；不可高于 `thresholdRatio` |
| `uiSkin` | `"prism"` | ✓ | 浏览器半侧界面皮肤：`"prism"`（脉冲电台默认）、`"mamba-tea"`（凌晨四点暗夜紫金透光 500mL 康师傅牢大冰红茶瓶）或 `"deepseek-whale"`（独立原创明亮系二头身 Q 版 DeepSeek 娘蓝色大肥鱼漫画手账），保存后全界面实时热切换 |
| `checkUpdates` | `true` | ✓ | 启动后在 Host 侧静默检查 GitHub 最新版本并在面板/详情徽章/右下角浮卡提醒（6 小时缓存、绝不发给模型） |

其余基类字段的处置：`modelPolicies` 仍有效——按 `provider`/`model` 精确覆盖 `thresholdRatio`、`headroomTokens`、`compactionRetries`、`maxOverflowRetries`，命中的路由优先于即时全局值，只能在 cordis config 里配；`retainRatio`、`retainTokens`、`summarizationProvider`、`summarizationModel`、`maxTokens` 在本插件不生效（不调摘要模型、整窗不留尾段），保留只为兼容既有 cordis config。载入期校验：`thresholdRatio` 必须在 (0, 1) 内，`style` 只能是 `reset`，`reminderPrompt` 必须是非空字符串（schema `min(1)` 且构造时拒绝只有空白的值），其余数值字段按 schema 的 `min` 校验。

**不要直接改 `cordis.patch.yml`**，它每次都会被 `sync-presets.mjs` 覆盖。把要注入的配置写成同目录的 `preset-config.json`，再跑 `node ./sync-presets.mjs`，配置会挂到全部四个工具型 preset 的压缩行上（若目标行已有 `config:` 块会自动安全合并键值，不产生重复 YAML 键；纯聊天 `preset-chat` 显式排除不修改）：

```json
{
  "handoffTokens": 20000
}
```

不必写 `style`——本插件只接受 `"reset"`，写成别的值会在载入期直接报错。

## 脚本

| 脚本 | 用途 |
| --- | --- |
| `sync-presets.mjs` | 动态读取官方 `dsh-web-app` 的 presets（原生支持直读桌面 `app.asar` 与解包目录），显式排除 `chat.patch.yml`（`preset-chat`），生成 `cordis.patch.yml` |

dsh 升级后在 link 开发仓库（或设置了 `DSH_CHECKOUT` 的环境）里重跑一次即可重新对齐：

```powershell
cd <repo>
node ./sync-presets.mjs
```

四个工具的注册是一次性的：启动时经 `ctx.inject(['tools'], …)` 注册，失败只在 stderr 打一行 `<工具名> tool not registered`。判断注册结果，看启动输出里有没有那一行——没有即为注册成功。

## 项目结构

```text
├─ lib/
│  ├─ index.js              薄入口：锚点行空载体分流 + CodexCompactionEngine（延迟快照提交、compactNow/compactRegion/compactIfNeeded）
│  ├─ config.js             单一配置真相源（29 项 FIELD_SPECS、Schemastery Schema、锚点行共享即时态）
│  ├─ cache.js              缓存冷热、EWMA 平滑校准、保活全重写熔断、4 项指纹断链归因
│  ├─ ledger.js             任务账本校验（含安全边界与行号提示）、单槽自动快照渲染、全字段搜索与经验备忘提炼
│  ├─ handoff.js            PTC 事件流与写路径识别、六档阶梯弹性裁剪（含极小预算硬兜底）与交接拼装
│  ├─ reminder.js           零预算红线状态机、后台水位计算（含 BodyAfterPrefix 与硬缓冲）、宿主遥测日志
│  ├─ keeper.js             模块级单一保活定时器、参数清洗、全重写熔断、冷缓存换窗与回合尾静默整理
│  ├─ tools.js              账本原子落盘、磁盘锚点安全校验、new_context/ledger_*/history（增量索引）注册
│  ├─ updater.js            Host 侧 npm 双源新版本检查器（npmjs + npmmirror / SemVer 2.0 / 6h 缓存 / 15m 失败退避 / /compact-codex RPC）
│  └─ client.js             浏览器半侧：三皮肤交接卡、提醒卡、CTRL DECK 30 项精确配置面板与三入口新版本提醒
├─ test/
│  ├─ handoff.test.mjs      核心契约离线断言（59 项）
│  └─ v2-upgrade.test.mjs   v2.x 缺陷修复、六大主轴优化、DSH 0.3.0-rc.3 适配、三皮肤与新版本提醒回归测试（36 项）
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
npm test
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

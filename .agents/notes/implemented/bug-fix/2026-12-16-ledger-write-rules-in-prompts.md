# Agent Note: 把账本记账硬规则写进提示（提醒正文、交接账本段与工具描述）

Status: implemented

## 问题

2026-12-15 至 16 的会话 `session-593adcd3-0374-4e9c-9346-26bfa8ca92a1` 里，模型写账本经常第一次被整条打回、要读报错重试才写对，读账本又偶发读空。日志实证：

- 53 轮里 30 次 `ledger_append` 尝试，11 次被校验整条拒绝（约 37%），模型条目最终落盘 18 条（另 7 条是代码写的 auto-snapshot）。拒绝原因：锚点相对路径 5 次、锚点 `match` 不唯一或找不到 5 次、`evidence` 缺失或填成 `step/end`、`compaction/*` 一类非工具结果 3 次、`text` 超 1500 字 1 次（有重叠项）。
- 到点提醒后的典型链路：`#16223` 注入提醒 → `#16264` 模型首次 `ledger_append`，字段齐全、内容完整，但把锚点写成相对路径 `README.md`、`package.json` 的 `match` 不是逐字原文 → `#16265` 被拒 → `#16268` 重发同一张提醒 → `#16286` 改参数成功 → `#16288` 调 `new_context` → `#16293` 落地交接。
- 读空不是账本丢了（文件 25 条、window 1–8 齐全）：`#6403`、`#13129` 两次都在换窗后 12–13 个事件内调 `ledger_read({view:"current"})`；`current` 只按本窗口过滤，新窗口还没记账必然为空。
- 模型能看到完整工具描述（会话 `system/message` seq 8 含 `ledger_append` 签名与 JSDoc）与默认提醒正文，但两者都没写全硬规则：没有绝对路径基准、`evidence` 只认成功 `tool/result`、`text` 上限 1500 字；提醒里连 `anchors` 都没提。上下文交接的「进行中 / 受阻的任务」只是账本主页的展示，没有接着记账的规则。

## 决策

**保留硬校验，先把硬规则补进提示层；不动 `validateAppend`、不降级为警告、不在工具层放宽。**

- 新增英文共享规则句 `LEDGER_FORMAT_RULES`（lib/index.js）：`Ledger format: anchors use absolute paths and a snippet that appears exactly once in that file; one text is at most 1500 characters; status done requires evidence = the #seq of a successful tool/result (not a step or compaction id).`
- `THRESHOLD_REMINDER_TEXT` 默认正文在失败路径一句后插入这句；客户端 `CFG_DEFAULTS.reminderPrompt` 逐字同步。
- `assembleHandoff`：有账本时把 `LEDGER_FORMAT_RULES` 放在账本主页之前（交接信息的账本段抬头）；账本为空时不附无主规则句。
- `ledger_append` 工具描述补齐：`text` 最多 1500 字符 / `title` 200 / `done_when` 400；`evidence` 只能是成功 `tool/result` 的 seq（不能是 step、compaction 编号）；`anchors.path` 必须绝对路径、`match` 逐字出现且只出现一次（最多 300 字符）、`note` 可选。
- `ledger_read` 工具描述写明：`home` 是跨窗口账本总览（刚换完窗口时用它）；`current` 只列本窗口新记的条目，刚换窗还没记账时为空。
- schema 对齐：`anchors.items.required` 从 `['path','match','note']` 改为 `['path','match']`，与校验函数允许省略 `note` 一致。
- 版本 1.9.1；新增/更新离线断言到 59 项。

## 曾考虑的替代方案

**工具层容错 / 放宽校验**：把锚点核验失败、evidence 缺失、text 超长降成 warning，记账照常落盘，另给 `ledger_read.current` 空结果回退总览。**否决（本轮）**：团长要求先在提示上改；这些规则本就该在模型动手前说清，模型每次首写都带齐字段与完整内容，失败点全落在未告知的边界上。保留代码把关，等提示改完再看统计决定是否还需要兜底。

**在提醒 / 交接里用中文写规则**：**否决**：默认提醒正文与硬规则句保持英文，与既有默认提示词一致；工具描述沿用原中文风格补齐缺项。

**顺手把 auto-snapshot 从交接的「进行中任务」里挪走**：交接里第一项确实被 7 条 `auto-snapshot` 归档占住，但属于展示/归属调整，本轮未授权范围，保持原样。

## 后果

- 提醒与交接信息每轮多约 230 字符的固定规则句；交接信息与账本主页的硬规则和代码校验同源（同一常量导出与提醒共用）。
- 宿主 55222 当前进程仍载入旧版 `lib/index.js`，重启 dsh 后新提示才会实际注入；已安装副本的磁盘文件与仓库同步。
- 验证：`node --test test/handoff.test.mjs` 59/59；红绿四组（提醒去掉规则句 → 2 项失败、交接不计规则句 → 1 项失败、描述去掉绝对路径规则 → 1 项失败、schema 把 `note` 退回必填 → 1 项失败，均恢复全绿）。

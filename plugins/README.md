# 个人插件项目存放目录

`D:\项目\mydshcodexcomp\plugins\` 是个人插件项目的统一存放路径。每个自己维护/修改的插件独占一个子目录，子目录名与 npm 包名一致。

本仓库根目录本身仍是 `dsh-compact-codex` 插件包；`plugins/` 只存放其他个人插件项目。

## 当前插件

| 目录 | 本地版本 | 上游来源 | 安装协议 | 说明 |
| --- | --- | --- | --- | --- |
| `dsh-llm-antigravity-acp` | 0.4.2（本地修改版） | [lili-luo/dsh-plugin-bundle](https://github.com/lili-luo/dsh-plugin-bundle)（合入基准 `3b558ac` / 0.4.2） | `file:` → `C:\Users\Administrator\.dsh\profiles\desktop` | Antigravity ACP 模型供应商；含 Windows 凭据读取修复、上下文窗口截断修复及 7 处本地修复；独立 Git 仓库，已公开至 [niszhum/dsh-llm-antigravity-acp](https://github.com/niszhum/dsh-llm-antigravity-acp)（`main` @ `f25c99d`） |

## 目录约定与修改流程

- 新插件放 `plugins/<包名>/`。`dsh-llm-antigravity-acp` 是独立 Git 仓库（origin 指向上述 GitHub 公开仓库），并已在 `mydshcodexcomp` 根仓库中以 Git 子模块登记（`.gitmodules`，gitlink 指向 `f25c99d`）；`dsh-compact-codex` 本体由 `mydshcodexcomp` 根仓库管理，desktop profile 的 `dsh-compact-codex` 已 `link:` 到 `D:/项目/mydshcodexcomp`。
- 插件源码在 `src/`，构建产物在 `lib/`；改完运行测试 `npm test`。`scripts/build.mjs` 需要找到含 `typescript` 与 `packages/llm/llm` 的源码 checkout（可用 `$env:DSH_CHECKOUT = 'D:\soft\dsh\deepseek-harness'` 指定）；当前 checkout 是 0.2.0-rc.1 旧源码，对运行版 0.3.0-rc.3 的 API 会产生若干已知类型假错（如 `LlmError.fromFailure`、`nativeAuth`），直接 `npm run build` 会在清空 `lib/` 后因 tsc 非零退出而中断；本次实际用 `<checkout>\node_modules\typescript\lib\tsc.js -p tsconfig.json --noEmitOnError false` 生成 `lib/*.js`，再按 `scripts/build.mjs` 的 compose 规则重写 `lib/client.js`。
- 公开仓库不包含 `.agents/`、`node_modules/` 与本地日志；`cloudcode` 额度查询所需的 Google OAuth 客户端改为从 `DSH_ANTIGRAVITY_OAUTH_CLIENTS` 环境变量读取（详见插件 README）。
- 各插件的 `node_modules/@deepseek-ai/*` 是指向 `D:\soft\dsh\deepseek-harness` 的目录联接，仅供本地构建与类型检查使用，已由插件 `.gitignore` 排除，不入库。

## 同步进 desktop profile

desktop profile 以 `file:` 协议引用本目录，改动不会自动复制进运行实例；构建后需重装并重启 DSH：

```powershell
$nodeExe = 'D:\soft\dsh desk\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
$pnpmMjs = 'D:\soft\dsh desk\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.mjs'
& $nodeExe $pnpmMjs install --dir 'C:\Users\Administrator\.dsh\profiles\desktop' --no-frozen-lockfile
```

`file:` 目录依赖在源码内容变化后，pnpm 可能提示 `Already up to date` 而不刷新副本；先删除 `C:\Users\Administrator\.dsh\profiles\desktop\node_modules\dsh-llm-antigravity-acp` 再执行上面命令，然后重启 DeepSeek Harness 桌面端生效。

## 上游更新核对

`dsh-llm-antigravity-acp` 上游为 `https://github.com/lili-luo/dsh-plugin-bundle`（子目录 `dsh-llm-antigravity-acp`）。核查命令：

```powershell
git ls-remote https://github.com/lili-luo/dsh-plugin-bundle.git refs/heads/main
```

- 上次合入基准：`3b558ac`（2026-12-17，版本 0.4.2）；合入自 `e322425` 之后的 4 个 ACP 提交（`71f34ca`、`5844511`、`d6fc474`、`5f6fef4`），本地修复全部保留，详见 `.agents/notes/implemented/architecture/2026-12-17-upstream-merge-0.4.2.md`。
- 最近核查（2026-12-17）：上游 `main` HEAD 为 `3b558ac`（0.4.2），已与本地同步。
- 公开仓库：`https://github.com/niszhum/dsh-llm-antigravity-acp`（PUBLIC，`main` @ `f25c99d`，93 个文件；`.agents/` 与 `node_modules/` 不随公开仓库发布）。

## 迁移记录

- 2026-12-17：`dsh-llm-antigravity-acp` 从 `D:\soft\dsh\plugins\dsh-llm-antigravity-acp` 整体迁入本目录（102 个文件、2,362,066 字节，SHA-256 逐文件核验无变化）；desktop profile 依赖同步指向新路径。
- 更早的历史回退备份仍保留在 `D:\soft\dsh\plugins\dsh-llm-antigravity-acp.bak-*`（含 0.4.0 合并前备份 `*.bak-20261217-before-042`）。
- 2026-12-17：合入上游 0.4.2 并重建 `lib/`、同步 desktop profile；重写 README 并在 `D:\项目\mydshcodexcomp\plugins\dsh-llm-antigravity-acp` 初始化 Git 仓库，推送至公开仓库 `niszhum/dsh-llm-antigravity-acp`。首次推送被 GitHub push protection 拦截（上游硬编码的 Google OAuth Client ID/Secret），随后将 OAuth 客户端改为 `DSH_ANTIGRAVITY_OAUTH_CLIENTS` 环境变量配置并重新推送成功。

## 根仓库跟踪关系（2026-12-17 统一）

- `dsh-compact-codex` 本体：由 `mydshcodexcomp` 根仓库（origin `https://github.com/niszhum/dsh-compact-codex.git`）直接跟踪；desktop profile 的 `dsh-compact-codex` 依赖已由 `link:D:/soft/dsh/dsh-compact-codex` 统一切换为 `link:D:/项目/mydshcodexcomp`。
- `plugins/README.md`：由根仓库直接跟踪。
- `plugins/dsh-llm-antigravity-acp`：以 Git 子模块登记（`.gitmodules` → `https://github.com/niszhum/dsh-llm-antigravity-acp.git`），gitlink 锁定在子仓库 `main` 的提交，根仓库不重复跟踪其文件。
- `.design-preview/`：本地设计预览与过程素材，已加入根 `.gitignore`，不入库。
- 旧目录 `D:\soft\dsh\dsh-compact-codex` 已不再被 desktop profile 引用，保留作为本地历史副本。

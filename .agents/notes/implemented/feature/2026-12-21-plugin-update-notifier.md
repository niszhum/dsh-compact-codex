# Agent Note: 插件新版本提醒机制（v2.1.0）

Status: implemented

## 问题

`dsh-compact-codex` 属于 `private: true` 的 GitHub 本地安装插件，不经过 npm registry，因此 DSH 插件管理器内置的 npm 版本探测无法感知本插件更新；用户在日常对话与配置过程中无从得知仓库是否发布了新版本。

## 决策

1. **Host 侧双源版本检查器（`lib/updater.js`）**：
   - 从同包 `package.json` 单一事实源读取 `currentVersion`；同时在测试 36 强制守卫 `client.js` 的 `PLUGIN_VERSION === package.json.version`，彻底杜绝前后端版本漂移。
   - 并行请求 `raw.githubusercontent.com/niszhum/dsh-compact-codex/main/package.json`（抗 GitHub REST API 匿名 60 次/小时限流、确保仅推 `main` 时也可检出）与 `api.github.com/repos/niszhum/dsh-compact-codex/releases/latest`（补充 Release 标题、更新日志摘要与直达链接），按严格 SemVer 2.0.0 比较合并，任一源失败仍可独立生效。
   - 内置 6 小时成功缓存、15 分钟失败退避、并发 `inFlight` 去重、8 秒超时取消以及 `https://github.com/` 外链白名单校验。
2. **经官方 `/compact-codex` RPC 穿透 CSP 与系统代理**：
   - 在根锚点 `compact-codex-client-anchor` 仅当 `connection` + `webServer` 就绪时挂载 `scope.connection.rpc.handle('/compact-codex', ...)`（与官方 `dsh-timeline` 对齐），严格要求 `peer.principal.kind === 'owner'`，通过 `subscribeUiState` 复用根锚点唯一一条 `loader/volatile-update` 监听，零冗余监听器、零模型上下文侵入。
   - 在 `lib/config.js` / `lib/client.js` 新增第 30 个 `.volatile()` 配置项 `checkUpdates`（默认 `true`），用户可随时关闭后台自动检查。
3. **客户端三入口 + 三皮肤原生融入**：
   - **配置面板顶部版本横幅（`ConfigPanel`）**：三皮肤全适配，展示当前/最新版本号、发布摘要、`查看更新 ↗`、`复制更新命令`、`恢复浮卡提醒` 与手动 `检查更新 · CHECK`。
   - **全局右下角轻提示浮卡（`shell.overlay`）**：无更新或已忽略时返回 `null`（零 DOM 干扰）；有新版本时随当前 `uiSkin` 渲染对应皮肤卡片，支持一键复制命令、本次关闭或通过 `localStorage` 按版本号「忽略此版本」（出现更新更高版本时自动重新提醒）。
   - **插件详情标题徽章（`plugins.detail.badge`）**：严格匹配 `subject.kind === 'bundle' && subject.pkg.name === 'dsh-compact-codex'`，精准补齐插件详情页的更新标识。

## 曾考虑的替代方案

**仅在浏览器 `lib/client.js` 内直接 `fetch` GitHub。** 落选原因：DSH Web GUI 存在 `connect-src 'self'` CSP 策略且可能需走本地系统代理，浏览器直连会被 CSP 拦截或受限流影响；改由 Host 侧通过官方 `/compact-codex` RPC 代理检查后，既 100% 穿透 CSP 与系统代理，又能跨多标签页共享进程级缓存。

## 后果

- **收益**：用户无需手动翻看 GitHub 即可及时获知插件新版本，无更新时零视觉噪音，三套皮肤视觉完全统一；`package.json`、`lib/updater.js` 与 `lib/client.js` 版本号由单测锁定永不漂移。
- **代价**：`UI_CONFIG_FIELDS` 由 29 项增至 30 项，`package.json` 的 `dsh.client.inject` 增加 `@deepseek-ai/dsh-client-connection` 与 `@deepseek-ai/dsh-client-ui-layout`。

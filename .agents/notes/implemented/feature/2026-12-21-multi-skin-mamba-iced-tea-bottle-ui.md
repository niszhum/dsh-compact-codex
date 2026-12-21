# Agent Note: 多皮肤热切换架构（uiSkin）与方向 1 暗夜紫金透光康师傅牢大冰红茶瓶形皮肤

Status: implemented

## 问题

浏览器半侧（`lib/client.js`）此前仅固化了一套「脉冲电台 PRISM FM」高反差方正界面，没有皮肤切换抽象。团长要求为插件增加多皮肤支持，并设计落盘一套「500mL 瓶装牢大头像冰红茶」主题，且要求**框容器直接做成康师傅冰红茶瓶形（锯齿瓶盖、防盗环、SVG 弧形透光瓶肩、加强筋、瓶身腰带、梅花瓣圆底；对话流里做成横卧瓶）**，同时保持原有 PRISM FM 默认体验零退化、离线单文件无外链加载、并在配置面板切换时全界面即时热生效。

## 决策

1. **单一真相源扩展为 29 项 volatile 配置（`uiSkin`）。** 在 `lib/config.js` 新增 `UI_SKIN_OPTIONS = ['prism', 'mamba-tea']`、`DEFAULT_UI_SKIN = 'prism'`，将 `uiSkin` 加入 `UI_CONFIG_FIELDS`（28 → 29 项）与 `FIELD_SPECS`（`type: 'enum'`），`buildConfigSchema()` 以 `z.union(values.map(v => z.const(v))).volatile()` 暴露，非法值在 Host schema、`sanitizeFieldValue` 与前端 `validateClientEdits` 三层一致拦截/兜底。`lib/client.js` 的 `CFG_SPECS` 与 Host `FIELD_SPECS` 保持 `deepStrictEqual` 离线测试守卫。
2. **跨槽位响应式 `skinStore` 与 `apply(ctx)` 主动订阅。** `plugins.bundle.config` 配置面板与 `conversation.chat.node` 对话流卡片属于不同挂载树。`lib/client.js` 设立模块级 `skinStore`（区分 `persisted` 与 `preview` 两态）：`apply(ctx)` 在拿到 `configForms.get('compact-codex-client-anchor')` 时即通过 `scoped.effect` 订阅快照并同步 `persisted`，因此用户从未打开过配置页时聊天页也能立即渲染已保存皮肤；在配置页点选皮肤写入 `edits.uiSkin` 时走 `setPreview` 即时预览整瓶，保存成功回调先写入 `persisted` 再清 `edits` 避免闪烁，未保存离开时 `useEffect` cleanup 清零 `preview` 自动复原。
3. **方向 1（凌晨四点暗夜紫金透光康师傅瓶）三段式异形容器 + 离线内嵌 WebP。** 选定团长拍板的方向 1：`ConfigPanel` 在 `mamba-tea` 下渲染完整立式 500mL 康师傅瓶（锯齿瓶盖铭牌 → 8 齿防盗环 → SVG 透光弧肩 + 居中 `#24` 牢大头像 → 加强筋 → 紫金红斜切腰带 + 四读数/工作时机/五大通道完整 29 项控件 → 梅花瓣圆底保存栏）；`HandoffView` 与 `ReminderView` 折叠态渲染横卧 500mL 冰红茶瓶，展开态分别渲染立瓶交接容器（含 500mL 主视觉图与双栏等高账本）与红茶描边圆底提醒卡。每实例通过 `nextSvgUid()` 分配独立 SVG gradient ID，避免多张卡片并存卸载串扰。两张 `agy-image` 生成素材压缩为 33 KB WebP data URI 常量内嵌 `lib/client.js`，维持零构建链与零外链约束。

## 曾考虑的替代方案

**仅用 `localStorage` 在浏览器侧存皮肤。** 落选原因：与既有 28 项经官方 `configForms` 写入 `compact-codex-client-anchor` volatile 字段的统一持久化路径分裂，无法随 profile/anchor 配置同步，且配置页的「恢复默认 / 已覆盖 / 保存并重载」语义割裂。

**保留通用方正容器仅替换紫金配色和角落贴图。** 落选原因：团长明确否定通用方形换皮，要求把控制台与卡片外框本身做成康师傅冰红茶瓶形；SVG 弧形瓶肩 + 锯齿盖 + 防盗环 + 梅花瓣瓶底在 CSS/SVG 下纯矢量零失真且保留全部原生表单与无障碍语义。

**将皮肤图片作为独立静态文件或外部图床引用。** 落选原因：DSH 客户端插件通过惰性 CJS factory 单文件加载，独立图片路径在不同 profile/junction/打包模式下易失效且离线不可用；将 2 张图压为 640×360（16.5 KB）与 142×160（8.1 KB）WebP data URI 内嵌，兼顾体积与 100% 可靠渲染。

**采用方向 2（亮黄便利店塑料瓶）或方向 3（暗紫冰雾高反差瓶）。** 落选原因：三套瓶形原型经 Playwright 实测看图并呈交对比后，团长拍板选择最融入 DSH 深色桌面、久看护眼的方向 1。

## 后果

- **收益**：默认 `prism` 脉冲电台零视觉退化且多出一行皮肤切换栏；切至 `mamba-tea` 后控制台、交接卡、提醒卡全链路实时变身康师傅牢大冰红茶瓶，所有 29 项控件与中文在前规范完整保留，窄屏（760px）与桌面（1280px）实测均零横向溢出、0 破图、0 控制台错误。
- **代价**：`lib/client.js` 因内嵌约 33 KB WebP data URI 与瓶形 CSS 增大至约 165 KB；后续若继续扩充第 3/4 套带图皮肤，需关注单文件体积或改为按皮肤共享精简矢量/低码率 WebP。
- **验证**：`test/v2-upgrade.test.mjs` 新增测试 34 覆盖 Host/Client 29 项契约、非法皮肤拦截、`skinStore` 订阅卸载与 VDOM 瓶形结构；两组红绿双态反证与 93/93 全量单测通过；真实浏览器挂载 `lib/client.js` 截图目视验收完成。

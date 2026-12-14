# 变更日志

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。DSH 目前处于 rc 阶段，
插件的小版本可能因上游内部约定变化而包含不兼容调整。

## v0.2.8 — 2026-12-15

适配 DSH 0.3.0-rc.2 的 slot「abdicate」机制。

### 修复 / 加固

- 0.3 起，`conversation.chat.node` 的条目渲染一旦抛错，slot 会把它**永久标记为不生效**
  （`reportEntryError(..., {abdicate:true})`），之后整段聊天退回内置渲染器（英文），
  且只记在渲染器内部，插件拿不到错误文本。
- 新增 `ShadowFailureBoundary`（class 错误边界）包住影子渲染树：子组件
  （`TranslationFetcher` / `TranslatedBody`）抛错时先被它接住，把完整错误
  （message + stack + componentStack）写进 `/dsh-think-zh/log`，该节点降级为内置英文
  但**条目不会被 abdicate**；节点数据变化后自动重试。
- `componentDidMount` / `componentDidUpdate` 加 try/catch，同样上报错误。
- 开发时验证：构建后 DSH 的 client HMR 会自动重载新条目，无需重启应用。

## v0.2.7 — 2026-12-13

适配 DSH 0.3.0-rc.1。

### 修复

- **升级 0.3 后插件路由全部 401**：0.3 给 webServer 路由加了准入检查，未声明
  `auth` 的路由默认要求已认证的连接，插件的 `/config`、`/translate` 等全部被拒，
  表现就是「界面正常、翻译不动」。现在所有路由显式声明 `auth: 'anonymous'`，
  并保留原有的 loopback + Host + Origin 校验（`trustGuard`）作为访问边界。
- `dsh.compatibility.dsh` 扩展到 `>=0.3.0-rc.1 <0.3.1`。

### 说明

- 客户端部分（slot 拦截、面板、设置入口）在 0.3.0-rc.1 上加载正常；
  渲染契约未变，本次只需宿主侧适配。

## v0.2.6 — 2026-11-24

修复「插件突然不工作」和「中英混排时吞内容」，并把 11-07 的模型筛选结果收进仓库。

### 修复

- **插件运行几小时后静默失效（React error #321）**：影子渲染器原来是普通函数里调 hooks，
  只在同一个 React root 内成立；宿主把它放进第二个 root 渲染时 hooks 抛
  `Invalid hook call`，之后整行回退英文。改成 **class 组件**（无 hooks、无 dispatcher 依赖），
  订阅用 `componentDidMount` / `componentWillUnmount`。
- **中英混排时「翻译了一点、吞掉一段」**：
  - `splitUnits` 只认 ASCII 的 `. ! ?`，中文句号 `。` 等不算句末 → 整段混排被当成一个单元；
  - 短句 (<`MIN_UNIT_CHARS`) 累积时错误地推进了 `start`，**直接把短句丢掉**；
  - 清洗拒绝（回显/空输出）时片段被 `continue` 丢弃。
  现在：中文句末标点参与断句、短句只合并不丢弃、清洗失败保留原文；纯中文片段直接原样保留
  （不发模型），混合内容只把英文片段送翻译。
- **客户端中文跳过阈值** 0.35 → 0.8：中英混排不再被整体跳过。

### 新增

- 面板「Ollama 模型」改为**可筛选选择**（`datalist`，列出本地模型并支持输入过滤），
  宿主新增 `GET /dsh-think-zh/models`。
- 仓库收录 `screening/` 模型筛选结果与 `scripts/screen-model.mjs`。
- 回归测试：中文断句、短句保留、混合语言不丢内容、回显回退原文、纯中文不调模型。

## v0.2.5 — 2026-11-07

设置入口整体搬家：从右上角浮动小按钮改为顶栏官方按钮。

### 变更

- **设置入口改为顶栏「文A 思考翻译」按钮**：注册进宿主的官方会话按钮位
  （`conversation.session.header.actions`），跟「智能体团队」「创造模式」同一排、
  同款风格；不再有悬浮在正文上的浮动小方块。
- **设置面板锚定弹出**：面板在按钮正下方弹出（之前固定挂在右上角）；
  点击面板外任意位置或 × 即可关闭。配色沿用旧版。
- 用户文档（README、使用说明）同步新入口位置。

### 修复

- **热重载后旧浮动按钮残留在屏幕上**：插件被客户端热重载时，旧实例挂在
  `document.body` 上的 React 根没有被卸载，旧按钮变成孤儿节点赖着不走
  （现象类似缓存残留）。现在插件卸载会卸载 React 根，挂载时也会清掉上一个
  实例的遗留节点。

### 验证

- 4 套测试 + 安装闸门全绿
- DSH 0.2.2-rc.1 实机：按钮出现在顶栏官方按钮位、面板锚定弹出与点外关闭正常、
  热重载后无残留

## v0.2.4 — 2026-11-04

修复一个从「摘要优先」重构（v0.2.0）起就存在的显示 bug。

### 修复

- **折叠摘要不刷新（一直显示英文，展开却有中文）**：影子渲染器订阅译文到达时用的
  身份是 `<node>#<index>`，而摘要译文实际存于 `<node>#<index>#sum`，两者永远匹配不上，
  折叠行因此不会重渲染。展开后的正文由 `TranslatedBody` 自己的 state 驱动，所以看起来
  「展开有中文、收起是英文」。现在订阅身份与请求/缓存身份统一为 `#sum`。
- 新增回归断言：订阅身份必须带 `#sum`，失败标记也使用同一身份。

### 验证

- 4 套测试 + 安装闸门全绿
- DSH 0.2.2-rc.1（2026-11-04 自动更新）上：契约未变（`conversation.chat.reasoning.body`、
  `message.images`、`assistant-step`、`renderSlot` 均在；新增的 `inject(sessionId)`
  与 `resolveFilePath`/`fileMentions` hooks 由影子透传），展开正文中文正常

## v0.2.3 — 2026-10-31

补上之前已知的两个功能缺口，并加了自动测试。

### 修复

- **助手消息里的图片不再被吞掉**：影子接管 `renderSlot` 后，`conversation.chat.message.images`
  原本返回 null。现在把它委托给官方的 `conversation.images.content` 工厂
  （每个条目都能拿到的标准绑定 `renderFactorySlot`），与内置 `MessageImages` 行为一致；
  插件被禁用时同样恢复。
- **翻译失败/熔断在界面上可见**：引擎连续失败触发熔断后，受影响的行会在摘要前显示
  `（翻译暂停（引擎连续失败））` 标记，而不是静默显示英文、让人以为插件坏了。
  宿主 `/translate` 响应新增 `circuitOpen` 字段；客户端新增失败状态订阅。

### 新增

- **GitHub Actions**（`.github/workflows/test.yml`）：每次 push / PR 自动跑 4 套测试 +
  安装闸门，并校验 `lib/client.js` 与 `client.source.js` 一致（防止产物与源码不同步）。

## v0.2.2 — 2026-10-31

仓库改名与定位说明，代码未变。

- 仓库 `dsh-think-zh` → **`dsh-reasoning-translate-zh`**（避免与提示词注入类同名插件混淆；
  包名/插件 id 仍为 `dsh-think-zh`，已安装用户无需重装）
- README 顶部新增「与同名项目的区别」对照表
- 仓库描述、topics（`dsh-plugin` 等）已更新，便于社区目录收录

## v0.2.1 — 2026-10-31

只更新兼容声明，代码未变。

- `dsh.compatibility.dsh` 从 `>=0.2.1-rc.2` 收紧为 `>=0.2.1-rc.2 <0.3.0`
- 验证环境补充 DSH **0.2.1-rc.5**：渲染器注册、影子渲染、翻译链路、设置面板均正常
  （rc.5 上 `shadow rendered its first node` 已确认，翻译 hits/misses 正常增长）
- 说明：0.2.1 早期版本曾因 `renderSlot` 契约变化导致思考行回退英文，rc.3 起已修复

## v0.2.0 — 2026-10-31

这一版的主题是**省算力**与**跟着 DSH 0.2.1 修适配**。

### 新增

- **摘要优先翻译**：折叠状态只翻译每个思考块的第一句（稳定前缀），用作中文摘要；
  只有展开某一行时才请求该行全文。本地模型不再被流式翻译打满。
- **惰性全文**：展开时才发起全文请求，折叠行零成本。
- **译文到达即刷新**：新增订阅机制，译文入库后对应行自动重渲染
  （此前已定型的行会一直停留在英文）。
- **宿主熔断**：连续 3 次引擎失败后暂停 30 秒并返回 `circuit-open`，
  避免引擎变慢时请求雪崩；状态通过 `/dsh-think-zh/config` 暴露。
- **`num_ctx: 4096`**：翻译请求不再沿用服务端 32k 默认上下文，
  大幅降低 KV 内存，为 Ollama 双并发槽铺路。
- **Ollama 双并发槽支持**：配合 `OLLAMA_NUM_PARALLEL=2` 时两个对话不再串行
  （附 `scripts/ollama-parallel` 配置说明见 README）。
- 变更日志与发布自检清单。

### 修复

- **DSH 0.2.1 下思考行一直显示英文**：0.2.1 把推理正文改为子插槽渲染，
  并要求条目提供 `renderSlot`；影子条目不声明 children 时拿不到该绑定，
  内置组件抛 `renderSlot is not a function` 并静默回退到英文。
  现在由影子自己提供 `renderSlot`。
- **重复渲染**：不再叠加「自制中文行 + 内置行」两层，改为直接替换块文本；
  原先偶发的「同一句摘要出现两次」随之消失。
- 客户端缓存查找由线性扫描改为按 identity 的排序索引 + 二分
  （长会话渲染器的 CPU 占用显著下降）。
- 流式调度改为真正的尾沿防抖 + 单飞：取消请求不再立即重发，
  避免同一行同时存在多代推理。

### 验证

- `test/text`、`test/translator`、`test/client`、`test/registration` 全部通过
- `scripts/smoke-client.mjs` 安装闸门通过（并做过反向验证）
- 安装路径实测：`dsh plugin add file:<path>` 与 `git+https://...` 均可用
- 环境：macOS 27.2 / DSH 0.2.1-rc.3 / Ollama 0.40.11 + qwen2.5:1.5b

## v0.1.0 — 2026-10-02

首个可用版本。

- 思考过程流式翻译成中文，中文在上、英文原文可折叠；
- 三引擎：DSH 已配置模型 / 本地 Ollama / OpenAI 兼容端点；
- 按整句缓存，一句只翻一次；
- 设置面板（右上角「思」）：总开关、显示原文、默认展开、引擎切换、连通性测试；
- 客户端插槽遮蔽方案（`conversation.chat.node` / `assistant-step` / `priority: -1`）；
- 4 套测试 + 安装前硬闸门 + 完整踩坑记录（`CRASH-RECORD.md`）。

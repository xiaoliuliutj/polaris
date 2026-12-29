# Polaris 实现文档

> **活文档规则：任何代码修改都必须同步更新本文档。**
> 至少要更新：对应模块说明、接口/协议变化、当前状态、变更记录。
> 本文档是后续修改的第一查阅入口；设计概念以 `workspace/Polaris-*` 设计文档为准，本文负责「代码实际长什么样」。
> auto-evolve 的工作包顺序、状态与下一步 checklist 以 [`docs/ROADMAP.md`](ROADMAP.md) 为准；本文件记录实现事实与限制，路线图步骤完成后需同步本文件。
> auto-evolve 按开发线与旧代码优化线固定交替选步；各线内部优先级及仍待处理的审计项见 [`docs/ROADMAP.md`](ROADMAP.md) 和 [`docs/CODE-AUDIT-2026-12-28.md`](CODE-AUDIT-2026-12-28.md)。用量目录读取错误处理与 PDF 缺 CJK 字体处理已完成，不在优化线重复派单。
>
> **2026-12-29 架构变更**：代码类能力已迁移到 PC 代码 worker（设计见 [`docs/PC-CODE-WORKER-DESIGN.md`](PC-CODE-WORKER-DESIGN.md)，实施记录见文末「2026-12-29 PC 代码端与多子代理」节）。下文中「子代理（方向五）」、云端 codex 执行、自动合并、云端手改源码/local 部署等均为迁移前实现；当前配置 `code.enabled=true` 时旧 `subagent.*` 工具隐藏、auto-evolve 走 PC 队列（默认关）、`self.write` 隐藏、云端 local-exec 停用、`self.update` 仅允许 git 模式。

- 文档版本：v0.3.1（2026-12-28 PDF 缺少 CJK 字体时明确报错；2026-12-28 修复 sent 归档文件下载；2026-12-28 子代理状态列表支持 limit；2026-12-28 解压符号链接统计修复；2026-12-27 心情结算 / 子代理线程修复 / 自定义 skill 迁移；2026-12-27 子代理骨架；2026-12-26 批次 4 更新；2026-12-26 批次 3 更新；2026-12-26 批次 2 更新；2026-12-26 批次 1 更新；2026-12-26 App v1 适配；2026-12-26 多模态全链路）
- 代码版本：`package.json` 0.3.1
- 分支：`feat/f1-core`
- 平台：服务端 Linux / 天玑 Windows / 天权 Android

---

## 1. 当前能力总览

| 模块 | 状态 | 说明 |
|---|---|---|
| Supervisor | ✅ 可用 | 守护、崩溃退避、deploy/rollback/restart、健康检查、部署前预检、本地 socket 控制口、drain 软排空、git/artifact 部署来源 |
| 认证与配对 | ✅ 可用 | setup/login/logout、邀请码注册、8 位配对码、设备令牌哈希、WS auth |
| 会话存储 | ✅ 可用 | 每用户默认会话、JSONL 消息、seq、messageId 幂等 |
| 长期记忆 | ✅ 可用 | JSONL、类型分组、`[MEMORY:...]` 提取、memory.add/list 工具 |
| Prompt/人设/设置 | ✅ 可用 | 规则/人设/记忆/设备/工具分段；persona 与 settings API |
| Agent 引擎 | ✅ 可用 | **默认 Claude Code SDK**（`agent.engine=sdk`，需 Anthropic 兼容模型）；`custom` 为离线/OpenAI 兼容回退 |
| 模型适配 | ✅ 可用 | SDK 走 Anthropic 兼容；custom 支持 mock / OpenAI 兼容 / Anthropic，SSE 真流式（`model.stream`） |
| 工具路由 | ✅ 可用 | local + device；显式/默认设备/来源/唯一设备路由 |
| 工具管理 | ✅ 可用 | 内置 + 用户工具（`data/tools/<owner>/<name>` stdio MCP，`_meta` CRUD）+ 外接工具（内置 android-native / mcp / http，`data/external-tools.json`）；provider SPI（`tool-providers/`）；每用户启停/配置 `app/tools.json`；设置页 `/api/v1/tools` 与天权 0.1.19 工具页 |
| 账本 / 设备被动事件 | ✅ 可用 | `ledger` 工具（summary / list / add / update / delete / budget / chart）；支付通知 / 银行短信 device_event 自动记账（去重合并 + 分类 + 预算提醒）；每月 1 号账本月报；安卓通知监听 + 短信到达 → device_event（天权 0.1.20）；`android_app_status`（android.app.status） |
| 扩展系统工具 | ✅ 可用 | 天气 `weather_query`、高德 `amap`、日历/节日 `cn_calendar` / `festival_query`、笔记 `notes.add/read/task_done`、文件生成 `file_builder`（txt/md/docx/xlsx/pdf）、`read_word`、`unzip_file`（统计时将符号链接作为叶节点，不遍历链接目标）、表情包 `abstract_image` + 表情库（个人/家庭共享）、`image_understand` / `video_understand`、`email`（IMAP）；天玑桌面设备工具（仅 owner） |
| Tianji | ✅ 可用 | 配对、WS 长连、fs/echo/sys/exec.run、exec 会话流式；桌面工具 screenshot / mouse_control / keyboard_control / input_session / browser_control（Windows） |
| 调度与投递 | ✅ 可用 | 日程提醒、日程完成确认闭环（estimatedMinutes/expectedDoneAt/autoComplete/询问/超时/归档）、daily/weekly/… 定时任务 + 历史留档（cron-history.md / cron-archive.jsonl）、离线队列、重连补发；按 `scheduler.timezone` 换算 |
| 心情状态机 / 主人状态 | ✅ 可用 | `state-machine.json` + `state.mjs`（mood/energy/affection、事件表、时间结算、状态卡注入）；每回合交互聊天结束后异步模型判定心情增量（`mood-judge.mjs` → `applyMoodDelta`，写入 `lastJudge` 并在状态卡显示「最近判定」，内部回合不判定、失败静默）；`user-context.mjs`（位置/活动/可打扰推导 + `user_context` 工具） |
| Run/Step | ✅ 可用 | 每回合 Run、步骤落盘、取消、重启扫描 interrupted |
| Task | ✅ 可用 | 显式后台任务、promote、租约心跳、恢复、取消、结果投递、运行中插话 |
| 子代理（方向五） | ✅ 可用 | `service/core/subagent.mjs`：代码修改类任务按 profile/role 分配（developer、reviewer 等），每个 profile 保留独立线程；程序化测试通过后委派到独立 reviewer-role profile 审核；pass 自动合并，reject 带反馈返工（最多 2 次）；审核角色不递归验收或合并；异步派单不阻塞对话；git worktree 隔离；多档位 `subagent.profiles` 扩展接口；`subagent.dispatch/status/review/cancel`（ownerOnly）；没额度/未配置标 `quota_exhausted`/`SUBAGENT_NOT_CONFIGURED` 退化为主模型自己做；并发 2、超时 30 分钟；App 顶部「子代理运行中」标志（`subagent_task`/`subagent_status` 事件） |
| 工作区写锁 | ✅ 可用 | 同工作区并发 fs.write/exec 串行，TTL 自动过期 |
| 审批 | ✅ 可用 | 高风险工具挂起、WS/HTTP 决策、超时拒绝；记录落盘（重启续查、未决标 expired） |
| 文件通道 | ✅ 可用 | 上传/下载/列表/归档，inbox/outbox/sent；归档到 sent 的文件仍可下载；上传保留 Content-Type，媒体接口支持 Range |
| 多模态 | ✅ 可用 | 入站图片理解 / 语音转写自动进对话；出站 `image.generate` / `speech.generate` / `video.generate` 工具生成图片·语音·视频并作为附件消息发给用户（WS `file` 事件）；图片生成按 provider 路由：`aliyun`（DashScope）与 `openai`（OpenAI 兼容 `/images/generations`、`/images/edits`，支持 b64_json / url） |
| 用量记账 | ✅ 可用 | 逐轮 token 记录与月度汇总（不限额） |
| PC Web 控制台 | ✅ 可用 | 登录、会话、任务、日程、文件、审批 |
| App v1 适配（`/app/`） | ✅ 可用 | 拷自 Jarvis App 的前端（`packages/tianquan/web`）；`service/compat/` 提供 `/api/v1/*` 与 `/ws` 适配，登录/会话/流式回复/审批/日程/定时/用量/附件 |
| CLI 控制端 | ✅ 可用 | 登录/配对/聊天/历史/记忆/日程/任务/审批/定时任务 |
| Android 天权 | ✅ 可编译（PC 侧出包） | Compose 五页、设备配对、原生工具、前台服务托管 WS/DeviceClient；云端 2 核 1.8G 编不动，APK 在 PC 上用 gradle 8.10.2 编译，已发布到 0.1.33 |
| 自定义 Skills | ✅ 可用 | 自动发现 `~/.claude/skills` 与项目 `.claude/skills`；SDK 选项 `skills: 'all'` + `settingSources: ['user']`（空数组会屏蔽自定义 skill 发现）；已迁移旧 Jarvis 的 17 个 skill（stay-in-scope / no-negative-echo / delivery-report / academic-humanizer / 动画视频类等） |
| Jarvis 数据迁移 | ✅ 可用 | 会话/记忆/人设/日程/定时任务/文件/设置，支持 dry-run |
| 数据 schema 迁移 | ✅ 可用 | `data/schema.json` + 顺序迁移 + 迁移前备份 |
| Release 校验 | ✅ 可用 | `manifest.json` + treeHash，部署时校验 |
| 协议兼容 | ✅ 可用 | 握手校验 minSupportedProtocol / 最高版本 |
| 安全/观测/计费 | ⏸ 暂缓 | 仅保留最小基础（令牌、0600、traceId、用量记录） |

---

## 2. 目录与模块职责

```
polaris/
├─ core/                       # 不可变核心（人工维护、只读）：supervisor 的依赖与构建工具
│  ├─ release.mjs              # 发布目录 treeHash（不依赖 packages/shared）
│  ├─ preflight.mjs            # 部署前静态检查（supervisor 调用）
│  ├─ deploy-source.mjs        # git / artifact 部署来源（clone → 核心构建 → release）
│  └─ build-release.mjs        # 用核心脚本从源码目录构建 release（核心不随 release 发布）
├─ polaris.mjs                 # CLI：start/stop/status/restart/deploy/rollback/logs
├─ supervisor.mjs              # 不可变核心：守护 + 部署（控制口 127.0.0.1）
├─ service/                    # Tianshu（可进化外层）
│  ├─ index.mjs                # 组合根：装配 HTTP/WS/存储/模型/工具
│  ├─ http-api.mjs             # REST 路由（auth/pair/session/run/task/schedule/cron/approval/file/usage）
│  ├─ auth.mjs                 # 用户、邀请码、会话令牌、设备配对、设备令牌
│  ├─ ws-server.mjs            # 零依赖 WebSocket 服务端
│  ├─ channels/
│  │  ├─ client.mjs            # /ws/client 控制器通道
│  │  └─ device.mjs            # /ws/device 设备通道
│  ├─ compat/                  # Jarvis App v1 适配层（/app/ 前端）
│  │  ├─ v1-http.mjs           # /api/v1/*、/api/file/* 路由
│  │  ├─ v1-ws.mjs             # /ws 前端通道（token 在 query；事件名照 Jarvis App）
│  │  └─ v1-shared.mjs         # 消息/审批/日程/定时任务映射
│  └─ core/
│     ├─ paths.mjs             # 用户数据路径唯一事实源
│     ├─ json-store.mjs        # 原子 JSON / JSONL 工具
│     ├─ session-store.mjs     # 会话与消息
│     ├─ memory-store.mjs      # 长期记忆
│     ├─ run-store.mjs         # Run/Step
│     ├─ task-store.mjs        # Task
│     ├─ tasks.mjs             # 后台任务执行
│     ├─ schedule-store.mjs    # 日程（含完成确认链路）
│     ├─ schedule-archive.mjs  # 日程归档（长期记忆 + 日程历史）
│     ├─ cron-store.mjs        # 定时任务
│     ├─ cron-history.mjs      # 定时任务历史留档（cron-history.md / cron-archive.jsonl）
│     ├─ delivery-store.mjs    # 投递队列
│     ├─ scheduler.mjs         # 调度 tick（提醒 / 确认 / 定时任务 / 归档）
│     ├─ state-machine.json    # 心情状态机定义（属性/状态/事件表/规则）
│     ├─ state.mjs             # 心情状态机（mood/energy/affection、时间结算）
│     ├─ user-context.mjs      # 主人状态（位置/活动/作息/可打扰推导）
│     ├─ approvals.mjs         # 工具审批
│     ├─ files.mjs             # 文件收发（上传 / 生成媒体保存）
│     ├─ media-type.mjs        # 扩展名/MIME → mime 与附件 kind
│     ├─ speech.mjs            # 语音回复（TTS 合成、<voice> 拆分）
│     ├─ multimodal.mjs        # 图片理解 / 语音转写 / 图片生成 / 视频生成（阿里云百炼）
│     ├─ usage-store.mjs       # 用量记账
│     ├─ prompt.mjs            # 系统提示组装
│     ├─ agent-sdk.mjs         # Claude Code SDK Agent（默认引擎）
│     ├─ model.mjs             # custom 引擎的模型适配层
│     ├─ tools.mjs             # 工具注册表 + 设备工具 schema + `_meta` 工具管理
│     ├─ tool-definition.mjs   # 统一工具定义（归一化 / access / configFields）
│     ├─ tool-settings.mjs     # 每用户工具启停/配置/密钥（app/tools.json，0600）
│     ├─ user-tools.mjs        # 用户工具 CRUD（data/tools/<owner>/<name>，语法检查 + schema 发现）
│     ├─ external-tools.mjs    # 外接工具全局定义（内置 android-native + data/external-tools.json）
│     ├─ tool-catalog.mjs      # 工具目录（设置页展示/启停/配置）
│     ├─ mcp-client.mjs        # MCP 客户端（stdio / Streamable HTTP：发现 + 调用）
│     ├─ tool-template.mjs     # 外接工具 {{args.x}} / {{config.x}} 模板替换
│     ├─ tool-providers/       # 工具 provider SPI（local-mcp / android-native / mcp / http）
│     ├─ weather.mjs           # 天气查询（Open-Meteo，免 Key）
│     ├─ calendar.mjs          # 中国法定日历 + 节日/纪念日
│     ├─ notes.mjs             # 每用户笔记（data/users/<uid>/notes）
│     ├─ amap.mjs              # 高德地图（regeo/poi/route/traffic/weather/setup）
│     ├─ email.mjs             # 邮箱读取（IMAP list/search/read/setup）
│     ├─ file-writers/         # 文件生成器（txt/md/docx/xlsx/pdf）
│     ├─ word-reader.mjs       # Word (.docx) 解析（mammoth）
│     ├─ unzip.mjs             # 解压（7zip-min，zip/rar/7z 等）
│     ├─ sticker-library.mjs   # 表情库（个人 + 家庭共享）
│     ├─ abstract-image.mjs    # 抽象沙雕表情包（generate/list/send/unshare）
│     ├─ video-understanding.mjs # 视频理解（ffmpeg 抽帧 + 视觉模型）
│     ├─ devices.mjs           # 设备注册表 + 路由 + 执行会话转发
│     ├─ events.mjs            # 客户端事件广播
│     └─ conversation.mjs      # Agent 回合编排
├─ packages/
│  ├─ shared/
│  │  ├─ protocol.mjs          # 协议版本与消息名
│  │  ├─ errors.mjs            # 统一错误码与信封
│  │  ├─ config.mjs            # 配置默认值/加载/校验
│  │  └─ ids.mjs               # ID / traceId
│  ├─ tianji/
│  │  ├─ index.mjs             # 配对 + WS + 心跳 + 分发
│  │  ├─ tools.mjs             # 短时工具（fs/echo/sys/exec.run）+ 桌面工具分发
│  │  ├─ exec.mjs              # 长时执行会话（stdin/取消/超时/流式）
│  │  ├─ desktop.mjs           # 桌面能力：screenshot / browser_control（playwright-core）/ 键鼠封装
│  │  └─ win32-input.mjs       # Windows 键鼠模拟（user32 SendInput + 控制会话守护进程）
│  └─ tianquan/
│     ├─ cli.mjs               # 控制端 CLI（调试/验收用）
│     ├─ android/              # Kotlin + Compose 原生 App（会话/任务/日程/审批/设置/设备）
│     └─ web/                  # Jarvis App 前端拷贝（/app/ 静态托管）
├─ web/                        # PC Web 控制台（零依赖）
│  ├─ index.html
│  ├─ app.js
│  └─ style.css
├─ scripts/
│  ├─ preflight.mjs            # 语法/配置/入口预检
│  ├─ smoke.mjs                # service + mock 模型冒烟
│  ├─ smoke-device.mjs         # service + Tianji 配对/工具冒烟
│  ├─ smoke-scheduler.mjs      # 日程/定时任务/Run/Task 冒烟
│  ├─ smoke-approval.mjs       # 工具审批冒烟
│  ├─ smoke-files.mjs          # 文件通道冒烟
│  ├─ smoke-app-v1.mjs         # /app/ 前端 v1 接口适配冒烟
│  ├─ build-release.mjs        # 组装可部署 release
│  └─ import-jarvis.mjs        # Jarvis 存量数据迁移
├─ config/                     # 示例规则；真实凭证不入库
├─ docs/IMPLEMENTATION.md      # 本文
└─ polaris.config.json         # 本地配置（示例见 .example.json）
```

### 2.1 依赖方向（禁止反向）

```
polaris.mjs → supervisor.mjs
supervisor.mjs → service/index.mjs（子进程）
service → packages/shared + service/core
service/core → packages/shared
packages/tianji → packages/shared
packages/tianquan/cli → packages/shared（仅协议）
android → 协议（HTTP/WS），不 import Node 代码
```

- `service/core` 不 import `channels/`、`http-api.mjs`、`auth.mjs`
- `packages/shared` 不 import 任何业务模块
- 新增平台判断只允许出现在 `packages/tianji/` 与 Android 工程

---

## 3. 关键接口

### 3.1 Agent 引擎（默认 Claude Code SDK）

`agent.engine = sdk`（默认）时使用 `@anthropic-ai/claude-agent-sdk`：

- `service/core/agent-sdk.mjs`：调用 `query()`，`includePartialMessages=true` 真流式
- Polaris 工具通过 **进程内 MCP server** 暴露：`createSdkMcpServer` + `tool()` + zod
- `canUseTool` 接到 Polaris 审批（`agent.requireApprovalTools`）
- `systemPrompt` 每轮自定义且 `snapshot:false`；会话用 SDK `session_id` 续接
- 内置 Claude Code 工具被关闭（`tools: []` + `disallowedTools: BUILTIN_TOOL_NAMES`），所有执行走 Polaris 设备工具
- SDK 模式要求 `model.provider=anthropic`、`model.baseUrl` 为 Anthropic 兼容端点、`apiKeyEnv` 有值
- 工具执行会写 Step、发 `tool.call/tool.result`、落盘 tool 消息

`agent.engine = custom`（或 `model.provider != anthropic` 时自动回退）：

- `service/core/model.mjs`：`complete({ system, messages, tools, signal })`（整段）与 `stream({ system, messages, tools, signal, onDelta })`（SSE 真流式；`model.stream=false` 关闭）
- `service/core/conversation.mjs` 的自定义 tool loop；流式时 `onDelta` 实时 emit `text.delta`（过滤 `[MEMORY:...]` 标签不外发），非流式回退按 120 字切块
- 支持 mock / OpenAI 兼容 / Anthropic；mock 用于离线冒烟（`stream` 分块逐段回调）

```js
client.complete({ system, messages, tools, signal })
// → { text, toolCalls: [{ id, name, args }], usage: { input, output, cacheRead, cacheWrite } }
await client.stream({ system, messages, tools, signal, onDelta })
// → 同上；流式过程通过 onDelta(text) 增量回调（OpenAI 兼容 / Anthropic 的 SSE）
```

### 3.2 工具注册（service/core/tools.mjs）

```js
registry.schemas({ userId, role })  // 给模型的工具定义（按用户启停 + access 过滤；不传时按默认全集）
registry.hints(userId, role)        // 给提示词的简短说明
registry.execute(name, args, ctx)   // → { ok, data }
// ctx: { userId, role, sessionId, sourceDevice, messageId, runId, media }
// media：本轮工具生成媒体的收集数组（attachment 对象），回合结束后由 conversation._deliverGeneratedMedia 落盘并推送
```

- local 工具：直接 handler
- device 工具：`DEVICE_TOOLS` 登记 schema；`localExec` 支持的同名能力本地优先，显式 `device` 参数才走 `DeviceManager.call`
- 多模态生成工具（local）：`image.generate`（文生图/图生图，ownerOnly）、`video.generate`（Wan 3.0 异步任务）、`speech.generate`（TTS）；生成结果存文件库并登记到 `ctx.media`，回合结束后以附件消息发给用户
- 状态/上下文/日程工具（local）：`state`（心情状态机 event/set/get/reload）、`user_context`（主人状态 get/update）、`schedule.add / schedule.list / schedule.update / schedule.delete`（登记在传了 `scheduleStore` 时）
- `_meta` 工具管理（local）：`action` = `list_tools / create_tool / update_tool / delete_tool / toggle_tool / get_tool_template / list_external_tools / create_external_tool / update_external_tool / delete_external_tool`
  - 用户工具：`data/tools/<ownerId>/<name>/{manifest.json,index.mjs}`（完整 stdio MCP server；创建/更新时 `node --check` 语法检查 + MCP 客户端拉取 `inputSchema` 存入 manifest）；所有用户可用，只有创建者或 owner/main 可改删；`access=owner` 仅主人可用；工具名全局唯一（不能与系统/外接工具重名）
  - 外接工具：内置 `android_location / android_alarm / android_sms / android_notification / android_app_status`（已接入设备通道）；自定义 `provider=mcp`（stdio 命令或 Streamable HTTP，创建/更新时发现 `impl.tool` 与 `inputSchema`）或 `provider=http`（`url/method/headers/query/body/timeoutMs`，支持 `{{args.x}}` / `{{config.x}}` 占位符，非 2xx 转工具错误）；定义存 `data/external-tools.json`（0600，只存覆盖/新增）；只有 owner/main 可管理，普通用户只能在设置里启停
  - provider 注册表（SPI）：`service/core/tool-providers/`，按 `def.provider` 分发执行（`local-mcp` / `android-native` / `mcp` / `http`）；新增 provider 只加模块并登记
  - 每用户启停/配置：`data/users/<uid>/app/tools.json`（0600）`{ enabled, config, secrets }`；用户工具执行时 `config+secrets` 合并为 `POLARIS_TOOL_CONFIG` 传给子进程；子进程环境剔除父进程敏感变量，注入 `POLARIS_USER_ID/PRINCIPAL_ID/ROLE/DATA_DIR/USER_DIR/TOOL_OWNER_ID`
  - `schemas/hints` 按用户启停 + `access=owner` 过滤；`execute` 对已停用/待接入/仅主人工具分别拒绝（`TOOL_DENIED` / `TOOL_EXEC_FAILED` / `AUTH_FORBIDDEN`）
- 扩展系统工具（local，批次 3）：`weather_query`、`amap`、`cn_calendar`、`festival_query`、`notes.add / notes.read / notes.task_done`、`file_builder`、`read_word`、`unzip_file`、`abstract_image`、`image_understand`、`video_understand`、`email`
  - 文件类参数统一 `fileId`（用户发来的文件 ID，来自附件说明）或 `path`（用户数据目录内路径，越界拒绝）；`file_builder` / `abstract_image` 生成结果走 `_saveGeneratedMedia`（`file` / `image` 附件消息）
  - `amap` / `email` 在设置页可直接配置（`BUILTIN_TOOL_META` 带 `configFields`，配置/密钥存每用户 `app/tools.json`，也支持 env `POLARIS_AMAP_KEY` / `POLARIS_EMAIL_USER` / `POLARIS_EMAIL_PASS`）
  - `abstract_image` 生成仅 owner/main；个人表情库 `data/users/<uid>/stickers/`、家庭共享库 `data/shared-stickers/`（疑似个人信息强制私有）
  - `video_understand` 用 ffmpeg/ffprobe（`POLARIS_FFMPEG_DIR` → `/opt/polaris/tools/ffmpeg/bin` → PATH），抽帧后多图请求 `config.multimodal.videoUnderstanding`；对话入站视频附件也会自动走同一流程
  - 设备工具新增（仅 owner，需天玑 PC 执行器在线）：`screenshot`、`mouse_control`、`keyboard_control`、`input_session`、`browser_control`；截图/浏览器 shot 返回的 `imageBase64` 由服务端转存为用户文件并作为图片消息发出（`_postProcessDeviceMedia`），返回的 `fileId` 可直接给 `image_understand`
- 账本工具（local，批次 4）：`ledger`（summary / list / add / update / delete / budget / chart）；chart 用 `@napi-rs/canvas` 生成 PNG 并作为图片消息发回；账本存 `data/users/<uid>/app/ledger.json`（LedgerStore）
- device_event 路由（批次 4）：`service/channels/device.mjs` 收 `device_event` → `service/core/device-events.mjs`：`sms_received` / `payment_notification` → `notify-ledger.mjs` 自动记账（出行类 / 超预算才投递提醒）；`ticket_notification` / `email_notification` → 走对话回合（channel=device-event，[SILENT] 不投递）
- 账本月报（批次 4）：`Scheduler.checkLedgerMonthlyBrief` 每月 1 号 10:00 后生成上月简报（delivery kind=ledger-monthly；`lastBriefMonth` 防重复；上月没账目跳过）
- 新增工具：登记 schema +（local handler / device 能力名 / provider）

### 3.3 设备路由（service/core/devices.mjs）

```js
devices.register(conn, { userId, deviceId, name, caps, platform })
devices.call(userId, tool, args, { target, sourceDevice, timeoutMs }) // Promise
devices.execStart(userId, msg, client)
devices.unregister(conn)
```

路由顺序：显式 target → 默认设备 → 来源设备 → 第一个具备能力的在线设备 → 报错（`DEVICE_OFFLINE` / `DEVICE_CAPABILITY_MISSING`）。

`fs.write` / `exec.run` / `exec` 会按设备上报的 `workspaceId` 加写锁（60s TTL）；
Agent Run 持锁到 Run 结束，直接调用按单次操作释放；
同一工作区并发写返回 `TASK_WORKSPACE_LOCKED`，超时/断线自动释放。

### 3.3.1 天枢本地优先（service/core/local-exec.mjs）

天枢能执行的都在天枢执行，只有天枢做不了的才上设备：

- `LocalExecutor` 提供与 Tianji 对齐的能力：`echo` / `sys.info` / `fs.list` / `fs.read` / `fs.write` / `exec.run` + 流式 exec 会话（`exec.start/write/cancel/status`）
- 路由（`ToolRegistry.execute`）：本地有 handler 且未显式传 `device` → 本地执行；显式 `device` / 本地无该能力 / 本地工作区不存在 → 回退 `DeviceManager`
- 工作区：`config.localExec.workspace`，留空 = `selfUpdate` 工作区（云端 `/opt/polaris/src`）；`config.localExec.enabled=false` 可关闭
- 保护：沿用 self-update 的受限路径（`.env` / 配置 / `data` / `releases` / `.git` 等），`fs.*` 读取写入拒绝、`fs.list` 标 `protected`
- 子进程环境剔除 `KEY`/`TOKEN`/`SECRET`/`PASSWORD` 等敏感变量，服务端凭据不进命令环境
- 写工具（`fs.write` / `exec.run`）与流式 exec 会话走 `WorkspaceLockManager` 本地工作区锁（与设备共用同一管理器，Run 结束统一释放）
- `exec.run` 默认仍在 `requireApprovalTools` 里，本地执行同样要 owner 审批

### 3.4 会话（service/core/session-store.mjs）

```js
sessions.get(userId, sessionId='default')        // 确保存在并返回 meta
sessions.append(userId, sessionId, message)      // 分配 seq；messageId 幂等
sessions.history(userId, sessionId, {limit, afterSeq})
sessions.since(userId, sessionId, lastSeq, limit)
sessions.updateMeta(userId, sessionId, patch)
```

消息字段：

```json
{
  "id": "msg_...",
  "messageId": "客户端幂等键",
  "seq": 12,
  "type": "user|assistant|tool|system|file",
  "role": "user|assistant|tool|system",
  "text": "…",
  "attachments": [],
  "sourceDevice": "dev_...",
  "toolCallId": "…",
  "toolName": "fs.read",
  "meta": { "runId": "…", "toolCalls": [], "usage": {} },
  "timestamp": "ISO"
}
```

### 3.5 回合编排（service/core/conversation.mjs）

```js
conversation.runTurn({
  userId, sessionId, text, messageId, sourceDevice, channel
}) // → { ok, runId, message, usage, elapsedMs, toolCalls }
```

流程：

1. 追加用户消息（幂等）
2. 读取最近 N 条历史 → 转模型消息
3. 模型调用 → 流式（custom SSE / SDK partial）实时 emit `text.delta`（非流式回退按 120 字切块）
4. 有工具调用 → emit `tool.call` → 执行 → 落盘 tool 消息 → emit `tool.result` → 继续模型
5. 无工具调用 → 落盘 assistant 消息 → emit `turn.finished`
6. 任何异常 → 落盘 system 错误消息 → emit `turn.failed`

同一 `userId:sessionId` 串行执行；回合超时由 `agent.turnTimeoutMs` 控制。
回合会创建 Run；每个模型调用/工具/审批写 Step；取消通过 `conversation.cancelRun(userId, runId)`。
运行中插话通过 `conversation.instructRun(userId, runId, text)` 进入队列，在下一个步骤边界注入。

### 3.6 Run / Step（service/core/run-store.mjs）

```js
runStore.create(userId, { sessionId, source, instruction })
runStore.addStep(userId, runId, { type, name })
runStore.finishStep(userId, runId, stepId, { status, resultSummary })
runStore.finish(userId, runId, status, { error })
runStore.list(userId, { status, limit })
runStore.events(userId, runId)
runStore.scanInterrupted()   // 服务启动时 running → interrupted
```

Run 列表先按 `startedAt` 倒序排序，再最多保留最近 500 条供查询，避免依赖文件系统目录顺序造成较新的 Run 被遗漏；`scripts/smoke-run-store.mjs` 覆盖超过 500 条时最新记录仍可查询。

### 3.7 调度与投递

```js
scheduleStore.create/list/update/markDone/cancel/dueReminders/markReminded
cronStore.create/list/update/remove/due/markRun
deliveryStore.enqueue/pending/markSent/list
scheduler.start/stop/tick/flush(userId)
```

- `scheduler.tick()` 每 `scheduler.tickMs`（最少 5s）扫描所有用户
- 日程到点 → 对话回合 `[日程提醒] …` + 投递（prompt 带最新【主人状态】）
- 日程增强字段：`estimatedMinutes`（默认 60）、`expectedDoneAt`（默认 start+耗时）、`autoComplete`、`confirmCount / confirmSkipCount / lastConfirmAt / nextConfirmAt / confirmSource / confirmStoppedAt / doneAt`
- 日程完成确认：到 `expectedDoneAt` 走一个对话回合（prompt 带【日程完成确认】，模型已知未完成时输出 `[SILENT]` 跳过）；最多问 3 次（间隔 4h / 12h），第 3 次后 24h 无回复按规则视为完成；到点跳过顺延次日 10:00，连续跳过 3 次停止询问；`autoComplete=true` 到点直接自动完成不询问；`confirmReply=done|not_done` 由主人确认/否认
- 日程归档（每次 tick 幂等同步）：终态日程（完成/取消/停问）写进长期记忆「日程」区（保留最近 30 条，带 `refs: schedule:<id>` 与 `data`），超限写 `data/users/<uid>/日程历史.md`，并从 `schedules.json` 移出
- 定时任务到点 → 对话回合，结果写回 `lastResult` + 投递；每次运行追加 `data/users/<uid>/cron-history.md` 摘要与 `cron-archive.jsonl` 完整记录；v1 `GET /api/v1/crons/:id/archive` 读留档（无留档回退 `lastRunAt`）
- 客户端连上时 `scheduler.flush(userId)` 补发离线投递
- 时区：`scheduler.timezone`（IANA 名称，默认 `Asia/Shanghai`）生效——`service/core/tz.mjs` 把无时区本地时间（`YYYY-MM-DD HH:mm` / `YYYY-MM-DD`）与 daily/weekly 的 `hour/minute/dayOfWeek` 都按配置时区换算，与进程本地时区无关；`ScheduleStore` / `CronStore` 构造时传入 `{ timezone }`
- 心情状态机（`state.mjs` + `state-machine.json`）：属性 mood(-2~2)/energy(0~100)/affection(0~100)，事件表驱动（stateEvent），时间规则惰性结算（起床/精力消耗/心情漂移/冷落/夜间打断），状态卡每轮由 `conversation._turnContext` 注入动态用户消息上下文的【内部状态】；`state` 工具支持 event/set/get/reload；`/api/v1/mood` 返回真实 mood/energy/affection/special/label
- 主人状态（`user-context.mjs`）：`data/users/<uid>/user-context.json` 存位置/活动/作息/备注，`deriveUserContext` 按新鲜活动 > 当前日程 > 作息兜底推导，`formatUserContextLine` 生成【主人状态】注入 prompt；`user_context` 工具支持 get/update；调度器日程提醒/完成确认 prompt 也带主人状态
- 工具：`schedule.add / schedule.list / schedule.update / schedule.delete`（local，按用户日程；add 支持 estimatedMinutes/expectedDoneAt/autoComplete；update 支持 confirmReply 等）

### 3.8 Task（service/core/task-store + tasks.mjs）

```js
taskService.create(userId, { prompt, brief, notify, autoResume })
taskService.promote(userId, runId)   // 前台 Run → Task 投影
taskService.resume(userId, taskId)   // interrupted/failed 重新执行
taskService.cancel/list/get
taskService.start()/stop()           // 租约心跳（15s，TTL 60s）
```

当前 Task 与 Run 1:1，单进程后台执行；promote 已实现（观察原 Run 结束后同步 Task）。取消任务会先写入 `cancelled`，回合中断后收尾仍保留该终态，不会被改写成 `failed` 或重复投递失败通知。
跨设备续跑与步骤级恢复尚未实现；`autoResume` 仅对手动恢复生效。对应路线图见 [`docs/ROADMAP.md`](ROADMAP.md) 的 B1。

### 3.8.1 子代理（service/core/subagent.mjs，方向五骨架）

```js
const subagent = new SubagentService({ config, dataDir, events })
await subagent.dispatch(userId, { goal, workdir, acceptance, context, profile, origin, waitSeconds }) // origin 默认 manual；受阶段闸门阻止时返回 { deferred, reason, hint }
subagent.status(userId, taskId, { limit }) // 单个任务（含日志尾部）；不传 taskId 按 limit 列最近任务
subagent.review(userId, taskId, { verdict: 'pass'|'reject', feedback }) // reject 最多返工 2 次
subagent.cancel(userId, taskId, { reason }) // 用户主动取消并记录原因
subagent.stop(reason)                // drain / shutdown 取消任务并记录系统原因
```

- 子代理系统提示内置 `docs/SUBAGENT-CODING-GUIDELINES.md` 的核心纪律：最小改动、范围控制、避免吞错和无依据兜底、通用修复不针对单 case 打补丁，以及如实报告未完成项与交付文件。
- 常驻线程：`data/users/<uid>/subagents/profiles/<profile>.json` 保存 codex `thread_id` 与对应 `worktree`；首个任务 `codex exec` 新起，后续任务 `codex exec resume --skip-git-repo-check --all --json -o <out> <threadId> -`；线程失效（session lost）自动清掉重起；空闲超过 `subagent.threadIdleMinutes`（默认 120）自动刷新线程；**worktree 变了就丢弃旧线程重新起线程**（`codex exec resume` 会沿用线程最初的 cwd 且不支持 `-C`，旧 worktree 已删会把改动写歪，日志 `codex_thread_worktree_reset`）
- worktree 清理：`cleanupWorktrees()` 删除已结束任务的 worktree（分支保留），`_maybeDailyCleanup` 按 `subagent.cleanupHour`（默认 4 点，时区 `scheduler.timezone`）每天跑一次（状态 `data/subagent-cleanup.json`）；`start()` 启动定时检查（每 5 分钟 tick + 启动 10 秒后检查一次）
- 合并前会把子代理分支 rebase 到目标仓库当前分支（通常为 `main`）；同一仓库的自动合并使用仓库级进程锁串行化。rebase/merge 冲突或其他可恢复合并错误会记录 git 冲突文件与输出，自动带反馈返工并重新验收，达到返工上限才进入失败终态。
- 所有终态统一归一化为 `task.outcome={ key, stage, status, reasonCode, detail, reason:{code,detail}, next }`，由表驱动规则和统一模板生成会话/ delivery 文案；`completed` 但自动验收或合并失败分别落在 `auto_review` / `merge` 阶段，并带具体错误摘要与下一步。取消任务同时记录 `task.cancellation` 和 `task.cancelReason`（用户主动取消、服务 drain/停止或部署重启）。自动验收先保留程序化测试前置门槛；通过后委派给独立 reviewer-role profile，审核代理收到任务书、验收标准、worktree、base commit、程序化结果和 diff，并自行检查/运行相关测试，返回 `{ verdict: "pass|reject", feedback }`。pass 自动合并；reject 反馈进入产出代理返工，最多 2 次。审核角色直接采纳其结论，不递归验收/合并。`scripts/smoke-subagent.mjs` 覆盖 reviewer profile、pass 合并、reject 返工、非递归、程序化 pass/fail 及分支落后 main / 并发合并互斥 / 冲突返工。
- 多子代理接口：`subagent.profiles = { name: { role, executor, codexBin, model, baseUrl, apiKeyEnv, ... } }`，`role` 通用配置（默认 `developer`，审核配置使用 `reviewer`）；`subagent.reviewerProfile` 可显式指定审核 profile，否则使用首个 `role: "reviewer"` 的 profile，都没有时用内置 `reviewer` profile（`role: reviewer`，继承默认模型配置、独立常驻线程，不需要单独配模型）。`subagent.dispatch` 传 `profile` 选择（默认 `default`）。
- 阶段派单闸门：`subagent.dispatchStages` 可配置阶段链（阶段 `name`、`profiles`、`stateFile`、`requiredStatus`、`taskIdsField`、`terminalStatuses`）；默认 `selfcheck → auto-evolve`。后续阶段派单检查前序阶段状态；默认要求 `workspace/selfcheck-state.json` 日期为 scheduler 时区当天、`status=done`，且 `taskIds` 全部为 `completed` / `failed` / `cancelled`。未满足时返回 `{ deferred: true, reason, hint }`，不创建任务、不入队。`origin` 默认 `manual`；显式传入 `origin: "manual"` 与链内首阶段（当前 selfcheck）来源跳过前序闸门。省略 origin 时按 profile 匹配阶段，因此 auto-evolve profile 仍受闸门控制。
- 图片生成要求能力配置或调用参数提供模型名；不会在运行时代替配置选择某个 provider 的特定模型。
- 事件：`subagent.task.created/updated`（EventHub）→ `/ws` 转发 `subagent_task`；连接时补发 `subagent_status`（`active` 列表）
- 执行体（`subagent.executor`，默认 `codex`）：
  - `codex`：按任务在 worktree 里拉起 `codex exec --skip-git-repo-check -C <wt> -s workspace-write --json -o <out> -`，任务书走 stdin，结果从 `-o` 文件读；超时/取消杀进程组；Codex 配置在 `~/.codex/config.toml`（base_url 指向子代理模型服务）
  - `api`：OpenAI 兼容 `POST {baseUrl}/chat/completions`（`subagent.baseUrl` / `subagent.model` / 环境变量 `apiKeyEnv`，默认 `SUBAGENT_API_KEY`），自研工具循环（list_files / read_file / write_file / edit_file / run_command）
  - 两者都限独立 git worktree（分支 `subagent/<taskId>`，`data/users/<uid>/subagents/worktrees/`，记录 baseCommit），完成后自动 commit 并按 `baseCommit..HEAD` 统计 diffStat / changedFiles
- 任务存储：`data/users/<uid>/subagents/<taskId>.json` + `<taskId>.log.jsonl`
- 失败语义：401/402/403/429 或余额类 → `quota_exhausted`（主模型退化为自己做）；未配置 → `SUBAGENT_NOT_CONFIGURED`；路径越界 / 受保护文件（.env、credentials、*.pem/key）拦截；危险命令拦截
- 工具：`subagent.dispatch / status / review / cancel`（ownerOnly）；系统提示在存在 `subagent.dispatch` 时注入「## 子代理」路由指引（代码修改派子代理、日常任务自己做、没额度退化）
- 自动驾驶员（`service/core/subagent-autopilot.mjs`，事件驱动、不靠定时 AI 轮询）：终态事件经 `subagent.setTerminalHandler(onTerminal)` 钩子触发——① auto-evolve 任务成功合并后自动续派下一单（仍受自检优先闸门与额度停机约束；有续派冷却，默认 30 分钟一次，`subagent.autopilotIntervalMinutes` 可调，0 为不冷却；每日开始时间默认 09:00，`subagent.autopilotStartHour` 可调，未到点不续派并顺延到点，另由 `SubagentAutopilot.start()` 每天到点在代码层触发首单）；② 任务 `quota_exhausted`（含 Codex `--json` 错误事件里的额度/鉴权失败）→ 代码层写 `workspace/auto-evolve-state.json` 的 `quotaExhausted=true`，当天 auto-evolve 派单直接被 `dispatch()` 拦下（跨天自动失效）；③ 任意非成功终态 → 唤醒 Polaris 一个内部回合按看门狗流程处理，同一 `taskId+终态` 只唤醒一次（记录在 `workspace/subagent-autopilot-state.json`）。
- Codex `--json` 输出的 `{"type":"error"}` / `turn.failed` 事件会汇总进退出尾巴一起做额度/鉴权判定，不再因为 stderr 为空漏识别。
- 冒烟：`scripts/smoke-subagent.mjs`、`scripts/smoke-subagent-autopilot.mjs`

### 3.9 审批（service/core/approvals.mjs）

```js
const { approval, wait } = approvals.create({ userId, runId, tool, args })
const decision = await wait       // { approved, reason }
approvals.decide(userId, approvalId, approve)
approvals.list(userId)            // 待审批（内存等待中）
approvals.recent(userId, limit)   // 最近记录（含已结束，新的在前）
approvals.recoverOnBoot()         // 启动恢复：遗留 pending → expired
approvals.isToolApproved(userId, tool)  // 该用户是否已「审批一次」记住该工具
approvals.approveTool(userId, tool, meta)
approvals.revokeTool(userId, tool)
approvals.listApprovedTools(userId)
```

`agent.requireApprovalTools` 里列出的工具执行前会挂起；超时按拒绝处理。
审批记录落盘 `data/users/<uid>/approvals.json`（`pending|approved|denied|expired` + `resolution`）；服务重启后 `recoverOnBoot()` 把遗留 pending 标 `expired`（`resolution=SERVICE_RESTART`），往会话写一条 system 提示并投递 `approval-expired`；`GET /api/approvals` 返回 `{ approvals, recent }`。

**审批一次记忆**：同意过的工具记入 `data/users/<uid>/approved-tools.json`，同一用户后续调用同一工具免审批（custom 与 SDK 两条工具循环都先查 `isToolApproved`）；拒绝不记。免审批列表：`GET /api/approvals/allowlist`，撤销：`DELETE /api/approvals/allowlist/<tool>`。

### 3.10 文件 / 用量

```js
files.saveInbound(userId, { name, buffer, mime })
files.saveOutbound(userId, { name, buffer, mime })
files.saveGenerated(userId, { name, buffer, mime })   // 服务端生成的媒体，不受上传大小上限约束
files.get/list/archiveOutbound/cleanup
usageStore.record(userId, { runId, messageId, model, usage })
usageStore.summary(userId, { month })
```

App v1 用量汇总、消息列表与单轮明细按 `app/usage` 中的月份文件读取记录；目录缺失表示尚无用量并返回空结果，其余目录读取故障返回 HTTP 500，避免把存储故障报告成零用量。

### 3.11 Supervisor ↔ 服务控制（drain）

服务启动时连接 supervisor 的本地 socket：

```
service → supervisor: { type:'svc.hello', pid, version, protocol }
service → supervisor: { type:'svc.heartbeat', activeRuns, draining }
supervisor → service: { type:'svc.request', id, method:'svc.drain', params:{deadlineMs} }
service → supervisor: { type:'svc.response', id, ok, data:{drained, activeRuns, timeout?} }
```

- 服务收到 drain：`runtime.draining=true`，停止调度器/任务租约，拒绝新回合；等待 `activeRuns=0` 或超时
- supervisor 在 `restart/deploy/stop` 前调用 drain，最多等 `deploy.drainTimeoutMs`（默认 60s），超时强制 SIGTERM
- 没有服务控制连接时（旧版本/独立运行），跳过 drain，直接 SIGTERM

### 3.12 数据迁移 / Release 校验

```js
runMigrations(dataDir)          // service/core/migrate.mjs
computeTreeHash(releaseDir)     // core/release.mjs（核心自带；不依赖 packages/shared）
```

- `data/schema.json` 记录 `schemaVersion` 与已应用迁移；升级前备份到 `data/backups/pre-migrate-*`
- 核心自带 `core/build-release.mjs`（`--source <源码目录> [输出目录]`）生成 `manifest.json`（含 `treeHash`），release 不含 `core/` 与 `scripts/`；supervisor 部署前用 `core/preflight.mjs` 预检并校验 treeHash，不一致拒绝
- 手动迁移：`node scripts/migrate.mjs --data <data目录>`
- 部署来源（`core/deploy-source.mjs`）：`fetchGitRelease({ repo, ref, channel, root, coreDir })`（clone → package-lock 变化时 `npm ci --omit=dev` → 用核心 `core/build-release.mjs --source <clone>` 构建，不执行被部署仓库里的构建脚本）与 `fetchArtifactRelease({ url, sha256 })`（下载 → sha256 校验 → 解包找 release）
  - supervisor 控制口：`deployFromGit { ref?, channel? }`、`deployFromArtifact { url, sha256? }` → 产物交给现有 `deploy(dir)`（manifest treeHash 校验 → 预检 → 切换 → 健康检查/失败回滚）
  - 通道映射：`deploy.channel=latest → main`、`stable → stable`，显式 `ref`（分支/tag）优先；`deploy.repo` 可配仓库地址
  - 部署成功后按 `deploy.keepReleases` 清理旧 release（保留 current/previous 及最近 N 个）
  - `scripts/build-release.mjs`、`scripts/preflight.mjs`、`scripts/deploy-source.mjs` 仅保留兼容转发，实现都在 `core/`

### 3.13 自更新（`service/core/self-update.mjs`，两层边界）

**两层**：不可变核心（项目根 `supervisor.mjs` / `polaris.mjs` / `core/` / `scripts/` / 配置 / `data` / `releases` / `logs`，部署机额外用 systemd `ReadOnlyPaths` 锁成只读）＋ 可进化外层（源码工作区 `workspace`：`service/`、`packages/`、`web/`、`docs/`）。release 只是外层的构建产物，只由 supervisor 切换/回滚，从不包含核心。

- 目录解析 `resolveSelfUpdatePaths({ releaseRoot, config })`：
  - `workspace`：`POLARIS_SOURCE_DIR` > `selfUpdate.workspace` > 自动（仓库根直接运行时用仓库根；部署机 release 运行时用 `<项目根>/src`）
  - `coreDir`：`<项目根>/core`（核心构建脚本只读调用，不执行工作区里的构建脚本）
- 工具（local，登记在 `tools.mjs`，全部 `ownerOnly: true`，非 owner 调用报 `AUTH_FORBIDDEN`；ctx.role 由 `conversation.mjs` 经 `auth.getUserById` 注入，custom/SDK 两条链路一致）：
  - `self.status` / `self.check` / `self.list` / `self.read`：只读；`self.check` 在 workspace 用 `git ls-remote` 看远端分支是否领先本地
  - `self.write`：改工作区源码，只允许 `service/`、`packages/`、`web/`、`docs/`；`core/`、`scripts/`、`supervisor.mjs`、`polaris.mjs`、`package.json`、`polaris.config.json`、`.env`、`data/`、`releases/`、`logs/`、`config/` 拒绝写入；安全层只读名单 `service/auth.mjs`、`service/core/approvals.mjs`、`service/core/self-update.mjs` 拒绝写入；支持 `expectedHash` 乐观锁
  - `self.update`：`action=deploy|rollback`、`mode=local|git`、`ref`（mode=git 不传 ref 时默认用工作区当前分支）；`self.write` 与 `self.update` 带内置 `approval: true`，即使没写进 `agent.requireApprovalTools` 也强制走审批（`tools.requiresApproval` 在 custom 与 SDK 两条工具循环里都生效）
- 生效链路：`mode=local` → 核心 `core/build-release.mjs --source <workspace>`（内含 preflight）→ supervisor `deploy(dir)`（manifest treeHash 校验 → 预检 → `svc.drain` → 重启 → 健康检查 → 失败自动回滚）；`mode=git` → supervisor `deployFromGit { ref }`（核心自带构建；ref 缺省取工作区当前分支，不落到配置的 stable 通道）；`rollback` → supervisor `rollback`
- 时机：在对话回合里调用 `self.update` 时不在回合中间部署，挂到 `conversation.onRunFinished(runId)` 上，等本轮回复落盘、`activeRuns=0` 后再调 supervisor（对应 Jarvis restart 工具等当前回合结束再重启）
- 记录：更新前写 `data/self-update.json` 的 `pending`；新版本重启后 `reconcileOnBoot()` 读取 `data/events.jsonl` 的 `deploy_ok / deploy_failed / deploy_rollback / rollback` 归档成 `last`
- 边界：核心（`core/`、supervisor、scripts、配置）只读且不随 release 发布；`self.write` 拒绝核心与安全层；部署机 systemd 单元用 `ReadOnlyPaths` 对核心文件做系统层只读兜底

---

## 4. 协议与事件

### 4.1 WS `/ws/client`

认证：首条 `{ type:'auth', token }`。

客户端 → 服务端：

| 消息 | 字段 | 说明 |
|---|---|---|
| `client_hello` | `clientId`, `protocol` | 连接标识 |
| `chat.send` | `requestId`, `messageId`, `text`, `sourceDevice?`, `sessionId?` | 发消息 |
| `message.since` | `lastSeq`, `sessionId?` | 增量补拉 |
| `session.current` | `sessionId?` | 当前会话 + 最近 80 条 |
| `session.set_default_device` | `sessionId?`, `deviceId` | 设置默认执行设备 |
| `device.list` | — | 设备列表 |
| `approval.decision` | `approvalId`, `approve` | 审批决策 |
| `command` | `callId`, `tool`, `args`, `target?` | 直接调设备工具（CLI 兼容） |
| `exec.start/write/cancel/status` | 见协议 | 长时执行 |

服务端 → 客户端：

| 事件 | 字段 | 说明 |
|---|---|---|
| `auth_ok` | `userId`, `username`, `role` | 认证成功 |
| `welcome` | `server`, `protocol`, `clientId` | 欢迎 |
| `session.current` | `session`, `messages` | 会话快照 |
| `chat.ack` | `requestId`, `messageId`, `sessionId` | 已接收 |
| `turn.started` | `runId`, `sessionId`, `message` | 回合开始 |
| `text.delta` | `runId`, `text` | 文本增量 |
| `tool.call` | `callId`, `name`, `args` | 工具开始 |
| `tool.result` | `callId`, `ok`, `summary/error` | 工具结束 |
| `turn.finished` | `runId`, `message`, `usage`, `elapsedMs` | 回合完成 |
| `turn.failed` | `runId`, `error` | 回合失败 |
| `message.page` | `messages`, `lastSeq` | 增量补拉结果 |
| `device_list` | `devices` | 设备变化 |
| `approval.request` | `runId`, `approval` | 工具等待审批 |
| `approval.decision` | `approval` | 审批结果 |
| `delivery` | `delivery` | 离线/在线通知 |
| `task.created/running/finished/failed/cancelled` | `task` | 后台任务状态 |
| `error` | `error` | 统一错误信封 |

### 4.2 WS `/ws/device`

认证：`auth`（设备令牌）→ `hello`（deviceId/name/caps/platform/protocol）→ 心跳 10s。

- 服务端 → 设备：`call`、`exec.start/write/cancel/status`
- 设备 → 服务端：`device_event`（通知监听 / 短信到达上报：`{ type:"device_event", id, kind, package, app, title, text, at }`）
- 设备 → 服务端：`result`、`exec.started/stdout/stderr/exit/status`

### 4.3 REST

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 健康检查（无敏感信息） |
| GET | `/api/version` | 协议/服务版本 |
| GET | `/` `/app.js` `/style.css` | PC Web 控制台 |
| POST | `/api/setup` | 初始化 owner（仅本机） |
| POST | `/api/register` | 邀请码注册 |
| POST | `/api/invites` | owner 创建邀请码 |
| POST | `/api/login` / `/api/logout` | 登录/登出 |
| GET | `/api/me` | 当前用户 |
| POST | `/api/pair/init` | 设备发起配对 |
| GET | `/api/pair/status?pairId=` | 设备轮询 |
| POST | `/api/pair/claim` | 用户批准配对 |
| GET | `/api/devices` | 设备列表（在线 + 已配对） |
| GET | `/api/session/current` | 会话快照 |
| PATCH | `/api/session` | 设置默认设备 |
| GET | `/api/session/history` | 历史消息（afterSeq/limit） |
| POST | `/api/session/send` | 同步发消息（调试/CLI） |
| GET | `/api/runs` | Run 列表 |
| GET | `/api/runs/:id` | Run 详情 + 事件 |
| POST | `/api/runs/:id/cancel` | 取消 Run |
| GET/POST | `/api/tasks` | 任务列表/创建 |
| GET | `/api/tasks/:id` | 任务详情 |
| POST | `/api/tasks/:id/cancel` | 取消任务 |
| GET/POST | `/api/schedules` | 日程列表/创建 |
| PATCH/DELETE | `/api/schedules/:id` | 修改/删除日程 |
| POST | `/api/schedules/:id/done` `/cancel` | 完成/取消日程 |
| GET/POST | `/api/cron` | 定时任务列表/创建 |
| PATCH/DELETE | `/api/cron/:id` | 修改/删除定时任务 |
| GET | `/api/approvals` | 待审批列表 |
| POST | `/api/approvals/:id/decision` | 审批决策 |
| GET | `/api/delivery` | 投递记录 |
| POST | `/api/delivery/flush` | 主动补发 |
| GET | `/api/usage?month=` | 用量汇总 |
| GET/POST | `/api/files` | 文件列表/上传 |
| GET | `/api/files/:id/download` | 下载 |
| POST | `/api/files/:id/archive` | 归档出站文件 |
| GET/PUT | `/api/persona` | 人设读取/保存 |
| GET/PUT | `/api/settings` | 设置读取/保存 |
| GET/POST | `/api/memory` | 记忆读取/写入 |
| DELETE | `/api/memory/:id` | 删除记忆 |

响应统一信封：成功 `{ ok:true, data }`；失败 `{ ok:false, error:{ code,message,details?,retryable?,traceId? } }`。

### 4.4 Jarvis App v1 适配（`/app/` 前端专用）

`/app/` 前端拷贝自 Jarvis App（`packages/tianquan/web/`），请求 `/api/v1/*` 与 `/ws`。
适配层在 `service/compat/`，只读/写 Polaris core 服务，**不改变上面 4.1–4.3 的原生协议**。
v1 的失败响应是 `{ ok:false, error:<文案> }`（前端直接显示 `error` 字符串），成功时字段铺在顶层。

**WS `/ws?token=<token>&device=<deviceId>`**（浏览器 WS 不能带 header，token 放 query；无效 token 以 4401 关闭）

- 服务端 → 客户端：`hello {clientId, owner}`、`turn_status {state: thinking|tool|writing|done, tool?, since?}`、
  `approval_request {approval}`、`assistant {id, text, timestamp, tag?, cronSummary?}`、`error {text}`、
  `file {id, fileName, mime, kind, isImage, size, url, timestamp}`（语音回复 / 工具生成的图片·语音·视频）
- 客户端 → 服务端：`ping` → `pong`；发消息、审批决策走 REST
- 实现：进程内 `events.on(userId)` 订阅 EventHub（不注册进 `clients`，不影响原生 `delivery` 投递语义），
  把 `turn.started/tool.call/tool.result/text.delta/approval.request/turn.finished/turn.failed/voice.reply/media.delivered` 翻成上面的 v1 事件；
  `turn.finished` 的助手消息以 `assistant` 整段下发（v1 前端不做 delta 渲染）

**REST `/api/v1/*` 路由**

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/auth/login` `/register` `/logout` | 登录返回 `tokenId`；注册需邀请码（`invite`/`code`） |
| GET/PUT | `/api/v1/me` | 当前用户（`owner`、`nickname`、`testMode`）；PUT 改昵称 |
| GET | `/api/v1/session/current` | 最近 80 条（过滤 tool 消息）+ `cursor`、`oldestSeq`、`hasMore`、`running`、`owner` |
| GET | `/api/v1/session/history?before=&limit=` | 更早消息（`seq < before`） |
| GET | `/api/v1/sync?after=&limit=` | 增量同步（`seq > after`）+ `cursor` |
| POST | `/api/v1/session/message` | `{text, attachmentIds, clientMessageId}` → `conversation.runTurn`（`clientMessageId` 作 `messageId` 幂等） |
| POST | `/api/v1/session/interrupt` | 打断当前用户进行中的回合（无进行中 → 409） |
| POST | `/api/v1/session/compact` `/api/v1/read`、GET `/api/v1/context` | 压缩明确报不支持；已读 no-op；上下文返回 `null` |
| POST | `/api/v1/upload`、GET `/api/v1/media/:id`、`/api/file/:id`、`/api/v1/file/:id/preview` | 附件上传（`X-File-Name`；保留 `Content-Type`，缺失/octet-stream 按扩展名推断）与媒体读取（header 或 query token；支持 Range 206） |
| GET/PUT | `/api/v1/settings`、GET/PUT `/api/v1/persona`、GET `/api/v1/mood`、GET `/api/v1/devices`、GET `/api/v1/app/version` | 设置/人设读写同 core 文件；心情中性值；设备并入配对表与在线表 |
| GET | `/api/v1/admin/approvals`、POST `/api/v1/admin/approvals/:id/decide` | 待审批列表与决策（`decision: allow|deny`） |
| GET | `/api/v1/tasks`、POST `/api/v1/schedules`、PUT/DELETE `/api/v1/schedules/:id`、POST `/api/v1/crons`、PUT/DELETE `/api/v1/crons/:id`、GET `/api/v1/crons/:id/archive` | 应用页：日程与定时任务（v1 的 `{hour,minute}` / `{dayOfWeek,hour,minute}` 映射到 Polaris 的 daily/weekly/every；`at`/`idleHours`/`dayOfMonth` 明确报不支持） |
| GET | `/api/v1/ledger` | 空月（Polaris 暂无账本） |
| GET/PUT | `/api/v1/usage/pricing`、GET `/api/v1/usage/summary` `/messages` `/message` | 由 `usage-store` 按月文件聚合；价格存 `app/pricing.json`（按每 1M token，CNY/USD） |
| GET/PUT | `/api/v1/tools`、`/api/v1/tools/:id` | 工具目录（内置 + 用户工具 + 外接工具；`q` 搜索；`GET :id` 带 `config` / `hasSecrets`，密钥只返回是否已配置）；`PUT :id` 启停（每用户）、保存用户工具配置/密钥（`configFields` 里的 secret 只写不回显）；待接入 400、改外接配置 403 |

未覆盖（前端会显示空/弱化）：上下文彩条、压缩上下文、网页管理模型、账本、定时任务一次性/空闲/每月规则。

**安卓原生端（`packages/tianquan/android`）也打这套 v1 接口**：登录 `/api/v1/auth/login`、WS `/ws?token=`、发消息 `/api/v1/session/message`、`turn_status` 状态气泡 + `assistant` 整段回复；日程/定时/审批/用量均用 v1 路由。v1 没有对应能力的仍走北极星原生接口：设备配对 `/api/pair/*`、后台任务 `/api/tasks`（载荷在 `data` 里）。`/ws` 额外转发 `delivery` / `task.*` 通知事件（`/app/` 前端忽略未知类型，安卓 `NotifyService` 用它们发系统通知）；`EventHub.hasClients` 同时计入 listeners，保证只有 v1 连接在线时 `scheduler.flush` 的离线投递补发照常生效。

---

## 5. 数据布局

```
data/
  schema.json               # { schemaVersion, applied[] }
  auth/
    users.json              # scrypt 密码哈希
    sessions.json           # 会话令牌哈希
    device-tokens.json      # 设备令牌哈希
    pairings.json           # 配对记录
  users/<uid>/
    sessions/
      index.json
      default.json          # 会话 meta（seq/agentSessionId/defaultDeviceId）
      default.messages.jsonl
    memory/long-term.jsonl
    persona.md
    devices.json
    runs/<runId>.json / <runId>.events.jsonl
    tasks/<taskId>.json
    schedules.json
    cron.json
    cron-history.md       # 定时任务运行摘要
    cron-archive.jsonl    # 定时任务完整请求/响应留档
    cron-last.json        # （预留）每任务最近一次结果
    日程历史.md            # 日程归档超限的完整记录
    state.json            # 心情状态机（mood/energy/affection/事件）
    user-context.json     # 主人状态（位置/活动/作息）
    delivery.json
    files/{index.json,inbox,outbox,sent,screenshots}/
    app/{settings.json,models.json,tools.json,ledger.json,usage/}   # tools.json: 每用户启停/配置/密钥（0600）；ledger.json: 账本（entries/recentEvents/budget/lastBriefMonth）
    notes/                # 每用户笔记（tasks.md / schedule.md / <tag>.md）
    stickers/             # 个人表情库（index.json + sb_*.png，永久保留）
    files/video-frames/   # 视频理解抽帧（7 天 / 最近 30 批清理）
  shared-stickers/        # 家庭共享表情库（所有用户可读）
  tools/<ownerId>/<name>/{manifest.json,index.mjs}      # 用户工具（全局可用；按创建者分目录）
  external-tools.json       # 外接工具定义覆盖/新增（0600，可能含密钥）
  state.json                # supervisor 当前 release
  events.jsonl              # supervisor 事件
logs/
  supervisor.log
  service.log
```

- 消息 append-only；修正历史用新消息，不原地改
- 原子 JSON 写入：临时文件 + rename
- 所有路径按 `userId` 隔离
- **配置与数据固定在稳定根目录**（`POLARIS_CONFIG` 所在目录），release 目录只放代码；部署切换 release 不会换数据目录
- supervisor 启动子进程时注入 `POLARIS_CONFIG=<稳定根>/polaris.config.json`

---

## 6. 配置

- 主配置：`polaris.config.json`（模板 `polaris.config.example.json`）
- 环境变量：`POLARIS_CONFIG` 指定配置路径；模型 Key 用 `model.apiKeyEnv` 指向的环境变量
- 校验：`packages/shared/config.mjs`；启动失败抛 `DEPLOY_CONFIG_INVALID`
- 默认 `agent.engine=sdk`；如果 `model.provider != anthropic` 会自动回退到 custom 引擎
- SDK（Claude Code）示例：

```json
"agent": { "engine": "sdk" },
"model": {
  "provider": "anthropic",
  "baseUrl": "https://api.example.com/anthropic",
  "model": "your-model",
  "apiKeyEnv": "POLARIS_MODEL_KEY"
}
```

- 离线/OpenAI 兼容：`agent.engine=custom`，`model.provider=mock|openai|anthropic`
- `model.provider=mock` 时不调用外部模型，用于冒烟
- `model.stream`（默认 `true`）：custom 引擎 SSE 真流式；`false` 回退整段响应 + 120 字切块
- `scheduler.timezone`：IANA 时区名（默认 `Asia/Shanghai`），无时区本地时间与 daily/weekly 定时都按它解释
- `subagent`：子代理配置（`enabled` / `executor` 默认 `codex` / `codexBin` 默认 `codex` / `baseUrl` / `model` / `apiKeyEnv` 默认 `SUBAGENT_API_KEY` / `maxConcurrent` 默认 2 / `timeoutMs` 默认 1800000 / `maxToolCalls` 默认 60 / `autoReview` `autoMerge` `notify` 默认 true / `reviewerProfile` 可选 / `profiles` 多档位且支持 `role` / `threadIdleMinutes` 默认 120 / `cleanupHour` 默认 4）；API Key 只从环境变量读
- `deploy.repo`：git 部署仓库地址（默认 `https://github.com/xiaoliuliutj/polaris.git`）；`deploy.channel`：`latest`→main、`stable`→stable；`deploy.keepReleases`：保留 release 数

---

## 7. 开发与运行

### 7.1 启动

```bash
node polaris.mjs start          # 后台 supervisor + service
node polaris.mjs status
node polaris.mjs logs 100
node polaris.mjs stop
```

### 7.2 初始化与聊天

```bash
node packages/tianquan/cli.mjs setup owner <密码>
node packages/tianquan/cli.mjs chat "你好"
node packages/tianquan/cli.mjs history 20
node packages/tianquan/cli.mjs memory add fact "用户在测试 Polaris"

# 多用户
node packages/tianquan/cli.mjs invite user 24
node packages/tianquan/cli.mjs register <邀请码> member1 <密码>

# 日程 / 定时任务 / 任务 / 审批
node packages/tianquan/cli.mjs schedule add "开会" "2026-12-04 10:00" 10
node packages/tianquan/cli.mjs schedule
node packages/tianquan/cli.mjs cron add daily-check daily 9 0 "检查今日安排"
node packages/tianquan/cli.mjs cron
node packages/tianquan/cli.mjs task create "整理今天的待办"
node packages/tianquan/cli.mjs task
node packages/tianquan/cli.mjs delivery
node packages/tianquan/cli.mjs approvals
node packages/tianquan/cli.mjs approvals approve <approvalId>
```

### 7.3 配对 Tianji

```bash
# 终端 A
TIANJI_WORKSPACE="E:/polaris/test-workspace" node packages/tianji/index.mjs

# 终端 B（用打印出的配对码）
node packages/tianquan/cli.mjs pair <配对码>
node packages/tianquan/cli.mjs devices

# 工具 / 执行
node packages/tianquan/cli.mjs echo hello
node packages/tianquan/cli.mjs fs.write hello.txt "hi"
node packages/tianquan/cli.mjs fs.read hello.txt
node packages/tianquan/cli.mjs exec "node -e \"console.log(1)\""
```

### 7.4 检查

```bash
node scripts/preflight.mjs        # 语法/配置/入口
node scripts/smoke.mjs            # 会话/记忆/多用户/用量/Web
node scripts/smoke-device.mjs     # Tianji 配对 + 工具调用
node scripts/smoke-scheduler.mjs  # 日程/定时任务/Run/Task
node scripts/smoke-scheduler-tz.mjs # 时区（scheduler.timezone 生效）
node scripts/smoke-approval.mjs   # 工具审批
node scripts/smoke-approval-restart.mjs # 审批持久化（重启恢复）
node scripts/smoke-files.mjs      # 文件上传/下载/生成
node scripts/smoke-locks.mjs      # 工作区写锁
node scripts/smoke-promote.mjs    # Run 转后台 + 任务恢复
node scripts/smoke-model-stream.mjs # custom 引擎 SSE 真流式（SSE 解析 + WS text.delta）
node scripts/smoke-deploy-source.mjs # 部署来源 git / artifact（clone+build / 下载校验解包）
node scripts/smoke-sdk.mjs        # Claude Code SDK 真实链路（有 Anthropic 兼容环境才跑）
```

当前冒烟结果：`smoke` 15/15、`smoke-device` 7/7、`smoke-scheduler` 11/11、`smoke-scheduler-tz` 15/15、`smoke-approval` 6/6、`smoke-approval-restart` 12/12、`smoke-files` 6/6、`smoke-locks` 6/6、`smoke-promote` 12/12、`smoke-model-stream` 20/20、`smoke-deploy-source` 7/7、`smoke-sdk` 8/8（有模型环境时）。

### 7.5 构建 release / 部署 / 回滚

```bash
node scripts/build-release.mjs            # 输出 dist/polaris-<version>
node polaris.mjs deploy dist/polaris-<version>
node polaris.mjs deploy-git [ref]         # 从 git 拉取构建并部署（默认按 deploy.channel；ref 可为分支/tag）
node polaris.mjs deploy-artifact <url> [sha256]  # 下载 artifact（.tar.gz）并部署
node polaris.mjs rollback
```

`deploy` 会先校验 `manifest.json` 的 `treeHash`、再跑预检；失败拒绝切换。当前 release 目录约定：包含 `service/index.mjs` 的目录。

已实测：部署到 `releases/<id>` 后会话数据不丢；回滚到 `.` 后仍可继续聊天。
注意：修改 `supervisor.mjs` 本身后，需要 `node polaris.mjs stop && start` 才会加载新代码；修改 `service/` 只需 `restart`。

### 7.6 Jarvis 数据迁移

```bash
# 先 dry-run 看数量
node scripts/import-jarvis.mjs --src "E:/Jarvis/userdata/user_1efb13a1ec" --data "E:/polaris/data" --user owner --dry-run

# 确认后执行（默认拒绝覆盖已有会话，--force 覆盖；会先备份目标）
node scripts/import-jarvis.mjs --src "E:/Jarvis/userdata/user_1efb13a1ec" --data "E:/polaris/data" --user owner
```

不迁移：模型 Key/凭证（避免密钥进新库）、临时日志。

---

## 8. 扩展指南

### 8.1 新增模型 provider

1. 在 `service/core/model.mjs` 写 adapter，实现 `complete`
2. 在 `createModelClient` 加分支
3. `config.model.provider` 增加枚举值 + 校验
4. 更新本文 §3.1、§6

### 8.2 新增设备工具

1. `service/core/tools.mjs` 的 `DEVICE_TOOLS` 加 schema
2. `packages/tianji/tools.mjs` 的 `handleTool` 加实现
3. `TIANJI_CAPS` 加能力名（Android 端同理在 `caps` 上报）
4. 更新本文 §3.2、§4.2

### 8.3 新增客户端事件

1. `packages/shared/protocol.mjs` 的 `MSG` 加消息名
2. 服务端 emit 处加事件
3. Android `PolarisApp.kt` 的事件 `when` 加分支
4. 更新本文 §4.1

### 8.4 新增 Android 页面

1. `ui/` 下新建 Compose Screen
2. `PolarisApp.kt` 加导航状态
3. 网络调用走 `PolarisClient`，不直接持有 OkHttp
4. 更新本文 §1 与变更记录

### 8.5 新增 REST 接口

1. `service/http-api.mjs` 加路由
2. 复用 `okEnvelope` / `errorEnvelope`
3. CLI 或 Android 端接
4. 更新本文 §4.3

---

## 9. 已知限制 / 未实现（按优先级）

1. **Task 跨设备续跑未实现**：租约心跳、promote、手动恢复已有；跨设备步骤级恢复、pause/resume 没有（resume 目前从 prompt 重新执行）。路线图：B1。
2. **系统任务自进化（selfmod）未实现**：自己改自己目前走手工分支 + 合并 + 部署，没有 selfmod 任务卡与自动回滚。路线图：B2。
3. **云端部署仍是 HTTP 明文测试期**：HTTPS/TLS 与域名未配置，17780 安全组未开（当前走 80 → 本地反代）。
4. **Android 构建在 PC**：云端 2 核 1.8G 编不动，APK 需在天玑 PC 上用 gradle 8.10.2 编译再发布；Android 通知未做前后台去重。真机验收及通知改进见路线图 C1、C2、C4。
5. **子代理界面**：App / 网页只有「子代理运行中 ×N」标志，没有任务列表 / 验收页面；跨任务不共享常驻线程上下文。
6. **实时视频流理解未做**（排在 2027-01-05 日程）；视频理解仅抽帧，不做音频转写；具身外设（摄像头 / 麦克风）方向按 2026-12-28 主人决定先不做了（含流通道预留，见 ROADMAP 暂缓记录）。
7. **写锁粒度**：Agent Run 级持有（Run 结束释放）；直接设备调用按单次操作持有；TTL 60s 兜底。
8. **安全/观测/计费**：按设计暂缓；仅保留令牌、目录隔离、traceId、用量记录。
9. **Supervisor 控制口**：默认走本地 socket（Windows 命名管道 / Unix domain socket），保留 HTTP 127.0.0.1 兼容；旧客户端仍可用。
10. **自定义 skill 为全局共享**：放在服务用户 home 与 data 目录，所有用户共用一套（单用户阶段无影响）。

路线图中其余未完成项（C3 本地持久化等）及所有工作包状态见 [`docs/ROADMAP.md`](ROADMAP.md)；审计与观测看板设计方案见 [`docs/OBSERVABILITY-DESIGN.md`](OBSERVABILITY-DESIGN.md)。

---

## 10. 变更记录

### 2026-12-28 定时任务 hourly/every 支持安静时段（quietHours）

- `service/core/cron-store.mjs`：`hourly`、`every` 的 schedule 支持可选 `quietHours {start,end}`（跨午夜支持，如 23→7 不触发）。
- `service/core/tz.mjs`：`cronNextRun` 计算下次触发时跳过安静时段整点。
- `service/core/tools.mjs`：cron 工具说明补充 `quietHours`。
- `scripts/smoke-scheduler-tz.mjs`：新增 quietHours 归一化与顺延断言（45 项通过）。
- 用途：`context-probe` 改为每小时探测但夜间 23:00–07:00 不生效。

### 2026-12-28 子代理事件驱动自动驾驶员（替代定时轮询）

- 新增 `service/core/subagent-autopilot.mjs`：auto-evolve 成功后代码层自动续派下一单；额度耗尽代码层停机；非成功终态事件唤醒 Polaris（同一终态只唤醒一次）。
- `service/core/subagent.mjs`：新增 `setTerminalHandler` 终态钩子与 `_autoEvolveQuotaStopped` 派单闸门；Codex `--json` 错误事件纳入退出尾巴，额度失败正确识别为 `quota_exhausted`。
- `service/index.mjs`：装配 SubagentAutopilot 并挂到子代理终态事件。
- `scripts/smoke-subagent-autopilot.mjs`：9 项覆盖（额度识别 / 额度停机闸门 / 自动续派 / 闸门不过不派 / 唤醒去重）。
- 验证：`node --check`（subagent、subagent-autopilot、index）、`smoke-subagent` 73 通过、`smoke-subagent-autopilot` 9 通过。
- 定时任务 `auto-evolve-loop`（30 分钟）与 `subagent-watchdog`（10 分钟）已停用，改由事件驱动。

### 2026-12-28 建立按路线图推进的 auto-evolve 流程

- 新增 `docs/ROADMAP.md`，按优先级核对 A1–D3 状态，并为未完成工作包拆出单步 checklist。
- auto-evolve 每轮先从路线图只选一个下一步；无可推进路线图步骤时才回退到实现缺口。
- Task、selfmod、Android 验收等限制增加路线图引用。

### 2026-12-28 区分空用量与目录读取故障

- `service/compat/v1-http.mjs`：用量目录不存在时保持空结果；其它读取错误附带目录上下文并以 HTTP 500 返回。
- `scripts/smoke-app-v1.mjs`：覆盖缺失目录与目录路径异常两种行为。
- 验证：`node --check`、`smoke-app-v1`。

### 2026-12-28 子代理合并对齐、互斥与冲突返工

- `service/core/subagent.mjs`：任务启动与自动合并前将 worktree rebase 到目标分支；按仓库串行化自动合并；冲突和其他合并错误进入统一可恢复返工队列，反馈包含冲突文件与 git 输出，返工后重新验收合并。
- `scripts/smoke-subagent.mjs`：新增分支落后 main 自动对齐、同仓库并发合并互斥、冲突自动返工三项覆盖。
- 验证：`node --check service/core/subagent.mjs`、`node --check scripts/smoke-subagent.mjs`、`node scripts/smoke-subagent.mjs`（71 项通过）。

### 2026-12-28 修复日程完成确认的配置时区偏差

- `service/core/schedule-store.mjs`：完成确认的深夜顺延与“次日 10:00”计算统一使用 `ScheduleStore` 的 `scheduler.timezone`，避免服务器本地时区导致跨时区日程错时。
- `scripts/smoke-scheduler-tz.mjs`：新增 America/New_York 的深夜顺延与次日 10:00 回归断言。
- 验证：`node --check`、`smoke-scheduler-tz`。

### 2026-12-28 修复后台任务取消状态被覆盖

- `service/core/tasks.mjs`：`_finalize` 检查任务是否已被取消，保留 `cancelled` 终态，并避免取消任务产生失败投递。
- `scripts/smoke-promote.mjs`：新增运行中后台任务取消及收尾竞态回归验证。
- 验证：`node --check`、`smoke-promote`。

### 2026-12-28 明确动态回合上下文与用户消息边界

- `service/core/conversation.mjs`：custom 与 SDK 引擎在动态环境信息后加入 `## 用户消息` 分隔标记，避免时间、设备、主人状态等元数据被模型误当成用户输入。
- `service/core/model.mjs`：离线 mock 适配器按该边界提取用户正文，工具冒烟参数与流式回归输出不再混入动态上下文。
- `scripts/smoke-context.mjs`：回归断言按 Polaris 主模型调用筛选，兼容异步心情结算产生的后台模型调用，同时继续验证 handoff 与记忆快照换挡。
- 验证：`node --check`、`smoke-context`、`smoke-model-stream`、`smoke-app-v1`。

### 2026-12-28 修复解压统计跟随符号链接

- `service/core/unzip.mjs`：`countFiles` 改用 `lstatSync`，把符号链接作为叶节点计数，不递归其目标，避免自指链接造成栈溢出及目录外链接导致统计越界。
- `scripts/smoke-extended-tools.mjs`：覆盖自指目录链接与指向解压目录外的链接。
- 验证：`node --check` 与 `smoke:extended-tools`。

### 2026-12-28 修复子代理状态列表忽略 limit

- `service/core/subagent.mjs`：`status` 在未传 `taskId` 时透传并应用 `limit`，保持接口声明与实际返回数量一致。
- `service/core/tools.mjs`：`subagent.status` 工具把调用参数 `limit` 传给服务层。
- `scripts/smoke-subagent.mjs`：新增 `limit=1` 回归断言。
- 验证：`node --check`、`smoke-subagent`。

### 2026-12-28 修复核心列表接口的 limit 边界

- `service/http-api.mjs`：会话历史、Run、Task 列表的 `limit` 统一处理为有限整数，并限制在 1 到接口上限，避免负数或非数字导致结果数量异常。
- `scripts/smoke-promote.mjs`：覆盖三个列表接口的负数与非数字 `limit` 输入。
- 验证：`node --check`、`smoke-promote`。

### 2026-12-28 修复 sent 归档文件无法下载

- `service/core/files.mjs`：`FileStore.get` 按 `sent` 盒子解析 `outbox/sent` 路径，归档文件可继续读取和下载。
- `scripts/smoke-files.mjs`：新增出站文件归档后列表与下载回归验证。
- 验证：`node --check`、`smoke-files`。

### 2026-12-28 App v1 消息长度限制

- `service/compat/v1-http.mjs`：`/api/v1/session/message` 拒绝超过 20000 字符的文本，与 App v1 功能基线一致；`scripts/smoke-app-v1.mjs` 增加超长消息拒绝用例。

### 2026-12-27 图片生成新增 OpenAI 兼容 provider（NeCodeX 中转站）

- `service/core/multimodal.mjs`：新增 `CAPABILITY_PROVIDERS` 注册表（能力 → 支持 provider 列表）；`requireSettings`/`isCapabilityConfigured` 按表校验；图片生成按 `provider` 路由为 `generateDashScopeImage` / `generateOpenAiImage`
- `generateOpenAiImage`：文生图 POST `{baseUrl}/images/generations`（model/prompt/size），图生图 POST `{baseUrl}/images/edits`（multipart：model/prompt/size/image）；响应兼容 `data[0].b64_json` 与 `data[0].url`
- `service/core/tools.mjs`：`image.generate` 描述改为按配置决定模型/通道
- 配置：`config.multimodal.imageGeneration` 改为 `{ provider: "openai", baseUrl: "https://fast.sbbbbbbbbb.xyz/v1", model: "gpt-image-2.6", apiKeyEnv: "SUBAGENT_API_KEY" }`（复用中转站令牌）
- 冒烟 `scripts/smoke-multimodal.mjs` 新增 OpenAI 图片 provider 用例与未配置能力环境隔离（37 项）

### 2026-12-27 心情每回合自动结算 / 子代理线程 worktree 修复 / 自定义 skill 迁移

- 新增 `service/core/mood-judge.mjs`（`JUDGE_SYSTEM`、`judgeMoodDelta`）：每轮交互聊天结束后用现有模型客户端判定本回合心情增量（-1.2~+1.2）与原因，解析失败/异常静默返回 null
- `service/core/state.mjs`：新增 `applyMoodDelta`（结算 wake/energy/drift 后加 delta 并 clamp，写 `lastJudge`，不写 `events`）；`buildStateCard` 增加「最近判定」行；`service/core/conversation.mjs`：`_runCustomTurn` / `_runSdkTurn` 成功收尾处仅交互渠道 fire-and-forget 触发结算（内部渠道不判定、不阻塞回复）
- `service/core/subagent.mjs`：profile 记录 `worktree`；空闲刷新之后若 worktree 与当前任务不一致，清掉旧线程重新起线程（日志 `codex_thread_worktree_reset`），修复 `codex exec resume` 沿用旧 cwd 导致改动写去 `/tmp`、自动验收 reject 返工、前端一直显示「运行中」的问题
- 自定义 Skill 迁移：从旧 Jarvis 用户目录迁移 17 个 skill（109 个文件）到 `~/.claude/skills` 与 `/opt/polaris/data/.claude/skills`；`service/core/agent-sdk.mjs` 增加 `skills: 'all'`，并将 `settingSources` 由 `[]` 改为 `['user']`（空数组会屏蔽自定义 skill 发现）
- 冒烟：`scripts/smoke-state-context.mjs` 54 项、`scripts/smoke-subagent.mjs` 47 项全部通过
- 文档：基线文档 §3.7 补心情结算说明；移除已放弃渠道相关的遗留条目

### 2026-12-27 子代理 v3：worktree 每日清理 / 线程空闲刷新 / 验收重试 / 网页标志（+ 文档补记）

- `subagent.mjs`：`cleanupWorktrees()` + `_maybeDailyCleanup`（`cleanupHour` 默认 4，时区 `scheduler.timezone`，每天一次，状态 `data/subagent-cleanup.json`；`start()` 启动清理定时器）；`threadIdleMinutes` 默认 120，线程空闲自动刷新；`_autoReview` 失败重试 1 次，记录 `auto_review_retry` / `auto_review_failed` 与 `task.autoReview`，通知提示需手动验收
- `service/index.mjs`：`subagent.start()`；配置 `threadIdleMinutes` / `cleanupHour`
- 网页版 `/app/`（`packages/tianquan/web`）：`index.html` + `app.js` 增加与安卓端相同的「子代理运行中 ×N（后台异步，可继续对话）」状态条（处理 `subagent_status` / `subagent_task`）
- 冒烟 `scripts/smoke-subagent.mjs` 47 项（含重试、空闲刷新、清理、4 点调度）
- 文档补记：① 日程完成确认闭环 + 重复询问收敛（2026-12-18：单一 `schedule-confirm` 确认链，4h/12h/24h 上限、代码级闸门）；② 定时任务与日程解耦、主人状态、定时任务上下文隔离与工具分档（2026-11-27 / 2026-12-18 已在 Jarvis / Polaris 落地，文档此前没写全）

### 2026-12-27 子代理 v2：自动验收 / 自动合并 / 完成通知 / 常驻线程 / 多档位 / App 标志

- `service/core/subagent.mjs`：`_afterComplete`（自动验收 pass/reject → 返工 → 自动合并 → delivery 通知 + flush）；`_autoReview`（同款 OpenAI 兼容模型审 diff，JSON verdict）；`_autoMerge`（合并回 repo 当前分支，dirty/冲突记录 merge.error 并 abort）；`profiles` 多子代理档位（`dispatch` 传 `profile`）；Codex 常驻线程（`profiles/<profile>.json` 存 threadId，`codex exec resume --all` 复用）；`postProcessing` 标记防止派单等待提前返回
- `tools.mjs` `subagent.dispatch` 加 `profile` 参数与异步说明；`review` 改 await；`prompt.mjs` 子代理指引更新；`service/index.mjs` 注入 deliveryStore/flush 与 v1-ws 的 subagent；`compat/v1-ws.mjs` 转发 `subagent_task` + 连接补发 `subagent_status`
- 天权 Android 0.1.33（versionCode 34，已发布 app-release）：`PolarisApp.kt` 处理 `subagent_status`/`subagent_task`，`ChatScreen` 顶部「子代理运行中 ×N（后台异步，可继续对话）」状态条
- 云端 Codex 配置 `~/.codex/config.toml` 的 sandbox_mode 改为 workspace-write（写操作限制在工作区，读不受限）
- 冒烟 `scripts/smoke-subagent.mjs` 38 项（含自动验收通过/合并/通知、自动 reject 返工失败、thread resume、profiles 档位）

### 2026-12-27 子代理接入 Codex CLI 执行体

- `service/core/subagent.mjs`：`subagent.executor=codex`（默认）按任务拉起 `codex exec`（`-C` worktree、`-s workspace-write`、`--json`、`-o` 输出文件、stdin 任务书）；取消/超时杀进程组；退出码/额度关键词 → `quota_exhausted`；可回退 `executor=api` 自研工具循环
- worktree 记录 `baseCommit`，完成后按 `baseCommit..HEAD` 统计 commit/diffStat/changedFiles（兼容 Codex 自行 commit）
- 配置 `subagent.executor` / `subagent.codexBin`；云端安装 `@openai/codex`（codex-cli 0.180.0）与 `~/.codex/config.toml`
- 冒烟 `scripts/smoke-subagent.mjs` 用假 codex 脚本覆盖执行/额度/取消（29 项）

### 2026-12-27 子代理骨架（方向五·初始阶段）

- 新增 `service/core/subagent.mjs`（`SubagentService`）：任务队列（默认并发 2）、OpenAI 兼容工具循环、git worktree 隔离（分支 `subagent/<taskId>`）+ 自动 commit/diffStat、超时与取消、`quota_exhausted` / `SUBAGENT_NOT_CONFIGURED` 退化信号、受保护文件与路径越界拦截、危险命令拦截
- `tools.mjs` 注册 `subagent.dispatch / status / review / cancel`（ownerOnly）；`tool-catalog.mjs` 补元数据；`prompt.mjs` 增加「## 子代理」路由指引
- `packages/shared/config.mjs` + `polaris.config.example.json` 新增 `subagent` 配置段（enabled/baseUrl/model/apiKeyEnv/maxConcurrent/timeoutMs/maxToolCalls）
- `service/index.mjs` 接线 SubagentService（drain/shutdown 调 `stop()`）
- 冒烟：`scripts/smoke-subagent.mjs`（23 项）

### 2026-12-27 修复：内部回合 [SILENT] 漏进消息流导致 App 弹空通知

- `conversation.mjs`：静默判断从只对 `channel=scheduler` 扩大到全部内部回合（`INTERNAL_TURN_CHANNELS`：scheduler / task / device-event），输出只有 `[SILENT]` 时不写消息、不返回 message（App 不再收到 `assistant` 事件弹 `[SILENT]` 通知）
- 冒烟 `scripts/smoke-context.mjs` 增加 device-event 静默回合断言（24 项）

### 2026-12-26 批次 4：账本工具 + 自动记账 / 月报 + 安卓被动事件（通知监听 / 短信 device_event）

- 新增 `service/core/notify-ledger.mjs`：解析支付通知/银行短信（金额/方向/商户/渠道/用途分类）、同来源 2 分钟去重、跨来源 5 分钟合并、预算超支每月只提醒一次；手动补录/修改/删除/筛选/预算/月报文本
- 新增 `service/core/ledger-chart.mjs`：@napi-rs/canvas 渲染账单 PNG（分类环形图 + 近 6 月趋势 + 预算进度）
- `tools.mjs` 注册 `ledger` 工具（summary / list / add / update / delete / budget / chart；chart 作为图片消息发回）；`tool-catalog.mjs` 补 `ledger` 元数据
- `packages/shared/protocol.mjs` 新增 `device_event`；`service/channels/device.mjs` 收到 device_event 交给 `onDeviceEvent` 回调
- 新增 `service/core/device-events.mjs`：sms_received / payment_notification → 自动记账（投递出行/预算提醒）；ticket_notification → 对话回合自动建行程提醒；email_notification → 对话回合检查新邮件（[SILENT] 不投递）
- `scheduler.mjs` 新增 `checkLedgerMonthlyBrief`：每月 1 号 10:00 后发上月账本月报（delivery kind=ledger-monthly；lastBriefMonth 防重复；上月没账目跳过）
- `external-tools.mjs`：`android_app_status` 接入（available:true，设备工具 android.app.status）
- 天权安卓 0.1.20（versionCode 21）：新增 `DeviceEventNotificationListener`（票务/邮件/支付通知监听）、`SmsPushReceiver`（短信到达）、`DeviceEvents` 队列（断线留存、hello_ack 补发）；`DeviceClient.sendDeviceEvent` + `android.app.status`；设置页显示通知使用权/短信权限状态并可申请短信权限；DeviceClient 合并为应用级单实例
- 冒烟：`scripts/smoke-notify-ledger.mjs` 51 项；`smoke-tools-manage` / `smoke-app-v1` 随 android_app_status 接入更新断言

### 2026-12-26 部署与字体修复（批次 3 收尾）

- `core/deploy-source.mjs`：`package-lock.json` 变化执行 `npm ci` 前，把源码 `package.json` 同步到稳定根目录（此前只同步 lock，新增依赖不会安装）
- `file-writers/pdf.mjs`：PDF 中文字体优先单字体 OTF（`/opt/polaris/fonts/NotoSansCJKsc-Regular.otf`，从 Noto CJK TTC 提取；pdfkit 不支持 TTC 集合）；没有可用 CJK 字体时，中日韩文字内容明确报错，纯英文内容仍可用 Helvetica
- 云端：安装 `google-noto-sans-cjk-ttc-fonts` 并提取 SC 单字体；rpmfusion 阿里云镜像安装 ffmpeg/ffprobe；`npm ci` 补装批次 3 依赖

### 2026-12-26 批次 3：扩展系统工具（天气 / 高德 / 日历节日 / 笔记 / 文件生成 / 表情包 / 图片·视频理解 / 解压 / 读 Word / 邮件 / PC 桌面工具）

- 新增 `weather.mjs`（Open-Meteo，中英文地名，实时 + 1~7 天预报）、`calendar.mjs`（cn_calendar 多镜像容错 + 离线降级；festival_query 20 国公共假日 + 国际纪念日）
- 新增 `notes.mjs`：`data/users/<uid>/notes/`（tasks.md / schedule.md / <tag>.md）；工具 `notes.add / notes.read / notes.task_done`
- 新增 `file-writers/`（txt/md/docx/xlsx/pdf；docx→docx、xlsx→xlsx、pdf→pdfkit；PDF 字体按 POLARIS_PDF_FONT → Linux Noto CJK/文泉驿 → Windows 黑体/雅黑 查找）；工具 `file_builder` 生成后作为文件附件消息发给用户
- 2026-12-28 PDF 字体缺失处理：`pdf.mjs` 仅在内容不含中日韩文字时回退 Helvetica；含中日韩文字但未找到可用 CJK 字体时返回清晰错误，`smoke-extended-tools.mjs` 覆盖两种情况
- 新增 `word-reader.mjs`（mammoth；工具 `read_word`）、`unzip.mjs`（7zip-min；工具 `unzip_file`，仅限用户目录）
- 新增 `sticker-library.mjs` + `abstract-image.mjs`：个人表情库 + 家庭共享库（疑似个人信息强制私有）；工具 `abstract_image`（generate/list/send/unshare，generate 仅主人）
- 新增 `amap.mjs`（regeo/poi/route/traffic/weather/setup，支持数字签名；每用户工具配置或 env）、`email.mjs`（imapflow + mailparser：list/search/read/setup）
- 多模态：`multimodal.understandImages`（多图请求）；新增 `video-understanding.mjs`（ffprobe 元数据 + ffmpeg 抽帧 + 视频理解模型；对话入站视频附件自动理解）；工具 `image_understand` / `video_understand`
- 工具注册：`_resolveUserFile`（fileId / 用户目录 path，越界拒绝）；`_postProcessDeviceMedia`（设备截图 `imageBase64` → 用户文件 + 图片消息，返回 fileId 给 image_understand）；`BUILTIN_TOOL_META` 支持内置工具 `configFields`（amap / email 可在设置页配置）
- 天玑 PC 执行器新增桌面工具（仅 owner）：`screenshot`（PowerShell 截屏）、`mouse_control` / `keyboard_control` / `input_session`（迁移 Jarvis win32-input：SendInput + Esc 中止 + 浮标 + 控制会话守护进程）、`browser_control`（playwright-core 持久化 profile，Windows 优先系统 Edge）
- 依赖：新增 docx、xlsx、pdfkit、mammoth、7zip-min、imapflow、mailparser、playwright-core；新增 `smoke:extended-tools`
- 云端：安装 Noto Sans CJK 字体（PDF 中文）与 ffmpeg/ffprobe（rpmfusion 阿里云镜像）；owner 的 amap / email 配置写入 `app/tools.json`（0600）
- 冒烟：新增 `scripts/smoke-extended-tools.mjs`（49 项：天气 / 日历节日 / 高德 / 笔记 / 五种文件生成 / read_word / unzip / 表情库 / 图片·视频理解 / email 配置 / 目录元数据 / 桌面设备工具权限与媒体回传）；`smoke-multimodal` 视频附件说明断言随新行为更新；全量 24 套冒烟通过

### 2026-12-26 批次 2：工具管理（用户工具 / 外接工具 / 设置页工具管理）

- 新增 `tool-definition.mjs`（统一工具定义/归一化/access/configFields）、`tool-settings.mjs`（每用户启停/配置/密钥 `app/tools.json` 0600）、`user-tools.mjs`（`data/tools/<owner>/<name>` CRUD，`node --check` + MCP schema 发现）、`external-tools.mjs`（内置 android-native + `data/external-tools.json` 覆盖/新增 + mcp/http 校验与发现）、`tool-catalog.mjs`（目录/详情/启停/配置）、`mcp-client.mjs`（MCP SDK stdio / Streamable HTTP 客户端：发现 + 调用 + 超时 + 结果归一化）、`tool-template.mjs`（`{{args.x}}` / `{{config.x}}` 占位符）
- 新增 `tool-providers/`（provider SPI）：`local-mcp`（用户工具 stdio 子进程，剔除父进程敏感环境 + 注入 `POLARIS_*` 与 `POLARIS_TOOL_CONFIG`）、`android-native`（设备通道，支持按 action 路由）、`mcp`（外接 MCP，env 支持 `{{config.x}}`）、`http`（REST 模板/密钥/超时，非 2xx 转错误）
- `tools.mjs`：新增 `_meta` 工具（`list_tools / create_tool / update_tool / delete_tool / toggle_tool / get_tool_template / list_external_tools / create_external_tool / update_external_tool / delete_external_tool`，用户工具创建者/主人权限、外接仅主人）；`schemas({userId, role})` / `hints(userId, role)` / `execute` 接入每用户启停 + access 过滤 + 用户/外接工具执行；`catalogEntries()` 提供内置工具目录元数据；`prompt.mjs` 增加「工具管理」指引
- `conversation.mjs` / `agent-sdk.mjs` 改用 `schemas({ userId, role })` 与 `hints(userId, role)`；`service/index.mjs` 启动时后台补齐缺 schema 的用户工具
- `v1-http.mjs`：`GET /api/v1/tools`（目录 + q 搜索）、`GET /api/v1/tools/:id`（config/hasSecrets，密钥不回显）、`PUT /api/v1/tools/:id`（启停 + 用户工具配置/密钥；待接入 400、外接配置 403、不存在 404）
- `packages/tianquan/web`（拷自 Jarvis App）设置页工具管理立即可用：Jarvis/外接分组、搜索、我的/全部、启停、展开详情与配置保存
- 天权安卓 0.1.19（versionCode 20）：工具页启停调用 `PUT /api/v1/tools/:id`、外接/仅主人/待接入/已停用徽标、点开详情 + 用户工具配置/密钥编辑保存
- `package.json`：显式声明 `@modelcontextprotocol/sdk@^1.32.2`（原先为 claude-agent-sdk 的传递依赖）；新增 `smoke:tools-manage`
- 新增 `scripts/smoke-tools-manage.mjs`（66 项：目录/启停/配置/用户工具 CRUD+MCP 执行/权限/外接 android-native+MCP+HTTP/内置保护）；`smoke-app-v1` 扩到 128 项（工具目录/搜索/详情/启停/400/403/404）；全量 23 套冒烟通过，预检 106 文件通过；`/app/` 设置页工具页经无头浏览器实测

### 2026-12-26 批次 1：心情状态机 / 主人状态 / 日程增强 / 定时任务留档

- 新增 `service/core/state-machine.json`（从 Jarvis 同步）+ `service/core/state.mjs`：mood/energy/affection、事件表、时间结算（起床/精力消耗/漂移/冷落/夜间打断）、状态卡；路径改为 Polaris `data/users/<uid>/state.json`
- 新增 `service/core/user-context.mjs`：位置/活动/作息/备注 + `deriveUserContext` / `formatUserContextLine`；写入 `data/users/<uid>/user-context.json`
- `conversation._turnContext`：两套引擎每轮把【内部状态】与【主人状态】注入用户消息的当前环境段，并用 `## 用户消息` 明确分隔动态元数据与正文；`prompt.mjs` 增加心情/主人状态/日程指引
- 工具注册表新增 `state`、`user_context`、`schedule.add / schedule.list / schedule.update / schedule.delete`（`ToolRegistry` 新增 `dataDir` / `scheduleStore` 参数；`service/index.mjs` 装配）
- `schedule-store.mjs`：新增 estimatedMinutes（默认 60）/ expectedDoneAt / autoComplete / confirmCount / confirmSkipCount / lastConfirmAt / nextConfirmAt / confirmSource / confirmStoppedAt / doneAt；`dueConfirms / markConfirmAsked / markConfirmSkipped / markConfirmTimeout / markAutoCompleted`；修复 `markReminded` 未持久化 remindedAt 的问题
- `scheduler.mjs`：日程提醒 prompt 带主人状态；完成确认回合（4h/12h 重问、第 3 次后 24h 视为完成、跳过顺延次日 10:00 连续 3 次停问、autoComplete 自动完成、失败/静默按跳过）；调度回合的 `[SILENT]` 输出在 `conversation.mjs` 过滤
- 新增 `schedule-archive.mjs`：终态日程归档到长期记忆「日程」区（30 条上限，带 `data`）/`日程历史.md` 并从 schedules.json 移出；`memory-store.add` 支持 `data`、新增 `replaceWhere`
- 新增 `cron-history.mjs`：每次定时任务运行写 `cron-history.md` + `cron-archive.jsonl`；v1 `GET /api/v1/crons/:id/archive` 读留档
- `/api/v1/mood` 返回真实 mood/energy/affection/special/label；v1 schedules 创建/修改支持增强字段与 confirmReply；`mapSchedule` 补齐新字段
- 新增 `scripts/smoke-state-context.mjs`（45 项）；`smoke-scheduler.mjs` 等待 Run 终态再断言；全量 22 套冒烟通过

### 2026-12-26 多模态全链路（入站图片/语音解析 + 出站图片/语音/视频生成）

- 新增 `service/core/media-type.mjs`：`mimeOfName` / `kindOfMime` / `kindOfFile` 统一扩展名与 MIME 判定；`files.mjs` 扩展音频/视频 MIME、支持上传 `mime` 覆盖与 `saveGenerated`（服务端生成媒体不受上传大小上限约束）
- `/api/v1/upload`：保留请求 `Content-Type`（Android 语音 m4a → `audio/mp4`），缺失/octet-stream 按扩展名推断；`/api/v1/session/message` 附件 kind 用 `kindOfFile(entry.mime, entry.name)` 判定
- `/api/v1/media/:id` 等媒体读取支持 `Range`（206 + `Content-Range` + `Accept-Ranges`），视频/音频可拖动进度
- 对话入站附件说明带「文件ID」（供模型图生图引用），视频附件给模型一句「暂未接入视频理解」说明；kind 以 MIME 为准、文件名兜底（旧上传记录同样可转写）
- 工具注册表新增多模态生成工具：`image.generate`（文生图/图生图，ownerOnly）、`video.generate`（Wan 3.0 异步任务轮询）、`speech.generate`（TTS）；生成文件存入文件库并登记 `ctx.media`
- `conversation.mjs` 两套引擎（custom / SDK）在回合结束调用 `_deliverGeneratedMedia`：每条媒体落一条带附件的助手消息并推 `media.delivered`；v1-ws 把它与 `voice.reply` 统一转成 `file` 事件（带 `mime` / `kind` / `isImage`）
- Prompt 增加「多模态」段（有生成工具时提示直接调用，不用 file.write）；mock 适配器支持 `image.generate` / `video.generate` 入参、`hasToolResult` 只看本轮工具结果
- 安卓 0.1.18：`file` 事件支持图片/语音/视频附件（读 `mime`），新增 `VideoBubble` + `VideoPlayerDialog`（下载到缓存后弹窗播放）
- 冒烟：`smoke:multimodal` 扩到 32 项；`smoke:app-v1` 扩到 122 项（新增入站图片/语音端到端、出站图片/语音/视频端到端、Range、历史附件消息）

### 2026-12-26 多模态能力接入（D1 第一步：入站图片理解 / 语音转写）

- 新增 `service/core/multimodal.mjs`：`config.multimodal.<能力>`（provider / baseUrl / model / voice / apiKeyEnv，Key 只从 apiKeyEnv 环境变量读）+ 阿里云百炼协议实现（图片理解 → OpenAI 兼容 chat/completions；语音理解 → multimodal-generation input_audio；图片生成 → multimodal-generation；视频生成 → video-synthesis 异步任务）
- 对话 `_describeAttachments`：用户消息带图片/语音附件时，自动调图片理解 / 语音转写，把文字结果附在用户消息后交给模型（SDK 与 custom 引擎都生效）；未配置能力或调用失败时给模型一句说明，由模型如实告知
- `packages/shared/config.mjs` 默认配置 + `polaris.config.example.json` 新增 `multimodal` 段；`package.json` 新增 `smoke:multimodal`
- 新增 `scripts/smoke-multimodal.mjs`（13 项：配置判定、图片理解/语音转写/图片生成协议、入站附件说明、未配置降级）

### 2026-12-26 同工具审批一次后免审批

- `ApprovalManager` 新增「审批一次记忆」：同意时写入 `data/users/<uid>/approved-tools.json`；`isToolApproved / approveTool / revokeTool / listApprovedTools`
- `conversation.mjs` 与 `agent-sdk.mjs` 的审批门都先查 `isToolApproved`：同用户同工具同意过一次后不再挂审批；拒绝不记
- 新增 HTTP：`GET /api/approvals/allowlist` 查看已免审批工具，`DELETE /api/approvals/allowlist/:tool` 撤销
- `smoke-approval` 扩到 13 项（首次审批 → 二次免审批 → 撤销后恢复审批）

### 2026-12-26 天枢本地优先（local-first 执行）

- 新增 `service/core/local-exec.mjs`：`LocalExecutor`（echo / sys.info / fs.list / fs.read / fs.write / exec.run + 流式 exec 会话），工作区路径限制 + 受限路径保护 + 子进程 env 脱敏 + 工作区写锁
- `ToolRegistry.execute`：设备工具本地优先，显式 `device` 才上设备；本地工作区不可用回退设备；`hints` 标注「默认天枢本地执行」
- `DeviceManager.execStart/execControl/failForClient` 接入本地流式 exec 会话
- 配置新增 `localExec.enabled`（默认 true）、`localExec.workspace`（留空 = selfUpdate 工作区）；`SelfUpdateManager.isProtectedPath` 复用于本地 fs 保护
- mock 模型支持 `[tool:exec.run] <cmd>` → `{ cmd }` 参数
- 新增冒烟 `smoke:local-exec`（16 项）；`smoke-self-update` 保持 47 项；预检 74 个文件通过

### 2026-12-26 自更新两层边界（核心只读 / 外层可进化）

- 新增不可变核心目录 `core/`：`release.mjs`（treeHash）、`preflight.mjs`、`build-release.mjs`、`deploy-source.mjs`；`supervisor.mjs` 改为只 import `core/`，不再依赖 `packages/shared` 与 `scripts/`；`scripts/*` 保留兼容转发
- `core/build-release.mjs --source <源码目录>`：核心自带构建（预检用 `core/preflight.mjs`），release 不含 `core/`/`scripts/`；`fetchGitRelease` 改用核心构建，不执行被部署仓库里的 `scripts/`
- 自更新工作区与核心分离：`resolveSelfUpdatePaths` 解析 `workspace`（`POLARIS_SOURCE_DIR` > `selfUpdate.workspace` > 仓库根/`<项目根>/src`）与 `coreDir`；`self.update mode=local` 用核心构建脚本从 workspace 构建
- 安全层只读：`self.write` 拒绝 `service/auth.mjs`、`service/core/approvals.mjs`、`service/core/self-update.mjs`；`self.list` 标记 `readonly`
- owner 专属：`self.*` 工具标 `ownerOnly`，`ToolRegistry.execute` 校验 `ctx.role`；`ConversationService` 经 `auth.getUserById` 把角色注入 custom/SDK 工具上下文
- 新增 `auth.getUserById`；`config.selfUpdate.workspace`（示例配置，默认自动）
- 冒烟：`smoke-self-update` 扩到 46 项（路径解析、core/安全层拒绝、owner 校验）；`smoke-deploy-source` 8 项（验证不执行被部署仓库构建脚本）

### 2026-12-26 安卓端切到 v1 接口

- 安卓 `PolarisClient` 重写为 Jarvis App v1 协议：`/api/v1/auth/login`（`account` → `tokenId`）、WS `/ws?token=&device=`（hello 后拉 `/api/v1/session/current`）、`sendChat` 走 `POST /api/v1/session/message`（`clientMessageId` 幂等）；4401 关闭码停止重连
- `PolarisApp` 事件改为 v1：`hello` / `turn_status`（占位状态气泡）/ `assistant`（整段，按 id 去重）/ `approval_request` / `error`；`delivery` / `task.*` 通知保留
- 安卓各页接口：用量 `/api/v1/usage/summary`、定时 `/api/v1/tasks` + `/api/v1/crons`、日程 `/api/v1/tasks` + `/api/v1/schedules` + `PUT status=done`、审批 `/api/v1/admin/approvals` + `/decide`；设备配对 `/api/pair/*` 与后台任务 `/api/tasks` 仍走原生
- `/ws` 转发 `delivery` / `task.*`；`EventHub.hasClients` 计入 listeners；`smoke:app-v1` 扩到 66 项
- 安卓 `assembleDebug` 通过（`Polaris-Tianquan-0.1.0-debug-v7.apk`）

### 2026-12-26 App v1 接口适配（`/app/` 前端）

- 新增 `service/compat/`：`v1-http.mjs`（`/api/v1/*`、`/api/file/*`）、`v1-ws.mjs`（`/ws?token=`）、`v1-shared.mjs`（消息/审批/日程/定时任务映射）
- `/app/`（`packages/tianquan/web`，拷自 Jarvis App 前端）可登录、拉会话、发消息、收 `assistant`、看审批弹窗、管日程/定时任务、查用量、上传附件
- `EventHub` 增加进程内订阅 `on/off`（不计入 `clients`，不影响 `delivery` 投递语义）
- `ConversationService` 增加 `activeRun(userId)`；`runTurn` 支持 `attachments` 落盘到用户消息
- `ws-server` 的 `close(code)` 可带关闭码（v1 无效 token → 4401）
- `cron-store` 支持 `summary` 字段；`schedule-store.update` 支持 `priority`
- `build-release` 的 COPY 加入 `packages/tianquan/web`（否则 release 部署后 `/app/` 404）
- 新增 `scripts/smoke-app-v1.mjs`（`npm run smoke:app-v1`，64 项）；`/app/` 页面已用无头浏览器实测登录/发消息/审批/刷新恢复

### 2026-12-26 批次 1（流式 / 审批持久化 / 时区 / 部署来源）

- custom 引擎真流式：`model.mjs` 新增 `stream()`（OpenAI 兼容 / Anthropic SSE 解析、tool_calls/usage 增量累积、mock 分块），`conversation.mjs` 流式 emit `text.delta`（过滤 `[MEMORY:...]` 标签）；`model.stream` 开关
- 审批持久化：`approvals.json` 落盘（pending/approved/denied/expired + resolution）；`recoverOnBoot()` 重启标 expired（SERVICE_RESTART）+ 系统消息 + `approval-expired` 投递；`GET /api/approvals` 返回 `{ approvals, recent }`
- 时区生效：新增 `service/core/tz.mjs`；`scheduler.timezone` 用于日程本地时间解析与 daily/weekly 定时计算（与进程本地时区无关）；配置校验时区名
- 部署来源：新增 `scripts/deploy-source.mjs`（git clone + build-release / artifact 下载 + sha256 + 解包）；supervisor `deployFromGit` / `deployFromArtifact`；`deploy.repo` 配置、`deploy.keepReleases` 清理旧 release；CLI `deploy-git` / `deploy-artifact`
- 新增冒烟：`smoke-scheduler-tz`、`smoke-approval-restart`、`smoke-model-stream`、`smoke-deploy-source`

### 2026-12-04 v0.3.1（Claude Code SDK Agent）

- 新增 `service/core/agent-sdk.mjs`：默认 Agent 引擎切换为 `@anthropic-ai/claude-agent-sdk`
- Polaris 工具通过进程内 MCP server 暴露，SDK 工具调用走设备路由/Run Step/审批/落盘
- `includePartialMessages=true`，SDK 模式真流式
- `systemPrompt` 每轮刷新（snapshot:false）；会话用 SDK `session_id` 续接
- 新增 `agent.engine=sdk|custom`；mock/OpenAI 兼容自动回退 custom
- 新增 `scripts/smoke-sdk.mjs`（真实 Anthropic 兼容环境 + Tianji 工具链路）
- 修复新会话预生成假 `agentSessionId` 导致 SDK resume 失败

### 2026-12-03 v0.3.0（全量功能框架）

- 新增 `run-store`：Run/Step、取消、重启扫描 interrupted
- 新增 `task-store` / `tasks`：显式后台任务、promote、租约心跳、恢复、取消、结果投递
- 新增 `locks`：工作区写锁（fs.write / exec.run / exec，60s TTL）
- 新增 `schedule-store` / `cron-store` / `delivery-store` / `scheduler`：日程、定时任务、离线投递、在线补发
- 新增 `approvals`：高风险工具审批（HTTP + WS）
- 新增 `files`：上传/下载/列表/归档 + `file.write` 工具
- 新增 `usage-store`：逐轮用量记账与月度汇总
- 新增 `auth` 邀请码注册；`persona` / `settings` API
- 新增 PC Web 控制台 `web/`（会话/任务/日程/审批）
- 扩展 Android：底部导航（会话/任务/日程/审批/设置）、设备配对、DeviceClient、原生工具（定位/短信/闹钟/通知）、前台服务托管 WS/DeviceClient
- Supervisor 控制口新增本地 socket（NDJSON），CLI 优先 socket、HTTP 兼容
- Supervisor ↔ 服务新增 drain 软排空（60s，超时强制）
- 新增数据 schema 迁移（`data/schema.json` + `service/migrations` + 迁移前备份）
- Release manifest 增加 `treeHash`，部署前校验
- WS 握手校验协议兼容窗口
- 新增 `scripts/build-release.mjs`、`scripts/migrate.mjs`、`scripts/import-jarvis.mjs`
- 新增冒烟：scheduler / approval / files / locks / promote；`smoke` 扩展到多用户与用量
- 冒烟：15/15、7/7、11/11、6/6、6/6、6/6、12/12

### 2026-12-03 v0.2.0（F1 核心）

- 新增 `packages/shared`：protocol / errors / config / ids
- 新增 `service/core`：paths / json-store / session-store / memory-store / prompt / model / tools / devices / events / conversation
- 重写 `service/index.mjs` 为组合根；HTTP 路由拆到 `http-api.mjs`
- 新增 `service/channels/client.mjs`、`device.mjs`
- Tianji 拆分 `tools.mjs` / `exec.mjs`；新增 `exec.run`
- CLI 新增 `chat` / `history` / `memory`；适配统一响应信封
- Supervisor 部署前增加 `scripts/preflight.mjs`
- 新增 `scripts/smoke.mjs`、`scripts/smoke-device.mjs`
- 新增 Android 原生骨架 `packages/tianquan/android`

---

## 11. 与设计文档的对应

| 设计文档 | 本文对应 |
|---|---|
| 主文档 §5 会话/记忆 | §3.4、§5 |
| 主文档 §6 工具系统 | §3.2、§3.3 |
| 主文档 §7 执行通道 | §4.2、Tianji `exec.mjs` |
| 主文档 §8 调度/投递 | §3.7 |
| 主文档 §9 消息协议 | §4.1 |
| 主文档 §10 认证/配对 | §3、§5 |
| 主文档 §12 自进化 | Supervisor + preflight（部分） |
| 主文档 §19 P0 契约 | errors/config/model/tools 已按契约落地 |
| 功能文档 §1/§8 Android | `packages/tianquan/android`（会话/任务/日程/审批/设置/设备） |
| 任务系统方案 | Run/Step + Task 基础已实现；租约/promote 未实现 |

---

## 12. 子代理额度耗尽时的接管规则

代码层在 `service/core/subagent-autopilot.mjs` 的 `onTerminal(userId, task)` 中按任务来源区分处理：

- **任务分类**：`origin` 为 `auto-evolve` / `selfcheck` 的属于系统任务；其余（缺省为 `manual`，即主人提出的需求）属于主人需求。
- **主人需求遇到 `quota_exhausted`**：`_wakeQuotaTakeover` 在 `workspace/subagent-autopilot-state.json` 的 `woken` 下写入 `<taskId>:quota_takeover` 去重记录，并调用 `conversation.runTurn`（`channel=scheduler`）唤醒 Polaris 接管回合，携带原任务的 taskId、档位、目标、验收标准与上下文；回合中先确认需求是否已完成，未完成则由 Polaris 自己动手实现，不依赖提示词自觉。
- **系统任务遇到 `quota_exhausted`**：只把当天 `workspace/auto-evolve-state.json` 标记 `quotaExhausted=true`，停止当天 auto-evolve 派单（`dispatch` 闸门拦截），不唤醒主助手；额度恢复或跨天后自动重置。
- **其他失败终态**（`failed` / 非用户取消的 `cancelled` / 未完成合并的 `completed`）：仍由 `_wakeOwner` 唤醒 Polaris 按看门狗流程处理；对主人需求额外要求重派不了时由自己动手做完。
- **验证**：`scripts/smoke-subagent-autopilot.mjs` 覆盖「主人需求额度耗尽 → 代码层自动唤醒亲自接管（去重）」与「auto-evolve 额度耗尽不唤醒」等用例；`scripts/smoke-subagent.mjs` 校验系统提示包含对应指引。

### 2026-12-29 PC 代码端与多子代理（docs/PC-CODE-WORKER-DESIGN.md）

- **云端代码控制面**：`service/core/code-bridge.mjs` + `/ws/device` 的 `code.*` 消息（`code.task.request/command/answer/snapshot/task.event/task.result/task.question/command.result/heartbeat`）；主会话工具 `pc.code_task / pc.code_command / pc.code_answer / pc.code_status` 与路由提示词（`config.code.enabled=true` 时启用，隐藏旧 `subagent.*`；云端不再手改源码，`self.write` 隐藏、`self.update` 仅 git 模式、云端本地 local-exec 停用）。
- **命令可靠投递与幂等**：PC 命令记录保存在 CodeBridge 的 `state.commands`，使用稳定 `commandId` 和 `code.v1` 信封；离线或重连时对 pending 命令重投，收到终态回执后停止。CodeDaemon 按动作顺序执行，并在 `data-pc/meta.json.commands` 中持久化完整 `command.result`，重复 commandId 回放缓存结果。
- **上线判定**：只有整体成功且逐动作 push 成功、存在 expectedCommit 的命令才触发部署；self-update 返回 commit、健康响应 commit 和当前 manifest.gitCommit 都必须与 expectedCommit 完全相等。缺失或不一致会进入 failed 路径，服务重启收尾 deploying 状态也执行 manifest/health 双重校验。
- **auto-evolve**：开关 `workspace/auto-evolve-config.json`（默认关；owner 工具 `auto_evolve` action=on/off/status，立即生效）；`code.enabled` 时 autopilot 经 CodeBridge 派 `source=auto-evolve` 任务，续派/冷却/自检闸门/额度停机沿用；到 ready 需主人明确指令合并/推送/上线。
- **版本可追溯**：`core/build-release.mjs` manifest 写 `gitCommit/gitDirty`；`/health`、`/api/version` 返回 `commit/builtAt`；`self-update` 记录 commit。
- **主会话 warm session**：`service/core/agent-session.mjs` + `agent-sdk.mjs` 常驻会话（`agent.warmSession.enabled`，空闲 TTL / 配置变化重建；DeepSeek 实测冷启 1.9s → 热 0.62s）。
- **PC 代码 worker**（`packages/tianji/code/*`）：`CodeDaemon`（队列 / 3 codex 槽 / 功能组串行 / writeSet 锁 / 打断 taskkill / 合并队列 + 冲突 codex 整合 / Epic / 查询 / computer-use / 心跳快照）、`codex-runner`、`git-ops`、`store`、`manager`（triage/需求冲突，Claude+DeepSeek warm 会话）、`prompts`；`packages/tianji/index.mjs` 配置存在时启动并声明 `code.v1`。
- **云端 src 镜像**：`service/core/code-mirror.mjs` 在服务启动时（含每次部署重启）把 `/opt/polaris/src` fast-forward 到 `origin/main`；`supervisor.mjs` 的 `deployFromGit` 也加了同样的镜像同步（下次 supervisor 重启后生效）。PC 原有 `PolarisSyncCloud` 定时任务按 `cloud/main` 同步，因此云镜像必须跟随 origin/main。
- **Windows codex 沙箱**：`codex-runner` 在 win32 下 exec/resume 带 `--enable experimental_windows_sandbox`（否则 read-only/workspace-write 会拦截所有 shell 命令）；保持 planner 只读、dev/tester workspace-write，不使用 danger-full-access。
- **部署重启后的上线通知**：`CodeBridge.notifyBootDeploy()` 在服务启动后补发“上线完成”唤醒（部署重启会中断 `_triggerDeploy` 的 await）。
- **代码地图**：`scripts/build-code-map.mjs` 聚合 `docs/code-map/*.md` → `docs/CODE-MAP.md`。
- **测试**：`scripts/smoke-code-bridge.mjs`（38）、`scripts/smoke-code-autoevolve.mjs`（16）、`scripts/smoke-code-worker.mjs`（27，fake codex + 本地 git）。
- **暂缓/不做**：App「代码/任务」页暂缓；TLS/域名/数据备份不做；多会话改造不做。

### Complete overrides and compaction

- `complete({ system, messages, tools, signal, maxTokens })` accepts an optional positive integer `maxTokens`. Omitted values use `config.model.maxTokens`; explicit values have no additional upper limit. OpenAI and Anthropic non streaming requests send the effective value in `max_tokens`; streaming requests retain their existing configuration behavior.
- Compaction uses `max(8192, runtime.config.model.maxTokens)` for each summary request and limits the summary to `min(20000, floor(compactMaxTokens * 3))` characters. Empty text triggers one retry; a second empty result fails and logs `stop_reason`, content block types, and output tokens.
- Concurrent `compactSession(userId, sessionId)` calls reuse one in flight Promise per user and session. Android HTTP timeouts are connect 30s and read/write/call 180s; the debug app version is 0.1.35 (versionCode 36).

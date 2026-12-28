# Jarvis 功能基线 v1.0（北极星对齐基准）

> **2026-12-26 定版**：以当前版本的 Jarvis（PC 本机 Jarvis）作为北极星 v1.0 的初版基线。
> 北极星（天枢服务 / 天权 App / 天玑执行器）的功能与规则以本文档为对齐目标；Jarvis 之后每次改动都要同步更新本文档，并在文末「变更记录」记一行。

## 0. 对齐状态图例

- ✅ 已对齐　🟡 部分对齐　🔲 未实现
- 状态是 2026-12-27 快照，详细差距与分步计划见 `Polaris-App对齐Jarvis实施方案-v0.1.md`（Jarvis 工作区）

## 1. 总体

- **定位**：本机运行的个人 AI 助手；PC 主维护会话 + 手机 App/浏览器，所有入口共用同一套 `ConversationService` / `agent.run`，区别只在 principal、权限和数据目录
- **多用户隔离**：每个用户独立人设、会话、长期记忆、工作区、日程、定时任务、文件；互不读取
- **架构**：Electron（PC，React + Vite，主会话）｜Bridge Server（外部入口）｜app adapter｜ConversationService｜Claude Agent SDK｜模型（全局配置 + 每用户配置）
- **数据**：不建数据库，全部 JSON / JSONL；每用户数据在 `userdata/<principalId>/`
- **版本**：App 端 0.5.4（安卓 WebView 壳 + PWA 页面）；本文档为 Jarvis 功能基线 v1.0

## 2. 入口与端

### 2.1 App 端（会话页）

- 底部导航：**会话 / 应用 / 用量 / 设置**
- 流式对话；回合状态（思考中 / 调用工具 / 整理回复中）；打断
- 附件：选图/选文件（单条最多 3 个、单个 ≤ 20MB；单条消息 ≤ 20000 字）
- 图片/文件查看：图片大图查看；文件卡片、下载
- 语音输入：按住说话（原生 MediaRecorder 优先，浏览器 getUserMedia）
- 语音回复：`voiceReply` 开关，语音消息可播放
- 上下文用量条 + 手动压缩上下文按钮（`/api/v1/context`、`/api/v1/session/compact`）；默认上下文窗口上限 1M tokens（对齐 Jarvis，`model.contextWindow` 可覆盖），彩条 75% 处为压缩阈值线
- 本地缓存最近 120 条 + 增量同步（`/api/v1/sync` / `/api/v1/read`），断线重连后同步回合状态
- 上滑加载更早消息、未读红点、长按复制消息
- 审批弹窗（管理员授权请求）

### 2.2 App 端（应用页）

- 图标墙：**日程 / 定时任务 / 账本**
- 日程：新建/编辑/删除/完成；状态胶囊；提前提醒；查看更早日程
- 定时任务：规则 UI 8 种（每日 / 每周 / 每月 / 每小时 / 一次性 / 空闲 / 每日随机…），启停、编辑、记录、删除
- 账本：按月切换、支出 / 收入 / 预算进度 / 分类统计 / 明细

### 2.3 App 端（用量页）

- 时间筛选：今天 / 本周 / 本月 / 全量 + 自定义日期
- 统计卡：轮数 / LLM 调用次数 / Token 总量 / 缓存读利用率 / 估算费用（+ 对比）
- 价格设置：`input / output / cacheRead / cacheWrite` 每 1M token，CNY/USD 用户自填（不内置供应商价格）
- 按模型分布；对话明细（默认只显示会话开头、时间、LLM 调用次数、总 Token，其余展开看单次调用）

### 2.4 App 端（设置页）

- 连接（服务器地址）、昵称、助手名
- AI 人设（预览 + 编辑；运行状态语气）
- 模型与能力（每用户模型配置、连通测试、上下文窗口）
- Jarvis 工具（系统工具 + 外接工具 + 用户工具；我的/全部；启停）
- 系统通知（开关、权限引导）
- 自启动 / 保活设置（厂商白名单引导）
- 语音回复、测试模式
- App 更新（`/api/v1/app/version` → 下载 APK 安装）
- 登录 / 注册（昵称 + 账号 + 密码，密码 scrypt hash）

### 2.5 安卓原生能力（设备事件 + 外接工具）

- `NotifyService`：前台服务 + WebSocket 长连接 + 系统通知；开机/升级自动拉起；链式精确闹钟看门狗保活（无 FCM / GMS）
- 通知监听（通知使用权）：票务通知（12306 等）→ `device_event(ticket_notification)` 自动同步行程；邮箱 App 通知 → `device_event(email_notification)`；支付通知（支付宝/云闪付/银行 App）→ `device_event(payment_notification)` 自动记账
- 短信（只读）：`SmsPushReceiver` → `device_event(sms_received)`（自动记账）；`android_sms.list/search/read`
- 闹钟：`AlarmHelper`（AlarmClock Intent 静默创建，ColorOS 无障碍自动点保存）
- 定位：`LocationHelper`（系统缓存/实时）→ `android_location`
- `android_app_status`：版本、通知使用权、短信/定位权限、后台服务状态
- 文件选择：WebView `onShowFileChooser`

### 2.6 PC

- PC：Electron 主会话（maintainer、main lane、main 的 cron/日程）

## 3. 服务端核心功能

### 3.1 会话

- 多用户独立会话；`ConversationService` 统一处理（权限 / 人设 / 记忆 / 工具）
- 历史读写、按 seq 增量、消息幂等（clientMessageId）
- 上下文压缩（手动 compact）
- 通知/投递：cron、日程提醒优先投递 App（离线排队、重连补发），失败回退其他渠道

### 3.2 人设与记忆

- `persona.md` 每用户独立；新用户首次对话有风格引导菜单
- 长期记忆：preference / fact / session_summary；每轮注入（记忆、日程摘要、近期事件等）
- `[MEMORY:type:content]` 写入长期记忆；记忆属于当前用户，不跨用户

### 3.3 规则体系

- **全局规则**（`config/rules.md`）：受保护内容（凭证不可读取/外传；rules.md 只有人类 owner 能改）、用户隔离、工具归属（系统/用户/外接工具）、人设只能改自己的、定时任务归属、API 无感、主用户（owner）概念
- **权限**：owner / maintainer / user；`access=owner` 的工具（键鼠/截图/图片生成/管理员授权等）仅 owner 可见
- **审批**：`admin_request` 经手机 App 推送授权请求，点「允许」后以管理员权限执行
- **约定**：改代码先建分支、自测提交、合并/推送要确认；文档整理规范见 Jarvis README
- **人设/行为**：猫娘 Jarvis（主人称呼、心情状态机、撒娇/小脾气规则、方案与汇报纪律、代码设计原则等）

### 3.4 工具系统

- **系统工具**（`agents/tools/`，随代码维护）：天气、高德地图（定位/POI/路线/天气）、日历/节日、日程、定时任务、笔记、人设、心情状态、主人状态、账本、文件生成（md/docx/xlsx/pdf）、图片生成/图生图、抽象表情包与表情库、图片理解、视频理解、视频生成、语音合成、位置、截图、键鼠模拟、浏览器控制、重启、解压、读 Word、管理员授权、消息提醒（邮件）、子代理管理（`subagent.dispatch/status/review/cancel`，仅 owner；代码修改派子代理，没额度退化自己做）等
- **用户工具**：`_meta` 创建，存 `userdata/tools/<ownerId>/`，默认所有用户可用；创建者可改；可设 access=owner
- **外接工具**：全局定义；内置安卓原生（定位/短信/闹钟/通知/App 状态）；支持 MCP / HTTP 接入

### 3.5 日程

- `schedule__add / list / update / delete`；`remindBeforeMinutes`；仅本人可见
- 提醒窗口 `[startAt - remindBefore, startAt + 15 分钟]`，错过不补发
- `estimatedMinutes`；硬节点 `expectedDoneAt`；固定时间窗 `autoComplete=true`
- 普通任务到预计完成时间会询问完成（最多 3 次：间隔 4 小时 / 12 小时；第 3 次后 24 小时无回复按规则视为完成）；已知未完成则静默跳过顺延次日
- 完成/取消的日程最近 30 条进长期记忆，更早归档到 `日程历史.md`

### 3.6 定时任务

- `cron__add / list / update / delete`：每天 / 每周 / 每月固定时间、一次性 `at`、空闲 `idleHours`（+ refireHours）、每日随机
- 使用 owner 人设/记忆/工作区/权限执行，结果发回 owner；与聊天共用会话上下文
- 分钟级去重；`cron-archive.jsonl` 留档；`cron-history.md` 历史
- 日程内部任务对用户列表隐藏

### 3.7 心情状态机与主人状态

- `core/state-machine.json`（v2）：`mood / energy / affection` 三属性、7 档心情、修饰状态、事件表、时间规则、表达轮盘
- `state` 工具：`event` / `set` / `get` / `reload`；状态存 `workspace/state.json`；每轮注入【内部状态】
- **每回合自动心情结算**（`core/mood-judge.mjs`）：交互聊天回合结束后异步调模型判定 delta（-1.2~+1.2）并 `applyMoodDelta` 写回，下一轮生效；内部回合（定时任务/任务/设备事件）不判定，失败静默
- **主人状态**（`user-context.json`）：位置 + 在做什么 + 能不能打扰；`user_context` 工具更新，定位自动写入

### 3.8 账本

- 支付通知 / 银行短信 `device_event` 自动入账（`core/notify-ledger.mjs`）；数据 `workspace/记账/账目.json`
- 跨来源去重（金额一致 + 5 分钟内 + 渠道兼容），同来源 2 分钟内内容指纹去重；记录来源方便对账
- 分类：差旅记账并提醒；餐饮/普通购物只记账；收入/退款只记账；账单待还提醒不入账
- `ledger` 工具：`summary / list / add / update / delete / budget / chart`
- 月预算（超支每月最多提醒一次）、每月 1 号月报与图表；App 账本页按月查看

### 3.9 用量统计

- `userdata/<id>/app/usage/YYYY-MM.jsonl`（轮级 + 调用级），按天 rollup，汇总缓存 3 分钟
- App v1 用量汇总、消息列表与单轮明细：用量目录缺失返回空结果；其它目录读取故障返回 HTTP 500，不伪装成零用量
- `pricing.json` 每用户自填价格；估算费用；缓存读利用率；对话明细

### 3.10 文件收发与多模态

- 收件箱自动解析 txt/md/docx/pdf/xlsx；`file_builder` 生成 md/docx/xlsx/pdf；发件箱自动发送归档；归档 30 天、截图 7 天清理；workspace 永不清理
- `image_gen` 文生图/图生图（provider 可配）；`abstract_image` 抽象表情包 + 家庭共享库；`image_understand` 图片理解；`video_understand` 抽帧+视觉模型；`video_gen`；`speech_gen` 语音合成（主人复刻音色 + 按状态调语速/音调/音量）
- `image-feedback.json` 图片反馈
- PDF 生成需可用 CJK 字体才能正确呈现中日韩文字；缺少字体时明确报错，纯英文内容可使用内置 Helvetica

### 3.11 浏览器控制与键鼠

- `browser_control`（Playwright 无头 Edge 本地服务，open/click/fill/type/text/eval/shot 等）
- `mouse_control` / `keyboard_control` / `input_session`（owner 限定）

### 3.12 重启与自检

- `restart__renderer / bridge / electron / all`：重启前静态检查，等待当前回合，失败不重启；回合卡死 10 分钟自动强制重启

### 3.13 安全与隐私

- 受保护配置（credentials.json / agent.json / app-secrets.key / rules.md）权限规则见 `core/permissions.mjs` + `config/rules.md`
- 个人数据只在本地 `userdata/` 不入库；密钥加密；App 密码 scrypt hash
- 手机 App HTTP + Bearer token 只适合同一局域网，不直接暴露公网

## 4. 当前对齐状态（2026-12-27 快照）

- ✅ 已有：会话流式/打断/审批弹窗/日程/定时任务（8 类规则：每天/每周/每月/每小时/一次性/空闲/每日随机入睡·起床）/账本页壳/用量/设置多分区/AI 人设/工具列表/设备列表/通知/心情徽章/上下文彩条占位/测试模式
- ✅ 已对齐（批次 1，纯安卓 9 项，0.1.3–0.1.11）：消息长按复制、上滑加载更早、未读红点、附件上传+图片预览、语音输入、配对本机为执行设备、邀请码注册、后台任务页、看门狗
- ✅ 已对齐（批次 2 第 1 项，0.1.12）：定时任务复杂规则（v1 适配 8 类规则；调度支持每月/每小时/一次性/空闲/每日随机）
- ✅ 已对齐（批次 2 第 2 项，0.1.13）：模型与能力管理（v1 模型 CRUD + 测试连接；密钥加密存储；对话按用户模型优先、owner 回退全局模型；安卓设置页模型列表/添加/编辑/删除/测试）
- ✅ 已对齐（批次 2 第 3 项，0.1.14）：上下文彩条 + 压缩上下文（v1 context 估算/快照、SDK getContextUsage、compact 生成交接摘要并换新会话；安卓彩条分段显示、点开明细与压缩）
- ✅ 已对齐（批次 2 第 4 项，0.1.15）：App 更新下载校验安装 + `android.app.update`（服务端 APK 发布/版本接口/公开下载；安卓下载→sha256 校验→FileProvider 安装 Intent；设备工具 `android.app.update` 下载校验后通知安装）
- ✅ 已对齐（批次 2 第 5 项，0.1.16）：多会话（服务端会话列表/新建/切换 API 与当前会话指针；安卓聊天顶栏「会话」弹窗：列表/新建/切换）
- ✅ 已对齐（批次 2 第 6 项，服务端）：账本数据源（LedgerStore 对齐 Jarvis 账目结构，按配置时区归类月份，/api/v1/ledger 返回汇总/分类/预算/明细/月份；import-jarvis 迁移 Jarvis 账目）
- ✅ 已对齐（批次 2 第 7 项，0.1.17）：语音回复（TTS + 播放）（speech 配置 + DashScope 合成；prompt 引导 `<voice>` 口语段、拆分隐藏、合成后存音频附件消息并推 file 事件；安卓音频气泡点按播放）
- ✅ 已对齐（0.1.18）：多模态（入站图片理解 / 语音转写自动进对话，上传保留 Content-Type 并按扩展名兜底；出站 `image.generate` 文生图/图生图、`speech.generate` 语音、`video.generate` 视频工具，生成结果作为附件消息并推 `file` 事件；安卓图片/语音/视频附件气泡，视频点按弹窗播放）
- ✅ 已对齐（批次 1 补缺，服务端）：心情状态机 + 主人状态（state-machine.json / state / user_context / 状态注入 / `/api/v1/mood`）、日程增强（estimatedMinutes / expectedDoneAt / autoComplete / 到点询问完成 / 超时视为完成 / 长期记忆与日程归档）、定时任务历史留档（cron-history.md / cron-archive.jsonl / archive 接口）、schedule.* 工具
- ✅ 已对齐（批次 2 补缺，服务端 + 天权 0.1.19）：工具管理——用户工具（`_meta` / `data/tools/`，stdio MCP CRUD + 创建者权限 + access=owner）、外接工具（内置 android-native 定位/短信/闹钟/通知 + MCP（stdio / Streamable HTTP）+ HTTP 模板接入；全局定义仅主人管理）、每用户启停/配置（`app/tools.json`）、provider SPI、设置页工具管理（`/api/v1/tools` + `/app/` 工具页 + 天权工具页启停与配置）
- ✅ 已对齐（批次 3 补缺，服务端 + 天玑）：扩展系统工具——天气、高德地图（定位/POI/路线/路况/天气）、日历/节日、笔记、`file_builder`（txt/md/docx/xlsx/pdf）、`read_word`、`unzip_file`、抽象表情包 + 表情库（个人/家庭共享）、`image_understand` / `video_understand`（入站视频自动理解）、`email`（IMAP 列表/搜索/正文）；天玑 PC 执行器桌面工具 `screenshot` / `mouse_control` / `keyboard_control` / `input_session` / `browser_control`（仅 owner，需 PC 执行器在线）
- ✅ 已对齐（批次 4 补缺，服务端 + 天权 0.1.20）：账本与设备被动事件——`ledger` 工具（summary / list / add / update / delete / budget / chart，@napi-rs/canvas 图表 PNG 图片消息）；支付通知 / 银行短信 `device_event` 自动记账（去重合并、按用途分类、出行提醒、预算超支每月一次、每月 1 号月报）；安卓通知监听（票务 → 对话回合建行程提醒 / 邮件通知 → 对话回合检查邮件 / 支付通知 → 自动记账）+ 短信到达 `SmsPushReceiver` → `device_event(sms_received)`（断线队列补发）；`android_app_status`（android.app.status）
- ✅ 已补齐（2026-12-27，模型工具对齐）：`cron.add / cron.list / cron.update / cron.delete`（定时任务模型工具）、`persona.get / persona.update`（人设读写）、`my_location`（优先手机 android.location，拿不到退回主人状态最近记录）、`restart`（supervisor 控制口重启天枢服务，等活跃回合结束再执行）
- ✅ 已补齐（2026-12-27，admin_request）：天玑 Windows 管理员桥（计划任务 `PolarisAdminBridge` + 一次 UAC；`admin.setup` / `admin.exec` / `admin.status` 设备能力），天枢 `admin_request` 工具走天权 App 审批（每次授权，无免审批记忆）→ 天玑提权执行 PowerShell 并返回输出
- ✅ 已补齐（2026-12-27，心情结算 / 技能 / 子代理）：每回合交互聊天结束后异步模型判定心情增量（`mood-judge` + `applyMoodDelta` + 状态卡「最近判定」）；迁移旧 Jarvis 的 17 个自定义 skill（`skills: all` + `settingSources: ['user']`）；子代理线程随 worktree 切换自动重建
- 批次 2 全部完成（7 项，0.1.12–0.1.17）；可选优化（Room 消息缓存）未纳入
- 设计稿后置/不做：FCM 厂商推送、无障碍自动点击、iOS

## 5. 变更记录

| 日期 | 版本 | 变更 |
|---|---|---|
| 2026-12-26 | v1.0 | 初始定版：以当前版本 Jarvis 作为北极星 v1.0 初版基线（功能与规则全量快照） |
| 2026-12-26 | 批次 2 补缺 | 北极星对齐工具管理：用户工具 / 外接工具（MCP·HTTP）/ 设置页工具管理 |
| 2026-12-26 | 批次 3 补缺 | 北极星对齐扩展系统工具：天气 / 高德 / 日历节日 / 笔记 / 文件生成 / 表情包 / 图片·视频理解 / 解压 / 读 Word / 邮件 / 天玑桌面工具 |
| 2026-12-26 | 批次 4 补缺 | 北极星对齐账本工具与设备被动事件：支付通知 / 银行短信自动记账 + 月报 + 安卓通知监听 / 短信 device_event（天权 0.1.20） |
| 2026-12-27 | 工具补齐 | 北极星补齐模型工具：cron.* / persona.* / my_location / restart / admin_request（天玑管理员桥：PolarisAdminBridge 计划任务 + 审批） |
| 2026-12-27 | 心情结算 / 技能 / 子代理 | 每回合自动心情结算；迁移 17 个自定义 skill；子代理常驻线程按 worktree 重置 |
| 2026-12-28 | 用量目录错误处理 | App v1 将缺失用量目录作为空记录，其它目录读取故障明确返回 HTTP 500 |
| 2026-12-28 | PDF CJK 字体缺失诊断 | 生成含中日韩文字的 PDF 时缺少字体会明确失败，避免生成缺字文档 |

> 维护约定：Jarvis 的功能/规则有改动时，同步更新本文档对应小节并在上表补一行；北极星对齐完成某项时，同步更新 §4 状态。

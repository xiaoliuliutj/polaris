# Polaris PC 代码端与多子代理架构方案（完整版）

> 状态：**定稿方案（2026-12-29）**，待全量实现。此前讨论稿的待定项已全部按 2026-12-29 决策收敛。
> 范围：只讨论 Polaris（云上天枢 + 天权 App + 天玑 PC）；Jarvis 已停用，不再迭代。
> 依据：云端 `/opt/polaris/src`（= GitHub `main`，`299f2b1`）与 GitHub 仓库代码；文中行号/文件名以该版本为准。

---

## 0. 已定决策总表（2026-12-29）

| # | 决策 | 结论 |
|---|---|---|
| 1 | 代码类角色引擎 | **全部 codex**（epic planner / planner / dev / tester / reviewer / conflict-fix）；每回合一个进程，不常驻，共用 3 个 codex 槽 |
| 2 | 日常 / 管理 / 电脑操作引擎 | 现有 **Claude Agent SDK + DeepSeek** 架构：云主会话、PC manager、PC computer-use；常驻 warm session |
| 3 | 并发 | 总槽位 4 = 常驻 manager 1 + 运行中 codex 最多 3；computer-use claude 不占 codex 槽 |
| 4 | 需求入口 | 云主会话把**原始需求** + 对话上下文发给 PC manager；验收标准由 planner 产出，必要时经主会话反问用户 |
| 5 | 追问 / 查询 | 主会话 → PC manager → 对应功能组只读线程 / 一次性 planner；`kind=query`，只读、不改代码、不建分支 |
| 6 | 打断 | **App 管理页暂缓**；只做打断链路：主会话可从账本列出当前运行中子代理，用户对主会话说“停掉 X” → `code.command interrupt` → PC manager 杀 codex 进程（§2.7）；顶部“运行中 ×N”保留 |
| 7 | 提交 / 合并 / 推送 / 上线 | commit 自动；**merge / push / deploy 必须用户明确指令**（经主会话下发） |
| 8 | 多会话 | 不做多会话改造；主会话 = 云端常驻 warm session；上下文分散沿用现有 session 列表/切换 |
| 9 | 跨功能需求 | 增加 Epic 层（§2.9）；manager 不规划；组 planner + 一次性只读 epic planner 产出计划与契约；epic 分支一次合入 |
| 10 | auto-evolve | 保留，但以**任务**形式进入统一队列，可查看、可打断 |
| 11 | computer-use | 复用天玑现有桌面工具（screenshot / mouse_control / keyboard_control / input_session / browser_control）；子代理用 Claude + DeepSeek |
| 12 | 安全 | 密钥只在 PC 本地；云→PC 的 `code.*` 只走结构化消息；**天玑现有工具（fs / exec / desktop 等）全部保留**，用哪个是 Agent 的决定 |
| 13 | TLS / 域名 / 备份 | 不做，以后不再提 |
| 14 | 清理 | 云端 codex 执行、auto-evolve 直接改云端源码、local-exec 写源码、self-update local 模式等一并清理（§5.6） |
| 15 | App 管理页 | 本期暂缓；只保留“打断逻辑写明白、能正确打断子代理”（§2.7）+ 主聊天页“运行中 ×N”；页面内容存档于 §2.14 |

---

## 1. 现状基线（2026-12-28/29）

### 1.1 部署与资源

| | 云 8.133.190.117（polaris-cloud，user admin） | PC（本机） |
|---|---|---|
| CPU | 2 vCPU（Xeon Platinum） | i5-12400 6 核 12 线程 |
| 内存 | 1.87 GB（MemAvailable ≈ 1.3 GB）+ 4 GB swap | 15.7 GB（常用剩余 3.2–4.5 GB） |
| 磁盘 | 40 GB，剩 19 GB | 数百 GB 空闲 |
| 进程 | supervisor 52 MB + 天枢 service 211 MB；主会话一轮 claude CLI ~230 MB；codex 每回合峰值 ~170 MB | gradle/JDK 已装；**尚未安装 codex CLI** |
| 入口 | 公网 80 → `systemd-socket-proxyd` → `127.0.0.1:17780`（HTTP 明文，不做 TLS）；17780/17781 只绑本机 | 无公网端口 |

- 云端 systemd：`polaris.service`（supervisor + 天枢，active）、`polaris-public.socket`（80 → 17780）。
- 子代理配置现状：`subagent.executor = codex`（codex-cli 0.180），`maxConcurrent: 2`，`timeoutMs` 30 分钟，`maxToolCalls: 60`，模型走 `~/.codex/config.toml`（necodex 中转，`gpt-6.1-terra`，reasoning effort high）。
- 实测（云上）：同时 2 个 codex 任务 ≈ 安全上限；3 个贴顶；4 个会进 swap。
- 实测（云上，stdin 传 prompt 后关闭）：`codex exec` 冷启到 `thread.started` 4.2–5.3 s，页缓存热启 1.5–1.6 s，`resume` 3.3 s；`turn.completed` 后进程退出还要 ~15 s（按 `close` 等会白等，应收到 `turn.completed` 即 kill）；单次 "收到" 模型延迟 10–43 s（中转站波动）。

### 1.2 组件

- **天枢（service/）**：`service/index.mjs` + `service/core/*`。会话、账本（run/task）、日程/提醒/cron、投递、文件、审批、设备路由、子代理、自更新。SDK 引擎 `agent-sdk.mjs` 每回合 `query()` 起一个 claude CLI（`resume: agentSessionId` 续上下文），回合结束即退出。
- **天权（packages/tianquan）**：Android App + `/app/` web，走 v1 兼容协议（REST + WS `/ws`）。
- **天玑（packages/tianji）**：PC 执行器（设备通道 `/ws/device`），能力 echo / sys.info / fs.list/fs.read/fs.write / exec / exec.run + 桌面工具 screenshot / mouse_control / keyboard_control / input_session / browser_control（仅 owner，`desktop.mjs` + `tools.mjs`）。

### 1.3 子代理现状（`service/core/subagent.mjs`）

- `_pump()` 按 `maxConcurrent` 从队列取任务 → 每个任务一个 `codex exec`（首次）或 `codex exec resume --all <thread> -`（续线程）进程，跑完退出。
- 每个任务新建独立 worktree + 分支 `subagent/<taskId>`；**worktree 变了就丢弃旧线程** → 实际上目前每个任务都是新线程。
- 流程：dev 完成 → 程序化测试 + 内置 `reviewer` profile 审核 → pass 自动合并 / reject 返工（最多 2 次）→ 通知。审核在 `_runTask` 内 await，审核期间占着槽。
- 提示词（`_buildCodexPrompt`）：开发 =「你是 Polaris 的代码子代理…」+ 任务书；审核 =「你是 Polaris 的独立代码审核代理…JSON verdict」。**`SUBAGENT-CODING-GUIDELINES` 核心纪律只给 `api` 执行体用，默认 codex 执行体没有。**
- 自动驾驶员 `subagent-autopilot.mjs`：auto-evolve 续派 / 额度耗尽停机 / 非成功终态唤醒主会话。

### 1.4 云 ↔ App 通信（保持现状，不做多会话改造）

- **上行 REST** `/api/v1/*`：`auth/login`（账号+密码 → `tokenId`，30 天；REST 用 `Authorization: Bearer`）、`session/message`（立即 `{ok:true}`，异步 `runTurn`；`clientMessageId` 幂等）、`session/interrupt|compact`、`sessions`（列表/新建/`:id/switch`，**已实现上下文分散到不同会话**）、`sync`、`upload`、`media/:id`、`file/:id`、`schedules`、`crons`、`tasks`、`tools`、`devices`、`ledger`、`settings`、`persona`、`mood`、`context`、`usage/*`、`admin/approvals/:id/decide`、`app/version|download` 等。
- **下行 WS** `/ws?token=<tokenId>&device=<deviceId>`（浏览器 WS 不能带 header，token 走 query；无效 close 4401）。客户端只发 `ping`，其他全走 REST。服务端推送：`hello`、`turn_status`、`assistant`、`error`、`file`、`context`、`approval_request`/`approval.decision`、`delivery`、`task.*`、`subagent_task`、`subagent_status`、`assistant.message`。
- 免登录：`/health`、`/api/v1/auth/login`、`/api/v1/auth/register`（必须邀请码）、`/api/v1/app/version`、静态 `/`、`/app/`；其余 `/api/v1/*` 无 token 401。

### 1.5 代码版本现状

- GitHub：`github.com/xiaoliuliutj/polaris`、`.../jarvis` 均为 **public**（抽查未见 `.env`/`data/`/`userdata/`/密钥）。
- 云端 `/opt/polaris/src`：干净 git checkout，`main == origin/main == 299f2b1`。
- **版本不可追溯**：release `manifest.json` 只有 `version / releaseId / builtAt / treeHash`；`self-update.json` 是 `mode: local, ref: null`；`/api/version` 只返回固定 `service: "0.3.1"`。
- 本地 `E:\polaris`：旧 clone，落后 origin/main 二十多个 commit。
- App：APK 由 PC 的 gradle 8.10.2 构建 → `scripts/publish-app.mjs` → 云端 `data/app-release` + `dl/`，App 检查 `latest.json` 升级。

---

## 2. 目标架构

### 2.1 总览

```
手机 App（天权）
      │  REST /api/v1/*  +  WS /ws（保持现状）
      ▼
云端 polaris（serve，7×24，公网入口）
  主会话（云端常驻 claude+deepseek warm session：人设 + 粗路由 + 转述）
  会话 / 账本 ledger / 记忆 / 日程 / 提醒 / cron / 投递 / 审批 / 设备通道
  代码控制面（code-bridge：code.* 消息投影、任务/Epic 账本、App 事件）
      │  出站 WS（复用 /ws/device 通道，新增 code.* 消息；PC 主动连云）
      ▼
PC（代码执行面）
  ┌ 接收端 daemon（天玑扩展，常驻，开机自启；manager 的“代码部分”）
  ├ 管理员 claude（Claude Agent SDK + DeepSeek 常驻 warm 会话；manager 的“AI 部分”）
  ├ codex 子代理池（epic planner / planner / dev / tester / reviewer / conflict-fix；按回合拉进程，不常驻）
  └ computer-use claude（Claude Agent SDK + DeepSeek 常驻会话；复用天玑桌面工具）
```

- **云 = 嘴和脑子**：接消息、对用户说话（人设）、日常功能、代码任务粗路由、记账、对外展示、合并/推送/上线的指令入口。
- **PC = 手 + 本地管理员**：规划（planner/codex）、改代码（codex）、测试、验收、git/构建、结果汇总回报云端。
- **不需要 Tailscale**：手机连云端；PC 出站连云（NAT 后可通，无入站端口）。

### 2.2 云端职责（保持轻）

| 模块 | 说明 |
|---|---|
| 主会话 | 云端常驻 claude+deepseek warm session（~230 MB）：带人设说话、粗路由（代码修改需求 / 代码查询 / 指令 / 闲聊）、把需求转发 PC、收到结果卡后加人设转述、把用户的打断/合并/推送/上线指令转发 PC；工具：`pc.code_task` / `pc.code_command` / `pc.code_answer`。不做多会话改造，沿用现有 session 列表/切换 |
| 代码控制面 | 新增 `service/core/code-bridge.mjs`：在设备 WS 上与 PC daemon 收发 `code.*`；维护云端账本投影（任务/Epic/结果卡/事件/问题/部署记录）；给 App 提供只读 API 与 WS 推送 |
| 会话/账本 | 主会话时间线 + **账本 ledger**（跨子会话“发生过什么”：任务 id、功能组、Epic、状态、结果卡、决策登记、时间、commit、部署记录）+ 长期记忆；App 只看主会话 + 代码/任务页 |
| 日常功能 | 日程/提醒/cron/投递/文件/mood/state/user_context/审批/设备通道/用量（保留） |
| 部署 | `self.update mode=git ref=<commit>` 拉 main 构建 release → supervisor 切换（可回滚）；不再手改云端源码 |
| 不跑的 | 不跑 codex 开发/测试（1.87 GB 扛不住）；不放代码工作区；不手改源码；不做云端本地改码路径 |

### 2.3 PC 侧组件

| 组件 | 形态 | 职责 |
|---|---|---|
| **接收端 daemon**（manager 的代码部分） | 常驻 Node 进程（天玑扩展，开机自启，出站 WS 连云），~50–100 MB | 云 ↔ PC 通道；任务队列、3 个 codex 槽调度、文件/模块锁表、worktree/branch 管理、进程守护（codex/manager/computer-use）、合并队列的 git 操作、检查门禁、定时器（空闲归档/TTL）、状态落盘、心跳；保留天玑现有桌面工具（供 computer-use） |
| **管理员 claude**（manager 的 AI 部分） | PC 上的 Claude Agent SDK + DeepSeek 常驻 warm 会话（streaming-input 保活，~230 MB；空闲 TTL 回收，任务来时 resume） | 只做决策与编排：判定建普通任务还是 Epic、建/唤醒功能组、校验 planner 的 plan、处理异常（冲突升级/检查失败/问题上报/需求冲突）、生成结果卡与汇报。**不读全量代码、不做详细规划、不直接改业务代码**（只改共享热点文档/决策登记表）；工具：受控 Bash（git/node/检查命令）、Read、`codex.dispatch/status/cancel`、`cloud.report/ask` |
| **codex 子代理池** | codex CLI 0.180，**每回合一个进程**（`codex exec` / `codex exec resume --all <thread> -`），跑完即退；**线程 + worktree + 分支按“功能代理”持久绑定**；不常驻 | 代码相关角色全部在此：epic planner、planner（只读）、dev（读写）、tester/reviewer（独立线程）、conflict-fix（用 dev 线程） |
| **computer-use claude** | Claude Agent SDK + DeepSeek 常驻 warm 会话（~230 MB），独立于 manager；**不占 codex 3 槽** | 接收 manager 的电脑操作任务，用天玑现有桌面工具（screenshot / mouse_control / keyboard_control / input_session / browser_control）操作桌面并回报结果卡 |

### 2.4 主会话与人设

- **人设只挂在“对用户说话”的一层**（主会话）。静态部分（口癖/称呼/句法/禁用词/few-shot/认知设定）进 system prompt 保持稳定（缓存）；动态部分（心情/精力/亲密）继续走现有 mood/state 每轮注入。约束：人设只决定怎么说，不改事实/数字/链接。
- 子代理（codex 规划/开发/测试/审核、manager、computer-use）一律**中性输出**（结果卡），不加载人设。
- **主会话路由规则（system prompt 新增）**：
  - 用户提修改需求 → 调用 `pc.code_task(kind="change", text=用户原始需求 + 相关上下文)`；主会话不整理成结构化 brief，不指定功能组；
  - 用户问“某个功能现在怎么实现的 / 做到哪了” → 进度类先查账本/任务状态直接答；实现细节类调用 `pc.code_task(kind="query", text=问题)`；
  - 用户说“停掉/打断 XX” → 调用 `pc.code_command(action="interrupt", taskId/agentId)`（或让用户从 App 列表选）；
  - 用户说“合并 / 推送 / 上线” → 调用 `pc.code_command(actions=[...], taskId/epicId)`；**只有用户明确说出才算授权**，主会话不得自行决定合并/推送/上线；
  - 用户回答 PC 的问题（需求冲突/澄清） → 调用 `pc.code_answer(questionId, answer)`；
  - 收到 PC 的 `code.task.result` / `code.task.question` / `code.deploy.result` → 用主会话核心里对应上下文加人设回复用户（结果卡原文存账本）。
- 多会话：**不做改造**。`SessionStore` 现有多会话 + REST `sessions` 列表/新建/切换已经能满足“把上下文分散到不同会话”，保持现状。

### 2.5 功能组、角色与引擎

**功能代理（Agent/功能组）**：`{ agentId, topic, modules[], repo, worktree, branch, plannerThreadId, devThreadId, testerThreadId, notesFile, status: active|idle|archived, lastActiveAt, createdAt, archivedAt }`

- 同一功能的任务都落在这个代理上；线程 + worktree + 分支按代理持久；同代理任务串行（1 线程同一时间 1 回合）。
- 不同代理可并行，总数受并发槽位限制（**总槽位 4 = 常驻 manager 1 + 运行中 codex 最多 3**）。
- 空闲 TTL（默认 3 小时无任务）→ 归档：保留线程/分支/worktree 记录与工程笔记，不删线程文件；可按 topic 唤醒（rebase 最新 main 后继续）。活跃 Worktree 超过 30 天未唤醒可在归档清理时删除（分支保留在 origin 或本地分支列表）。
- 新功能组由 manager 在 Epic/任务规划时按 topic 新建；公共核心模块可建 `core/shared` 组；topic 命名归一化（小写、路径分隔用 `-`，如 `tianquan-ui`、`service-subagent`）。

**角色与 codex profile（全部 codex，模型走 `~/.codex/config.toml`：necodex / gpt-6.1-terra）**：

| profile | 用于 | 权限/工作目录 | 线程 |
|---|---|---|---|
| `planner` | 组 planner（每功能组） | 只读（sandbox read-only）；cwd = 主 repo `E:\polaris`；不建分支、不改文件 | 按功能组持久（resume），跨任务复用 |
| `planner`（epic） | epic planner | 只读；cwd = 主 repo；不建分支、不改文件 | 每个 Epic 一次性线程，结束归档 |
| `dev` | dev / conflict-fix | 读写（sandbox workspace-write）；cwd = 功能组 worktree | 按功能组持久 |
| `tester` | tester / reviewer | 独立 worktree（固定 cwd，每任务 `git checkout --detach <devCommit>`）；可写测试/构建产物，禁止改源码；输出 verdict | 按功能组独立线程，不复用 dev 上下文 |
| 管理员 | manager claude | Claude SDK + DeepSeek；工具受控 | 常驻 warm session |

- **提示词按角色不同**：`epic planner` / `planner` / `dev` / `tester-reviewer` / `conflict-fix`（都是 codex 的独立系统提示/角色前缀），manager（Claude+DeepSeek）自己的系统提示。同角色共享角色提示，线程上下文与任务书不同。
- **必须修**：把 `SUBAGENT-CODING-GUIDELINES` 核心纪律拼进 codex dev 提示词（现在只有 api 执行体有）；planner/tester prompt 也引用其测试与验收纪律。
- **输出格式**：planner 的最终消息是 Plan JSON；tester 是 Verdict JSON；dev 是结果摘要（daemon 自动 git commit）；manager 对外是结果卡 JSON。
- **代码视野三层**：① `docs/CODE-MAP.md`（模块/关键文件/接口/不变量/功能→代理归属/测试命令，随 repo 维护）进 planner/dev/tester prompt；② 按需只读检索（grep/read）；③ 规划/验收结论写回账本与代码地图分片。
- **插件**：官方 `openai-api-curated` 市场里纯 skills 类插件可用；首批白名单 `test-android-apps`（adb/emulator/logcat/Perfetto）；不用需要 OpenAI 账号 OAuth 的 MCP 连接器插件（我们走 necodex 中转 key）。PC 装完需验证 `codex exec` 下 skill 注入。
- **codex 调用约束**：`--no-subagents`（禁用 codex 内置多代理，保持 1 进程 = 1 任务/回合）；`approval_policy = "never"`；`sandbox_mode` 按 profile 设；每次调用 `-C <worktree>`、`--skip-git-repo-check`（worker 内已校验）、`--json -o <outFile> -`，prompt 从 stdin 给并关闭；解析 stdout JSONL 事件；见到 `turn.completed` 立即结束回合并 `taskkill /T /F` 进程（不等 `close`，省 ~15 s）；超时/取消同样 taskkill；stderr 落盘。
- **codex 出错分类**：quota/403（暂停队列并上报）、网络错误（重试 1 次）、超时/工具上限（任务失败且带日志）、进程崩溃（重试 1 次）、plan 非法（打回 planner 1 次）。

### 2.6 任务模型与状态机

**Task**：`{ taskId, kind: change|query|plan|dev|test|review|conflict-fix|contract, epicId?, agentId?, goal, acceptance, writeSet[], dependsOn[], source: manual|auto-evolve|system, priority, status, attempts, resultCard, createdAt, startedAt, finishedAt }`

**状态**：`queued → planning → running → verifying → ready (commit+branch 就绪，等待用户合并指令) → merging → merged → pushing → pushed → deployed | failed | cancelled | paused`

- 普通单组需求：`code.task.request(kind=change)` → manager 建 Task → 组 planner 规划（产出 Plan JSON：步骤、writeSet、验收标准、测试要点）→ dev 执行（每回合结束自动 `git add -A && git commit` 到功能组分支，commit message 带 taskId）→ 组 tester 独立线程验收（看 diff + 程序化测试输出 + 验收标准；Verdict JSON: pass / reject + 原因 + 缺失项；reject 带反馈返工，最多 2 次）→ pass 后 manager 跑门禁检查（node --check / 相关单测 / smoke；涉及 App 才 gradle）→ `ready` → 通知云端结果卡「已完成，待你指令合并/推送/上线」。
- **用户指令门**：收到用户明确指令（`code.command`）后按 actions 顺序执行：`merge`（manager 在 PC 合并队列把功能组分支 rebase 到最新 origin/main → `merge --no-ff` 到本地 main）→ `push`（`git push origin main`，或本地 main 已与 origin 同步时跳过）→ `deploy`（云端 `self.update mode=git ref=<commit>`；PC 只回报 commit，云端执行并更新 deployedCommit）。任一动作失败 → 停在该步并上报原因。
- 未获用户指令的任务停在 `ready`，分支/commit 保留；用户可稍后指令，或让用户取消（丢弃分支）。
- 状态与每步事件实时推送云端（→ App 代码/任务页）。

### 2.7 查询 / 追问、打断、进度

**查询（kind=query）**：主会话收到“某功能怎么实现的”之类问题 → 转发给 PC manager：
1. manager 先查本地账本、决策登记表、CODE-MAP 分片；能直接回答（如归属、上次改了什么、状态）→ 直接出结果卡，不占 codex 槽；
2. 不够 → 若问题指向已有功能组（topic/关键词/历史任务能匹配）→ 发给该组的 planner 线程（只读）或（涉及最近代码状态时）dev 线程做只读回合：读 CODE-MAP + 相关文件，输出「答案 + 引用文件/行」；
3. 匹配不到任何组 → 起一次性 `planner` profile 只读回合，在主 repo 直接读代码回答；
4. 查询**不改代码、不建分支、不建 worktree**，结果卡 `kind=query` 写回账本；答案经云端主会话加人设转述用户。
- 查询任务占用 3 个 codex 槽（排队优先于 auto-evolve、低于用户显式需求）；不得打断正在进行的 dev 回合。
- 用户追问正在进行的任务进度（“做到哪了”）→ 主会话直接读云端账本/任务状态回答，不经过 PC。

**打断**（本期只做这条链路；App 管理页暂缓）：

- **入口与目标**：主聊天页保留“运行中 ×N”（现有 `subagent_status` / `code.snapshot` 投影）。用户对主会话说“停掉 X / 停掉第 2 个 / 全停”时，主会话先从云端账本取运行中任务清单（短号 taskId、功能组、当前步骤）匹配目标，调用 `pc.code_command(action="interrupt", taskId | agentId | all)`；有歧义（多个在跑、名字对不上）先列清单问用户，不猜。以后做 App 页时「打断」按钮也只是把操作注入主会话走同一条路，保持结构一致。
- **通道**：`code.command {commandId, taskId|agentId|all, actions:["interrupt"]}` → PC daemon（按 `commandId` 幂等）；目标不存在/已结束 → `code.command.result {ok:false, error:"not_running"|"already_finished"}`。
- **PC 执行（daemon/manager）**：
  1. 解析目标：`taskId` 直接命中；`agentId` 取该组当前运行任务；`all` 逐个中断。排队中的任务直接从队列移除并置 `cancelled`。
  2. 杀进程：codex-runner 记录每次 `codex exec` 的 PID（Windows `spawn` 得到）；中断时立即 `taskkill /PID <pid> /T /F` 杀整棵进程树（含 codex 拉起的子进程）；planner / dev / tester / conflict-fix 任一阶段同理；manager 自己的 claude 回合不杀；任务若在合并队列中 → 移出队列。
  3. 状态：`queued / planning / running / verifying / ready` → `cancelled`（`cancellation: {source:"user", reason:"interrupt"}`）；置 `killedByInterrupt` 标记，不触发失败重试；写 `resultCard(status=cancelled)` 带进度摘要；已 commit 的分支与 worktree 未提交改动都保留（不丢弃）；释放 writeSet 锁与 codex 槽位。
  4. Epic 子任务被打断：该子任务 `cancelled`，Epic 标 `paused`（其余正在跑的子任务继续，不自动连坐）；用户可再下指令恢复/取消 Epic。
  5. 回报：`code.task.event(status=cancelled, cause=interrupt)` + `code.task.result` + `code.command.result {ok:true}` → 云端账本更新 → 主会话确认（“已打断任务 X（功能组 Y，开发阶段），分支与改动保留”）。
  6. 竞态/幂等：中断与 `turn.completed` 同时到 → 以先落定的状态为准；同一 `commandId` 重发不重复杀；杀后 5 s 进程未退 → 再次 `taskkill /F` 并记录。
  7. PC 离线：云端挂起该命令，daemon 重连后按序补发；超过 24 h 未达 → 主会话告知“PC 离线，未执行”。
  8. 恢复：被打断的任务不自动重跑；用户说“继续 X”时，manager 用原 worktree/分支新建 Task（`attempts+1`）并 resume 原 dev 线程。
- **验收**：planner / dev / tester / 排队中 / ready / Epic 子任务六种状态下打断均正确：进程树确认退出、状态 `cancelled`、分支保留、事件与结果卡一致、重复指令幂等、主会话明确回复。

### 2.8 共享、并发冲突与需求冲突控制

**原则**：子代理不共享工作区，只通过 `main` 共享；共享文档单写者 + 分片；合并串行；需求冲突由用户裁决。

**合并队列**：只有 manager 能合入 `main`；一次只合一个——rebase 到最新 `origin/main` → 冲突处理 → 检查（`node --check` / 相关单测 / smoke / 涉及 App 才 gradle）→ `merge --no-ff` →（待用户 push 指令后）push → 广播新 sha 与变更摘要并写账本。各功能组每回合开工前先 `git fetch origin && git rebase origin/main`，brief 带上次以来 main 的变更摘要。

**共享文件分类**：

| 类型 | 例 | 规则 |
|---|---|---|
| 代码/模块 | `service/core/*.mjs`、`packages/tianquan/...` | 派发时按模块切；daemon 维护运行中任务的 `writeSet`，有交集则串行 |
| 共享文档 | `ROADMAP.md`、`IMPLEMENTATION.md`、`README.md`、`CHANGELOG` | 只由 manager 在合并后统一改；子代理把“文档改动建议”写进结果卡 |
| 功能文档 | `docs/features/<topic>.md` | 归该功能组，只有它改 |
| 代码地图 | `docs/code-map/<topic>.md` 分片 → `scripts/build-code-map.mjs` 聚合生成 `docs/CODE-MAP.md` | 组只改自己 topic 的分片；生成物不手编 |
| 决策记录 | `docs/decisions/NNNN-<topic>.md` | 追加式新文件，编号 manager 分配，不改旧文件 |
| 共享热点 | `service/index.mjs`、路由注册、`package.json` 等（清单由 manager 维护） | 仅 manager 在合并队列里串行改，子代理不碰 |

**代码真冲突（rebase 冲突）**：

1. 先合者定契约，后合者适配（不双向返工）。
2. manager rebase 冲突 → `git rebase --abort` → 把冲突文件/hunk + 先合方 diff + 结果卡发回后合组的 dev 线程（同线程 resume，kind=conflict-fix）。
3. dev 组在自己 worktree 里 rebase 整合：两边功能和测试都保留、不得删对方测试，跑检查。
4. 重新入队；同一分支最多 2 轮；仍失败 → manager 重新规划（拆任务 / 串行 / 问用户）。
5. 禁止盲选 ours/theirs；文档冲突 manager 直接解；热点文件冲突视为调度失误，本次 manager 处理并把相关模块后续改串行。

**需求冲突（如 A 要参数 = 2、B 要参数 = 4）**——不是 git 冲突，没有“先合者定契约”，子代理不得自行裁决：

- 检测：派发前查**决策登记表**（`decisions.json`：参数/契约 → 值、来源、日期、决定人）；合并时看结果卡/测试/评审；运行中发现即停。
- 处理：冻结相关任务（只冻结该决策，不阻塞其他任务）→ manager 写冲突卡（两边取值、理由、来源、影响面、可选方案：取 A / 取 B / 按场景拆成两个参数）→ 经云端主会话/App 问用户 → 写决策记录 + 决策登记表 + 契约单一来源（config/schema/constants 常量模块）→ 后合方按决定返工并更新测试 → 解除阻塞。
- 默认规则：用户明确指令优先；同一用户前后指令冲突按最新指令，除非用户要求保留旧的；同一消息内自相矛盾必须问；两个值属于不同场景则拆参数/配置，不强行二选一。
- 预防：决策登记表进 manager/规划者 brief；子代理不得硬编码参数值，必须引用共享契约；结果卡必须列出“本次做出的假设与定下的值”；规划拆任务前先查冲突。

### 2.9 跨功能需求（Epic）

**问题**：功能组按模块长期绑定；一个需求若横跨多个模块（天权 UI + 云端接口 + 共享类型），单个功能组接不了，也不能让两个组各自直接改 main（会出现“只改一半”的状态）。

**改法：在功能组之上加一层“需求/Epic”，功能组仍是干活的模块属主。**

- **云主会话不再决定 topic**：只判断“是代码需求”，把原话 + 上下文转发给 PC manager；涉及哪个/哪几个功能组由 manager 判定。
- **单组需求**：走普通 task（不变）。
- **跨组需求 → 建 Epic**：`Epic { epicId, title, goal, acceptance, branch: epic/<epicId>, baseCommit, tasks[], contract, status: planning|contract|running|integrating|ready|merging|done|failed|cancelled, resultCard }`；`Task` 增加 `epicId / agentTopic / dependsOn[] / writeSet / contractRef`。
- **职责边界（谁规划、谁调度）**：
  - **manager 不做规划**：不读全量代码、不写详细方案。它只做编排：判定是否建 epic（凭 CODE-MAP 索引 + topicHint，不深入代码；拿不准就建 epic 交 planner 判断范围）、建任务、排依赖/并发、加锁、合并队列、跑门禁、生成结果卡与汇报。
  - **规划全部由 planner 角色产出**：单组需求 → 该组 planner；跨组需求 → 一次性的 **epic planner**（只读线程，不属任何功能组，不产出代码改动）+ 各组 planner 细化。manager 只校验 plan 合法性（有 writeSet/验收/DAG），不合法或冲突再打回或问用户。
- **Epic 流程**：
  1. **Epic 规划（epic planner，不是 manager）**：为 epic 拉起一次性只读 epic planner 线程，读 CODE-MAP + 相关代码，产出：涉及的功能组（新模块则新建组；公共核心可设 `core/shared` 组）、子任务 DAG、各组 writeSet、**接口契约草案**（共享类型/协议字段/配置名，单一来源）、各组任务书要点；各组 planner 再在本组线程里按契约细化详细计划 + 验收标准。
  2. 契约先行：manager 在集成 worktree（`wt/_epic/<epicId>`，分支 `epic/<epicId>` 从 origin/main 建）把契约文件（共享热点，manager 所有）提交进去；涉及的功能组需先空闲且分支与 main 同步，把组分支 fast-forward 到 epic 分支；各 dev 任务基于 epic 分支开做。
  3. 并行开发：各功能组 dev 在自己的分支按契约做；dependsOn 由 daemon 排；writeSet 重叠照旧串行；同组仍串行。
  4. 各组验收：组 tester 独立线程验收通过 → manager 合并队列合入 **epic 分支**（不是 main）。
  5. 集成验收：全部子任务合入后，manager 在 epic 分支跑完整检查（node --check / 单测 / smoke / gradle）+ 独立集成评审线程（只拿原始需求验收标准 + epic diff，不带任何组上下文）。
  6. **ready → 用户指令**：通知云端「跨功能需求已完成，待指令合并/推送/上线」；收到用户明确指令后，epic 分支 rebase 到最新 origin/main → 检查 → `merge --no-ff` 到 main → push → 云 deploy 一次。**main 上不会出现半完成状态**。
  7. 失败/取消：未合入的 epic 直接丢弃分支（功能组分支恢复基点）；合入后出问题 `git revert -m 1 <merge>` + 重新 deploy。
- **文件锁按 Epic 聚合**：epic 开始时申请所涉文件/模块写锁，其他非 epic 任务避开；epic 内子任务之间再按各自 writeSet 串行。
- **快速路径**：极小跨模块改动（文案/常量/一处引用，不涉及接口）不建 epic——manager 自己做，或指定一个组用扩展 writeSet，前提相关模块当前空闲。
- **原子 vs 分批**：默认整个 epic 一次合入 main、一次 deploy；若改动大且可向后兼容，拆成多个向后兼容的小 epic/契约 PR 分批合（先加字段/接口，后切换，最后删旧）。
- **并发**：epic 子任务和其他任务共用 3 个 codex 槽；同时活跃 epic 建议 1–2 个；用户在等的 epic 可插队。
- **展示**：云账本记 epic + tasks；App 显示“跨功能需求”及各组子任务进度；给用户的结果卡是 epic 级的。

### 2.10 auto-evolve（任务化）

**现状（2026-12-29，云端代码实现）**：auto-evolve 目前确实是代码形式，不是 AI 轮询：
- `service/core/subagent-autopilot.mjs`：每天 `subagent.autopilotStartHour`（默认 09:00）由代码层触发当日第一单；任务成功合并后冷却 `autopilotIntervalMinutes`（默认 30 分钟）自动续派下一单；`selfcheck → auto-evolve` 阶段闸门（当日自检未完成则延后）；额度耗尽写 `workspace/auto-evolve-state.json` 的 `quotaExhausted=true`，`subagent.mjs` 的 `_autoEvolveQuotaStopped` 当日拦单；失败终态唤醒主会话兜底。
- 任务书（goal/acceptance/context）内置在 autopilot 常量里，读 `docs/AUTO-EVOLUTION.md`、`docs/ROADMAP.md`（开发线/优化线交替选步）、`docs/IMPLEMENTATION.md` 等；profile `auto-evolve`；`subagent.dispatch` 工具供主会话派单；`scripts/smoke-subagent-autopilot.mjs` 冒烟。
- 执行在云端 codex 子代理（worktree 在云端、自动审核、**自动合并**），`auto-evolve-loop` 定时 AI 轮询已停用。

**迁移后**：
- 保留 autopilot 的定时/续派/阶段闸门/额度停机逻辑，只把“派单目标”从云端 subagent 换成 PC 任务队列：生成 `source=auto-evolve` 的任务（goal/acceptance/context 引用 AUTO-EVOLUTION.md、ROADMAP.md 等），走与手动需求相同的功能组 / planner / dev / tester 流程；文档/路线图在 PC 仓库里更新。
- **不再自动合并/推送/上线**：到达 `ready` 后与其他任务一样等用户明确指令（§2.11），auto-evolve 不自动部署。
- **开关（必须能开关）**：全局开关 `auto-evolve.enabled`（持久化在状态文件/配置，owner 可经主会话工具或 App 随时切换，**立即生效、不需要重启**）＋单任务取消/打断；关闭时不再派新单，已排队未开始的 auto-evolve 任务移出队列/暂停；打开后按既有节奏继续。
- 优先级低于手动需求；可被用户查看、打断、取消。
- 每日汇报：从账本读取昨天合并/就绪的 auto-evolve 结果卡汇总。
- 失败兜底：原“云端 AI 介入直接改代码”改为 manager 出失败结果卡 → 主会话告知用户，不自动改云端源码。
- 额度耗尽（codex 403）→ 写 auto-evolve 状态并暂停后续派单，上报主会话。
- `docs/AUTO-EVOLUTION.md` 随迁移更新（PC 任务化流程 + 用户指令门）。

### 2.11 审批门（提交 / 合并 / 推送 / 上线）

| 动作 | 谁执行 | 门禁 |
|---|---|---|
| `git add/commit`（功能分支） | dev 回合结束时 daemon 自动执行 | 自动，无需指令 |
| `merge`（分支 → 本地 main；或 epic → main） | manager 合并队列 | **必须用户明确指令**（主会话转发 `code.command actions=["merge"]`） |
| `push`（origin main） | manager | **必须用户明确指令**（`actions=["push"]`） |
| `deploy`（云 `self.update mode=git ref=<commit>`） | 云端 | **必须用户明确指令**（`actions=["deploy"]`，通常与 merge/push 同句：“合并推送上线”） |
| 需求冲突裁决 / 澄清提问 | 用户 | 必须用户回答（`code.answer`） |
| 取消/打断任务 | manager（经主会话指令） | 用户操作或自然语言指令 |
| 危险命令/敏感操作（删除数据目录、force push、改系统配置、发布 APK 给 App 下载） | — | 列为待用户批准问题（`code.task.question`），未批不做 |

- 用户一句“合并、推送、上线” → 主会话按顺序发 `code.command {actions:["merge","push","deploy"]}`；也可只做其中一两个（“先合并，别上线”）。
- 结果卡 `ready` 时主会话必须明确问用户要不要合并/推送/上线，不得擅自推进。

### 2.12 computer-use 子代理（Claude + DeepSeek）

- 复用**之前构建好的天玑桌面工具**：`screenshot`、`mouse_control`、`keyboard_control`、`input_session`、`browser_control`（`packages/tianji/desktop.mjs`，仅 owner）。
- 形态：PC 本地 Claude Agent SDK + DeepSeek 常驻 warm 会话，独立于 manager、不占 codex 3 槽；把桌面工具作为会话工具（本地直接调用，不经云端往返）。
- 任务来源：manager 收到“电脑使用”类任务（如云端主会话转来的桌面操作请求）后派给它；结果卡回报给 manager/云端。
- 权限：仅 owner 设备；computer-use 会话保持 `permissionMode: 'default'`，仅显式允许 `mcp__desktop__screenshot`、`mcp__desktop__mouse_control`、`mcp__desktop__keyboard_control`、`mcp__desktop__input_session`、`mcp__desktop__browser_control`；允许名单不应用于 manager 或其他会话。操作受 `input_session` 现有中止机制（Esc/浮标）保护；敏感操作（发送消息、删除文件、支付/登录）先问用户。
- 不与 Skydive/第三方桥接集成；不做额外电脑操作能力，先把现有桌面工具跑通。
- **优先级提前**（2026-12-29）：排在 P1，与 manager 并行实现（不依赖 codex/合并队列），先跑通。
- 配置：复用云端主会话现有的 Claude+DeepSeek key/配置（用户后续要改再改）。

### 2.13 信息共享

- 账本（云 + PC 本地 `ledger/`）+ 功能代理线程（PC）+ repo/git（代码事实真源）+ `docs/CODE-MAP.md`（分片 + 生成）+ 结果卡（结构化）。
- 审核/测试只看任务书、验收标准、diff、程序化测试输出；不看开发线程的自述。
- 跨功能靠 repo/git + 账本结论 + 项目笔记 + Epic 契约，不互看转录。
- **事项真相归属**：PC 本地为事实所有者（任务/Epic/功能组/决策/队列/锁落盘在 PC `data-pc/`）；云端 ledger 是投影（收到 `code.*` 事件更新），断线重连时 PC 发快照对齐。

### 2.14 App「代码 / 任务」页（**暂缓，本期不做**）

> 2026-12-29 决定：App 管理页暂缓；本期只做 §2.7 的打断链路（主会话列出运行中子代理 + 自然语言打断）和主聊天页“运行中 ×N”。以下内容作为以后做页面时的设计存档。

页面入口：App 底部/侧栏「代码」tab（主聊天页顶部保留“运行中 ×N”小条，点开进此页）。

1. **状态条**：PC 在线/离线、manager 状态、运行中 codex 数 `n/3`、排队数、当前分支/deployedCommit 落后提示（PC 落后 origin N、云落后 main N）。
2. **功能组/子代理列表**：topic、状态（空闲/规划/开发/测试/排队/等待指令/已归档）、当前任务标题、最后活跃时间、所在分支与最近 commit；点进去看详情。
3. **任务 / Epic 列表**：任务标题、来源需求原文摘要、kind、状态、所属组/Epic、创建/耗时；Epic 显示为分组，含子任务进度；auto-evolve 来源打标。
4. **任务详情时间线**：步骤（plan/dev/test/合并/部署）起止时间、每个 codex 回合耗时/token/工具摘要、实时日志尾部、结果卡（summary/commit/tests/filesChanged/decisions/assumptions/openItems）、diff、测试输出、关联 commit。
5. **操作（全部经主会话，保持结构一致性）**：
   - 「打断」：显示在运行中的子代理旁 → 注入主会话 → 主会话发 `code.command interrupt`；
   - 「待你指令」卡片：任务/Epic 到 `ready` 后出现「合并」「推送」「上线」按钮（以及“全部执行”），点按即把明确指令发给主会话执行；
   - 需求冲突/澄清问题卡片：显示选项，点选即 `code.answer`；
   - 「取消任务」「暂停 auto-evolve」。
6. **审批/问题列表**：等待用户回答的 `code.task.question` 汇总（含敏感操作审批）。
7. **部署记录**：最近 release 的 commit/deployedCommit/builtAt、App 版本。

后端 API（v1 兼容层新增，均需登录 token）：`GET /api/v1/code/overview`、`GET /api/v1/code/agents`、`GET /api/v1/code/tasks`、`GET /api/v1/code/tasks/:id`、`GET /api/v1/code/epics`、`POST /api/v1/code/tasks/:id/interrupt`（→ 主会话）、`POST /api/v1/code/tasks/:id/command`（→ 主会话）、`POST /api/v1/code/questions/:id/answer`（→ 主会话）。WS 推送：`code.snapshot`、`code.agent`、`code.task`、`code.epic`、`code.question`、`code.deploy`。

---

## 3. 云 ↔ PC 通信协议

### 3.1 传输与鉴权

- 复用现有设备通道 `/ws/device`（PC daemon 出站连云；沿用天玑设备配对/设备 token 鉴权）；新增能力声明 `caps: ["code.v1", ...]`。
- 统一信封：`{ v: 1, id, type, ts, deviceId?, payload }`；请求/响应或事件均带 `id`；`code.task.event` 带 `taskId + seq` 单调序号；断线重连后 PC 先发 `code.snapshot` 全量状态，云端从快照对齐，再补发未确认命令（按 `id` 幂等，超过 24h 的未确认任务标 `unknown` 并在 App 提示）。
- 云端拒绝未知 `type` / 未声明能力设备的 `code.*` 消息；PC daemon 只接受白名单 `type`，不执行任意 shell。

### 3.2 消息表

| 方向 | 消息 | 内容 |
|---|---|---|
| 云 → PC | `code.task.request` | `{taskId, kind: change|query, requirement（原始需求原文）, context（最近对话摘要/相关账本引用，可选）, source: manual|auto-evolve, baseCommit, expectedMain, createdAt}` |
| 云 → PC | `code.command` | `{commandId, taskId?, epicId?, agentId?, actions: ["interrupt"|"cancel"|"merge"|"push"|"deploy"], note?}`（合并/推送/上线只能由用户明确指令触发，主会话负责） |
| 云 → PC | `code.answer` | `{questionId, answer}`（用户对需求冲突/澄清/审批的回答） |
| 云 → PC | `code.snapshot.request` | `{}`（重连或 App 刷新时请求全量状态） |
| PC → 云 | `code.snapshot` | 全量状态：agents、tasks 摘要、epics、questions、deployedCommit、队列、锁、最近结果卡 |
| PC → 云 | `code.task.event` | `{taskId, epicId?, agentId?, seq, event: status|step|token|tool|log|result, data}` |
| PC → 云 | `code.task.result` | `{taskId, kind, resultCard}`（结果卡 schema 见 3.3） |
| PC → 云 | `code.task.question` | `{questionId, taskId/epicId, kind: requirement_conflict|clarify|approval, question, options[], context, createdAt}` |
| PC → 云 | `code.command.result` | `{commandId, ok, error?, data?}`（如 merge/push 的 commit、失败原因） |
| PC → 云 | `code.heartbeat` | `{repoHead, originMain, dirty, deployedCommit, activeCodex, queueLen, freeMem, managerStatus, computerUseStatus, version}` |
| 云 → PC | `code.heartbeat.ack` | `{deployedCommit, now}` |

### 3.3 结果卡 schema

```json
{
  "taskId": "t_...",
  "epicId": null,
  "kind": "change|query|plan|dev|test|review|conflict-fix",
  "status": "done|failed|cancelled|ready|blocked|answered",
  "summary": "一句话结论（中文，中性）",
  "answer": "query 类回答（含引用文件/行）",
  "branch": "work/<agentId>",
  "commit": "<sha>",
  "filesChanged": ["path"],
  "tests": [{"name": "...", "cmd": "...", "status": "pass|fail|skip", "outputTail": "..."}],
  "decisions": [{"key": "maxConcurrent", "value": 3, "source": "user|planner|manager", "rationale": "..."}],
  "assumptions": ["..."],
  "openItems": ["..."],
  "artifacts": [{"type": "diff|log|file", "ref": "..."}],
  "usage": {"codexTurns": 1, "inputTokens": 0, "outputTokens": 0},
  "durationMs": 12345,
  "attempts": 1,
  "startedAt": "...", "finishedAt": "..."
}
```

- `decisions` 必须写“本次定下的值/假设”，供决策登记表与冲突检测。
- `query` 结果卡 `status=answered`，无 branch/commit。

### 3.4 持久化数据（PC `data-pc/`）

- `agents/<agentId>.json`：功能组（topic、modules、worktree、branch、各 threadId、notesFile、status、lastActiveAt）。
- `tasks/<taskId>.json`、`epics/<epicId>.json`：任务/Epic 状态、plan、结果卡、依赖。
- `decisions.json`：决策登记表（参数/契约 → 值、来源、日期、决定人、taskId）。
- `queue.json`、`locks.json`（可重启重建，但落盘用于恢复）。
- `events/<taskId>.jsonl`：事件流（seq）。
- `ledger/YYYY-MM-DD.jsonl`：滚动账本（结果卡、决策、命令、部署）。
- `prompts/`：各角色 prompt 模板（repo 内 `prompts/code/*.md` 同源，版本随仓库）。
- 写入用“临时文件 + rename”保证原子；启动时恢复队列/任务状态（running → 标 interrupted 并等指令/自动重试一次）。

### 3.5 关键时序

**① 修改需求（单组）**
```
手机 → 云主会话：需求（原始文本）
  → 主会话调 pc.code_task(kind=change, text=原文+上下文) → code.task.request
  → PC daemon → manager：判定功能组（已有/新建）
  → 组 planner 规划（Plan JSON）→ manager 校验 → daemon 建 Task
  → dev 回合（worktree/branch）→ 自动 commit → tester 独立线程验收
  → 通过 → manager 门禁检查 → ready → 结果卡回云 → 主会话问用户「要合并/推送/上线吗？」
  → 用户明确指令 → merge → push → 云 deploy(git ref) → deployedCommit 更新 → 主会话告知用户
```

**② 查询 / 追问**
```
手机 → 主会话：某功能怎么实现的？
  → 主会话 pc.code_task(kind=query, text=问题) → code.task.request
  → PC manager：先查账本/CODE-MAP → 不够则对应组 planner/dev 只读回合 / 一次性 planner
  → 结果卡（answer + 引用）→ 云 → 主会话加人设转述
```

**③ 打断**
```
App 代码/任务页点「打断」/ 用户对主会话说「停掉 X」
  → 云端注入主会话时间线 → 主会话 pc.code_command(action=interrupt, taskId)
  → code.command → PC daemon/manager：taskkill /T /F codex → 任务 cancelled（分支保留）
  → code.command.result + 结果卡 → 主会话确认
```

**④ 合并/推送/上线**
```
任务 ready → 主会话问用户
  → 用户：「合并推送上线」→ 主会话 pc.code_command(actions=[merge,push,deploy], taskId)
  → PC：merge 到本地 main → push origin main → 回报 commit
  → 云：self.update mode=git ref=<commit> → 更新 deployedCommit → code.deploy 事件 → 主会话告知
```

**⑤ 需求冲突**
```
PC planner/manager 发现与决策登记表/他组冲突 → code.task.question(kind=requirement_conflict, options)
  → 云主会话加人设问用户 → 用户选择 → 云 code.answer → PC 写决策记录/登记表 → 后合方返工 → 继续
```

---

## 4. 并发与资源预算

| 位置 | 常驻 | 峰值 | 内存估算 |
|---|---|---|---|
| 云 | 主会话常驻 claude+deepseek 1 个（~230 MB）+ 天枢 service（~211 MB）+ supervisor（~52 MB） | 同上（不跑 codex） | ~1.0–1.2 GB（可用 1.3 GB，可行；**不要**在云上跑 codex） |
| PC | 接收端 daemon ~0.1 GB + manager claude 常驻 ~0.23 GB + computer-use claude 常驻 ~0.23 GB | + codex 最多 3 × ~0.17 GB ≈ 0.5 GB | ~1.1 GB（含偶发 gradle 构建 ~0.3–0.5 GB 则 ~1.5 GB；PC 常用剩余 3.2–4.5 GB，可行；开游戏/浏览器/多 VS Code 时下调并发） |

**已定并发设定**：

- **总并发槽位 = 4**：常驻 **manager 占 1 槽**，所以**同时运行的 codex 子代理最多 3 个**（`maxConcurrent = 4`，其中 manager 不参与排队）。
- manager（Claude Agent SDK + DeepSeek）**常驻**（warm session，空闲 TTL 30 分钟回收，任务来时 resume）。
- **codex 不常驻**：每回合一个进程（`codex exec` / `codex exec resume`），跑完即退；线程/worktree/分支按功能代理留在磁盘。**代码相关角色全部用 codex**（epic planner / planner / dev / tester / reviewer / conflict-fix），共用这 3 个槽。
- **computer-use 用 Claude Agent SDK + DeepSeek 常驻会话**（不是 codex 进程），不占 codex 3 槽；与 manager 共用 Claude/DeepSeek 账号额度；空闲 TTL 30 分钟。
- 每个 codex 进程 = 1 个回合（一次 prompt 到 `turn.completed`）；同功能代理同时间只跑 1 个回合（串行）；“并发数”= 槽位数，不是固定工人。
- 回合结束判定以 `turn.completed` 为准并 kill 进程（不要等 `close`，否则白等 ~15 s）。
- 避免 build 与多个 codex 同时跑（gradle 吃满 6C）：有构建时把 codex 并发临时降到 1–2。
- 超时/重试默认：planner 回合 10 分钟、dev 30 分钟、tester 20 分钟、epic planner 15 分钟；单任务返工最多 2 次；同一分支冲突整合最多 2 轮。
- 功能组空闲 TTL 默认 3 小时归档。
- 不设常驻 codex 进程（也不考虑“4 个常驻 codex”）；以后若确需常驻，只考虑 1 个 `codex app-server` 进程托管多个线程（实验性，可回退到每回合 exec）。

---

## 5. 代码管理与同步（四处）

### 5.1 原则

**GitHub `main` 是唯一真源；PC 是唯一改代码的地方；云和 App 都是发布/部署产物。**

| 位置 | 是什么 | 真源？ | 谁动它 | 怎么更新 |
|---|---|---|---|---|
| GitHub `main` | service / supervisor / core / scripts / packages(shared/tianquan/tianji) / docs / prompts | ✅ | 功能分支 →（用户指令）merge →（用户指令）push；tag 打版本 | — |
| PC `E:\polaris` | 工作台 + codex worktrees + 构建机（gradle→APK） | 否（工作副本） | codex 只在功能分支/worktree 里改；manager 改共享热点文档 | `git fetch/pull --ff-only`；worktree 从 origin/main 建；合并后 push main（用户指令） |
| 云端 `/opt/polaris/src` + `releases/` | 部署源 + 运行版本（只读产物） | 否（产物） | **不手改** | `self.update mode=git` 拉 main 构建 release → supervisor 切换（可回滚） |
| App（天权 APK） | 安装包 | 否（产物） | 不改 | PC 从 main 的 tag 构建 → `scripts/publish-app.mjs` → 云 `app-release/latest.json` → App 升级 |

- 全部代码都在 GitHub monorepo，PC 一次 clone 全量。
- 云端 `/opt/polaris/src` 只是 GitHub main 的镜像（部署/诊断用），部署后须 fast-forward 到 origin/main；PC 上原有 `PolarisSyncCloud` 定时任务（每 5 分钟 `reset --hard cloud/main`）只在云镜像 == origin/main 时才安全，否则会把 PC 新提交回滚——因此每次 push 后要把云镜像 fast-forward 到 origin/main（不依赖停用该任务）。
- PC 不需要也不该有云端运行态/机密：云端 `data/`、真实 `polaris.config.json`、`.env` 不上 PC；测试用 `polaris.config.example.json` + 临时数据目录。
- 工作目录约定：主工作副本 `E:\polaris`；功能组 worktree `E:\polaris-wt\<agentId>`（分支 `work/<agentId>`，从 origin/main 建）；tester worktree `E:\polaris-wt\<agentId>-tester`；Epic 集成 worktree `E:\polaris-wt\_epic\<epicId>`（分支 `epic/<epicId>`）；PC worker 状态 `E:\polaris-pc\`（daemon 配置、`data-pc/`、日志；**不在 git 仓库内**）。

### 5.2 版本可追溯（先改）

1. `core/build-release.mjs`：构建时 `git -C <workspace> rev-parse HEAD`（+ `git status --porcelain` 判断 dirty）→ 写进 `manifest.json`：`gitCommit` / `gitDirty`。
2. 服务读当前 release manifest，在 `/health`、`/api/version` 返回 `commit`、`builtAt`；`data/self-update.json` 的 `last` 记 `commit`。
3. 云上只允许 `self.update mode=git`（delete local 模式）；**移除 auto-evolve 直接 `self.write` 改 `/opt/polaris/src` 再 `local` 部署**。
4. PC 回报 `commit`（每次 merge/push 后）；APK 的 versionName/构建信息带 commit。
5. `docs/CODE-MAP.md` 由 `scripts/build-code-map.mjs` 聚合 `docs/code-map/<topic>.md` 生成（生成物入库或 CI 校验；本方案：生成物入库，合并队列里自动重生成，不一致则打回）。

### 5.3 版本握手

- 云持有：`deployedCommit`（当前 release manifest 的 gitCommit）+ `githubMainHead`。
- PC 心跳/任务开始时：先 `git fetch origin`，上报 `{repoHead, originMain, dirty}`。
- 任务下发带 `baseCommit = deployedCommit`；PC 校验 baseCommit 在本地存在（不在则重 fetch / 报错）；单组任务从 origin/main 建/更新工作分支；完成后（用户指令 merge/push）`git push origin main` 并回报新 commit；云 `deploy from git ref=<commit>`，成功后更新 `deployedCommit` 并回报 PC。
- 规则：
  - `deployedCommit == origin/main`：正常；
  - `origin/main` 领先 `deployedCommit`（有已 push 未部署的提交）：以 origin/main 为基准（部署会一起带上），brief 里两者都写明；
  - `deployedCommit` 不是 origin/main 的祖先（云上被本地改过/未提交）：**告警并拒绝任务**，先修。改为只 from git 部署后不会出现。
- 防漂移：三处都能显示“云落后 main N 个提交 / PC 落后 origin N 个提交”；App 代码/任务页显示云端 commit。

### 5.4 分支、worktree、提交规则

- 分支：功能组 `work/<agentId>`（常驻）；Epic 集成 `epic/<epicId>`；Epic 期间组分支 fast-forward 到 epic 分支，子任务通过后合入 epic 分支；Epic 合入 main 后所有组分支同步到 main。
- 单组任务通过合并队列合入 main（待用户 merge 指令）；merge 用 `--no-ff` 保留任务记录；commit message 带 `taskId`/`agentId`。
- commit 自动：每回合结束后 daemon 在 worktree 里 `git add -A && git commit`（无改动则跳过）；commit 前校验未跟踪的大文件/密钥模式（`.env`/`credentials`）并阻止提交。
- worktree 清理：Epic 分支合入后删集成 worktree 与临时 tester checkout；归档功能组保留 worktree 记录，超过 30 天未活跃可删 worktree（分支保留）；合并后的功能分支不删除（保留历史）。

### 5.5 APK 构建发布

- PC 从 main 的 tag 构建：`gradle`（JDK21 / Gradle 8.10.2 已装）→ 产物带 versionName + commit；`scripts/publish-app.mjs` 上传云端 `data/app-release` + `dl/` + `latest.json`。
- **发布 APK 属于“上线”类敏感操作**：需用户明确指令/审批后才发布。
- Android 测试（`test-android-apps` 插件 / 模拟器）在 PC 上做，需要时在任务书里写明。

### 5.6 清理清单（不再需要的功能一并移除）

1. 云端 codex 子代理执行：`service/core/subagent.mjs` 的云端 `executor=codex` 执行路径、云端 worktree/队列 → 停用/替换为代码控制面（云端只做投影与记账）。
2. 云端 auto-evolve 直接 `self.write` 改 `/opt/polaris/src` + `local` 部署 → 移除；改为生成任务（§2.10）。
3. 云端 `local-exec` 对 `/opt/polaris/src` 的 fs/exec 写能力 → 移除代码相关工具注册（不再手改云端源码）；只保留部署/只读诊断所需。
4. `self-update` 的 `local` 模式 → 只保留 `git` 模式。
5. 天玑现有全部工具（`fs.*` / `exec` / `exec.run` / `desktop` 等）**全部保留，不删除**；用哪个由 Agent 决定（2026-12-29 决定）。
6. 多会话改造（sessionId 贯通、context-store 按会话、`'default'` 硬编码等）→ 不做（沿用现有 sessions 列表/切换）。
7. TLS / 域名 / 数据备份 → 不做，不再挂待办。
8. 云端旧 subagent 相关的队列/AI 驾驶员若与新任务队列重复 → 合并/删除旧路径，只保留一套任务账本。

---

## 6. 安全与权限（已定）

- **密钥只在 PC 本地**：codex 的 `~/.codex/config.toml`（necodex token）与 manager/computer-use 的 Claude+DeepSeek key 存在 `E:\polaris-pc\config.local.json`（Windows ACL 仅当前用户可读），不进 git、不上云、不进日志（日志脱敏 `token/authorization/key`）。
- **云 ↔ PC**：复用现有 `/ws/device` 设备 token 鉴权 + 能力声明；`code.*` 消息有严格 schema，未知 type 拒绝；**天玑现有工具（fs/exec/desktop 等）全部保留**，用哪个是 Agent 的决定。**接受不做 TLS 的风险**（用户决定）：token 走公网明文连接，靠账号/邀请码与设备 token 保护；不在 App/日志暴露 token。
- **codex 权限**：planner/epic planner 只读 sandbox；dev/tester/conflict-fix 用 `workspace-write`（只写 worktree 与临时目录）；`approval_policy = never`；`--no-subagents`；**Windows 实测（codex 0.180）**：默认的 read-only / workspace-write 会拦截所有 shell 命令（`CreateProcess ... rejected by policy`）；调用时带 `--enable experimental_windows_sandbox` 后沙箱生效（只读禁写、workspace-write 可在 worktree 写），仍不使用 `danger-full-access`。若未来版本移除该 feature 再评估受限兜底（worktree cwd + prompt 禁越界 + 回合后 git 审计）。
- **manager（Claude）工具权限**：Bash 白名单（git、node、npm、gradle/gradlew、目录查看等）经 canUseTool 拦截；Read 限 repo/`data-pc`；Edit 只允许共享文档与决策登记表、代码地图分片（热文件）；不得直接改业务源码；合并/推送/上线只按用户指令执行。
- **computer-use**：仅 owner 设备；保持默认权限模式，仅允许五个指定桌面 MCP 工具（screenshot、mouse_control、keyboard_control、input_session、browser_control），名单只作用于 computer-use 会话；桌面工具沿用 `input_session` 的 Esc/浮标中止；敏感动作先问用户。
- **审批/问题**：敏感操作、需求冲突、澄清走 `code.task.question` → 主会话问用户 → `code.answer`。
- **审计**：每次 codex 回合保留 stderr/stdout 事件日志与结果卡（PC `data-pc/logs/` + 云端账本摘要）；Git 历史即代码变更审计。

---

## 7. 实施计划（全量）

> 实现顺序；后续可一次性全量实现，但建议按此顺序开发自测。

### P0 基线（云 + 仓库 + PC 环境）
- 版本可追溯：`core/build-release.mjs` 写 `gitCommit/gitDirty`；`manifest.json`、`/health`、`/api/version`、`self-update.last` 带 commit。
- 云端只 `deploy from git`；移除 local 模式与 auto-evolve 直接改码；清理清单 §5.6 第 1–5 项。
- PC：`git clone` 全量 repo（或打开现有 `E:\polaris` 更新到 origin/main）；安装 codex CLI 0.180 + `~/.codex/config.toml`（provider/key/model/effort）；`codex plugin add test-android-apps@openai-api-curated` 并验证 `codex exec` 模式生效；验证 Windows 下 sandbox 支持情况。
- 把 `SUBAGENT-CODING-GUIDELINES` 核心纪律拼进 codex dev 提示词。
- **验收**：`/health`、`/api/version` 显示 commit；云上 deploy 后能回滚；PC `codex exec` 一回合成功且 `turn.completed` 即杀进程。

### P1 PC 执行面（单功能组端到端）
- 天玑扩展：`code.*` 消息收发（复用 `/ws/device`）、daemon 状态落盘 `E:\polaris-pc\data-pc\`。
- manager（Claude+DeepSeek warm session）+ 受控 Bash/Read + `codex.dispatch/status/cancel` 工具。
- codex runner：exec/resume 封装、profile 沙箱、事件解析、`turn.completed` kill、超时/取消（taskkill /T）、错误分类/重试、日志、token 统计。
- 功能组注册表 + 持久 worktree/branch + 组 planner（只读 planner profile）+ dev + tester（独立 worktree/线程）+ 合并队列（rebase/merge --no-ff/检查）+ 自动 commit。
- 主会话：`pc.code_task` / `pc.code_command` / `pc.code_answer` 工具 + 路由规则 prompt；结果卡转述；云端账本投影 + `code.*` REST/WS 给 App（先仅数据）。
- 用户指令门：ready 后等用户 merge/push/deploy 指令；deploy 走 `self.update mode=git`。
- 查询（kind=query）与打断链路（§2.7）：主会话从账本列出运行中子代理；`code.command interrupt` → `taskkill /T /F` → 状态 cancelled、事件/结果卡/确认；覆盖 planner / dev / tester / 排队 / ready / Epic 子任务；PC 离线挂起补发。
- **computer-use claude（优先级提前，与 manager 并行）**：复用天玑现有桌面工具（本地调用）+ 现有 Claude+DeepSeek 配置；manager 派发桌面任务、结果卡回传、敏感操作先问用户。
- **验收**：手机提一条单组需求（原始需求）→ PC 完成 dev+tester → 返回结果卡 → 用户说“合并推送上线” → 云部署成功 → 主会话告知；账本可查任务时间线；主会话说“停掉 X”能正确打断子代理（进程退出、分支保留）；`deployedCommit` 更新；computer-use 完成一次桌面操作任务。

### P2 规划者、Epic、冲突、调度
- epic planner（一次性只读）+ Epic 对象/分支/集成 worktree/契约先行/DAG/集成评审/一次合入；快速路径。
- 冲突规则落地：合并队列冲突退回后合组、需求冲突问题卡/决策登记表/决策记录、文件锁/writeSet、共享热点和共享文档 manager 单写、CODE-MAP 分片 + 生成脚本。
- 功能组生命周期：3h 空闲归档、唤醒、工作目录与线程持久绑定、并发 3 槽调度/优先级（用户 > auto-evolve）。
- auto-evolve 任务化接入统一队列。
- **验收**：双组并发改同一共享文档不冲突（分片/manager 单写）；真实 rebase 冲突按流程退回解决；A=2/B=4 需求冲突走问题卡问用户；Epic 端到端（App+service 同时改）原子合入。

### P3 可观测性（App 管理页暂缓，不做；computer-use 已提前到 P1）
- 观测：每任务耗时/token/工具摘要、错误告警（主会话提醒）、配额耗尽暂停 auto-evolve、日志查看。
- **验收**：结果卡/事件/告警在账本和主会话可查；auto-evolve 开关切换立即生效。
- （App「代码/任务」页暂缓，见 §2.14；以后再做。）

### 文件落点（monorepo）
- 云：`service/core/code-bridge.mjs`（新）、`service/core/code-prompts.mjs`（或 `prompts/code/*`）、`service/core/agent-sdk.mjs`（主会话 warm session 移植自 Jarvis）、`service/core/subagent.mjs`（远程化/退役旧 codex 执行）、`service/core/subagent-autopilot.mjs` + auto-evolve（任务化）、`service/compat/v1-http.mjs` + `v1-ws.mjs`（code API/事件）、`core/build-release.mjs` / `self-update.mjs` / `http-api.mjs`（commit 追溯、git-only）。
- PC：`packages/tianji/` 新增 `code-daemon.mjs`（队列/槽/锁/合并队列/状态）、`code-manager.mjs`（Claude warm session）、`codex-runner.mjs`、`code-store.mjs`、`git-ops.mjs`、`desktop-agent.mjs`（computer-use，复用 `desktop.mjs`）；`prompts/code/*.md`（epic-planner/planner/dev/tester-reviewer/conflict-fix/manager）；复用 `packages/tianji/desktop.mjs` 给 computer-use。
- App：`packages/tianquan` 的「代码/任务」页面（**暂缓**）；本期只保留主聊天页“运行中 ×N”与主会话打断/指令的现有通道（无需新增页面）。
- 测试：`scripts/smoke-code-*.mjs`（fake codex / 本地 git 仓库模拟）；P0 起每阶段加冒烟。

---

## 8. 验收与测试要点

- 单元/冒烟：协议 schema 校验、幂等、快照恢复；合并队列冲突/需求冲突各一条；决策登记表读写；功能组归档/唤醒；codex runner 的 `turn.completed` 即杀与超时/取消。
- 端到端（PC 真 codex）：单组修改需求、查询、打断、合并/推送/上线、Epic 跨组、auto-evolve 任务、computer-use 桌面操作。
- 回归：现有 24 套冒烟（见 IMPLEMENTATION.md）保持通过；云端不跑 codex；`/health` 带 commit。
- 安全：密钥不入库（`git grep` 检查）、日志脱敏、越界改动不合并、敏感操作问题卡。

---

## 9. 改动量评估与无缝上线（2026-12-29 评估）

**结论**：可以无缝——云端改动全部是增量、带开关（默认关闭）、不改现有 REST/WS 协议与数据结构；用现有 `self.update mode=git` → supervisor drain → 重启新 release → 健康检查 → 失败自动回滚 的发布流程上线，不需要手动停服务。唯一非零窗口是部署本身的重启几秒（现有发布机制如此：`svc.drain` 最多等 60 s 让进行中的回合收尾，随后重启、健康检查）。

### 9.1 现有发布机制（读代码确认）

- `supervisor.mjs`：守护 `service/index.mjs`；`deploy(dir)` → 校验 manifest/treeHash → `svc.drain`（`deploy.drainTimeoutMs` 默认 60 s，停止新回合、等 activeRuns 归零）→ 停旧进程 → 起新 release → `/health` 检查 → 失败自动回滚上一版；保留 `keepReleases` 个 release，支持 rollback。
- `self-update.mjs`：`action=deploy mode=git` → `deployFromGit` → `core/deploy-source.mjs` 的 `fetchGitRelease` 克隆 GitHub 仓库 `ref` → 用**根目录不可变核心** `core/build-release.mjs` 构建 release；`package-lock.json` 有变化时在根目录 `npm ci --omit=dev`。
- **不可变核心**（`/opt/polaris/supervisor.mjs`、`/opt/polaris/core/*`、`/opt/polaris/polaris.mjs`）不随 release 发布，只能 SSH 更新；`core/build-release.mjs` 改动在下次 deploy 生效（不需重启 supervisor），`supervisor.mjs` 改动需要重启 supervisor（触发一次服务重启）。
- release 内容：`service`、`packages/tianji`、`packages/shared`、`packages/tianquan/web`、`web`、`package.json`、配置模板、文档；不含 `core/`、`scripts/`、`data/`、`node_modules`。
- 根目录 `polaris.config.json` 在服务启动时读取 → 改配置需要一次部署/重启（或用状态文件/owner 工具做热开关）。
- 现状：root `core/` 与 `src/core/` 一致；当前 release `2026-12-28T09-23-22`；service 运行中。

### 9.2 改动量估算（文件 / 新增或改动行数）

| 模块 | 内容 | 量级 | 风险 |
|---|---|---|---|
| 云 · code-bridge | `service/core/code-bridge.mjs`：code.* 消息、快照/幂等、任务/Epic/功能组/问题投影、账本、状态查询 | 新 ~500–700 行 | 低（纯新增，带开关） |
| 云 · 设备通道 | `channels/device.mjs` 分发 code.*（仅对声明 `code.v1` 的设备） | 改 ~40–60 行 | 低 |
| 云 · 主会话工具/提示 | `tools.mjs` 新增 `pc.code_task/code_command/code_answer`；`prompt.mjs` 路由规则 | 改 ~100–150 行 | 低–中（靠 prompt 调优） |
| 云 · 主会话 warm session | 从 Jarvis 移植 `agent-session.mjs` + `agent-sdk.mjs` 改造，带 `agent.warmSession.enabled` 开关 | 新 ~250–350 行 + 改 ~100–150 行 | **中**（改主链路，必须开关+可回滚） |
| 云 · auto-evolve 任务化/开关 | `subagent-autopilot.mjs` 派单目标换 code-bridge；总开关（持久化、立即生效）；`subagent.mjs` 旧路径保留到切换后 | 改 ~150–200 行 | 中 |
| 云 · 版本追溯/清理 | `core/build-release.mjs` manifest 写 commit；`/health`、`/api/version` 返回 commit；`self-update` 只 git 模式；旧 subagent 退役 | 改 ~80–150 行 | 低（核心需 SSH） |
| PC · daemon/存储 | `code-daemon.mjs`（队列/槽/锁/合并队列/定时器/快照/心跳）、`code-store.mjs`、`git-ops.mjs` | 新 ~900–1,400 行 | 中 |
| PC · codex runner | `codex-runner.mjs`（exec/resume、事件解析、turn.completed 即杀、超时/取消/taskkill、错误分类、token/日志） | 新 ~300–450 行 | 中（Windows 进程树） |
| PC · manager | `code-manager.mjs`（Claude warm session + 工具 + 编排逻辑，复用 Jarvis warm session 做法） | 新 ~400–600 行 | 中–高（决策逻辑靠 prompt 调） |
| PC · 角色 prompt | `prompts/code/*.md`（epic-planner/planner/dev/tester-reviewer/conflict-fix/manager） | 6 个文件 | 中（质量需迭代） |
| PC · computer-use | `desktop-agent.mjs`（Claude warm session + 现有 `desktop.mjs` 工具） | 新 ~150–250 行 | 低 |
| PC · 天玑接入 | `packages/tianji/index.mjs` 处理 code.*、启动 daemon、能力声明 `code.v1` | 改 ~80–120 行 | 低 |
| App | 本期不做（管理页暂缓） | 0 | — |
| 测试 | `scripts/smoke-code-*.mjs`（fake codex + 本地 git 仓）：协议/合并/冲突/打断/Epic/auto-evolve | 新 ~600–1,000 行 | — |
| **合计** | ~18–22 个文件 | **约 3,500–5,000 行（含测试）** | |

工作量粗估（单人、含自测）：P0 约 0.5–1 天；P1 约 4–6 天；P2 约 3–5 天；P3（观测）约 0.5–1 天；合计约 8–13 个工作日。主要不确定性是 manager/planner 提示词调优与真实 codex 回合的反复调试，代码本身难度不高。

### 9.3 无缝上线步骤（不关线上版本）

1. **拆小步合并 + 开关**：云端新代码先合入 main 且默认关闭（`code.bridge.enabled=false`、`code.executor` 仍为原云端值、`agent.warmSession.enabled=false`、auto-evolve 原逻辑不动）。第一次部署只增加“休眠代码”，线上行为不变。
2. **兼容性**：
   - 新 WS 消息只在设备 `hello.caps` 含 `code.v1` 时才发（旧天玑 / 手机客户端完全收不到新消息）；
   - 不改现有 REST / WS / 会话 / 账本字段；新数据写新文件（云 `data/code-*`、PC `data-pc/`），无需迁移；
   - `polaris.config.json` 结构不变（新配置项代码里有默认值）；不新增 npm 依赖（避免 `npm ci` 与发布体积风险）。
3. **部署顺序**：低峰用 `self.update deploy mode=git ref=<commit>` 部署带休眠代码的 release（drain ≤60 s → 重启 → `/health` → 失败自动回滚）；确认旧功能照常。PC 侧拉代码、装 codex、起 daemon（PC 未就绪不影响云端）。
4. **切换**：打开 `code.bridge.enabled` / `code.executor=remote`（配置改动或 owner 工具热开关；前者需一次部署/重启）→ 先只让测试需求走 PC；验证通过后再把主会话提示词/工具切到 PC，旧 cloud subagent 路径保留但停用（作回退）。
5. **回滚**：任一环节异常 → `self.update rollback` 回上一 release，或把开关关回去；旧 subagent / auto-evolve 代码在清理前都还在。
6. **清理**：远程链路稳定运行几天后，再部署“删除旧 cloud codex 执行 / auto-evolve 直改”的 release（纯删除，风险低）。
7. **不可变核心**（manifest commit、必要时的 supervisor）：通过 SSH 更新 `/opt/polaris/core/`；`build-release.mjs` 改动下次 deploy 生效；若动 `supervisor.mjs` 则挑低峰重启一次 supervisor（同现有部署的重启窗口）。
8. **主会话 warm session**：单独 flag（`agent.warmSession.enabled`，默认 false），先在云端对比验证再打开；出问题关 flag 或回滚 release。

---

## 附录 A：代码审查发现（2026-12-28，基于 `299f2b1`）

1. `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` 确实能阻止 Bash 超时转后台吊死回合（已确认有效并部署）。
2. 中断/超时落盘的 `partialText` 只写进会话，`v1-ws.mjs` 的 `turn.failed` 分支没有把这条 assistant 消息实时推给 App（`assistant.message` 事件现成但没 emit）→ App 要刷新才看到。
3. `agent-sdk.mjs` 的 `partialText = collected`，多轮 steering（`while(true)` + `drainInstructions`）时只保留最后一轮，前轮 `fullText` 会丢。
4. catch 分支落盘 `partialText` 绕过了 `memory.ingestTags`（`[MEMORY:…]` 标签可能原样露出、记忆没存）。
5. 失败/中断回合不调 `usageStore.record`，用量统计偏低。
6. codex 执行体的开发提示词没有包含完整编码规范（只有 api 执行体的 `SUBAGENT_SYSTEM_PROMPT` 有）。
7. 子代理每个任务新建 worktree → 线程每次被重置（“常驻线程”名存实亡）；审核在 postProcessing 内串行占槽。
8. 硬编码 `'default'` 会话：`scheduler.mjs:261`、`device-events.mjs:119`、`email-watcher.mjs:51`、`tasks.mjs:117`、`subagent-autopilot.mjs:339/375`；`subagent.mjs:706` 通知用 `getCurrentId`；`context-store` 每用户单文件；WS 事件不带 `sessionId`（**本方案不做多会话改造，此项不修**）。

## 附录 B：服务器与仓库安全观察

- SSH（22）仅公钥登录；`~/.ssh/authorized_keys` 3 条：`jarvis-polaris-deploy`（本机部署 key）、`swas-imported-key`（阿里云控制台导入）、一条无注释——后两条建议核对，不需要则删。
- 公网开放 22 + 80（80 → 17780 明文，**按决策不做 TLS**）；17780/17781 仅 127.0.0.1；主机无 ufw/firewalld（靠安全组）。
- 80 端口免登录面：`/health`、`/`、`/app/`、`/api/v1/app/version`、`auth/login|register`（注册要邀请码）；其余 `/api/v1/*` 401。
- GitHub `polaris` / `jarvis` 仓库为 **public**（代码公开；未见凭证/数据入库；公开的 `polaris.config.json` 无密钥）。

## 附录 C：关键数值速查

- 云：2 vCPU / 1.87 GB RAM（可用 ~1.3 GB）/ 4 GB swap / 19 GB 磁盘；service 211 MB、supervisor 52 MB；主会话 claude ~230 MB。
- PC：i5-12400 6C12T / 15.7 GB（常用剩余 3.2–4.5 GB）/ 磁盘充足 / JDK21 + Gradle 8.10.2 已装 / 未装 codex CLI。
- codex：每回合一个进程，峰值 RSS ~170 MB（`--version` 只看版本 23 MB、~0.2 s，**不代表真实启动**）；`codex exec` 实测（云上，stdin 传 prompt 后关闭）：冷启到 `thread.started` 4.2–5.3 s，页缓存热启 1.5–1.6 s，`resume` 3.3 s；`turn.completed` 之后进程退出还要 ~15 s（按进程 close 等待会白等，应按 `turn.completed` 结束回合并 kill）；同一句“收到”的模型延迟 10–43 s 波动（中转站）；`exec`/`resume` 一次一线程一回合。
- 云上 codex 并发：2 稳、3 贴顶、4 进 swap（所以云上 0 个 codex）；PC 并发设定：总槽位 4 = manager 常驻 1 + codex 最多 3 + computer-use claude 常驻（不占 codex 槽）。

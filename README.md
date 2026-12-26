# Polaris（北极星）

云端常驻的个人 AI 核心。当前进度：**功能框架已全量落地**——会话/记忆/模型/工具/设备/执行/调度/任务/审批/文件/用量，PC Web 控制台 + Android 原生 App 骨架。

> 实现细节、模块接口、扩展指南、变更记录见 [`docs/IMPLEMENTATION.md`](docs/IMPLEMENTATION.md)。
> Jarvis 功能基线（北极星 v1.0 对齐基准）见 [`docs/JARVIS-BASELINE-v1.0.md`](docs/JARVIS-BASELINE-v1.0.md)。
> 设计文档见 `E:/Jarvis/userdata/user_1efb13a1ec/workspace/Polaris-*.md`。

## 组件

| 组件 | 位置 | 职责 |
|---|---|---|
| **Supervisor**（不可变核心） | `supervisor.mjs` + `core/` | 守护、崩溃重启、deploy/rollback/restart、健康检查、部署前预检，以及核心自带的构建/哈希/部署来源工具；不随 release 发布，不可自改 |
| **Tianshu**（天枢） | `service/` | 云端服务：HTTP + WebSocket，认证、配对、会话、记忆、Claude Code SDK Agent、工具路由、执行会话 |
| **Tianji**（天玑） | `packages/tianji/` | Windows 执行器：配对、出站长连、fs/exec 工具、执行会话（流式） |
| **Tianquan**（天权） | `packages/tianquan/` | 控制端：CLI 调试端 + Android 原生 App（Kotlin + Compose，会话/任务/日程/审批/设置/设备） |
| **PC Web** | `web/` | 浏览器控制台：会话、任务、日程、文件、审批 |
| **App 前端** | `packages/tianquan/web/` → `/app/` | 拷自 Jarvis App 的前端页面；经 `service/compat/` 的 v1 适配层（`/api/v1/*` + `/ws`）对接北极星 |
| 共享协议 | `packages/shared/` | 协议、错误模型、配置、ID |

## 快速开始

```bash
# 1. 启动云端（默认 mock 模型，不需要 Key）
node polaris.mjs start
node polaris.mjs status

# 2. 首次初始化 owner（仅本机）
node packages/tianquan/cli.mjs setup owner <密码>

# 3. 聊天（也可以用浏览器打开 http://127.0.0.1:17780 或 App 前端 http://127.0.0.1:17780/app/）
node packages/tianquan/cli.mjs chat "你好，Polaris"
node packages/tianquan/cli.mjs history 20

# 日程 / 定时任务 / 后台任务 / 审批 / 投递
node packages/tianquan/cli.mjs schedule add "开会" "2026-12-04 10:00" 10
node packages/tianquan/cli.mjs cron add daily-check daily 9 0 "检查今日安排"
node packages/tianquan/cli.mjs task create "整理今天的待办"
node packages/tianquan/cli.mjs task
node packages/tianquan/cli.mjs approvals
node packages/tianquan/cli.mjs delivery

# 4. 启动 PC 执行器（会打印配对码）
TIANJI_WORKSPACE="E:/polaris/test-workspace" node packages/tianji/index.mjs

# 5. 另开终端，用配对码批准
node packages/tianquan/cli.mjs pair <配对码>
node packages/tianquan/cli.mjs devices

# 6. 工具 / 执行
node packages/tianquan/cli.mjs echo "hello"
node packages/tianquan/cli.mjs fs.write hello.txt "hello from tianshu"
node packages/tianquan/cli.mjs fs.read hello.txt
node packages/tianquan/cli.mjs exec 'node -e "console.log(1)"'
```

## 配置真实模型

默认 `agent.engine = "sdk"`，使用 Claude Code SDK，需要 Anthropic 兼容模型：

```json
"agent": { "engine": "sdk" },
"model": {
  "provider": "anthropic",
  "baseUrl": "https://api.example.com/anthropic",
  "model": "your-model",
  "apiKeyEnv": "POLARIS_MODEL_KEY"
}
```

然后设置环境变量 `POLARIS_MODEL_KEY`；密钥不写进配置文件。

- 离线 / OpenAI 兼容：设 `agent.engine = "custom"`，`model.provider = "openai"`。
- 当前默认配置仍是 `model.provider = "mock"`，用于无 Key 冒烟。

## 检查

```bash
node scripts/preflight.mjs        # 语法/配置/入口
node scripts/smoke.mjs            # 会话/记忆/多用户/用量/Web
node scripts/smoke-device.mjs     # Tianji 配对 + 工具调用
node scripts/smoke-scheduler.mjs  # 日程/定时任务/Run/Task
node scripts/smoke-scheduler-tz.mjs     # 时区（scheduler.timezone 生效）
node scripts/smoke-approval.mjs   # 工具审批
node scripts/smoke-approval-restart.mjs # 审批持久化（重启恢复）
node scripts/smoke-files.mjs      # 文件上传/下载/生成
node scripts/smoke-locks.mjs      # 工作区写锁
node scripts/smoke-promote.mjs    # Run 转后台 + 任务恢复
node scripts/smoke-model-stream.mjs     # custom 引擎 SSE 真流式
node scripts/smoke-deploy-source.mjs    # 部署来源 git / artifact
node scripts/smoke-sdk.mjs        # Claude Code SDK 真实链路（有模型环境才跑）
```

## 认证与配对

- `setup`：首次初始化 owner（仅限本机调用）
- `login <user> <pass>` / `logout` / `me`：会话令牌（30 天，服务端可吊销）
- 设备配对：设备发起 → 显示 8 位配对码（5 分钟有效）→ 已登录用户 `pair <码>` 批准 → 设备拿到令牌
- 设备令牌按设备独立，可吊销；服务端只存哈希
- WS 连接首条消息必须 `auth`，未认证连接 5 秒断开
- 设备与用户绑定：只能操作自己名下的设备

令牌文件（0600）：
- 控制端：`~/.polaris/user.json`
- 设备端：`~/.polaris/device.json`

## 工具清单（Tianji）

- `echo`、`sys.info`
- `fs.list` / `fs.read` / `fs.write`（工作区白名单、哈希冲突保护、读取上限 256KB）
- `exec.run`（短时命令，带超时/输出上限，给 Agent 用）
- `exec`（执行会话：stdout/stderr 流式、stdin、取消、超时、输出上限 1MB）

## Android 天权

`packages/tianquan/android/` 是 Kotlin + Jetpack Compose 原生工程（不是 WebView 套壳）：

- 底部导航：会话 / 任务 / 日程 / 审批 / 设置
- OkHttp WebSocket：认证、chat.send、会话同步、断线重连
- 设备配对：设置页生成配对码 → 控制端批准 → 本机作为执行设备
- 原生工具：定位 / 短信 / 闹钟 / 通知（DeviceClient）
- 前台服务骨架（通知渠道、常驻通知、开机拉起）
- 构建说明见该目录的 `README.md`

## 构建 release / 部署 / 回滚

```bash
node scripts/build-release.mjs           # 输出 dist/polaris-<version>
node polaris.mjs deploy dist/polaris-<version>
node polaris.mjs deploy-git [ref]        # 从 git 拉取构建并部署（默认按 deploy.channel）
node polaris.mjs deploy-artifact <url> [sha256]  # 下载 artifact（.tar.gz）并部署
node polaris.mjs rollback
```

## Jarvis 数据迁移

```bash
node scripts/import-jarvis.mjs --src "E:/Jarvis/userdata/user_1efb13a1ec" --data "E:/polaris/data" --user owner --dry-run
```

确认后去掉 `--dry-run`；会先备份目标，不迁移模型 Key/凭证。

## 已验证行为

- 初始化 owner、登录/登出、邀请码注册、令牌校验
- 设备配对：发起 → 批准 → 设备拿令牌 → 上线
- 设备与用户隔离（只能操作自己的设备）
- 工具路由：`command → device → result`，支持默认设备
- 执行会话：stdout/stderr/退出码、取消、超时
- 会话/记忆/模型/Agent 工具循环（mock 模型可离线跑）
- Run/Step 落盘、取消、重启后 interrupted
- 日程提醒、定时任务、后台任务、离线投递
- 工具审批（挂起 → 决策 → 继续/拒绝）
- 文件上传/下载/生成、用量汇总
- PC Web 控制台
- 服务重启 / 部署 / 回滚后设备自动重连

## 下一步

- Android 在真机/Android Studio 编译验证
- Android 前台服务接管 WS、Room 缓存
- Task 租约/promote、工作区写锁
- 安全/观测/计费（按设计暂缓）

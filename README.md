# Polaris（北极星）

云端常驻的个人 AI 核心。当前进度：**F1 核心链路已跑通**——会话/记忆/模型/工具/设备/执行，外加 Android 原生骨架。

> 实现细节、模块接口、扩展指南、变更记录见 [`docs/IMPLEMENTATION.md`](docs/IMPLEMENTATION.md)。
> 设计文档见 `E:/Jarvis/userdata/user_1efb13a1ec/workspace/Polaris-*.md`。

## 组件

| 组件 | 位置 | 职责 |
|---|---|---|
| **Supervisor** | `supervisor.mjs` | 不可变核心：守护、崩溃重启、deploy/rollback/restart、健康检查、部署前预检 |
| **Tianshu**（天枢） | `service/` | 云端服务：HTTP + WebSocket，认证、配对、会话、记忆、模型、工具路由、执行会话 |
| **Tianji**（天玑） | `packages/tianji/` | Windows 执行器：配对、出站长连、fs/exec 工具、执行会话（流式） |
| **Tianquan**（天权） | `packages/tianquan/` | 控制端：CLI 调试端 + Android 原生 App 骨架（Kotlin + Compose） |
| 共享协议 | `packages/shared/` | 协议、错误模型、配置、ID |

## 快速开始

```bash
# 1. 启动云端（默认 mock 模型，不需要 Key）
node polaris.mjs start
node polaris.mjs status

# 2. 首次初始化 owner（仅本机）
node packages/tianquan/cli.mjs setup owner <密码>

# 3. 聊天
node packages/tianquan/cli.mjs chat "你好，Polaris"
node packages/tianquan/cli.mjs history 20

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

`polaris.config.json` 默认 `model.provider = "mock"`。改用真实模型：

```json
"model": {
  "provider": "openai",
  "baseUrl": "https://api.example.com/v1",
  "model": "your-model",
  "apiKeyEnv": "POLARIS_MODEL_KEY"
}
```

然后设置环境变量 `POLARIS_MODEL_KEY`；密钥不写进配置文件。

## 检查

```bash
node scripts/preflight.mjs       # 语法/配置/入口
node scripts/smoke.mjs           # service + mock 模型 + 会话/记忆（8 项）
node scripts/smoke-device.mjs    # service + Tianji 配对 + 工具调用（7 项）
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

- 登录页 + 会话页 + 流式回复
- OkHttp WebSocket：认证、chat.send、会话同步、断线重连
- 前台服务骨架（通知渠道、常驻通知、开机拉起）
- 构建说明见该目录的 `README.md`

## 部署与回滚

```bash
node polaris.mjs deploy <release目录>   # 需包含 service/index.mjs；部署前自动预检
node polaris.mjs rollback
```

## 已验证行为

- 初始化 owner、登录/登出、令牌校验（未登录/坏令牌被拒绝）
- 设备配对：发起 → 批准 → 设备拿令牌 → 上线
- 设备与用户隔离（只能操作自己的设备）
- 工具路由：`command → device → result`
- 执行会话：stdout/stderr/退出码、取消、超时
- 会话/记忆/模型/Agent 工具循环（mock 模型可离线跑）
- 服务重启 / 部署 / 回滚后设备自动重连

## 下一步

- 调度/投递（cron/日程）
- Run/Task 持久化 + 租约
- 审批 + 推送
- 文件上传下载
- Android 常驻服务接管 WS、Room 缓存、原生工具
- 安全/观测/计费（按设计暂缓）

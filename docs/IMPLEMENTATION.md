# Polaris 实现文档

> **活文档规则：任何代码修改都必须同步更新本文档。**
> 至少要更新：对应模块说明、接口/协议变化、当前状态、变更记录。
> 本文档是后续修改的第一查阅入口；设计概念以 `workspace/Polaris-*` 设计文档为准，本文负责「代码实际长什么样」。

- 文档版本：v0.2.0（2026-12-03）
- 代码版本：`package.json` 0.2.0
- 分支：`feat/f1-core`
- 平台：服务端 Linux / 天玑 Windows / 天权 Android

---

## 1. 当前能力总览

| 模块 | 状态 | 说明 |
|---|---|---|
| Supervisor | ✅ 可用 | 守护、崩溃退避、deploy/rollback/restart、健康检查、部署前预检 |
| 认证与配对 | ✅ 可用 | setup/login/logout、8 位配对码、设备令牌哈希、WS auth |
| 会话存储 | ✅ 可用 | 每用户默认会话、JSONL 消息、seq、messageId 幂等 |
| 长期记忆 | ✅ 可用 | JSONL、类型分组、`[MEMORY:...]` 提取、memory.add/list 工具 |
| Prompt | ✅ 可用 | 规则/人设/记忆/设备/工具分段组装 |
| 模型适配 | ✅ 可用 | mock / OpenAI 兼容 / Anthropic；统一 complete 接口 |
| Agent 循环 | ✅ 可用 | 模型 → 工具 → 结果 → 再模型；回合串行、超时、错误落盘 |
| 工具路由 | ✅ 可用 | local 工具 + 设备工具；显式/来源/唯一设备路由 |
| Tianji | ✅ 可用 | 配对、WS 长连、fs/echo/sys/exec.run、exec 会话流式 |
| CLI 控制端 | ✅ 可用 | setup/login/pair/chat/history/memory/tools/exec |
| Android 原生骨架 | 🧱 骨架 | Compose 登录/会话、OkHttp WS、前台服务；未在本机编译 |
| 调度/投递 | ⏳ 未做 | 设计已定，代码未落地 |
| 文件通道 | ⏳ 未做 | 目录/工具可复用，HTTP 上传下载未接 |
| Run/Task 持久化 | ⏳ 未做 | 设计已定，代码未落地 |
| 审批/推送 | ⏳ 未做 | 设计已定，代码未落地 |
| 安全/观测/计费 | ⏸ 暂缓 | 仅保留最小基础 |

---

## 2. 目录与模块职责

```
polaris/
├─ polaris.mjs                 # CLI：start/stop/status/restart/deploy/rollback/logs
├─ supervisor.mjs              # 不可变核心：守护 + 部署（控制口 127.0.0.1）
├─ service/                    # Tianshu
│  ├─ index.mjs                # 组合根：装配 HTTP/WS/存储/模型/工具
│  ├─ http-api.mjs             # REST 路由（auth/pair/session/memory/devices）
│  ├─ auth.mjs                 # 用户、会话令牌、设备配对、设备令牌
│  ├─ ws-server.mjs            # 零依赖 WebSocket 服务端
│  ├─ channels/
│  │  ├─ client.mjs            # /ws/client 控制器通道
│  │  └─ device.mjs            # /ws/device 设备通道
│  └─ core/
│     ├─ paths.mjs             # 用户数据路径唯一事实源
│     ├─ json-store.mjs        # 原子 JSON / JSONL 工具
│     ├─ session-store.mjs     # 会话与消息
│     ├─ memory-store.mjs      # 长期记忆
│     ├─ prompt.mjs            # 系统提示组装
│     ├─ model.mjs             # 模型适配层
│     ├─ tools.mjs             # 工具注册表 + 设备工具 schema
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
│  │  ├─ tools.mjs             # 短时工具（fs/echo/sys/exec.run）
│  │  └─ exec.mjs              # 长时执行会话（stdin/取消/超时/流式）
│  └─ tianquan/
│     ├─ cli.mjs               # 控制端 CLI（调试/验收用）
│     └─ android/              # Kotlin + Compose 原生 App 骨架
├─ scripts/
│  ├─ preflight.mjs            # 语法/配置/入口预检
│  ├─ smoke.mjs                # service + mock 模型冒烟
│  └─ smoke-device.mjs         # service + Tianji 配对/工具冒烟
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

### 3.1 模型适配（service/core/model.mjs）

```js
client.complete({
  system,        // 系统提示
  messages,      // 内部消息数组
  tools,         // [{ name, description, inputSchema }]
  signal,        // AbortSignal
})
// → { text, toolCalls: [{ id, name, args }], usage: { input, output, cacheRead, cacheWrite } }
```

- 新增 provider：实现一个 adapter，加入 `createModelClient` 分支
- 内部消息：`user` / `assistant`（可带 toolCalls）/ `tool`（toolCallId + content）
- 错误统一映射到 `MODEL_*`

### 3.2 工具注册（service/core/tools.mjs）

```js
registry.schemas()                  // 给模型的工具定义
registry.hints(userId)              // 给提示词的简短说明
registry.execute(name, args, ctx)   // → { ok, data }
// ctx: { userId, sessionId, sourceDevice, messageId, runId }
```

- local 工具：直接 handler
- device 工具：`DEVICE_TOOLS` 登记 schema，`DeviceManager.call` 路由
- 新增工具：登记 schema +（local handler / device 能力名）

### 3.3 设备路由（service/core/devices.mjs）

```js
devices.register(conn, { userId, deviceId, name, caps, platform })
devices.call(userId, tool, args, { target, sourceDevice, timeoutMs }) // Promise
devices.execStart(userId, msg, client)
devices.unregister(conn)
```

路由顺序：显式 target → 来源设备 → 第一个具备能力的在线设备 → 报错（`DEVICE_OFFLINE` / `DEVICE_CAPABILITY_MISSING`）。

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
3. 模型调用 → 文本分段 emit `text.delta`
4. 有工具调用 → emit `tool.call` → 执行 → 落盘 tool 消息 → emit `tool.result` → 继续模型
5. 无工具调用 → 落盘 assistant 消息 → emit `turn.finished`
6. 任何异常 → 落盘 system 错误消息 → emit `turn.failed`

同一 `userId:sessionId` 串行执行；回合超时由 `agent.turnTimeoutMs` 控制。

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
| `device.list` | — | 设备列表 |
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
| `error` | `error` | 统一错误信封 |

### 4.2 WS `/ws/device`

认证：`auth`（设备令牌）→ `hello`（deviceId/name/caps/platform/protocol）→ 心跳 10s。

- 服务端 → 设备：`call`、`exec.start/write/cancel/status`
- 设备 → 服务端：`result`、`exec.started/stdout/stderr/exit/status`

### 4.3 REST

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 健康检查（无敏感信息） |
| GET | `/api/version` | 协议/服务版本 |
| POST | `/api/setup` | 初始化 owner（仅本机） |
| POST | `/api/login` / `/api/logout` | 登录/登出 |
| GET | `/api/me` | 当前用户 |
| POST | `/api/pair/init` | 设备发起配对 |
| GET | `/api/pair/status?pairId=` | 设备轮询 |
| POST | `/api/pair/claim` | 用户批准配对 |
| GET | `/api/devices` | 设备列表（在线 + 已配对） |
| GET | `/api/session/current` | 会话快照 |
| GET | `/api/session/history` | 历史消息（afterSeq/limit） |
| POST | `/api/session/send` | 同步发消息（调试/CLI） |
| GET/POST | `/api/memory` | 记忆读取/写入 |
| DELETE | `/api/memory/:id` | 删除记忆 |

响应统一信封：成功 `{ ok:true, data }`；失败 `{ ok:false, error:{ code,message,details?,retryable?,traceId? } }`。

---

## 5. 数据布局

```
data/
  auth/
    users.json              # scrypt 密码哈希
    sessions.json           # 会话令牌哈希
    device-tokens.json      # 设备令牌哈希
    pairings.json           # 配对记录
  users/<uid>/
    sessions/
      index.json
      default.json          # 会话 meta（seq/agentSessionId）
      default.messages.jsonl
    memory/long-term.jsonl
    persona.md
    devices.json
    files/{inbox,outbox,sent,screenshots}/
    app/{settings.json,models.json,usage/}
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
- 当前模型默认 `mock`，无需 Key 即可跑通全链路
- 真实模型示例：

```json
"model": {
  "provider": "openai",
  "baseUrl": "https://api.example.com/v1",
  "model": "your-model",
  "apiKeyEnv": "POLARIS_MODEL_KEY"
}
```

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
node scripts/preflight.mjs       # 语法/配置/入口
node scripts/smoke.mjs           # service + mock 模型 + 会话/记忆
node scripts/smoke-device.mjs    # service + Tianji 配对 + 工具调用
```

当前冒烟结果：`smoke` 8/8，`smoke-device` 7/7。

### 7.5 部署 / 回滚

```bash
node polaris.mjs deploy <release目录>
node polaris.mjs rollback
```

`deploy` 会先跑预检；失败拒绝切换。当前 release 目录约定：包含 `service/index.mjs` 的目录。

已实测：部署到 `releases/<id>` 后会话数据不丢；回滚到 `.` 后仍可继续聊天。
注意：修改 `supervisor.mjs` 本身后，需要 `node polaris.mjs stop && start` 才会加载新代码；修改 `service/` 只需 `restart`。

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

## 9. 已知限制（按优先级）

1. **模型不是真流式**：当前 provider 调用是完整响应，`text.delta` 按 120 字切块发送；后续在 adapter 内加 SSE。
2. **没有 Run/Task 持久化**：回合只存在消息里；`runId` 仅用于事件关联。
3. **没有审批**：工具调用直接执行；高风险工具未拦截。
4. **没有调度/投递**：cron/日程未接。
5. **没有文件上传下载**：目录与工具未接 HTTP。
6. **Android 未编译**：本机无 Android SDK；代码按标准工程编写。
7. **Android 前台服务未接管 WS**：当前 WS 在 App 进程，服务只占位。
8. **安全/观测/计费**：按设计暂缓；仅保留令牌、目录隔离、错误 traceId。
9. **Supervisor 控制口是 HTTP 127.0.0.1**：设计目标为本地 socket，后续可替换传输层，接口不变。

---

## 10. 变更记录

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
- 冒烟：8/8、7/7

---

## 11. 与设计文档的对应

| 设计文档 | 本文对应 |
|---|---|
| 主文档 §5 会话/记忆 | §3.4、§5 |
| 主文档 §6 工具系统 | §3.2、§3.3 |
| 主文档 §7 执行通道 | §4.2、Tianji `exec.mjs` |
| 主文档 §8 调度/投递 | 未实现 |
| 主文档 §9 消息协议 | §4.1 |
| 主文档 §10 认证/配对 | §3、§5 |
| 主文档 §12 自进化 | Supervisor + preflight（部分） |
| 主文档 §19 P0 契约 | errors/config/model/tools 已按契约落地 |
| 功能文档 §1/§8 Android | `packages/tianquan/android` 骨架 |
| 任务系统方案 | 未实现（Run 仅内存 runId） |

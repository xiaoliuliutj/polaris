# Polaris（原型）

云端常驻的个人 AI 核心。当前进度：**基础链路 + 工具/执行通道 + 认证与设备配对**。

## 组件

| 组件 | 位置 | 职责 |
|---|---|---|
| **Supervisor** | `supervisor.mjs` | 不可变核心：守护、崩溃重启、deploy/rollback/restart、健康检查 |
| **Tianshu**（天枢） | `service/` | 云端服务：HTTP + WebSocket，认证、配对、工具路由、执行会话 |
| **Tianji**（天玑） | `packages/tianji/` | PC 执行器：配对、出站长连、工具执行、执行会话（流式） |
| **Tianquan**（天权） | `packages/tianquan/` | 手机控制器（CLI 原型）：登录、配对、发指令、看执行流 |
| 共享协议 | `packages/shared/protocol.mjs` | 设备/控制器消息定义 |

## 快速开始

```bash
# 1. 启动云端
node polaris.mjs start

# 2. 首次初始化 owner（仅本机）
node packages/tianquan/cli.mjs setup owner <密码>

# 3. 启动 PC 执行器（会打印配对码）
TIANJI_WORKSPACE="E:/polaris/test-workspace" node packages/tianji/index.mjs

# 4. 另开终端，用配对码批准
node packages/tianquan/cli.mjs pair <配对码>

# 5. 验证
node packages/tianquan/cli.mjs list
node packages/tianquan/cli.mjs echo "hello"
node packages/tianquan/cli.mjs sys.info

# 工具调用
node packages/tianquan/cli.mjs fs.write hello.txt "hello from tianshu"
node packages/tianquan/cli.mjs fs.read hello.txt
node packages/tianquan/cli.mjs fs.list

# 执行会话（流式）
node packages/tianquan/cli.mjs exec 'node -e "console.log(1); process.exit(0)"'
node packages/tianquan/cli.mjs exec --cancel-after 1200 "node tick.mjs"
node packages/tianquan/cli.mjs exec --timeout 1000 "node tick.mjs"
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
- `exec`（执行会话：stdout/stderr 流式、取消、超时、输出上限 1MB）

## 执行通道协议

```
exec.start   { cmd, cwd, timeoutMs }  → exec.started { pid }
exec.write   { execId, data }         → stdin
exec.cancel  { execId }
exec.status  { execId }
事件：exec.stdout / exec.stderr / exec.exit { code, signal, timedOut, cancelled }
```

## 部署与回滚

```bash
node polaris.mjs deploy <release目录>   # 需包含 service/index.mjs + ws-server.mjs + auth.mjs
node polaris.mjs rollback
```

## 已验证行为

- 初始化 owner、登录/登出、令牌校验（未登录/坏令牌被拒绝）
- 设备配对：发起 → 批准 → 设备拿令牌 → 上线
- 设备与用户隔离（只能操作自己的设备）
- 工具路由：`command → device → result`
- 执行会话：stdout/stderr/退出码、取消、超时
- 安全：路径越界拒绝、哈希并发写保护
- 服务重启 / 部署 / 回滚后设备自动重连

## 下一步

- 限流、审计日志、设备吊销接口
- 会话/记忆/prompt/调度接入
- 任务对象 + 租约机制
- TLS 与正式部署

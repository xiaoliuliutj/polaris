# Polaris 开发路线图

> 本路线图整理自《Polaris-后续完整方案-v0.1》（2026-12-26 定稿），并于 2026-12-28 按当前代码、冒烟脚本及 `docs/IMPLEMENTATION.md` 复核状态。`[x]` 表示已有代码与可核验证据；进行中工作包每轮只推进一个未勾选步骤。

## 工作包清单（按优先级）

| 编号 | 优先级 | 工作包 | 状态 | 核对依据 |
|---|---|---|---|---|
| A1 | P0 | custom 引擎真流式 | 已完成 | `service/core/model.mjs`、`conversation.mjs`；`smoke-model-stream.mjs` |
| A2 | P0 | 审批持久化 | 已完成 | `service/core/approvals.mjs`、启动恢复；`smoke-approval-restart.mjs` |
| A3 | P0 | 调度时区生效 | 已完成 | `service/core/tz.mjs`、scheduler/store；`smoke-scheduler-tz.mjs` |
| A4 | P0 | git / artifact 部署来源 | 已完成 | Supervisor 部署来源接口与自更新调用；`smoke-deploy-source.mjs`、`smoke-self-update.mjs` |
| C1 | P0 | Android 编译验证 + 真机走查 | 进行中 | 已有 PC 侧 Gradle 构建与发布记录；仓库未记录完整真机流程验收 |
| B1 | P1 | Task 步骤级续跑、pause/resume 与跨设备恢复 | 待办 | Task 恢复仍从 prompt 重跑；无 checkpoint / pause-resume 协议 |
| C2 | P1 | 通知前后台去重 + 权限 | 待办 | 有 Activity 生命周期与权限声明/检查；通知处理尚未按前台状态去重，也无完整通知权限申请流程 |
| C3 | P1 | Android Room 本地缓存 | 待办 | 当前消息缓存为 SharedPreferences JSON；Android README 明确未用 Room |
| C4 | P1 | 前台服务与五页功能核对 | 进行中 | `NotifyService` 托管 WS / DeviceClient，五页已存在；真机后台与操作闭环未有验收记录 |
| D1 | P2 | 多模态能力注册与工具 | 已完成 | 入站图像/语音及出站图片、语音、视频工具已实现；`smoke-multimodal.mjs` |
| D2 | P2 | 子代理 Task 执行体 | 已完成 | 子代理 worktree、执行、验收与交付已实现；`smoke-subagent.mjs` |
| B2 | P2 | 系统任务自进化（selfmod） | 待办 | `docs/IMPLEMENTATION.md` 已知限制明确未实现；依赖 D2 已具备 |
| D3 | P2 | 流通道协议预留（具身） | 待办 | 现有 WS 设备协议无 `stream.audio` / `stream.video` 与 `/ws/stream` 预留 |

## 未完成工作包与逐步 checklist

每个勾选项应作为独立小改动完成并验证；一次迭代只选择一个步骤。完成后同步更新本文件及相关实现文档。

### C1 — Android 编译验证 + 真机走查（P0，进行中）

- [x] 用 PC 侧 Gradle 8.10.2 构建 Android APK，并记录已发布构建（当前文档记录至 0.1.33）。
- [ ] 在可用 Android 真机或模拟器安装当前 debug APK，记录设备 / Android 版本与安装结果。
- [ ] 验证登录和服务端 WS 连接，记录连接及断线恢复结果。
- [ ] 验证会话聊天与设备配对，确认设备在线状态可见。
- [ ] 验证一项原生设备工具调用，并记录请求与返回结果。
- [ ] 验证任务、日程、审批页面的读取和关键操作，汇总走查结果到 Android 文档。

### B1 — Task 步骤级续跑 + pause/resume（P1，待办）

- [ ] 为 Run checkpoint 定义版本化数据结构及读写接口，加入存储单测 / smoke 覆盖损坏与缺失文件。
- [ ] 在安全步骤边界写 checkpoint（模型完成、工具结果落盘后），验证重启后 checkpoint 与 Run 步骤一致。
- [ ] 增加恢复条件检查（设备、工作区及指纹），验证不安全或未知步骤不会自动重放。
- [ ] 增加 `run.pause` / `run.resume` 状态转换并在步骤边界生效，扩展 smoke 覆盖暂停、继续和取消。
- [ ] 接入 Task 恢复：从最后安全 checkpoint 继续且已成功工具不重复执行；补断服务恢复 smoke。
- [ ] 为跨设备恢复增加明确确认流程，验证未确认时暂停、确认后可继续，并同步协议文档。
- [ ] 处理恢复到审批边界的场景，验证过期审批不会被复用、有效审批可按规则恢复。

### C2 — 通知前后台去重 + 权限（P1，待办）

- [x] Activity 生命周期已通过 `PolarisApplication.foregroundActivity` 暴露前台 Activity；权限引导可据此决定直接申请或先发通知（`MainActivity.kt`、`PermissionHelper.kt`）。
- [ ] 前台会话可见时抑制重复系统通知，验证消息仍进入页面且后台仍正常通知。
- [ ] 按聊天、任务、审批区分通知类别与点击目标，验证点击进入对应页面。
- [ ] 在 Android 13+ 首次需要通知时申请 `POST_NOTIFICATIONS`，验证允许与拒绝路径。
- [ ] 按原生工具实际需求核对精确闹钟等权限申请，更新 Android 行为文档及验收记录。

### C3 — Room 本地缓存（P1，待办）

- [ ] 增加 Room / KSP 依赖与数据库版本入口，验证 Android 工程可编译。
- [ ] 建立 Session / Message 实体、DAO 与 messageId 幂等约束，验证插入、排序和去重。
- [ ] 将收到的会话与消息事件增量写入 Room，并保留现有会话行为，验证重启后可读。
- [ ] 启动时先展示本地历史，再按 lastSeq 拉取服务端增量；验证断网可读及重连补齐。
- [ ] 增加离线状态提示，并验证重复、乱序消息对账后稳定。
- [ ] 更新 Android README 与实现文档中的缓存现状和限制。

### C4 — 前台服务与五页功能核对（P1，进行中）

- [x] 核对现有 `NotifyService` 已托管客户端 WS 与 DeviceClient，并确认五个页面入口存在。
- [ ] 在真机切后台并保持数分钟，验证服务继续收事件及通知到达。
- [ ] 验证划掉 / 重启后的服务恢复行为，并记录系统版本相关限制。
- [ ] 验证会话、任务、日程、审批、设置五页分别能读到服务端数据。
- [ ] 验证审批批准/拒绝、日程完成、任务取消等代表性操作回写服务端。
- [ ] 将走查结果与未通过项写入 Android README / 实现文档，并关闭或拆出剩余缺口。

### B2 — 系统任务自进化（P2，待办；依赖 D2）

- [ ] 定义 owner-only selfmod 任务接口及任务数据结构，明确工作区、目标、验收标准和状态。
- [ ] 创建隔离分支 / worktree 与回滚点，验证不会改动 main 工作区。
- [ ] 复用 D2 子代理执行体完成一个受控小任务，记录 commit、diff 与验证输出。
- [ ] 增加失败清理 / 回滚路径，验证失败后工作区恢复且产物可审阅。
- [ ] 暴露 owner 查看产物与 diff 的入口，验证系统不自动合并、不自动部署。
- [ ] 补 smoke 并更新 selfmod 接口、权限和已知限制文档。

### D3 — 流通道协议预留（P2，待办）

- [ ] 在设备能力协议中定义可选 `stream.audio` / `stream.video` 声明，验证旧客户端省略字段仍兼容。
- [ ] 编写 `/ws/stream` 控制消息和二进制帧格式文档，明确序号、时间戳、编码与结束语义。
- [ ] 定义未启用时的明确错误响应及能力协商规则，验证普通设备 WS 不受影响。
- [ ] 增加协议级 smoke / fixture 覆盖兼容与拒绝行为，并同步协议文档；本工作包不实现媒体管线。

## 完成工作包记录

A1–A4、D1、D2 已按当前实现核对完成，不作为待办重复拆分。后续若回归，以新缺陷条目单独记录并链接对应工作包。

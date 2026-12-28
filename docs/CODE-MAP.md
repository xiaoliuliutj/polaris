# CODE-MAP（代码地图）

> 本文件由 `node scripts/build-code-map.mjs` 从 `docs/code-map/*.md` 分片自动聚合生成，请勿手改。
> 功能组只维护自己 topic 的分片（`docs/code-map/<topic>.md`）；聚合冲突由生成器解决。

## runtime

# 运行时与代码执行面（runtime）

## 云端天枢（service/）
- `service/index.mjs`：组合根（装配各 core 服务、HTTP/WS 通道、设备通道、code-bridge）。
- `service/core/code-bridge.mjs`：PC 代码控制面。code.* 消息（统一信封 `{v:1,id,type,ts,payload}`）、任务/Epic/问题/命令/心跳投影（`data/code/<userId>/state.json`）、outbox 补发、唤醒主会话（`conversation.runTurn` channel=scheduler）、push 成功后触发云端 git 部署。
- `service/core/agent-sdk.mjs` + `service/core/agent-session.mjs`：主会话引擎。`agent.warmSession.enabled` 打开后按（用户+sessionId）复用常驻 claude CLI 进程；配置/系统提示/工具 schema 变化重建。
- `service/core/tools.mjs`：工具注册。`code.enabled=true` 时注册 `pc.code_task / pc.code_command / pc.code_answer / pc.code_status` 并隐藏旧 `subagent.*`；`auto_evolve` 开关工具；`self.write` 隐藏。
- `service/core/subagent-autopilot.mjs`：auto-evolve 定时/续派/阶段闸门/额度停机；`code.enabled` 时经 CodeBridge 派 `source=auto-evolve` 任务；开关文件 `workspace/auto-evolve-config.json`。
- `service/core/auto-evolve-toggle.mjs`：auto-evolve 开关读写。
- `service/core/self-update.mjs`：自更新；`code.enabled` 时仅允许 mode=git。
- `service/channels/device.mjs` + `service/core/devices.mjs`：`/ws/device` 设备通道；code.* 消息转给 CodeBridge；hello 时触发 outbox 补发 + snapshot.request。
- `core/build-release.mjs`（不可变核心）：release manifest 写 `gitCommit/gitDirty`；服务在 `/health`、`/api/version` 返回 `commit/builtAt`。

## 云端共享（packages/shared）
- `packages/shared/protocol.mjs`：CODE_CAP=`code.v1` 与 code.* 消息类型。
- `packages/shared/config.mjs`：默认配置（`code`、`agent.warmSession`）。

## PC 天玑（packages/tianji）
- `packages/tianji/index.mjs`：设备 WS 长连；存在 worker 配置时启动 `CodeDaemon` 并在 hello 声明 `code.v1`，路由 code.* 消息。
- `packages/tianji/code/daemon.mjs`：CodeDaemon（manager 的代码部分）——队列、3 个 codex 槽、功能组串行、writeSet 锁、打断（taskkill /T /F）、合并队列（rebase + codex 消冲突 + merge --no-ff）、push、Epic 编排、查询、computer-use、心跳/快照。
- `packages/tianji/code/codex-runner.mjs`：codex exec/resume 回合执行器（`turn.completed` 即杀、超时/取消、quota 分类）。
- `packages/tianji/code/git-ops.mjs`：功能组 worktree（`work/<agentId>`）、tester worktree、Epic 集成 worktree（`epic/<epicId>`）、自动 commit、冲突检测、merge/push。
- `packages/tianji/code/manager.mjs`：ManagerAgent（triage/冲突问题，Claude+DeepSeek warm 会话，带确定性兜底）与 ComputerUseAgent（复用 desktop.mjs 工具）。
- `packages/tianji/code/prompts.mjs`：角色提示词与 Plan/Verdict/EpicPlan JSON 校验。
- `packages/tianji/code/store.mjs`：`data-pc/` 原子落盘（agents/tasks/epics/questions/decisions/events/ledger）。
- `packages/tianji/desktop.mjs`：现有桌面工具（screenshot / mouse_control / keyboard_control / input_session / browser_control）。

## 测试命令
- `node scripts/smoke-code-bridge.mjs`（云端控制面 27 项）
- `node scripts/smoke-code-autoevolve.mjs`（auto-evolve 开关/任务化 16 项）
- `node scripts/smoke-code-worker.mjs`（PC worker 21 项，fake codex + 本地 git）
- `node scripts/preflight.mjs`

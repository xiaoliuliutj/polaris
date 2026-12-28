# 北极星自主迭代（Auto-Evolve）设计方案

> **2026-12-29 迁移到 PC 代码 worker**（实现见 docs/PC-CODE-WORKER-DESIGN.md / docs/IMPLEMENTATION.md）：
> - 由云端 autopilot 生成 `source=auto-evolve` 任务经 CodeBridge 下发 PC 队列，不再由云端 codex 直接改 `/opt/polaris/src`；
> - 开关：`workspace/auto-evolve-config.json`（owner 工具 `auto_evolve` on/off/status，默认关闭，立即生效）；
> - 不再自动合并/推送/上线：任务到 `ready` 后需主人明确指令；
> - 每日开始时间 / 续派冷却 / 自检闸门 / 额度停机沿用；本文档下列旧流程中与上述冲突处以上述为准。

> 2026-12-28 主人提出：让 AI 子代理每天照着北极星的设计方案，自主慢慢更新。
> 方案由子代理在自己判断范围内确定；本喵负责派单、验收、部署与每日汇报。

## 1. 目标

- 每天由代码子代理（Codex）自主挑一项对北极星有价值的小改进，完成后提交管理（分支 → 测试 → 提交 → 验收通过合并 main）。
- 不逐次打断主人；每天早上统一汇报「昨天改了什么」。
- 额度/配额用完就停，不重试、不硬撑。
- 主人在意的是：纯让 AI 代理自主构建，能做出什么样子。

## 2. 输入文档（子代理每次必须读）

- `docs/JARVIS-BASELINE-v1.0.md`（功能基线）
- `docs/IMPLEMENTATION.md`（当前实现与缺口清单）
- `docs/ROADMAP.md`（开发线工作包优先级和旧代码优化线 checklist；每轮选步依据）
- 本文档（流程、边界、验收）
- 代码现状（`/opt/polaris/src`，git 历史可看最近改动，避免重复）

## 3. 持续迭代流程（循环，直到额度用尽）

1. **夜间自检优先**：当天 `selfcheck-nightly` 的自检派单必须全部结束后，才允许开始 auto-evolve 派单。自检任务以 `origin: "selfcheck"` 派发；auto-evolve 任务使用 `profile: "auto-evolve"`。如果自检状态缺失、日期不是今天、状态不是 `done`，或记录的任务仍处于 queued/running（或其他非终态），派单会返回 `{ deferred: true, reason, hint }`，不会创建/排队任务或消耗并发与额度。显式 `origin: "manual"` 的派单和自检来源不受该闸门限制；省略 origin 时，仍按 profile 判断是否属于受闸门阶段。
2. **自动派单（subagent-autopilot，代码层）**：每天 `subagent.autopilotStartHour`（默认 09:00）由代码层触发当天第一单；之后每单成功合并 → 冷却 `subagent.autopilotIntervalMinutes`（默认 30 分钟）后自动续派下一单（`subagent.dispatch`，profile/origin=`auto-evolve`，goal/acceptance/context 内置在 `service/core/subagent-autopilot.mjs`，同时写 `workspace/auto-evolve-state.json`）。失败终态 → 唤醒 Polaris 按 3.1 处理，处理完代码层自动续上；额度耗尽 → 代码层写 `quotaExhausted=true` 停派（跨天自动重置）。定时任务 `auto-evolve-loop` 已停用，不再做定时 AI 轮询。
3. **两条线交替选步**：每轮先读 `docs/ROADMAP.md`，再对照 `docs/IMPLEMENTATION.md` 和代码核实状态。开发线只按路线图工作包优先级推进：优先选最高优先级「进行中」工作包的下一条未勾选步骤；若没有进行中工作包，选最高优先级「待办」工作包的第一条未勾选步骤。优化线只按审计优先级推进 `docs/ROADMAP.md` 的「旧代码优化线」清单，沿 O1、O2、O3 顺序选最高优先级、未完成且可推进工作包的下一步。两条线按固定交替规则选择：`workspace/auto-evolve-state.json` 记录 `lastSelectedTrack`（`development` 或 `optimization`）；有上次记录时本轮选另一条线，首次运行默认开发线；若轮到的线没有可推进步骤，则选另一条线，不改变该线内部优先级。若两条线都无可推进步骤，本轮不派单，先记录阻塞或完成状态，不从路线图外另挑题。每轮只做选中的一个 checklist 步骤；验证通过后才勾选并同步状态及相关文档。派单时把所选线与步骤写入任务上下文，并在成功创建派单后更新 `lastSelectedTrack`，避免 deferred 或未创建的派单消耗交替顺序。
4. **开发与验证**：在独立 worktree 分支 `subagent/<taskId>` 里完成所选单一步骤；补/跑相关 smoke；运行 `node --check`；同步更新 `docs/ROADMAP.md`、`docs/IMPLEMENTATION.md` 及其他相关文档；提交信息写清「改了什么、为什么」。遇到外部条件阻塞时不要跳过勾选，记录阻塞原因并在本轮按交替规则尝试另一条线；后续仍按优先级挑选该线下一条可推进步骤。
5. **验收与合并**：程序化测试通过后，将产出交给独立 reviewer-role profile/线程审核。审核代理接收任务书、验收标准、worktree、base commit 和测试结果，自行查看 diff、运行相关测试，并输出 `{ verdict: "pass|reject", feedback }`。pass 后自动合并；reject 将反馈交回产出代理返工，最多 2 次，仍失败则任务失败，记录后循环继续派下一单（同一课题不重复）。合并前先把子代理分支 rebase 到最新目标分支（通常是 `main`），再在仓库级锁内串行合并；rebase/merge 冲突或其他可恢复合并错误会记录冲突文件和 git 输出，自动作为返工反馈交给子代理，返工后重新验收并合并；达到返工上限才进入失败终态。审核角色直接采纳其结论，不触发递归验收或合并。
6. **部署**：每日汇报前（起床问候晨报前）本喵若发现有新合并，执行 `self.update deploy` 本地重建发布，健康检查失败会自动回滚。
7. **额度耗尽**：任务返回 `quotaExhausted=true` 或 Codex `--json` 错误里识别出额度/鉴权失败（`quota_exhausted`）→ 代码层（autopilot）写 `auto-evolve-state.json` 的 `quotaExhausted: true`，`dispatch` 直接拦下当日 auto-evolve 派单，不再重试。
8. **每日汇报**：原本 07:30 的 `auto-evolve-report` 独立汇报已停用，改为并入每天起床问候（`wake-greeting` 晨报）一起发：把昨天合并的改动汇总成 1-3 句（改了啥 + 提交号），没有改动就一句带过。

### 3.0.1 自检状态与通用阶段顺序

自检收尾写入用户工作区 `workspace/selfcheck-state.json`，格式为 `{"date":"YYYY-MM-DD","status":"done","taskIds":[...]}`。`date` 按 `scheduler.timezone`（缺省 `Asia/Shanghai`）计算；`status` 只有在当日自检派单流程结束后为 `done`。每个 `taskIds` 对应子代理任务都必须是 `completed`、`failed`、`cancelled` 或 `quota_exhausted` 终态，闸门才会放行后续阶段。

阶段顺序由 `subagent.dispatchStages` 配置（阶段名、匹配 profile、前序阶段状态文件及终态契约）；默认链为 `selfcheck → auto-evolve`。后续阶段派单会检查所有前序状态，不依赖某个定时任务名称。

## 3.1 失败兜底：本喵主动介入（2026-12-28 主人要求）

- 自动验收失败时子代理最多返工 1 次（共 2 次尝试）；**两次都失败（status=failed / SUBAGENT_REVIEW_REJECTED）后，本喵必须主动介入**，不等主人提醒：
  1. 查看子代理 worktree 的提交与 diff；
  2. 自己在云端补跑相关 `node --check` 与 smoke；
  3. 测试通过且改动合理 → 手动合并进 main（并 push），把结果记进 `auto-evolve-state.json`；
  4. 测试不通过或改动有问题 → 记录原因、清理该分支/任务，让循环继续派下一单（不重复同一课题）。
- 循环派单任务每轮也要检查最近是否有失败的 auto-evolve 任务：有则先按上面兜底处理，处理完再派下一单。
- 失败与介入结果在每日 07:30 汇报里如实说明。

## 3.2 子代理编码规范（必读）

- 所有子代理任务必须遵守 `docs/SUBAGENT-CODING-GUIDELINES.md`（从 Polaris skills 迁移的纪律：最小改动、范围纪律、反防御性编程、通用设计不针对特例打补丁、交付报告规范）。
- 子代理系统提示中内置该规范核心规则，任务书不必重复粘贴；发现代码中的妥协/硬编码/未适配/单 case 补丁应优先用通用方案修复，修不完的写进审计报告。

## 4. 红线与约束（子代理必须遵守）

- 不改受保护文件：`.env`、`polaris.config.json`、`/opt/polaris/core/`、`supervisor.mjs`、`polaris.mjs`、`package.json`、`config/rules.md`；不读取/不写入任何凭证。注意：`service/core/`、`service/`、`packages/`、`web/`、`docs/`、`scripts/` 是正常代码区，可以修改（别和只读的 `/opt/polaris/core/` 混淆）。
- 不改 `config/rules.md`、全局规则、人设。
- 不碰主人隐私数据（用户会话、记忆、工作区），除非是修该功能的代码且仅做只读测试数据。
- 不做被主人否决的方向（旧聊天渠道等一律不提）。
- 改动要小、可回滚、可验证；优先补 `docs/IMPLEMENTATION.md` 里列出的缺口和已知 bug。
- 每次提交只做一件事，commit 信息规范；不 force push，不改写历史。
- 不把子代理原始内部信息直接推给主人（聊天里的通知由本喵口吻表达）。

## 6. 文档同步与连续性要求（必须）

- 每次改动必须同步更新相关文档：功能/行为变化更新 `docs/IMPLEMENTATION.md`；涉及功能基线更新 `docs/JARVIS-BASELINE-v1.0.md`；涉及设计/方案更新对应设计文档（如本文件）。文档与实现保持一致，不允许只改代码不改文档。
- 改动不能影响后续功能推进：保持现有测试全绿，不留下半成品、未完成分支或 TODO 阻塞；不破坏已有接口/数据的兼容性；发现影响其他模块的情况须在提交说明里写清。
- 提交信息里要写清「代码改动 + 同步更新的文档」两项。

### 6.1 实施记录（2026-12-28）

- PDF 生成仅在内容不含中日韩文字时回退 Helvetica；含中日韩文字且找不到可用 CJK 字体时明确报错。实现见 `service/core/file-writers/pdf.mjs`，行为回归见 `scripts/smoke-extended-tools.mjs`。
- App v1 用量目录读取按错误类型区分：目录缺失表示尚无记录；权限、I/O 或路径类型错误作为 HTTP 500 显式返回。实现见 `service/compat/v1-http.mjs`，行为回归见 `scripts/smoke-app-v1.mjs`。
- 本项已同步记入 `docs/IMPLEMENTATION.md`、`docs/JARVIS-BASELINE-v1.0.md` 与本设计文档；审计记录见 `docs/CODE-AUDIT-2026-12-28.md`。

## 5. 与现有机制的关系

- 子代理：`subagent.dispatch / status / review / cancel`；profile 可通过 `role` 分配职能（默认 developer；配置 reviewer-role profile 并由 `reviewerProfile` 指定，或自动选择 reviewer role）；程序化检查后独立审核 + 自动合并 + 带反馈返工 + 完成通知（通知同时写入会话，以 Polaris 口吻）。
- 子代理沙箱已放开（`danger-full-access`），可在 worktree 里跑 smoke 和 git 子进程。
- 自动合并按仓库加锁，避免并发任务同时操作同一个目标仓库的 index；合并前自动对齐最新目标分支，冲突会自动返工，不会把一次暂时性合并失败永久卡在 `completed_merge_failed`。
- 定时任务：`auto-evolve-loop`（每 30 分钟循环派单，额度用尽即停）、`auto-evolve-report`（每天 07:30 汇报）。
- 状态文件：`workspace/auto-evolve-state.json`（每天 taskId / 状态 / 摘要）。

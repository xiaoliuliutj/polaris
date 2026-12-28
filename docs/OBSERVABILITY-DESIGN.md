# Polaris 审计与观测看板设计方案

> 状态：设计稿（2026-12-28）
> 范围：Web 看板可查看全部细节历史（会话、LLM 调用、工具调用、子代理全过程、定时任务与提醒、日程、审批、设备事件、用量等）；App 端后续把该能力迁入「用量」页并取代现有简易用量统计。
> 原则：只读聚合、owner-only、不复制/不泄露凭证与敏感字段、默认保留足够回溯的历史。

## 1. 目标

- 一个 Web 看板（owner 可见）能按时间线查看 Polaris 的全部运行细节，而不是只看到零散的文件和日志。
- 任意一条记录都能下钻到原始详情：一次对话回合 → 它调用的模型/工具 → 子代理任务 → 验收/合并 → 最终投递。
- 支持按时间、类别、用户、会话、Run、Task、子代理任务、日程/定时任务筛选，以及关键词搜索和结果导出。
- App 端「用量」页后续接入同一套 API，替代现有 `usage/summary` 简易统计。

## 2. 总体架构

```
现有数据源（JSON/JSONL/日志）
        │  只读采集 / 归一化（Collector）
        ▼
统一观测事件流  data/observability/events-YYYY-MM-DD.jsonl  (+ 轻量索引)
        │  查询 API  GET /api/v1/observability/*
        ▼
Web 看板（owner-only）  /app/observability  或独立页面
        │
        ▼
App「用量」页（后续阶段接入同一 API，旧 usage 页面退役）
```

- Collector 只读取既有数据文件与运行期事件（EventHub），**不修改源文件**；每条统一记录保留 `source` 与原始引用，可回到原文。
- 存储采用按天 JSONL 追加写，便于按天清理/归档；可选按需构建 SQLite/FTS 索引加速搜索（阶段 2）。
- 看板纯 Web 静态页 + API，不引入前端框架也可运行，风格沿用 `/app/` 现有前端。

## 3. 数据来源与采集点

| 类别 | 现有来源 | 主要内容 |
|---|---|---|
| 会话消息 | `users/<uid>/sessions/default.messages.jsonl`、`sessions/index.json` | 用户/助手/工具/系统消息、附件引用、`seq`、`timestamp` |
| 对话回合（Run） | `users/<uid>/runs/<runId>.json`、`<runId>.events.jsonl` | 触发来源、指令、状态、开始/结束时间、步数、错误、事件流水 |
| 模型与工具调用 | 同一 Run 的事件流与 `events.emit`（`text.delta`、`tool.call`、`tool.result`、`turn.*`） | 每次 LLM 调用/工具调用及结果摘要 |
| 用量 / Token | `users/<uid>/app/usage/YYYY-MM.jsonl`、`app/pricing.json`、`app/context.json` | 每回合输入/输出/缓存 token、费用估算、上下文窗口快照 |
| 子代理任务 | `users/<uid>/subagents/<taskId>.json`、`.log.jsonl`、`.codex.out`；`workspace/subagent-autopilot-state.json`、`workspace/auto-evolve-state.json`、`workspace/selfcheck-state.json` | 派单来源/档位/目标/验收标准、执行与验收日志、合并结果、终态原因、续派与额度停机状态 |
| 定时任务 | `users/<uid>/cron.json`、`cron-history.md`、`cron-archive.jsonl` | 任务定义、触发记录、请求/响应留档 |
| 日程与提醒 | `users/<uid>/schedules.json`、`日程历史.md`、`delivery.json` | 创建/修改/完成/取消、提醒与确认投递 |
| 审批 | `users/<uid>/approvals.json`、`approved-tools.json` | 工具审批请求、决策人、超时/过期 |
| 设备事件 | 设备通道 `/ws/device` 事件（通知监听、短信到达、定位等）与 `delivery.json` 对应投递 | 设备 ID、事件类型、处理结果（记账/提醒） |
| 心情/记忆/文件等 | `state.json`、`memory/long-term.jsonl`、`files/index.json`、`notes/`、`app/ledger.json` | 状态变更、记忆写入、文件收发、笔记、账本流水 |
| 系统级事件 | `data/events.jsonl`（supervisor：启动、部署、drain、回滚）、`data/self-update.json`、`logs/service.log`、`logs/supervisor.log` | 部署版本、健康检查、异常日志 |

采集点：
- **运行期钩子**：订阅 EventHub 全部事件（`turn.*`、`tool.*`、`delivery`、`subagent.task.*`、`context.updated` 等），实时写观测流（同一事件带关联 ID）。
- **文件扫描回填**：启动时及按小时扫描上述 JSON/JSONL 文件补齐未采集的历史条目（幂等键：`source + path + 行号/ID`）。
- **日志只做摘要抽取**：`service.log` 只提取结构化错误/告警行（保留原行号引用），不整份复制。

## 4. 统一观测记录模型

```json
{
  "id": "obs_20261228_...",
  "ts": "2026-12-28T09:15:05.142Z",
  "category": "chat|run|llm|tool|subagent|cron|schedule|approval|device|usage|system",
  "kind": "turn.started|tool.call|subagent.terminal|cron.fired|...",
  "severity": "info|warn|error",
  "userId": "user_c573bd5e3dec",
  "sessionId": "default",
  "runId": "run_...",
  "taskId": null,
  "subagentTaskId": null,
  "scheduleId": null,
  "deviceId": null,
  "summary": "一句话摘要（列表用）",
  "detail": { "...": "结构化原始字段摘要，敏感字段已脱敏" },
  "ref": { "file": "runs/run_x.json", "line": 0 }
}
```

- 关联链：`runId → tool.call → subagentTaskId → review/merge → delivery`，看板按这些 ID 串起完整时间线。
- 脱敏白名单：`token`、`apiKey`、`password`、`authorization`、`secret`、`cookie` 等键一律替换为 `***`；短信正文只保留摘要与类型，不落地完整内容可配置（默认保留摘要）。
- 保留与清理：观测事件保留 90 天热数据，按月归档 gzip（`data/observability/archive/`），归档索引仍可查；不删除源文件。

## 5. API 设计（owner-only）

所有接口需要 owner 权限（令牌校验同现有 `/api/*`，非 owner 返回 403）：

- `GET /api/v1/observability/events`
  - 参数：`from`、`to`（ISO 时间）、`category`、`kind`、`userId`、`sessionId`、`runId`、`taskId`、`subagentTaskId`、`scheduleId`、`deviceId`、`severity`、`q`（关键词，匹配 summary/detail）、`cursor`、`limit`（默认 100，最大 500）
  - 返回：`{ items: [...], nextCursor, total }`，按 ts 倒序
- `GET /api/v1/observability/events/:id`：单条详情（含完整 detail 与原始 ref）
- `GET /api/v1/observability/facets`：可选筛选项（category/kind 计数、时间范围、用户列表）
- `GET /api/v1/observability/timeline?runId=|subagentTaskId=`：按关联 ID 返回链路视图
- `GET /api/v1/observability/stats`：按天/类别聚合计数、token 趋势、子代理任务成功率、定时任务触发次数
- `GET /api/v1/observability/export?format=jsonl|csv&...`：按筛选条件导出（流式响应，限制单次最大行数）

## 6. Web 看板页面结构

1. **总览**：今日/本月事件数、token 用量趋势、最近错误、运行中子代理、最近定时任务与投递状态；顶部全局时间选择器。
2. **时间线**：按 ts 倒序的事件流（虚拟滚动），每条显示时间、类别徽章、摘要、关联 ID；支持多维筛选与关键词搜索（防抖）。
3. **链路详情**（点任意条目滑出/跳页）：基本信息、关联 Run/子代理/日程、展开原始 detail 与引用；同类事件前后跳转。
4. **子代理任务**：列表（状态/档位/来源/目标/耗时/验收/合并结果）+ 详情（执行日志、diff 摘要、验收意见、终态原因）；auto-evolve 与额度停机状态单独展示。
5. **定时任务与日程**：触发历史、投递结果、日程状态流转。
6. **用量**：按天/模型/来源的 token 与费用明细（迁移现有 usage 数据），下钻到单回合明细。
7. **导出**：当前筛选结果导出 JSONL/CSV。

权限：仅 owner 可进入（未登录跳登录页）；接口全部校验 owner 角色；页面不展示凭证类字段。

## 7. 分阶段实施

### 阶段 1（先做 Web 模块，核心可用）
- Collector：归一化写入 `data/observability/events-YYYY-MM-DD.jsonl`，覆盖 chat/run/tool/subagent/cron/schedule/approval/device/usage/system；幂等回填历史。
- API：events 列表/详情/facets/chain/export；owner-only 与脱敏单元测试。
- Web 看板：总览 + 时间线 + 筛选/搜索 + 详情抽屉 + 导出；只读展示，无写操作。
- 验收：预置 fixture 与真实数据都能查到；筛选项、搜索、分页、导出正确；脱敏测试通过；smoke 覆盖 API 权限与查询参数。

### 阶段 2（增强分析）
- stats 聚合与图表（token 趋势、子代理成功率/耗时、错误分布）。
- 关键词索引（SQLite FTS 或内存索引）与归档 gzip 透明查询。
- 子代理任务链路视图、失败归因与重试历史。

### 阶段 3（App 端迁移）
- 天权 App「用量」页改为调用 observability API（总览/时间线/明细/导出能力按需裁剪），现有 `usage/summary`、`/api/usage` 简易统计界面届时舍弃。
- 保留接口兼容期后移除旧页面入口。

## 8. 风险与约束

- 数据量增长：按天分片 + 归档；列表查询默认限制时间窗（不超过 31 天，除非显式翻归档）。
- 隐私：只读、owner-only、字段脱敏；不读取 `.env` / 配置凭证；原始引用只给相对路径，不通过 Web 暴露文件系统绝对路径。
- 性能：实时采集只做追加写，不在请求路径做重计算；搜索走索引或按天扫描。
- 不改变现有业务流程：观测层失败只记日志，不影响对话/调度/子代理主流程。
